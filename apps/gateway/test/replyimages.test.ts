import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { HistoryImages } from '../src/historyimages.js';
import { CloudRoot, ReplyImages, REPLY_IMAGE_MAX_BYTES, imageType, serverPath, type ReplyImageRequest } from '../src/replyimages.js';

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('pixels')]);
const HOME = '/home/w';
const MINE = '/home/w/work/k1/站点 a';
const OTHERS = '/home/w/work/k2/b';
let root: string;
let cloud: string;
let images: ReplyImages;
const put = (base: string, path: string, data: Buffer | string = PNG) => {
  mkdirSync(dirname(join(base, path)), { recursive: true });
  writeFileSync(join(base, path), data);
};
const ask = (path: string, more: Partial<ReplyImageRequest> = {}) =>
  images.read({ sessionId: 's1', path, project: MINE, owned: [MINE], all: [MINE, OTHERS], agy: false, ownsUpload: (p) => p.endsWith('/mine.png'), ...more });
const refused = async (path: string, more?: Partial<ReplyImageRequest>) => {
  const error = await ask(path, more).then(
    () => undefined,
    (e: { status: number; code: string }) => e,
  );
  return error && `${error.status} ${error.code}`;
};
const url = (type: string, data: Buffer | string) => `data:${type};base64,${Buffer.from(data).toString('base64')}`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cfgw-reply-'));
  cloud = mkdtempSync(join(tmpdir(), 'cfgw-cloud-'));
  images = new ReplyImages({ stateDir: '/home/w/state', workRoot: '/home/w/work', copies: new HistoryImages(join(root, 'copies')), home: HOME, root, cloudRoot: () => cloud });
});

describe('images in AI replies', () => {
  it('finds the file however the AI writes the path', async () => {
    put(root, `${MINE}/out/图 1.png`);
    put(root, `${HOME}/chart.png`);
    for (const p of [`${MINE}/out/图 1.png`, 'out/图 1.png', './out/图 1.png', `file://${MINE}/out/图 1.png`, '~/chart.png']) {
      expect(await ask(p)).toMatchObject({ dataUrl: url('image/png', PNG) });
    }
    expect(serverPath('../x.png', '/a/b', HOME)).toBe('/a/x.png');
    // 在用户电脑上的图片：说清楚原因
    expect(await refused('C:\\Users\\me\\shot.png')).toBe('404 LOCAL_FILE');
    expect(await refused('file:///C:/Users/me/shot.png')).toBe('404 LOCAL_FILE');
  });

  it('does not hand out files of other keys, or files that are not images', async () => {
    put(root, `${OTHERS}/secret.png`);
    put(root, '/home/w/work/k3/gone/x.png');
    put(root, '/home/w/state/history-images/x.png');
    put(root, `${HOME}/.cloudcli/assets/theirs.png`);
    put(root, `${HOME}/.cloudcli/assets/mine.png`);
    put(root, `${HOME}/.claude/projects/-home-w-work-k2-b/x.png`);
    put(root, `${HOME}/fake.png`, 'root:x:0:0');
    put(cloud, '/tmp/claude-1001/-home-w-work-k2-b/s/x.png');
    put(cloud, '/tmp/claude-1001/-home-w-work-k1----a/s/x.png');
    for (const p of [`${OTHERS}/secret.png`, '../../k2/b/secret.png', '/home/w/work/k3/gone/x.png', '/home/w/state/history-images/x.png', '~/.cloudcli/assets/theirs.png', '~/.claude/projects/-home-w-work-k2-b/x.png', '~/fake.png', '/tmp/claude-1001/-home-w-work-k2-b/s/x.png', '~/nothing.png', '~', '']) {
      expect([p, await refused(p)]).toEqual([p, '404 NOT_FOUND']);
    }
    expect(await ask('~/.cloudcli/assets/mine.png')).toHaveProperty('dataUrl');
    expect(await ask('/tmp/claude-1001/-home-w-work-k1----a/s/x.png')).toHaveProperty('dataUrl');
  });

  it.skipIf(process.platform === 'win32')('looks through links before deciding', async () => {
    put(root, `${OTHERS}/secret.png`);
    put(root, `${MINE}/a.png`);
    symlinkSync(join(root, OTHERS, 'secret.png'), join(root, MINE, 'link.png'));
    expect(await refused('link.png')).toBe('404 NOT_FOUND');
  });

  it('reads /tmp where that AI runs, and keeps a copy because it is emptied on restart', async () => {
    put(cloud, '/tmp/shot.png');
    put(root, '/tmp/agy.png');
    const first = await ask('/tmp/shot.png');
    expect(first).toMatchObject({ dataUrl: url('image/png', PNG) });
    expect(await refused('/tmp/agy.png')).toBe('404 NOT_FOUND');
    expect(await ask('/tmp/agy.png', { agy: true })).toHaveProperty('dataUrl');
    rmSync(join(cloud, 'tmp'), { recursive: true });
    const kept = await ask('/tmp/shot.png');
    expect(kept).toMatchObject({ dataUrl: url('image/png', PNG) });
    expect(await ask('/tmp/shot.png', { known: kept.tag })).toEqual({ same: true, tag: kept.tag });
    // 别的对话没看过，拿不到这份
    expect(await refused('/tmp/shot.png', { sessionId: 's2' })).toBe('404 NOT_FOUND');
  });

  it('sends an unchanged image only once, and refuses huge ones', async () => {
    put(root, `${MINE}/a.png`);
    const { tag } = await ask('a.png');
    expect(await ask('a.png', { known: tag })).toEqual({ same: true, tag });
    utimesSync(join(root, MINE, 'a.png'), new Date(1e12), new Date(1e12));
    expect(await ask('a.png', { known: tag })).toHaveProperty('dataUrl');
    put(root, `${MINE}/big.png`, Buffer.alloc(REPLY_IMAGE_MAX_BYTES + 1, PNG));
    expect(await refused('big.png')).toBe('413 TOO_LARGE');
  });

  it('tells formats by content', () => {
    expect(imageType(Buffer.from('ffd8ffe000', 'hex'))).toBe('image/jpeg');
    expect(imageType(Buffer.from('GIF89a..'))).toBe('image/gif');
    expect(imageType(Buffer.from('RIFF1234WEBPVP8 '))).toBe('image/webp');
    expect(imageType(Buffer.from('<?xml version="1.0"?>\n<!-- x -->\n<svg xmlns="a">'))).toBe('image/svg+xml');
    expect(imageType(Buffer.from('<html><svg></svg></html>'))).toBeUndefined();
    expect(imageType(Buffer.alloc(0))).toBeUndefined();
  });

  it('finds the main process of the CloudCLI service', () => {
    const proc = join(root, 'proc');
    const add = (pid: string, unit: string, ppid: string) => {
      put(proc, `/${pid}/cgroup`, `0::/system.slice/${unit}\n`);
      put(proc, `/${pid}/stat`, `${pid} (no de) x) S ${ppid} 1 1`);
    };
    add('10', 'claudefans-gateway.service', '1');
    add('20', 'safe-code-cloudcli.service', '30');
    add('30', 'safe-code-cloudcli.service', '1');
    const finder = new CloudRoot(proc);
    expect(finder.find()).toBe(`${proc}/30/root`);
    rmSync(join(proc, '30'), { recursive: true });
    expect(finder.find()).toBeUndefined();
    add('40', 'claudefans-cloudcli.service', '1');
    expect(finder.find()).toBe(`${proc}/40/root`);
  });
});
