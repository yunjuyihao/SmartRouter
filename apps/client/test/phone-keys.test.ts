import { describe, expect, it } from 'vitest';
import { MAX_KEYS, PhoneKeys } from '../../mobile/web/src/keys';

const ticket = (n: string, ip = '203.0.113.10') => 'cf2.' + Buffer.from(JSON.stringify({ u: `https://${ip}`, k: n.repeat(43).slice(0, 43), n })).toString('base64url');

function memory(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return { data, get: (n: string) => data.get(n) ?? null, set: (n: string, v: string) => void data.set(n, v), remove: (n: string) => void data.delete(n) };
}

describe('phone keys', () => {
  it('follows the same rules as the desktop: three keys, one current, switch and remove', async () => {
    const slots = memory();
    const store = new PhoneKeys(slots);
    expect(await store.current()).toBeNull();
    expect(await store.ticket()).toBeNull();
    const a = await store.set(ticket('a'));
    const b = await store.set(ticket('b'), '家里');
    expect(await store.current()).toMatchObject({ id: b.id, name: '家里' });
    await store.set(ticket('c'));
    expect(MAX_KEYS).toBe(3);
    await expect(store.set(ticket('d'))).rejects.toThrow(/最多保存 3 把/);
    await expect(store.checkRoom('ffff')).rejects.toThrow(/最多保存 3 把/);
    await store.checkRoom(a.id);
    // 同一把 Key 再保存一次：更新，不占新位置，添加时间不变
    expect(await store.set(ticket('a'), '公司')).toMatchObject({ name: '公司', addedAt: a.addedAt });
    expect((await store.list()).keys.map((k) => k.name)).toEqual(['公司', '家里', 'c']);
    expect(await store.use(a.id)).toBe(false);
    expect(await store.use(b.id)).toBe(true);
    await expect(store.use('nope')).rejects.toThrow();
    // 重新打开：当前 Key 记住了；界面拿不到凭证
    const again = new PhoneKeys(slots);
    expect((await again.ticket())?.name).toBe('b');
    expect(JSON.stringify(await again.list())).not.toContain('cf2.');
    expect(await again.remove(a.id)).toBe(false);
    expect((await again.current())?.id).toBe(b.id);
    expect(await again.remove(b.id)).toBe(true);
    expect((await again.current())?.name).toBe('c');
    expect(await again.remove()).toBe(true);
    expect(await again.list()).toEqual({ keys: [], current: null });
    expect(slots.data.size).toBe(0);
  });

  it('moves the single key saved before 2.8 into the list', async () => {
    const slots = memory({ key: JSON.stringify({ ticket: ticket('a'), name: '老的', addedAt: 5 }) });
    const store = new PhoneKeys(slots);
    // 启动时会同时读好几次
    const [list, t] = await Promise.all([store.list(), store.ticket(), store.current()]);
    expect(list.keys).toMatchObject([{ id: t!.id, name: '老的', addedAt: 5 }]);
    expect(list.current).toBe(t!.id);
    expect([...slots.data.keys()]).toEqual(['keys']);
    await store.set(ticket('b'));
    expect((await store.list()).keys.map((k) => k.name)).toEqual(['老的', 'b']);
  });

  it('adding a key at once after the update keeps the old one', async () => {
    const store = new PhoneKeys(memory({ key: JSON.stringify({ ticket: ticket('a'), name: '老的', addedAt: 5 }) }));
    await Promise.all([store.set(ticket('b')), store.set(ticket('c'))]);
    expect((await store.list()).keys.map((k) => k.name).sort()).toEqual(['b', 'c', '老的']);
  });

  it('says why an outdated key cannot be used, and replaces it when a new one is saved', async () => {
    const slots = memory({ key: JSON.stringify({ ticket: 'cf1.xxx', name: '旧版', addedAt: 5 }) });
    const store = new PhoneKeys(slots);
    await expect(store.ticket()).rejects.toThrow(/旧版 Key/);
    expect((await store.list()).keys).toEqual([]);
    await store.set(ticket('b'));
    expect((await store.ticket())?.name).toBe('b');
    expect([...slots.data.keys()]).toEqual(['keys']);
  });

  it('never overwrites saved keys when reading the secure storage fails', async () => {
    const slots = memory();
    await new PhoneKeys(slots).set(ticket('a'));
    const before = slots.data.get('keys');
    const broken = new PhoneKeys({ ...slots, get: () => { throw new Error('keystore'); } });
    await expect(broken.set(ticket('b'))).rejects.toThrow('keystore');
    await expect(broken.list()).rejects.toThrow('keystore');
    expect(slots.data.get('keys')).toBe(before);
  });
});
