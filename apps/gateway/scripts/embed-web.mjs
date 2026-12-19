// 把 iPhone 网页版（apps/mobile 以 webapp 模式打包的产物 dist-webapp）嵌入网关：网关打包后是单个文件，
// 网页文件预先 gzip 压缩后以 Base64 存进 src/webassets.generated.ts（该文件不进仓库）。
//   node scripts/embed-web.mjs              用 dist-webapp 生成（没有打包产物时报错）
//   node scripts/embed-web.mjs --if-missing 生成文件不存在时写一个空的（测试、类型检查用）
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const out = fileURLToPath(new URL('../src/webassets.generated.ts', import.meta.url));
const dist = fileURLToPath(new URL('../../mobile/dist-webapp', import.meta.url));
const header = '// 自动生成，请勿手改（scripts/embed-web.mjs）：iPhone 网页版的文件，gzip 后 Base64\n';

if (process.argv.includes('--if-missing')) {
  if (!existsSync(out)) writeFileSync(out, header + 'export const WEB_ASSETS: Record<string, { type: string; gz: string }> = {};\n');
  process.exit(0);
}
if (!existsSync(join(dist, 'index.html'))) {
  console.error('找不到网页版打包产物 apps/mobile/dist-webapp，请先运行 pnpm --filter @claudefans/mobile build:webapp');
  process.exit(1);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};
const files = {};
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full);
    else {
      const ext = extname(name).toLowerCase();
      // KaTeX 同时带了 woff2/woff/ttf 三种字体：Safari 用 woff2，其余不嵌入
      if (!TYPES[ext]) continue;
      files['/' + relative(dist, full).split('\\').join('/')] = { type: TYPES[ext], gz: gzipSync(readFileSync(full), { level: 9 }).toString('base64') };
    }
  }
};
walk(dist);
writeFileSync(out, header + `export const WEB_ASSETS: Record<string, { type: string; gz: string }> = ${JSON.stringify(files)};\n`);
const total = Object.values(files).reduce((n, f) => n + f.gz.length, 0);
console.log(`已嵌入网页版 ${Object.keys(files).length} 个文件（${(total / 1024 / 1024).toFixed(2)} MB Base64）`);
