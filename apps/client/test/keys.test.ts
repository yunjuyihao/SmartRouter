import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ safeStorage: {} }));
const { KeyStore, MAX_KEYS } = await import('../src/main/keys');

/** 假的加密：倒过来存，能看出存进去的不是原文 */
const crypt = {
  isEncryptionAvailable: () => true,
  encryptString: (t: string) => Buffer.from([...t].reverse().join('')),
  decryptString: (b: Buffer) => [...b.toString()].reverse().join(''),
};
const ticket = (n: string, ip = '203.0.113.10') => 'cf2.' + Buffer.from(JSON.stringify({ u: `https://${ip}`, k: n.repeat(43).slice(0, 43), n })).toString('base64url');

describe('saved keys', () => {
  it('keeps up to three keys, one of them current, and switches between them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-keys-'));
    const store = new KeyStore(dir, crypt);
    expect(store.current()).toBeNull();
    const a = store.set(ticket('a'));
    const b = store.set(ticket('b'), '家里');
    expect(store.current()).toMatchObject({ id: b.id, name: '家里' });
    store.set(ticket('c'));
    expect(MAX_KEYS).toBe(3);
    expect(() => store.set(ticket('d'))).toThrow(/最多保存 3 把/);
    // 已保存过的同一把 Key：更新，不占新位置
    expect(store.set(ticket('a'), '公司').name).toBe('公司');
    expect(store.list().keys.map((k) => k.name)).toEqual(['公司', '家里', 'c']);
    expect(store.list().current).toBe(a.id);
    store.use(b.id);
    expect(store.ticket().name).toBe('b');
    expect(() => store.use('nope')).toThrow();
    // 重新打开：当前 Key 记住了
    const again = new KeyStore(dir, crypt);
    expect(again.current()?.id).toBe(b.id);
    expect(readFileSync(join(dir, 'keys.json'), 'utf8')).not.toContain(ticket('b'));
    // 删掉不是当前的：当前不变；删掉当前的：改用剩下的第一把
    expect(again.remove(a.id)?.id).toBe(b.id);
    const next = again.remove(b.id);
    expect(next?.name).toBe('c');
    expect(again.remove()).toBeNull();
    expect(again.list()).toEqual({ keys: [], current: null });
  });

  it('reads the old single-key file (no current field): the last key is current', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-keys-'));
    const old = new KeyStore(dir, crypt);
    const k = old.set(ticket('a'));
    const file = join(dir, 'keys.json');
    const data = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ keys: data.keys }));
    expect(new KeyStore(dir, crypt).current()?.id).toBe(k.id);
  });
});
