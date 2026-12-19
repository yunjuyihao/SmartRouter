// SmartRouter 发布流程（Windows 本机执行）。用法：node scripts/release.mjs <步骤> [选项]
//
//   status              看当前版本、上次发布、网关是否要升版本、令牌和安装包是否就绪
//   bump [--gateway|--no-gateway] [--version 1.30.0]
//                       三端版本号 +0.1、安卓 versionCode +1；网关相关代码自上次发布后有改动时网关版本 +1；
//                       在 CHANGELOG.md 顶部加这一版的表格（说明文字要自己补上，"待写"不删就发不出去）
//   check               安装依赖、类型检查、跑测试
//   build               清掉旧安装包，打管理端、电脑客户端、安卓版三个安装包，再执行 collect
//   collect             把安装包按英文文件名收进 release/v<版本>/，算 SHA-256，生成发布说明；更早版本的目录删掉
//   publish [--dry-run] 检查无误后打标签 v<版本>、推送到 origin/main、在 GitHub 上建 Release 并上传三个安装包
//
// publish 需要 GitHub 令牌（细粒度令牌，只给本仓库 Contents 读写权限）：
// 环境变量 GITHUB_TOKEN / GH_TOKEN，或文件 %USERPROFILE%\.smartrouter\github-token。令牌不进仓库、不打印。
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const win = process.platform === 'win32';

const APP_PACKAGES = ['package.json', 'apps/manager/package.json', 'apps/client/package.json', 'apps/mobile/package.json'];
const GRADLE = 'apps/mobile/android/app/build.gradle.kts';
const GATEWAY_TS = 'apps/gateway/src/version.ts';
const GATEWAY_PACKAGE = 'apps/gateway/package.json';
/** 打进网关的代码：网关本身，以及网关里嵌着的 iPhone 网页版（复用手机端与电脑客户端的界面代码） */
const GATEWAY_PATHS = [
  'apps/gateway',
  ':(exclude)apps/gateway/test',
  ':(exclude)apps/gateway/package.json',
  ':(exclude)apps/gateway/src/version.ts',
  'apps/mobile/web',
  'apps/mobile/webapp',
  'apps/mobile/vite.config.ts',
  'apps/client/src/shared',
  'apps/client/src/renderer',
  'apps/client/resources/icon.png',
];
const OUT = 'release';

// ---------- 小工具 ----------
const path = (p) => join(root, p);
const read = (p) => readFileSync(path(p), 'utf8');
const write = (p, text) => writeFileSync(path(p), text);
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const gitOk = (...args) => spawnSync('git', args, { cwd: root, stdio: 'ignore' }).status === 0;
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit', shell: win });
const fail = (msg) => {
  console.error('\n✗ ' + msg);
  process.exit(1);
};
const step = (msg) => console.log('\n== ' + msg);

const short = (v) => v.split('.').slice(0, 2).join('.');
const nextMinor = (v) => {
  const [major, minor] = v.split('.').map(Number);
  return `${major}.${minor + 1}.0`;
};
const appVersion = () => JSON.parse(read('package.json')).version;
const gatewayVersionIn = (text) => /GATEWAY_VERSION = '([^']+)'/.exec(text)?.[1];
const gatewayVersion = () => gatewayVersionIn(read(GATEWAY_TS));
const setPackageVersion = (p, v) => write(p, read(p).replace(/("version"\s*:\s*")[^"]+(")/, `$1${v}$2`));

/** 上一次发布的标签（当前分支历史上最近的 v*） */
function lastTag() {
  const r = spawnSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', 'HEAD'], { cwd: root, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}
const fileAt = (ref, p) => {
  const r = spawnSync('git', ['show', `${ref}:${p}`], { cwd: root, encoding: 'utf8' });
  return r.status === 0 ? r.stdout : null;
};
/** 自 ref 以来网关相关代码有没有改动（含未提交、新增文件） */
function gatewayChangedSince(ref) {
  if (!gitOk('diff', '--quiet', ref, '--', ...GATEWAY_PATHS)) return true;
  return git('ls-files', '--others', '--exclude-standard', '--', ...GATEWAY_PATHS) !== '';
}

function assets(v) {
  return [
    { dir: 'apps/manager/release', ext: 'exe', name: `SmartRouter-Manager-Setup-${v}.exe`, what: '管理端（Windows）：装在自己电脑上，用来部署、管理 VPS 和签发 Key' },
    { dir: 'apps/client/release', ext: 'exe', name: `SmartRouter-Client-Setup-${v}.exe`, what: '电脑客户端（Windows）：用 Key 连上服务器聊天、写代码' },
    { dir: 'apps/mobile/release', ext: 'apk', name: `SmartRouter-Android-${v}.apk`, what: '安卓版：手机上用 Key 连服务器' },
  ];
}
/** 打包目录里这一版的安装包（文件名以"<版本>.<扩展名>"结尾的那一个） */
function built(a, v) {
  const dir = path(a.dir);
  const found = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(`${v}.${a.ext}`)) : [];
  if (found.length !== 1) fail(`${a.dir} 里${found.length ? '有多个' : '没有'} ${v} 的 .${a.ext}，先执行 build`);
  return join(a.dir, found[0]);
}
const outDir = (v) => join(OUT, `v${v}`);

/** CHANGELOG.md 里某一版的段落（不含 "## x.y" 标题行） */
function changelogSection(v) {
  const text = read('CHANGELOG.md');
  const head = new RegExp(`^## ${short(v).replace('.', '\\.')}\\s*$`, 'm').exec(text);
  if (!head) return null;
  const rest = text.slice(head.index + head[0].length);
  const end = rest.search(/^## /m);
  return (end < 0 ? rest : rest.slice(0, end)).trim();
}

const sha256 = (p) => createHash('sha256').update(readFileSync(path(p))).digest('hex');

// ---------- 步骤 ----------
function status() {
  const v = appVersion();
  const tag = lastTag();
  console.log(`三端版本      ${v}`);
  console.log(`网关版本      ${gatewayVersion()}`);
  console.log(`上次发布      ${tag ?? '（没有 v* 标签）'}`);
  if (tag) {
    const released = JSON.parse(fileAt(tag, 'package.json') ?? '{}').version;
    console.log(`版本号已升    ${released !== v ? '是' : '否（下次发布前先 bump）'}`);
    const gwChanged = gatewayChangedSince(tag);
    const gwBumped = gatewayVersionIn(fileAt(tag, GATEWAY_TS) ?? '') !== gatewayVersion();
    console.log(`网关代码改动  ${gwChanged ? '有' : '无'}${gwChanged && !gwBumped ? '（网关版本还没升！）' : ''}`);
  }
  console.log(`更新记录      ${changelogSection(v) ? (/待写/.test(changelogSection(v)) ? '有，但还有"待写"' : '已写') : '没有这一版'}`);
  console.log(`安装包        ${assets(v).every((a) => existsSync(path(join(outDir(v), a.name)))) ? '已收进 ' + outDir(v) : '还没打'}`);
  console.log(`GitHub 令牌   ${token() ? '已设置' : '未设置'}`);
  console.log(`工作区        ${git('status', '--porcelain') ? '有未提交的改动' : '干净'}`);
}

function bump(opts) {
  const from = appVersion();
  const tag = lastTag();
  if (tag && !opts.force) {
    const released = JSON.parse(fileAt(tag, 'package.json') ?? '{}').version;
    if (released && released !== from) fail(`版本已经是 ${from}（上次发布 ${released}），不重复加。确实要再加用 --force`);
  }
  const to = opts.version ?? nextMinor(from);
  if (!/^\d+\.\d+\.\d+$/.test(to)) fail('版本号格式应为 1.24.0');
  for (const p of APP_PACKAGES) setPackageVersion(p, to);

  let gradle = read(GRADLE);
  const code = Number(/versionCode = (\d+)/.exec(gradle)?.[1]) + 1;
  if (!code) fail(`${GRADLE} 里找不到 versionCode`);
  gradle = gradle.replace(/versionCode = \d+/, `versionCode = ${code}`).replace(/versionName = "[^"]*"/, `versionName = "${short(to)}"`);
  write(GRADLE, gradle);

  const gwFrom = gatewayVersion();
  let gwBump = opts.gateway;
  if (gwBump === undefined) {
    if (!tag) {
      console.log('（没有上次发布的标签，判断不了网关有没有改动；要升网关版本请加 --gateway）');
      gwBump = false;
    } else {
      const alreadyBumped = gatewayVersionIn(fileAt(tag, GATEWAY_TS) ?? '') !== gwFrom;
      gwBump = !alreadyBumped && gatewayChangedSince(tag);
    }
  }
  let gw = gwFrom;
  if (gwBump) {
    gw = nextMinor(gwFrom);
    write(GATEWAY_TS, read(GATEWAY_TS).replace(/GATEWAY_VERSION = '[^']+'/, `GATEWAY_VERSION = '${gw}'`));
    setPackageVersion(GATEWAY_PACKAGE, gw);
  }

  if (!changelogSection(to)) {
    const s = short(to);
    const block = [
      `## ${s}`,
      '',
      '| 组件 | 版本 | 安装包 |',
      '| --- | --- | --- |',
      `| SmartRouter Manager（管理端，Windows） | ${s} | \`SmartRouter-Manager-Setup-${to}.exe\`（内含网关 ${gw}） |`,
      `| SmartRouter Client（电脑客户端，Windows） | ${s} | \`SmartRouter-Client-Setup-${to}.exe\` |`,
      `| SmartRouter 安卓版 | ${s} | \`SmartRouter-Android-${to}.apk\` |`,
      `| 网关 | ${gw} | 由管理端升级 |`,
      '',
      '（待写：这一版要装哪些端、要不要升级服务器）',
      '',
      '- （待写）',
      '',
      '',
    ].join('\n');
    const text = read('CHANGELOG.md');
    const at = text.search(/^## /m);
    write('CHANGELOG.md', at < 0 ? text.trimEnd() + '\n\n' + block : text.slice(0, at) + block + text.slice(at));
  }
  console.log(`三端 ${from} → ${to}，安卓 versionCode → ${code}，网关 ${gwBump ? `${gwFrom} → ${gw}` : `不变（${gw}）`}`);
  console.log('接着在 CHANGELOG.md 里把"待写"补上。');
}

function check() {
  step('安装依赖');
  run('pnpm', ['install', '--frozen-lockfile']);
  step('类型检查');
  run('pnpm', ['typecheck']);
  step('测试');
  run('pnpm', ['test']);
}

function build() {
  step('清理旧安装包');
  for (const dir of ['apps/manager/release', 'apps/client/release', 'apps/mobile/release']) rmSync(path(dir), { recursive: true, force: true });
  step('打管理端');
  run('pnpm', ['dist:manager']);
  step('打电脑客户端');
  run('pnpm', ['dist:client']);
  step('打安卓版');
  run('pnpm', ['dist:mobile']);
  collect();
}

function collect() {
  const v = appVersion();
  step(`收集安装包到 ${outDir(v)}`);
  const list = assets(v).map((a) => ({ ...a, from: built(a, v) }));
  mkdirSync(path(OUT), { recursive: true });
  for (const name of readdirSync(path(OUT))) if (name !== `v${v}`) rmSync(path(join(OUT, name)), { recursive: true, force: true });
  rmSync(path(outDir(v)), { recursive: true, force: true });
  mkdirSync(path(outDir(v)), { recursive: true });
  const sums = [];
  for (const a of list) {
    const target = join(outDir(v), a.name);
    copyFileSync(path(a.from), path(target));
    sums.push({ ...a, hash: sha256(target), size: statSync(path(target)).size });
  }
  write(join(outDir(v), 'SHA256SUMS.txt'), sums.map((s) => `${s.hash}  ${s.name}`).join('\n') + '\n');
  write(join(outDir(v), '发布说明.md'), releaseNotes(v, sums));
  for (const s of sums) console.log(`${s.name}  ${(s.size / 1048576).toFixed(1)} MB  ${s.hash}`);
}

function releaseNotes(v, sums) {
  const section = changelogSection(v) ?? '';
  return [
    section,
    '',
    '## 下载',
    '',
    '| 文件 | 用途 |',
    '| --- | --- |',
    ...sums.map((s) => `| \`${s.name}\` | ${s.what} |`),
    '',
    'Windows 安装包没有代码签名证书，SmartScreen 提示"Windows 已保护你的电脑 / 未知发布者"时，点"更多信息 → 仍要运行"。',
    '',
    '## SHA-256',
    '',
    '```',
    ...sums.map((s) => `${s.hash}  ${s.name}`),
    '```',
    '',
  ].join('\n');
}

function token() {
  const env = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (env) return env.trim();
  const file = join(homedir(), '.smartrouter', 'github-token');
  return existsSync(file) ? readFileSync(file, 'utf8').trim() || null : null;
}

/** origin 指向的 GitHub 仓库 owner/name */
function repoSlug() {
  const url = git('remote', 'get-url', 'origin');
  const m = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
  if (!m) fail(`origin 不是 GitHub 仓库：${url}`);
  return m[1];
}

/** 发布前把关：工作区干净、版本一致、更新记录写好、安装包与校验值对得上、新增内容里没有密钥 */
function preflight(v) {
  if (git('status', '--porcelain')) fail('工作区有未提交的改动，先提交');
  const upstream = spawnSync('git', ['rev-parse', '--abbrev-ref', '@{u}'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  if (upstream !== 'origin/main') fail(`当前分支跟踪的是 ${upstream || '（无）'}，应为 origin/main`);
  for (const p of APP_PACKAGES) if (JSON.parse(read(p)).version !== v) fail(`${p} 的版本不是 ${v}`);
  if (!new RegExp(`versionName = "${short(v).replace('.', '\\.')}"`).test(read(GRADLE))) fail(`${GRADLE} 的 versionName 不是 ${short(v)}`);
  if (JSON.parse(read(GATEWAY_PACKAGE)).version !== gatewayVersion()) fail('网关 package.json 与 version.ts 的版本不一致');
  const section = changelogSection(v);
  if (!section) fail(`CHANGELOG.md 里没有 ## ${short(v)}`);
  if (/待写/.test(section)) fail('CHANGELOG.md 这一版还有"待写"');

  const tag = lastTag();
  if (tag && tag !== `v${v}`) {
    if (JSON.parse(fileAt(tag, 'package.json') ?? '{}').version === v) fail(`版本号还是上次发布的 ${v}，先 bump`);
    const gwChanged = gatewayChangedSince(tag);
    if (gwChanged && gatewayVersionIn(fileAt(tag, GATEWAY_TS) ?? '') === gatewayVersion()) fail('网关代码有改动但网关版本没升（bump --gateway）');
    scanSecrets(tag);
  }

  const sums = readFileSync(path(join(outDir(v), 'SHA256SUMS.txt')), 'utf8');
  for (const a of assets(v)) {
    const file = join(outDir(v), a.name);
    if (!existsSync(path(file))) fail(`找不到 ${file}，先 build`);
    if (!sums.includes(`${sha256(file)}  ${a.name}`)) fail(`${a.name} 与 SHA256SUMS.txt 对不上，重新 collect`);
    if (statSync(path(file)).mtimeMs < statSync(path(GRADLE)).mtimeMs) fail(`${a.name} 比版本号改动还旧，重新 build`);
  }
}

function scanSecrets(base) {
  const diff = git('diff', '--unified=0', `${base}..HEAD`, '--', '.', ':(exclude)apps/gateway/test/fixtures', ':(exclude)pnpm-lock.yaml');
  const rules = [
    ['Claude 令牌', /sk-ant-[A-Za-z0-9_-]{16,}/],
    ['GitHub 令牌', /\bgh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}/],
    ['私钥', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ['SmartRouter Key', /\bcf[12]\.[A-Za-z0-9_-]{40,}/],
    ['163 邮箱', /@163\.com/i],
    ['签名口令文件', /storePassword=(?!\$)/],
  ];
  let file = '';
  const hits = [];
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) file = line.slice(6);
    else if (line.startsWith('+')) for (const [what, re] of rules) if (re.test(line)) hits.push(`${file}：疑似${what}`);
  }
  const added = git('diff', '--name-only', '--diff-filter=A', `${base}..HEAD`).split('\n');
  for (const f of added) if (/(^|\/)(keystore\.properties|\.env[^/]*|[^/]+\.(jks|keystore))$/.test(f)) hits.push(`${f}：不该进仓库的文件`);
  if (hits.length) fail('新增内容里可能有密钥或私人信息，先处理：\n  ' + [...new Set(hits)].join('\n  '));
}

async function api(method, url, body, headers = {}) {
  const res = await fetch(url.startsWith('http') ? url : `https://api.github.com${url}`, {
    method,
    headers: {
      authorization: `Bearer ${token()}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'smartrouter-release',
      ...(body && !(body instanceof Uint8Array) ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body instanceof Uint8Array ? body : body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) fail(`GitHub ${method} ${url.replace(/\?.*/, '')} → ${res.status} ${data?.message ?? ''}`);
  return data;
}

async function publish() {
  const v = appVersion();
  const tag = `v${v}`;
  if (!token() && !opts.dryRun) fail('没有 GitHub 令牌（%USERPROFILE%\\.smartrouter\\github-token）');
  step('发布前检查');
  preflight(v);
  const slug = repoSlug();
  console.log('通过');
  if (opts.dryRun) {
    console.log(`\n（试运行）将打标签 v${v} 于 ${git('rev-parse', '--short', 'HEAD')}，推送到 ${slug} 的 main，发布 Release 并上传：`);
    for (const a of assets(v)) console.log('  ' + a.name);
    return;
  }

  step(`标签 ${tag}`);
  const head = git('rev-parse', 'HEAD');
  if (gitOk('rev-parse', '-q', '--verify', `refs/tags/${tag}`)) {
    if (git('rev-parse', `${tag}^{commit}`) !== head) fail(`本地已有标签 ${tag}，但不在当前提交上`);
  } else git('tag', '-a', tag, '-m', `SmartRouter ${v}`);

  step('推送到 origin/main');
  // 令牌只经环境变量交给这一次 git，不写进配置，也不出现在命令行里
  const auth = Buffer.from(`x-access-token:${token()}`).toString('base64');
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}`,
    GIT_CONFIG_KEY_1: 'credential.helper',
    GIT_CONFIG_VALUE_1: '',
  };
  const push = spawnSync('git', ['push', 'origin', 'HEAD:refs/heads/main', `refs/tags/${tag}`], { cwd: root, env, stdio: 'inherit' });
  if (push.status !== 0) fail('推送失败（不会强推；远端 main 有别的提交时先合并）');

  step('GitHub Release');
  const releases = await api('GET', `/repos/${slug}/releases?per_page=30`);
  let release = releases.find((r) => r.tag_name === tag);
  const notes = read(join(outDir(v), '发布说明.md'));
  const fields = { tag_name: tag, name: `SmartRouter ${short(v)}`, body: notes };
  if (release && !release.draft) console.log('已经发布过，只补缺少的文件');
  else if (release) release = await api('PATCH', `/repos/${slug}/releases/${release.id}`, fields);
  else release = await api('POST', `/repos/${slug}/releases`, { ...fields, draft: true });

  for (const a of assets(v)) {
    const file = path(join(outDir(v), a.name));
    const size = statSync(file).size;
    const existing = release.assets.find((x) => x.name === a.name);
    if (existing && existing.size === size && existing.state === 'uploaded') {
      console.log(`${a.name} 已在`);
      continue;
    }
    if (existing) await api('DELETE', `/repos/${slug}/releases/assets/${existing.id}`);
    process.stdout.write(`上传 ${a.name}（${(size / 1048576).toFixed(1)} MB）… `);
    const url = release.upload_url.replace(/\{.*\}$/, '') + `?name=${encodeURIComponent(a.name)}`;
    await api('POST', url, new Uint8Array(readFileSync(file)), { 'content-type': 'application/octet-stream' });
    console.log('完成');
  }
  if (release.draft) release = await api('PATCH', `/repos/${slug}/releases/${release.id}`, { draft: false, make_latest: 'true' });
  console.log(`\n✓ 已发布：${release.html_url}`);
}

// ---------- 入口 ----------
const [cmd, ...rest] = process.argv.slice(2);
// 访问 GitHub 时信任系统证书库（有的网络环境会换上本机信任、但 Node 自带证书里没有的证书）
if (cmd === 'publish' && !process.execArgv.includes('--use-system-ca')) {
  const r = spawnSync(process.execPath, ['--use-system-ca', ...process.argv.slice(1)], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
const opts = {};
for (let i = 0; i < rest.length; i++) {
  if (rest[i] === '--gateway') opts.gateway = true;
  else if (rest[i] === '--no-gateway') opts.gateway = false;
  else if (rest[i] === '--force') opts.force = true;
  else if (rest[i] === '--dry-run') opts.dryRun = true;
  else if (rest[i] === '--version') opts.version = rest[++i];
  else fail(`不认识的选项 ${rest[i]}`);
}
const steps = { status, bump: () => bump(opts), check, build, collect, publish };
if (!steps[cmd]) {
  console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
  process.exit(cmd ? 1 : 0);
}
await steps[cmd]();
