import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();
const fresh = async () => {
  vi.resetModules();
  return import('../../src/renderer/src/drafts');
};
const file = { path: '/assets/a.png', name: 'a.png', size: 1, mimeType: 'image/png', kind: 'image' as const };

beforeEach(() => {
  store.clear();
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
});
afterEach(() => vi.unstubAllGlobals());

describe('每个对话各自保留没发出去的内容', () => {
  it('切走再回来，文字和附件都还在，对话之间不串', async () => {
    const d = await fresh();
    d.updateDraft('s1', () => ({ text: '写到一半', files: [file] }));
    d.updateDraft('s2', () => ({ text: '另一段' }));
    expect(d.getDraft('s1')).toEqual({ text: '写到一半', files: [file], uploading: 0 });
    expect(d.getDraft('s2').text).toBe('另一段');
    expect(d.getDraft('s3')).toEqual({ text: '', files: [], uploading: 0 });
  });

  it('发送后清空，再打开不会又冒出来', async () => {
    const d = await fresh();
    d.updateDraft('s1', () => ({ text: '你好' }));
    d.saveDrafts();
    d.updateDraft('s1', () => ({ text: '', files: [] }));
    d.saveDrafts();
    expect((await fresh()).getDraft('s1').text).toBe('');
  });

  it('关掉软件再打开，文字还在；没传完的附件不会一直显示上传中', async () => {
    const d = await fresh();
    d.updateDraft('s1', () => ({ text: '明天接着写', files: [file], uploading: 1 }));
    d.saveDrafts();
    expect((await fresh()).getDraft('s1')).toEqual({ text: '明天接着写', files: [], uploading: 0 });
  });

  it('只记最近的 50 个；本机存储坏了也能用', async () => {
    const d = await fresh();
    for (let i = 0; i < 60; i++) d.updateDraft('s' + i, () => ({ text: 't' + i }));
    d.saveDrafts();
    const again = await fresh();
    expect([again.getDraft('s9').text, again.getDraft('s10').text, again.getDraft('s59').text]).toEqual(['', 't10', 't59']);
    store.set('claudefans.drafts.v1', '{坏的');
    expect((await fresh()).getDraft('s59').text).toBe('');
  });
});
