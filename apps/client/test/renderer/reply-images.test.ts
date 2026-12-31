import { describe, expect, it } from 'vitest';
import { renderRich } from '../../src/renderer/src/rich/MessageContent';
import { fetchReplyImage } from '../../src/shared/types';

const paths = (md: string) => [...renderRich(md).matchAll(/<img class="reply-image" data-path="([^"]*)" alt="([^"]*)">/g)].map((m) => [m[1], m[2]]);

describe('AI 回复里的图片', () => {
  it('各种写法的服务器路径都认得', () => {
    expect(paths('看图：![效果图](/home/w/out/a.png) 和 ![b](/tmp/b.jpg)')).toEqual([['/home/w/out/a.png', '效果图'], ['/tmp/b.jpg', 'b']]);
    expect(paths('![x](/home/w/A · 项目 (1)/图 1.png)')).toEqual([['/home/w/A · 项目 (1)/图 1.png', 'x']]);
    expect(paths('![x](</home/w/a b.png>)')).toEqual([['/home/w/a b.png', 'x']]);
    expect(paths('![x](/home/w/a%20b.png)')).toEqual([['/home/w/a b.png', 'x']]);
    expect(paths('![x](file:///home/w/a.png)')).toEqual([['/home/w/a.png', 'x']]);
    expect(paths('![x](out/a.png)\n\n![y](./b c.webp)\n\n![z](~/c.svg)')).toEqual([['out/a.png', 'x'], ['./b c.webp', 'y'], ['~/c.svg', 'z']]);
    expect(paths('![x](C:\\Users\\me\\_shot 1.png)')).toEqual([['C:/Users/me/_shot 1.png', 'x']]);
    expect(paths('![x](/home/w/100%.png)')).toEqual([['/home/w/100%.png', 'x']]);
  });

  it('网址图片、代码里的写法不变，路径里的特殊字符不会变成标签', () => {
    expect(renderRich('![x](https://a.com/b.png)')).toContain('<img src="https://a.com/b.png"');
    expect(paths('![x](https://a.com/b.png)\n\n`![x](/a.png)`\n\n```\n![x](/a.png)\n```')).toEqual([]);
    expect(renderRich('![a"><b>](/x/"onerror=1.png)')).not.toMatch(/<b>|"onerror/);
  });

  it('看不了时给出原因，网络问题可以重试', async () => {
    const fail = (status: number, message: string) => () => Promise.reject(Object.assign(new Error(message), { status }));
    let asked = '';
    expect(await fetchReplyImage((p) => ((asked = p), Promise.resolve({ dataUrl: 'data:image/png;base64,AA', tag: 't' })), 's1', '/a b.png', 'old')).toEqual({ dataUrl: 'data:image/png;base64,AA', tag: 't' });
    expect(asked).toBe('/v1/sessions/s1/image?path=%2Fa%20b.png&known=old');
    expect(await fetchReplyImage(() => Promise.resolve({ same: true, tag: 't' }), 's1', '/a.png')).toEqual({ same: true, tag: 't' });
    expect(await fetchReplyImage(() => Promise.resolve({ dataUrl: 'javascript:1' }), 's1', '/a.png')).toEqual({ missing: '图片打不开' });
    expect(await fetchReplyImage(fail(404, '图片已不在服务器上'), 's1', '/a.png')).toEqual({ missing: '图片已不在服务器上' });
    expect(await fetchReplyImage(fail(404, '接口不存在'), 's1', '/a.png')).toEqual({ missing: '更新服务器的网关后才能显示' });
    await expect(fetchReplyImage(fail(0, '断线'), 's1', '/a.png')).rejects.toThrow('断线');
  });
});
