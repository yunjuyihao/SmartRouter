import { mkdtempSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HistoryImages, parseImageDataUrl } from '../src/historyimages.js';

const b64 = (s: string) => Buffer.from(s).toString('base64');

describe('history images', () => {
  it('stores each picture once under its content hash and reads it back', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'cfgw-hi-')), 'history-images');
    const store = new HistoryImages(dir);
    const a = store.stash('image/png', b64('a'));
    expect(a).toMatch(/^cf-history\/[0-9a-f]{64}\.png$/);
    expect(store.stash('image/png', b64('a'))).toBe(a);
    expect(readdirSync(dir)).toHaveLength(1);
    expect(store.read(a!)).toEqual({ type: 'image/png', data: Buffer.from('a') });
    expect(store.stash('image/svg+xml', b64('<svg/>'))).toBeUndefined();
    expect(store.read('cf-history/../x.png')).toBeUndefined();
  });

  it('drops pictures nobody looked at for a week, and the oldest ones past the size cap', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfgw-hi-'));
    const store = new HistoryImages(dir, 7 * 86_400_000, 10);
    const now = Date.now();
    const old = store.stash('image/png', b64('old'))!;
    const mid = store.stash('image/png', b64('middle'))!;
    const fresh = store.stash('image/png', b64('fresh!'))!;
    const at = (p: string, ms: number) => utimesSync(join(dir, p.slice('cf-history/'.length)), new Date(ms), new Date(ms));
    at(old, now - 8 * 86_400_000);
    at(mid, now - 60_000);
    at(fresh, now);
    // old 过期；fresh(6) + middle(6) 超过 10 字节，删掉较旧的 middle
    expect(store.sweep(now)).toBe(2);
    expect(store.read(fresh)).toBeDefined();
    expect(store.read(mid)).toBeUndefined();
  });

  it('parses image data URLs only', () => {
    expect(parseImageDataUrl('data:image/JPEG;base64,QUJD')).toEqual({ type: 'image/jpeg', base64: 'QUJD' });
    expect(parseImageDataUrl('data:text/plain;base64,QUJD')).toBeUndefined();
  });
});
