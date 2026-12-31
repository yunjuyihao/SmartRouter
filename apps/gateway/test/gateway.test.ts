/**
 * 端到端：假 CloudCLI（HTTP + /ws）+ 真网关（自签证书）+ ws 客户端。
 * 验证 Key 鉴权、按 Key 隔离项目/会话、聊天转发过滤、排队与断线后补发。
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer, type Server } from 'node:http';
import { get as httpsGet } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { connect, createServer as createTcpServer } from 'node:net';
import { Gateway } from '../src/server.js';
import { digestOf } from '../src/state.js';
import { encodeProjectDir } from '../src/usage.js';
import { imageDigest } from '../src/historyimages.js';
import { agyCli, fakeAgy } from './fakeagy.js';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

type Frame = Record<string, unknown>;
const sessions = new Map<string, string>(); // sessionId -> projectPath
const projects: Array<{ projectId: string; path: string; displayName: string }> = [];
let running = new Set<string>();
const upstreamSockets = new Set<WebSocket>();
/** 收到停止也不停的会话（模拟 CloudCLI 停不下来） */
const stubborn = new Set<string>();
const aborts: string[] = [];
/** 这一轮已结束、只剩后台任务的会话 */
const backgroundOnly = new Set<string>();
/** 收到的"停止后台任务"指令（会话:任务） */
const stoppedTasks: string[] = [];
/** 后台任务停不下来的会话 */
const stubbornTasks = new Set<string>();
/** 在别处（例如 CloudCLI 网页）已经有一轮在运行的会话：CloudCLI 拒绝新消息 */
const busyElsewhere = new Set<string>();
/** 经 CloudCLI 删除的项目（ID:force） */
const deletedProjects: string[] = [];
/** 向 CloudCLI 要过对话记录的会话 */
const historyAsked: string[] = [];
/** 假 CloudCLI 看到的根目录（它的 /tmp 在这里） */
const cloudRootDir = mkdtempSync(join(tmpdir(), 'cfgw-root-'));
const claudeProjectsDir = mkdtempSync(join(tmpdir(), 'cfgw-projects-'));
/** 每个会话当前这一轮的事件（订阅时补发） */
const runEvents = new Map<string, Frame[]>();
/** 新建会话时收到的类型（会话 ID → provider） */
const createdProviders = new Map<string, string>();
/** 已上传过的那张图（对话记录里出现同样内容时网关给原路径） */
const UPLOADED_PNG = Buffer.from('uploaded-png');
const scheduled: Array<{ id: string; sessionId: string; content: string; scheduledFor: string; status: string; options?: unknown }> = [];

function fakeCloudCli(): Promise<Server> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const isJson = String(req.headers['content-type'] ?? '').includes('json');
    const body = chunks.length && isJson ? JSON.parse(raw.toString()) : {};
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    const url = new URL(req.url!, 'http://x');
    if (url.pathname === '/api/auth/login') return send(200, { success: true, token: 'jwt-token' });
    if (req.headers.authorization !== 'Bearer jwt-token') return send(401, { error: 'no' });
    if (url.pathname === '/api/assets/images' || url.pathname === '/api/assets/files') {
      const field = url.pathname.endsWith('images') ? 'images' : 'attachments';
      const name = /filename="([^"]+)"/.exec(raw.toString('latin1'))?.[1] ?? 'f';
      return send(200, { [field]: [{ name, path: '/assets/' + Date.now() + '-' + name, size: raw.length, mimeType: 'image/png' }] });
    }
    if (url.pathname === '/api/projects') return send(200, projects.map((p) => ({ ...p, sessions: [] })));
    const projectSessions = url.pathname.match(/^\/api\/projects\/([\w-]+)\/sessions$/);
    if (projectSessions && req.method === 'GET') {
      const path = projects.find((p) => p.projectId === projectSessions[1])?.path;
      const list = [...sessions].filter(([, p]) => p === path).map(([id]) => ({ id, provider: createdProviders.get(id) ?? 'claude', summary: id, messageCount: 1, lastActivity: '2026-01-01T00:00:00.000Z' }));
      return send(200, { sessions: list, total: list.length, hasMore: false });
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/projects/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/projects/'.length));
      deletedProjects.push(`${id}${url.searchParams.get('force') === 'true' ? ':force' : ''}`);
      projects.splice(projects.findIndex((p) => p.projectId === id) >>> 0, 1);
      return send(200, { success: true });
    }
    if (url.pathname === '/api/providers/search/sessions') {
      // 模拟 CloudCLI 的 SSE 搜索：每个项目各命中一个会话（包括不属于该 Key 的项目）
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const p of projects) {
        const sessionId = [...sessions].find(([, path]) => path === p.path)?.[0];
        if (!sessionId) continue;
        const projectResult = { projectId: p.projectId, projectName: p.path, sessions: [{ sessionId, matches: [{ snippet: '…' + url.searchParams.get('q') + '…' }] }] };
        res.write(`event: result\ndata: ${JSON.stringify({ projectResult })}\n\n`);
      }
      res.write('event: done\ndata: {}\n\n');
      return res.end();
    }
    if (url.pathname === '/api/projects/create-project') {
      const p = { projectId: 'p' + (projects.length + 1), path: body.path, displayName: body.customName };
      projects.push(p);
      return send(200, { success: true, project: p });
    }
    if (url.pathname === '/api/providers/sessions' && req.method === 'POST') {
      const id = 'sess-' + (sessions.size + 1).toString().padStart(4, '0');
      sessions.set(id, body.projectPath);
      createdProviders.set(id, body.provider);
      return send(201, { success: true, data: { sessionId: id, provider: body.provider, projectPath: body.projectPath } });
    }
    const models = url.pathname.match(/^\/api\/providers\/(claude|codex)\/models$/);
    if (models) return send(200, { success: true, data: { provider: models[1], models: { OPTIONS: [{ value: models[1] === 'codex' ? 'gpt-5.6-sol' : 'opus', label: models[1] }] } } });
    if (url.pathname === '/api/providers/codex/auth/status') {
      return send(200, { success: true, data: { installed: true, provider: 'codex', authenticated: true, email: 'someone@example.com', method: 'credentials_file' } });
    }
    if (url.pathname === '/api/providers/sessions/running')
      return send(200, { success: true, data: { sessions: [...[...running].map((sessionId) => ({ sessionId })), ...[...backgroundOnly].map((sessionId) => ({ sessionId, background: true, canInterrupt: false, tasks: [{ taskId: 'bg-1', taskType: 'local_bash', description: 'npm test', startedAt: 1 }] }))] } });
    const pid = url.pathname.match(/^\/api\/providers\/sessions\/([\w-]+)\/provider-id$/);
    if (pid) return send(200, { success: true, data: { sessionId: 'prov-' + pid[1] } });
    if (url.pathname === '/api/scheduled-messages' && req.method === 'GET') {
      const sid = url.searchParams.get('sessionId');
      return send(200, { success: true, data: scheduled.filter((x) => x.status === 'pending' && (!sid || x.sessionId === sid)) });
    }
    if (url.pathname === '/api/scheduled-messages' && req.method === 'POST') {
      const item = { id: 'sm' + (scheduled.length + 1), sessionId: body.sessionId, content: body.content, options: body.options, scheduledFor: body.scheduledFor, status: 'pending' };
      scheduled.push(item);
      return send(201, { success: true, data: item });
    }
    const sm = url.pathname.match(/^\/api\/scheduled-messages\/([\w-]+)$/);
    if (sm && req.method === 'DELETE') {
      const item = scheduled.find((x) => x.id === sm[1]);
      if (item) item.status = 'cancelled';
      return send(200, { success: true, data: { cancelled: true } });
    }
    const m = url.pathname.match(/^\/api\/providers\/sessions\/([\w-]+)(\/messages)?$/);
    if (m) {
      const path = sessions.get(m[1]!);
      if (!path) return send(404, { error: 'nope' });
      if (m[2]) historyAsked.push(m[1]!);
      if (m[2] && url.searchParams.get('limit') === '7') {
        // 大段工具输出：网关只转发界面会显示的前 4000 字左右
        const big = 'x'.repeat(50_000);
        return send(200, { success: true, data: { messages: [{ kind: 'text', role: 'assistant', content: big }, { kind: 'tool_use', toolName: 'Bash', toolInput: { command: big }, toolResult: { content: big } }, { kind: 'tool_use', toolName: 'ExitPlanMode', toolInput: { plan: big } }], total: 3 } });
      }
      if (m[2] && url.searchParams.get('limit') === '9') {
        // Claude 记录里的图片是整张 Base64
        const images = [
          { data: 'data:image/png;base64,' + UPLOADED_PNG.toString('base64') },
          { data: 'data:image/jpeg;base64,' + Buffer.from('other-jpg').toString('base64') },
          { data: 'data:image/svg+xml;base64,PHN2Zy8+' },
        ];
        return send(200, { success: true, data: { messages: [{ kind: 'text', role: 'user', content: 'look', images }], total: 1 } });
      }
      if (m[2]) return send(200, { success: true, data: { messages: [{ kind: 'text', content: 'hello' }], total: 1 } });
      return send(200, { success: true, data: { sessionId: m[1], project: { path } } });
    }
    send(404, { error: 'unknown ' + url.pathname });
  });
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    upstreamSockets.add(ws);
    ws.on('close', () => upstreamSockets.delete(ws));
    ws.on('message', (raw) => {
      const f = JSON.parse(String(raw)) as Frame;
      const sid = f.sessionId as string;
      if (f.type === 'chat.send' && busyElsewhere.has(sid)) {
        return ws.send(JSON.stringify({ kind: 'protocol_error', code: 'RUN_IN_PROGRESS', error: 'busy', sessionId: sid }));
      }
      if (f.type === 'chat.send') {
        running.add(sid);
        // 和真实 CloudCLI 一样：新一轮的事件只推给发起它的连接，并记下来供订阅时补发
        runEvents.set(sid, [{ kind: 'stream_delta', sessionId: sid, content: 'hi', seq: 1 }]);
        ws.send(JSON.stringify({ kind: 'stream_delta', sessionId: sid, content: 'hi', seq: 1, cwdSeen: (f.options as Frame)?.cwd ?? null, contentSeen: f.content, imagesSeen: (((f.options as Frame)?.images as Frame[]) ?? []).map((d) => d.path), filesSeen: (((f.options as Frame)?.files as Frame[]) ?? []).map((d) => d.name) }));
        // 广播给所有连接（真实 CloudCLI 的 session_upserted 就是广播）
        for (const s of upstreamSockets) s.send(JSON.stringify({ kind: 'session_upserted', sessionId: sid }));
        if (String(f.content).startsWith('/compact')) {
          ws.send(JSON.stringify({ kind: 'text', role: 'assistant', sessionId: sid, content: 'Compacted manual', compact: { phase: 'done', trigger: 'manual' } }));
        }
        if (f.content === 'stubborn') stubborn.add(sid);
        if (f.content !== 'hold' && f.content !== 'stubborn') {
          running.delete(sid);
          ws.send(JSON.stringify({ kind: 'complete', sessionId: sid, seq: 2 }));
        }
      }
      if (f.type === 'chat.subscribe') {
        for (const t of f.sessions as Frame[]) {
          const id = t.sessionId as string;
          ws.send(JSON.stringify({ kind: 'chat_subscribed', sessionId: id, isProcessing: running.has(id) }));
          if (running.has(id)) for (const e of runEvents.get(id) ?? []) if ((e.seq as number) > Number(t.lastSeq ?? 0)) ws.send(JSON.stringify(e));
        }
      }
      if (f.type === 'chat.stop-task') {
        stoppedTasks.push(`${sid}:${String(f.taskId)}`);
        if (!stubbornTasks.has(sid)) backgroundOnly.delete(sid);
      }
      if (f.type === 'chat.abort') {
        aborts.push(sid);
        if (stubborn.has(sid)) return; // 停不下来
        running.delete(sid);
        ws.send(JSON.stringify({ kind: 'complete', sessionId: sid, aborted: true }));
      }
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

let cloud: Server;
let gateway: Gateway;
let base: string;
const secretA = 'A'.repeat(43);
const secretB = 'B'.repeat(43);

async function api(secret: string, method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

function client(secret: string, mobile = false): Promise<{ ws: WebSocket; frames: Frame[]; next(pred: (f: Frame) => boolean, ms?: number): Promise<Frame> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace('https', 'wss') + '/v1/ws' + (mobile ? '?client=mobile' : ''), { headers: { authorization: 'Bearer ' + secret } });
    const frames: Frame[] = [];
    const waiters: Array<{ pred: (f: Frame) => boolean; resolve: (f: Frame) => void }> = [];
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const f = JSON.parse(String(raw)) as Frame;
      frames.push(f);
      for (const w of [...waiters]) if (w.pred(f)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(f);
      }
    });
    const next = (pred: (f: Frame) => boolean, ms = 3000) =>
      new Promise<Frame>((res, rej) => {
        const found = frames.find(pred);
        if (found) return res(found);
        const t = setTimeout(() => rej(new Error('timeout waiting frame; got ' + JSON.stringify(frames))), ms);
        waiters.push({ pred, resolve: (f) => (clearTimeout(t), res(f)) });
      });
    ws.once('unexpected-response', (_q, r) => reject(new Error('status ' + r.statusCode)));
    ws.once('open', () => resolve({ ws, frames, next }));
  });
}

let settingsPath: string;
let codexHome: string;

/**
 * 假的 Codex app-server：hooks/list 按 hooks.json 列出钩子（都未受信任），config/batchWrite 把收到的修改写进 batch.json。
 */
const FAKE_CODEX = `
const fs = require('fs'), path = require('path'), readline = require('readline');
const home = process.env.CODEX_HOME;
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: { userAgent: 'fake' } });
  if (m.method === 'hooks/list') {
    const file = path.join(home, 'hooks.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    const hooks = [];
    for (const [event, groups] of Object.entries(config.hooks)) groups.forEach((g, i) => g.hooks.forEach((h, j) => hooks.push({ key: file + ':' + event + ':' + i + ':' + j, command: h.command, currentHash: 'sha256:' + h.command.length, trustStatus: 'untrusted', isManaged: false })));
    return send({ id: m.id, result: { data: [{ cwd: home, hooks }] } });
  }
  if (m.method === 'account/rateLimits/read') return send({ id: m.id, result: { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1900000000 }, secondary: null }, rateLimitsByLimitId: { codex: { planType: 'plus', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1900000000 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1900500000 } } } } });
  if (m.method === 'config/batchWrite') {
    fs.writeFileSync(path.join(home, 'batch.json'), JSON.stringify(m.params));
    return send({ id: m.id, result: { status: 'ok' } });
  }
});
`;

/** 假的整机内存占用（百分比） */
let memoryUsed = 10;

beforeAll(async () => {
  cloud = await fakeCloudCli();
  // 用户原有的 Claude Code 设置：登记插话钩子时必须原样保留
  settingsPath = join(mkdtempSync(join(tmpdir(), 'cfgw-claude-')), 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({ theme: 'dark', hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] } }));
  // 用户原有的 Codex 钩子同样要保留，并且不能替用户确认信任
  codexHome = mkdtempSync(join(tmpdir(), 'cfgw-codex-'));
  writeFileSync(join(codexHome, 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo my-stop' }] }] } }));
  writeFileSync(join(codexHome, 'fake-codex.js'), FAKE_CODEX);
  const stateDir = mkdtempSync(join(tmpdir(), 'cfgw-state-'));
  // 使用固定的测试证书，不依赖本机 openssl（Windows 上常见的 openssl 版本过旧）
  copyFileSync(fileURLToPath(new URL('./fixtures/cert.pem', import.meta.url)), join(stateDir, 'cert.pem'));
  copyFileSync(fileURLToPath(new URL('./fixtures/key.pem', import.meta.url)), join(stateDir, 'key.pem'));
  gateway = new Gateway({
    listen: { host: '127.0.0.1', port: 0 },
    tls: 'static',
    stateDir,
    workRoot: mkdtempSync(join(tmpdir(), 'cfgw-work-')),
    sshDir: mkdtempSync(join(tmpdir(), 'cfgw-ssh-')),
    cloudcli: { baseUrl: `http://127.0.0.1:${(cloud.address() as { port: number }).port}`, username: 'u', password: 'p' },
    offlineStopMs: 1_500,
    memory: () => ({ usedBytes: memoryUsed * 1024 ** 3, totalBytes: 100 * 1024 ** 3 }),
    claudeSettingsPath: settingsPath,
    claudeProjectsDir,
    bigTranscriptBytes: 20_000,
    claudeSessionsDir: mkdtempSync(join(tmpdir(), 'cfgw-sessions-')),
    codexHome,
    codexBin: join(codexHome, 'fake-codex.js'),
    stopSteps: [150, 300, 450, 600, 750, 900],
    taskStopSteps: [100, 200, 300],
    assetsDir: '/assets',
    replyImages: { cloudRoot: () => cloudRootDir },
    agy: { launcher: fakeAgy().launcher, cli: agyCli, cancelGraceMs: 300 },
  });
  gateway.state.setLimits({ total: 1, perKey: 1, queue: 3 });
  gateway.state.issue(digestOf(secretA), 'A');
  gateway.state.issue(digestOf(secretB), 'B');
  await gateway.start();
  base = `https://127.0.0.1:${gateway.port}`;
});

afterAll(() => {
  gateway?.stop();
  cloud?.close();
});

describe('gateway', () => {
  let projectA: string;
  let sessionA: string;
  let sessionB: string;

  it('reports info for local ticket issuing and issues idempotently', async () => {
    const info = gateway.manage({ op: 'gateway.info' }) as { version: string; tls: { state: string } };
    expect(info.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(info.tls.state).toBe('ok');
    const digest = digestOf('Z'.repeat(43));
    const a = gateway.manage({ op: 'keys.issue', digest, note: 'x' }) as { id: string };
    const b = gateway.manage({ op: 'keys.issue', digest, note: 'x' }) as { id: string; digest?: string };
    expect(b.id).toBe(a.id);
    expect(b.digest).toBeUndefined();
  });

  it('rejects requests without a valid key', async () => {
    expect((await fetch(base + '/v1/projects')).status).toBe(404);
    expect((await api('C'.repeat(43), 'GET', '/v1/projects')).status).toBe(401);
  });

  it('scopes projects and sessions to their key', async () => {
    projectA = (await api(secretA, 'POST', '/v1/projects', { name: '论文' })).body.project.projectId;
    const projectB = (await api(secretB, 'POST', '/v1/projects', { name: 'other' })).body.project.projectId;
    expect((await api(secretA, 'GET', '/v1/projects')).body.projects.map((p: any) => p.projectId)).toEqual([projectA]);
    expect((await api(secretA, 'GET', `/v1/projects/${projectB}/sessions`)).status).toBe(404);
    sessionA = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    sessionB = (await api(secretB, 'POST', '/v1/sessions', { projectId: projectB })).body.sessionId;
    // 没绑定本机文件夹之前不能发消息
    const early = await client(secretA);
    await early.next((f) => f.kind === 'cf_hello');
    early.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hi', clientMessageId: 'nofolder' }));
    expect((await early.next((f) => f.code === 'FOLDER_REQUIRED')).kind).toBe('protocol_error');
    early.ws.close();
    expect((await api(secretA, 'PUT', `/v1/projects/${projectA}/folder`, { folder: 'relative\\path' })).status).toBe(400);
    expect((await api(secretA, 'PUT', `/v1/projects/${projectB}/folder`, { folder: 'C:\\x' })).status).toBe(404);
    expect((await api(secretA, 'PUT', `/v1/projects/${projectA}/folder`, { folder: 'C:\\Users\\me\\论文\\' })).body.project.localFolder).toBe('C:\\Users\\me\\论文');
    await api(secretB, 'PUT', `/v1/projects/${projectB}/folder`, { folder: 'D:\\work' });
    expect((await api(secretA, 'GET', `/v1/sessions/${sessionA}/messages`)).status).toBe(200);
    expect((await api(secretA, 'GET', `/v1/sessions/${sessionB}/messages`)).status).toBe(404);
    expect((await api(secretA, 'POST', '/v1/projects', { name: '../escape' })).status).toBe(400);
  });

  it('gives every project its own ascii directory, even with the same or a Chinese name', async () => {
    const one = (await api(secretA, 'POST', '/v1/projects', { name: '同名' })).body.project;
    const two = (await api(secretA, 'POST', '/v1/projects', { name: '同名' })).body.project;
    const mixed = (await api(secretA, 'POST', '/v1/projects', { name: 'My 论文 v2' })).body.project;
    expect(one.displayName).toBe('同名');
    expect(one.path).not.toBe(two.path);
    for (const p of [one, two]) expect(p.path).toMatch(/[\\/]p-[0-9a-f]{6}$/);
    expect(mixed.path).toMatch(/[\\/]My-v2-[0-9a-f]{6}$/);
    // 项目列表新建的在前
    const ids = (await api(secretA, 'GET', '/v1/projects')).body.projects.map((p: any) => p.projectId);
    expect(ids.slice(0, 3)).toEqual([mixed.projectId, two.projectId, one.projectId]);
    expect(ids.indexOf(projectA)).toBeGreaterThan(2);
  });

  it('streams only own sessions, strips cwd, and dedups resends', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hi', options: { cwd: '/etc' }, clientMessageId: 'm1' }));
    const delta = await a.next((f) => f.kind === 'stream_delta');
    expect(delta.cwdSeen).toBeNull();
    await a.next((f) => f.kind === 'complete');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hi', clientMessageId: 'm1' }));
    await a.next((f) => f.kind === 'cf_duplicate');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: 'steal' }));
    expect((await a.next((f) => f.code === 'SESSION_NOT_OWNED')).kind).toBe('protocol_error');

    const b = await client(secretB);
    await b.next((f) => f.kind === 'cf_hello');
    b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: 'hi' }));
    await b.next((f) => f.kind === 'complete' && f.sessionId === sessionB);
    await new Promise((r) => setTimeout(r, 200));
    // 除了 A 自己越权请求得到的拒绝回执，A 不应收到 B 会话的任何消息（包括 CloudCLI 的广播）
    const leaked = a.frames.filter((f) => f.sessionId === sessionB && f.code !== 'SESSION_NOT_OWNED');
    expect(leaked).toEqual([]);
    expect(b.frames.some((f) => f.kind === 'session_upserted' && f.sessionId === sessionB)).toBe(true);
    a.ws.close();
    b.ws.close();
  });

  it('delivers the stream to the sender when the first frame races the upstream connection', async () => {
    const a = await client(secretA);
    // 不等 cf_hello，连上立刻发送
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'fast', clientMessageId: 'race-1' }));
    await a.next((f) => f.kind === 'stream_delta' && f.sessionId === sessionA);
    await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);
    const hello = a.frames.findIndex((f) => f.kind === 'cf_hello');
    const dispatched = a.frames.findIndex((f) => f.kind === 'cf_dispatched');
    expect(hello).toBeLessThan(dispatched);
    a.ws.close();
  });

  it('queues beyond the limit and dispatches after release, even if the sender disconnected', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'q1' }));
    await a.next((f) => f.kind === 'stream_delta');
    const b = await client(secretB);
    await b.next((f) => f.kind === 'cf_hello');
    b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: 'hi', clientMessageId: 'q2' }));
    expect((await b.next((f) => f.kind === 'cf_queued')).position).toBe(1);
    b.ws.close(); // 排队期间 B 掉线
    await new Promise((r) => setTimeout(r, 100));
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);
    // B 的消息应由网关自有连接派发：假 CloudCLI 会把它标为运行后结束
    await new Promise((r) => setTimeout(r, 300));
    expect(gateway.admission.snapshot().queued).toBe(0);
    a.ws.close();
  });

  it('shows a queued message again after switching back or reconnecting, and hands it back when canceled', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'sw1' }));
    await a.next((f) => f.kind === 'stream_delta' && f.sessionId === sessionA);
    const b = await client(secretB);
    await b.next((f) => f.kind === 'cf_hello');
    b.ws.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: sessionB, lastSeq: 0 }] }));
    await b.next((f) => f.kind === 'cf_not_queued' && f.sessionId === sessionB);
    b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: '排队的话', clientMessageId: 'sw2' }));
    expect(await b.next((f) => f.kind === 'cf_queued')).toMatchObject({ position: 1, reason: 'server', provider: 'claude', active: 1, max: 1 });
    expect((await api(secretB, 'GET', '/v1/running')).body.queued).toMatchObject([{ sessionId: sessionB }]);
    expect((await api(secretA, 'GET', '/v1/running')).body.queued).toEqual([]);
    b.ws.close();
    // 重连后重新打开：排队情况和消息原文（不含附加说明）都在；用户取消后内容还回来
    const c = await client(secretB);
    await c.next((f) => f.kind === 'cf_hello');
    c.ws.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: sessionB, lastSeq: 0 }] }));
    expect(await c.next((f) => f.kind === 'cf_queued')).toMatchObject({ position: 1, content: '排队的话', clientMessageId: 'sw2' });
    c.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionB }));
    expect(await c.next((f) => f.kind === 'cf_canceled')).toMatchObject({ content: '排队的话', clientMessageId: 'sw2', restore: true });
    // 重连后的新连接也能收到"开始运行"
    c.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: 'hi', clientMessageId: 'sw3' }));
    await c.next((f) => f.kind === 'cf_queued' && f.clientMessageId === 'sw3');
    c.ws.close();
    const d = await client(secretB);
    await d.next((f) => f.kind === 'cf_hello');
    d.ws.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: sessionB, lastSeq: 0 }] }));
    await d.next((f) => f.kind === 'cf_queued' && f.clientMessageId === 'sw3');
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    await d.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'sw3');
    await d.next((f) => f.kind === 'complete' && f.sessionId === sessionB);
    // 离线太久被取消的：下次打开这个对话时还回来，只还一次
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'sw4' }));
    await a.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'sw4');
    d.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: '离线的话', clientMessageId: 'sw5' }));
    await d.next((f) => f.kind === 'cf_queued' && f.clientMessageId === 'sw5');
    d.ws.close();
    await new Promise((r) => setTimeout(r, 1_900));
    const e = await client(secretB);
    await e.next((f) => f.kind === 'cf_hello');
    const sub = JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: sessionB, lastSeq: 0 }] });
    e.ws.send(sub);
    expect(await e.next((f) => f.kind === 'cf_canceled')).toMatchObject({ content: '离线的话', restore: true, reason: '客户端离线' });
    e.ws.send(sub);
    await e.next((f) => f.kind === 'cf_not_queued');
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);
    a.ws.close();
    e.ws.close();
  }, 20_000);

  it('queues for memory with a reason and starts by itself once memory drops', async () => {
    gateway.state.setLimits({ total: 2, memoryPercent: 80 });
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'mem1' }));
    await a.next((f) => f.kind === 'stream_delta' && f.sessionId === sessionA);
    memoryUsed = 85;
    const b = await client(secretB);
    await b.next((f) => f.kind === 'cf_hello');
    b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: 'hi', clientMessageId: 'mem2' }));
    expect(await b.next((f) => f.kind === 'cf_queued')).toMatchObject({ position: 1, reason: 'memory' });
    expect(gateway.manage({ op: 'status' })).toMatchObject({ memoryWaiting: 1, limits: { memoryPercent: 80 } });
    expect((await api(secretB, 'GET', '/v1/me')).body).toMatchObject({ limits: { total: 2 }, byProvider: { claude: { active: 1, queued: 1 }, codex: { active: 0, queued: 0 } } });
    memoryUsed = 10;
    // 不用谁来触发：网关每 4 秒复查一次
    await b.next((f) => f.kind === 'complete' && f.sessionId === sessionB);
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);
    a.ws.close();
    b.ws.close();
    gateway.state.setLimits({ total: 1 });
  }, 15_000);

  it('tells the manager which key is running, queued, or only has background work', async () => {
    const idA = gateway.state.byDigest(digestOf(secretA))!.id;
    const idB = gateway.state.byDigest(digestOf(secretB))!.id;
    type Count = { active: number; queued: number; background: number };
    const perKey = () => (gateway.manage({ op: 'status' }) as { perKey: Record<string, Count & { byProvider: Record<string, Count> }> }).perKey;
    const none = { active: 0, queued: 0, background: 0 };
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'rt1' }));
    await a.next((f) => f.kind === 'stream_delta' && f.sessionId === sessionA);
    const b = await client(secretB);
    await b.next((f) => f.kind === 'cf_hello');
    b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionB, content: 'hi', clientMessageId: 'rt2' }));
    await b.next((f) => f.kind === 'cf_queued');
    expect(perKey()[idA]).toEqual({ active: 1, queued: 0, background: 0, byProvider: { claude: { ...none, active: 1 }, codex: none, agy: none } });
    expect(perKey()[idB]).toEqual({ active: 0, queued: 1, background: 0, byProvider: { claude: { ...none, queued: 1 }, codex: none, agy: none } });
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);
    await b.next((f) => f.kind === 'complete' && f.sessionId === sessionB);
    // 这一轮结束、只剩后台任务：算作这把 Key 的后台任务
    backgroundOnly.add(sessionB);
    await gateway.reconcileNow();
    expect(perKey()[idB]).toEqual({ active: 0, queued: 0, background: 1, byProvider: { claude: { ...none, background: 1 }, codex: none, agy: none } });
    expect(perKey()[idA]).toBeUndefined();
    backgroundOnly.delete(sessionB);
    await gateway.reconcileNow();
    expect(perKey()[idB]).toBeUndefined();
    a.ws.close();
    b.ws.close();
  });

  it('resets a key\'s used amount: only usage after the reset counts, for the manager and the key itself', async () => {
    const key = gateway.state.byDigest(digestOf(secretA))!;
    const rec = (id: string, ts: number) => ({ id, ts, model: 'claude-sonnet-4-5', input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
    const original = gateway.usage.records.bind(gateway.usage);
    const now = Date.now();
    // 用量记录按项目读取：A 的项目里有一条一小时前、一条刚刚的
    gateway.usage.records = (paths: string[]) => (paths.some((p) => key.projects.includes(p)) ? [rec('old', now - 3_600_000), rec('new', now)] : []);
    try {
      const summary = async () => (await gateway.manageAsync({ op: 'usage.summary', days: 1 })) as { keys: Array<{ id: string; usageResetAt: number | null; totals: { requests: number } }>; totals: { requests: number } };
      const mine = async () => (await summary()).keys.find((k) => k.id === key.id)!;
      expect((await mine()).totals.requests).toBe(2);
      expect((await mine()).usageResetAt).toBeNull();
      const reset = gateway.manage({ op: 'keys.resetUsage', id: key.id }) as { usageResetAt: number; digest?: string };
      expect(reset.usageResetAt).toBeGreaterThanOrEqual(now);
      expect(reset.digest).toBeUndefined();
      // 归零之后的新记录才算
      gateway.usage.records = (paths: string[]) => (paths.some((p) => key.projects.includes(p)) ? [rec('old', now - 3_600_000), rec('new', now), rec('after', reset.usageResetAt + 1)] : []);
      expect((await mine()).totals.requests).toBe(1);
      expect((await mine()).usageResetAt).toBe(reset.usageResetAt);
      expect((await summary()).totals.requests).toBe(1);
      // 客户端里这把 Key 看到的用量也从零算起
      const own = (await api(secretA, 'GET', '/v1/usage?days=1')).body as { totals: { requests: number } };
      expect(own.totals.requests).toBe(1);
      expect((gateway.manage({ op: 'keys.list' }) as Array<{ id: string; usageResetAt?: number }>).find((k) => k.id === key.id)!.usageResetAt).toBe(reset.usageResetAt);
      // 只归零 Codex：Claude 的不变；再只归零 Claude
      const resets = async () => ((await mine()) as unknown as { usageResets: Record<string, number | null> }).usageResets;
      expect(await resets()).toEqual({ claude: reset.usageResetAt, codex: reset.usageResetAt, agy: reset.usageResetAt });
      await new Promise((r) => setTimeout(r, 5));
      const codex = gateway.manage({ op: 'keys.resetUsage', id: key.id, provider: 'codex' }) as { usageResets: { codex: number } };
      expect(codex.usageResets.codex).toBeGreaterThan(reset.usageResetAt);
      expect(await resets()).toEqual({ claude: reset.usageResetAt, codex: codex.usageResets.codex, agy: reset.usageResetAt });
      expect((await mine()).totals.requests).toBe(1);
      gateway.manage({ op: 'keys.resetUsage', id: key.id, provider: 'claude' });
      expect((await mine()).totals.requests).toBe(0);
      expect((await resets()).agy).toBe(reset.usageResetAt);
      expect(() => gateway.manage({ op: 'keys.resetUsage', id: key.id, provider: 'gpt' })).toThrow('对话类型无效');
    } finally {
      gateway.usage.records = original;
    }
  });

  it('gives the manager a per-day breakdown for each key', async () => {
    // 用 B：A 的用量在上一个用例里归零过，更早的记录不再计入
    const key = gateway.state.byDigest(digestOf(secretB))!;
    const rec = (id: string, ts: number) => ({ id, ts, model: 'claude-sonnet-4-5', input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
    const original = gateway.usage.records.bind(gateway.usage);
    const now = Date.now();
    const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);
    gateway.usage.records = (paths: string[]) => (paths.some((p) => key.projects.includes(p)) ? [rec('today', now), rec('earlier', now - 2 * 86_400_000)] : []);
    try {
      const summary = (await gateway.manageAsync({ op: 'usage.summary', days: 7, tz: 0 })) as { keys: Array<{ id: string; byDay: Array<{ date: string; requests: number; costCny: number }> }> };
      const byDay = summary.keys.find((k) => k.id === key.id)!.byDay;
      expect(byDay).toHaveLength(7);
      expect(byDay[6]!.date).toBe(day(now));
      expect(byDay.find((d) => d.date === day(now))!.requests).toBe(1);
      expect(byDay.find((d) => d.date === day(now - 2 * 86_400_000))!.requests).toBe(1);
      expect(byDay.reduce((n, d) => n + d.requests, 0)).toBe(2);
      expect(byDay[6]!.costCny).toBeGreaterThan(0);
      // 别的 Key 没有记录：每天都是 0
      for (const k of summary.keys.filter((k) => k.id !== key.id)) expect(k.byDay.every((d) => d.requests === 0)).toBe(true);
    } finally {
      gateway.usage.records = original;
    }
  });

  it('keeps Codex usage apart from Claude usage, for the key itself and for the manager', async () => {
    const key = gateway.state.byDigest(digestOf(secretB))!;
    const now = Date.now();
    const rec = (id: string) => ({ id, ts: now, model: 'gpt-5.6-sol', provider: 'codex' as const, input: 600, output: 50, cacheRead: 400, cacheWrite: 0, cacheWrite1h: 0 });
    const original = gateway.codexUsage.records.bind(gateway.codexUsage);
    gateway.codexUsage.records = (paths: string[]) => (paths.some((p) => key.projects.includes(p)) ? [rec('codex:r1'), rec('codex:r2')] : []);
    try {
      const own = (await api(secretB, 'GET', '/v1/usage?days=7')).body as { totals: { requests: number }; codex: { totals: { requests: number; costUsd: number; cacheRead: number }; byDay: unknown[] } };
      expect(own.codex.totals).toMatchObject({ requests: 2, cacheRead: 800 });
      // 按 OpenAI API 标准价折算：gpt-5.6-sol 输入 $5、缓存读取 $0.5、输出 $30 / 百万 token
      expect(own.codex.totals.costUsd).toBeCloseTo(2 * (600 * 5 + 400 * 0.5 + 50 * 30) / 1e6, 9);
      expect(own.codex.byDay).toHaveLength(7);
      // Claude 的用量不含 Codex
      expect(own.totals.requests).toBe(0);
      const summary = (await gateway.manageAsync({ op: 'usage.summary', days: 7 })) as { keys: Array<{ id: string; codex: { totals: { requests: number } } }>; codex: { totals: { requests: number } } };
      expect(summary.keys.find((k) => k.id === key.id)!.codex.totals.requests).toBe(2);
      expect(summary.keys.filter((k) => k.id !== key.id).every((k) => k.codex.totals.requests === 0)).toBe(true);
      expect(summary.codex.totals.requests).toBe(2);
    } finally {
      gateway.codexUsage.records = original;
    }
  });

  it('creates Codex conversations on request and lists the models of either kind', async () => {
    const codex = await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'codex' });
    expect(codex.status).toBe(201);
    expect(createdProviders.get(codex.body.sessionId)).toBe('codex');
    // 不指定时照旧是 Claude（旧客户端）
    const plain = await api(secretA, 'POST', '/v1/sessions', { projectId: projectA });
    expect(createdProviders.get(plain.body.sessionId)).toBe('claude');
    expect((await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'cursor' })).status).toBe(400);
    expect((await api(secretA, 'GET', '/v1/models?provider=codex')).body.models.OPTIONS[0].value).toBe('gpt-5.6-sol');
    expect((await api(secretA, 'GET', '/v1/models')).body.models.OPTIONS[0].value).toBe('opus');
    const providers = (await api(secretA, 'GET', '/v1/providers')).body.providers as Array<{ id: string; ready: boolean; email?: string }>;
    expect(providers.map((p) => [p.id, p.ready])).toEqual([
      ['claude', true],
      ['codex', true],
    ]);
    // 不把服务器上 Codex 登录的账号透露给客户端
    expect(JSON.stringify(providers)).not.toContain('example.com');
  });

  it('lets the manager choose which kinds of conversation each key may use', async () => {
    const idA = gateway.state.byDigest(digestOf(secretA))!.id;
    const codexSession = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'codex' })).body.sessionId as string;
    // 以前签发的 Key 没有这一项：三家都能用
    expect((gateway.manage({ op: 'keys.list' }) as Array<{ id: string; providers?: string[] }>).find((k) => k.id === idA)!.providers).toBeUndefined();
    expect((await api(secretA, 'GET', '/v1/me')).body.providers).toEqual(['claude', 'codex', 'agy']);
    expect(() => gateway.manage({ op: 'keys.update', id: idA, providers: ['cursor'] })).toThrow('对话类型无效');
    expect((gateway.manage({ op: 'keys.update', id: idA, providers: ['codex', 'claude', 'claude'] }) as { providers: string[] }).providers).toEqual(['claude', 'codex']);

    try {
      expect((gateway.manage({ op: 'keys.update', id: idA, providers: ['claude'] }) as { providers: string[] }).providers).toEqual(['claude']);
      const denied = await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'codex' });
      expect(denied.status).toBe(403);
      expect(denied.body.error).toEqual({ code: 'PROVIDER_DENIED', message: '这把 Key 没有开通 Codex，请联系管理员' });
      expect((await api(secretA, 'POST', `/v1/sessions/${codexSession}/scheduled`, { content: 'x', scheduledFor: new Date(Date.now() + 3_600_000).toISOString() })).status).toBe(403);
      const providers = (await api(secretA, 'GET', '/v1/providers')).body.providers as Array<{ id: string; ready: boolean; reason?: string }>;
      expect(providers.map((p) => [p.id, p.ready, p.reason])).toEqual([
        ['claude', true, undefined],
        ['codex', false, '这把 Key 没有开通 Codex，请联系管理员'],
      ]);
      // 已有的 Codex 对话也发不出消息、插不了话；Claude 照常
      const a = await client(secretA);
      await a.next((f) => f.kind === 'cf_hello');
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: codexSession, content: 'hi', clientMessageId: 'p1' }));
      expect((await a.next((f) => f.code === 'PROVIDER_DENIED')).clientMessageId).toBe('p1');
      a.ws.send(JSON.stringify({ type: 'cf.interject', sessionId: codexSession, content: 'hi', clientMessageId: 'p2' }));
      expect((await a.next((f) => f.code === 'PROVIDER_DENIED' && f.clientMessageId === 'p2')).kind).toBe('protocol_error');
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hi', clientMessageId: 'p3' }));
      await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);

      // 两个都关：Key 仍能连上、看项目和历史，只是不能对话
      gateway.manage({ op: 'keys.update', id: idA, providers: [] });
      expect((await api(secretA, 'GET', '/v1/projects')).status).toBe(200);
      expect((await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.error.message).toBe('这把 Key 没有开通 Claude，请联系管理员');
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hi', clientMessageId: 'p4' }));
      expect((await a.next((f) => f.code === 'PROVIDER_DENIED' && f.clientMessageId === 'p4')).error).toBe('这把 Key 没有开通 Claude，请联系管理员');
      // 重新开通后，被拒的那条可以用同一个消息 ID 重发
      gateway.manage({ op: 'keys.update', id: idA, providers: ['claude'] });
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hi', clientMessageId: 'p4' }));
      await a.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'p4');
      await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA);
      a.ws.close();
    } finally {
      gateway.manage({ op: 'keys.update', id: idA, providers: ['claude', 'codex'] });
    }
  });

  it('registers the interjection hook for Codex next to the user\'s own hooks and trusts only its own', async () => {
    const batch = join(codexHome, 'batch.json');
    for (let i = 0; i < 100 && !existsSync(batch); i++) await new Promise((r) => setTimeout(r, 100));
    const hooks = JSON.parse(readFileSync(join(codexHome, 'hooks.json'), 'utf8')).hooks as Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>;
    expect(hooks.Stop!.map((g) => g.hooks[0]!.command)).toEqual(['echo my-stop', expect.stringContaining('smartrouter-interject.py')]);
    expect(hooks.Stop![1]!.hooks[0]!.command).toMatch(/smartrouter-interject\.py" stop \|\| true$/);
    expect(hooks.PostToolUse!).toHaveLength(1);
    expect(hooks.PostToolUse![0]!.hooks[0]!.command).toMatch(/smartrouter-interject\.py" post \|\| true$/);
    // Codex 的 matcher 是正则：不写，匹配全部工具
    expect(hooks.PostToolUse![0]!.matcher).toBeUndefined();
    const edits = JSON.parse(readFileSync(batch, 'utf8')).edits as Array<{ keyPath: string; mergeStrategy: string; value: Record<string, { trusted_hash: string }> }>;
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ keyPath: 'hooks.state', mergeStrategy: 'upsert' });
    const keys = Object.keys(edits[0]!.value);
    expect(keys.sort()).toEqual([expect.stringMatching(/:PostToolUse:0:0$/), expect.stringMatching(/:Stop:1:0$/)]);
    expect(Object.values(edits[0]!.value).every((v) => v.trusted_hash.startsWith('sha256:'))).toBe(true);
  });

  it('injects the host guidance once per session and again when the folder changes', async () => {
    const a = await client(secretA);
    const hello = await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'cf.host.register', username: 'me', hostname: 'MY-PC', hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' }));
    const ready = await a.next((f) => f.kind === 'cf_host_ready');
    expect(ready.alias).toBe((hello.host as Frame | undefined)?.alias ?? ready.alias);
    const sendAndSee = async (id: string) => {
      a.frames.length = 0;
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'task', clientMessageId: id }));
      return String((await a.next((f) => f.kind === 'stream_delta')).contentSeen);
    };
    const first = await sendAndSee('g1');
    expect(first.startsWith('task\n\n本机是 MY-PC')).toBe(true);
    expect(first).toContain('这类任务放到上面的本机上运行');
    expect(first).toContain('LaTeX 公式');
    expect(first).toContain('C:\\Users\\me\\论文');
    expect(first).toContain('ssh -F ');
    // SSH 登录后在用户主目录：说明里要求每条命令先进入项目目录
    expect(first).toMatch(/cd \/d "[^"]+"/);
    await a.next((f) => f.kind === 'complete');
    expect(await sendAndSee('g2')).toBe('task');
    await a.next((f) => f.kind === 'complete');
    await api(secretA, 'PUT', `/v1/projects/${projectA}/folder`, { folder: 'E:\\new' });
    expect(await sendAndSee('g3')).toContain('E:\\new');
    await a.next((f) => f.kind === 'complete');
    // 斜杠命令原样发出（后面的文字会被当成命令参数）；压缩后下一条消息重新附上说明
    a.frames.length = 0;
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: '/compact', clientMessageId: 'g4' }));
    expect(String((await a.next((f) => f.kind === 'stream_delta')).contentSeen)).toBe('/compact');
    await a.next((f) => f.kind === 'complete');
    expect(await sendAndSee('g5')).toContain('本机是 MY-PC');
    await a.next((f) => f.kind === 'complete');
    expect(await sendAndSee('g6')).toBe('task');
    await a.next((f) => f.kind === 'complete');
    a.ws.close();
  });

  it('accepts Windows user names with Chinese, spaces and symbols for the host bridge', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    const hostKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
    const key = gateway.state.byDigest(digestOf(secretA))!;
    try {
      for (const username of ['张三', 'John Smith', "o'neil#2", 'a@b']) {
        a.frames.length = 0;
        a.ws.send(JSON.stringify({ type: 'cf.host.register', username, hostname: 'MY-PC', hostKey }));
        await a.next((f) => f.kind === 'cf_host_ready');
        expect(readFileSync(gateway.hostSsh.configPath(key.id), 'utf8')).toContain(`  User "${username}"\n`);
      }
      // 引号、反斜杠、首尾空白会破坏 SSH 配置：拒绝
      for (const username of ['a"b', 'a\\b', ' lead', 'tab\t', '']) {
        a.frames.length = 0;
        a.ws.send(JSON.stringify({ type: 'cf.host.register', username, hostname: 'MY-PC', hostKey }));
        expect((await a.next((f) => f.kind === 'protocol_error')).code).toBe('HOST_INVALID');
      }
    } finally {
      a.frames.length = 0;
      a.ws.send(JSON.stringify({ type: 'cf.host.register', username: 'me', hostname: 'MY-PC', hostKey }));
      await a.next((f) => f.kind === 'cf_host_ready');
      a.ws.close();
    }
  });

  it('searches conversation content only within the key\'s own projects', async () => {
    const r = (await api(secretA, 'GET', '/v1/search?q=' + encodeURIComponent('论文'))).body;
    expect(r.results).toEqual([{ projectId: projectA, sessions: [{ sessionId: sessionA, snippet: '…论文…' }] }]);
    expect((await api(secretA, 'GET', '/v1/search?q=x')).body.results).toEqual([]);
  });

  it('stops all of a key\'s tasks on request and after the client stays offline', async () => {
    const running = () => gateway.admission.activeOf(gateway.state.byDigest(digestOf(secretA))!.id).length;
    const until = async (pred: () => boolean, ms = 4000) => {
      const end = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > end) throw new Error('condition not met');
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    // 1) 客户端主动要求停止（退出、睡眠、关机前）
    let a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 's1' }));
    await a.next((f) => f.kind === 'stream_delta');
    expect(running()).toBe(1);
    a.ws.send(JSON.stringify({ type: 'cf.stopAll', requestId: 'r1' }));
    expect(await a.next((f) => f.kind === 'cf_stopped')).toMatchObject({ count: 1, requestId: 'r1' });
    await until(() => running() === 0);
    a.ws.close();

    // 2) 短暂断线后重连：宽限期内回来，任务继续
    a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 's2' }));
    await a.next((f) => f.kind === 'stream_delta');
    a.ws.terminate();
    await new Promise((r) => setTimeout(r, 300));
    a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    await new Promise((r) => setTimeout(r, 1_800));
    expect(running()).toBe(1);

    // 3) 突然断开且不再回来（关机、断电、进程被杀）：宽限期过后网关停止任务
    a.ws.terminate();
    await until(() => running() === 0, 4_000);
  });

  it('registers the interjection hook idempotently and keeps the user\'s own settings', () => {
    const read = () => JSON.parse(readFileSync(settingsPath, 'utf8'));
    const first = read();
    expect(first.theme).toBe('dark');
    expect(first.hooks.PostToolUse).toHaveLength(2);
    expect(first.hooks.PostToolUse[0].hooks[0].command).toBe('echo mine');
    expect(first.hooks.PostToolUse[1].hooks[0].command).toContain('smartrouter-interject.py');
    expect(first.hooks.Stop[0].hooks[0].command).toContain(' stop');
    gateway.interjections.install();
    expect(read()).toEqual(first);
  });

  it('delivers interjections through the inbox, falls back after the turn, and drops them on stop', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'i0', options: { model: 'opus', permissionMode: 'bypassPermissions' } }));
    await a.next((f) => f.kind === 'stream_delta');
    // 1) 运行中插话：写入收件箱，钩子认领（这里直接删文件模拟）后通知已送达并留下记录
    a.ws.send(JSON.stringify({ type: 'cf.interject', sessionId: sessionA, content: '顺便把测试也跑一下', clientMessageId: 'ij1' }));
    await a.next((f) => f.kind === 'cf_interject_queued' && f.clientMessageId === 'ij1');
    const inbox = join(gateway.interjections.inbox, 'prov-' + sessionA);
    const until = async (pred: () => boolean, ms = 4000) => {
      const end = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > end) throw new Error('condition not met');
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    await until(() => existsSync(inbox) && readdirSync(inbox).some((n) => n.endsWith('.json')));
    const file = readdirSync(inbox).find((n) => n.endsWith('.json'))!;
    expect(JSON.parse(readFileSync(join(inbox, file), 'utf8')).text).toBe('顺便把测试也跑一下');
    unlinkSync(join(inbox, file));
    expect((await a.next((f) => f.kind === 'cf_interject_delivered')).clientMessageIds).toEqual(['ij1']);
    expect((await api(secretA, 'GET', `/v1/sessions/${sessionA}/interjections`)).body.interjections.map((x: any) => x.text)).toEqual(['顺便把测试也跑一下']);
    expect((await api(secretB, 'GET', `/v1/sessions/${sessionA}/interjections`)).status).toBe(404);

    // 2) 这一轮在送达前就结束了：收回，请客户端用上次的选项作为下一条消息发出
    a.ws.send(JSON.stringify({ type: 'cf.interject', sessionId: sessionA, content: '还有这个', clientMessageId: 'ij2' }));
    await a.next((f) => f.kind === 'cf_interject_queued' && f.clientMessageId === 'ij2');
    await until(() => readdirSync(inbox).some((n) => n.endsWith('.json')));
    gateway.hub.observe({ kind: 'complete', sessionId: sessionA });
    const fb = await a.next((f) => f.kind === 'cf_interject_fallback' && (f.clientMessageIds as string[]).includes('ij2'), 4000);
    expect(fb).toMatchObject({ content: '还有这个', options: { model: 'opus', permissionMode: 'bypassPermissions' } });
    expect(readdirSync(inbox).filter((n) => n.endsWith('.json'))).toEqual([]);

    // 3) 已经不在运行：立即改作普通消息
    gateway.admission.release(sessionA);
    a.ws.send(JSON.stringify({ type: 'cf.interject', sessionId: sessionA, content: '空闲时', clientMessageId: 'ij3' }));
    expect((await a.next((f) => f.kind === 'cf_interject_fallback' && (f.clientMessageIds as string[]).includes('ij3'))).content).toBe('空闲时');

    // 4) 用户点了停止：未送达的插话作废，不会再自动发出
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'i5' }));
    await a.next((f) => f.kind === 'stream_delta' && a.frames.some((x) => x.clientMessageId === 'i5'));
    a.ws.send(JSON.stringify({ type: 'cf.interject', sessionId: sessionA, content: '作废', clientMessageId: 'ij4' }));
    await a.next((f) => f.kind === 'cf_interject_queued' && f.clientMessageId === 'ij4');
    await until(() => readdirSync(inbox).some((n) => n.endsWith('.json')));
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    await a.next((f) => f.kind === 'complete' && f.aborted === true);
    await until(() => !readdirSync(inbox).some((n) => n.endsWith('.json')));
    await new Promise((r) => setTimeout(r, 1_800));
    expect(a.frames.some((f) => f.kind === 'cf_interject_fallback' && (f.clientMessageIds as string[]).includes('ij4'))).toBe(false);
    a.ws.close();
  });

  it('keeps retrying a stop that CloudCLI ignores and reports the outcome', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'stubborn', clientMessageId: 'st1' }));
    await a.next((f) => f.kind === 'stream_delta' && a.frames.some((x) => x.clientMessageId === 'st1'));
    aborts.length = 0;
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    // 停不下来：网关复查后重发停止，最后报告失败（测试环境里找不到 Claude 进程）
    expect((await a.next((f) => f.kind === 'cf_stop_status' && f.state === 'failed', 4000)).sessionId).toBe(sessionA);
    expect(aborts.filter((x) => x === sessionA).length).toBeGreaterThanOrEqual(3);
    // 恢复正常：这次真的停了
    stubborn.delete(sessionA);
    a.frames.length = 0;
    a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionA }));
    expect((await a.next((f) => f.kind === 'cf_stop_status' && f.state === 'stopped', 4000)).sessionId).toBe(sessionA);
    a.ws.close();
  });

  it('schedules, lists and cancels messages only for the key\'s own sessions', async () => {
    const when = new Date(Date.now() + 3_600_000).toISOString();
    const created = (await api(secretA, 'POST', `/v1/sessions/${sessionA}/scheduled`, { content: '明早汇总进度', scheduledFor: when, options: { model: 'opus', cwd: '/etc' } })).body.scheduled;
    expect(created).toMatchObject({ sessionId: sessionA, content: '明早汇总进度', status: 'pending' });
    // 发给 CloudCLI 的内容带本机说明，选项里的 cwd 被去掉；客户端看到的是原文
    const raw = scheduled.find((x) => x.id === created.id)!;
    expect(raw.content.startsWith('明早汇总进度\n\n本机是 ')).toBe(true);
    expect(raw.options).toEqual({ model: 'opus' });
    expect((await api(secretA, 'GET', '/v1/scheduled')).body.scheduled.map((x: any) => x.content)).toEqual(['明早汇总进度']);
    expect((await api(secretB, 'GET', '/v1/scheduled')).body.scheduled).toEqual([]);
    expect((await api(secretB, 'DELETE', `/v1/sessions/${sessionA}/scheduled/${created.id}`)).status).toBe(404);
    expect((await api(secretA, 'POST', `/v1/sessions/${sessionA}/scheduled`, { content: 'x', scheduledFor: '2000-01-01T00:00:00Z' })).status).toBe(400);
    expect((await api(secretA, 'DELETE', `/v1/sessions/${sessionA}/scheduled/${created.id}`)).body.cancelled).toBe(true);
    expect((await api(secretA, 'GET', `/v1/sessions/${sessionA}/scheduled`)).body.scheduled).toEqual([]);
  });

  it('lets a phone chat without a local folder, reminds Claude about disk space, and keeps tasks running when the phone drops', async () => {
    const projectM = (await api(secretA, 'POST', '/v1/projects', { name: '手机' })).body.project.projectId;
    const sessionM = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectM })).body.sessionId;
    // 电脑：没绑定文件夹不能发
    const pc = await client(secretA);
    await pc.next((f) => f.kind === 'cf_hello');
    pc.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionM, content: 'hi', clientMessageId: 'mpc' }));
    expect((await pc.next((f) => f.code === 'FOLDER_REQUIRED')).kind).toBe('protocol_error');
    pc.ws.close();
    // 手机：可以发；第一条附上"不要把文件留在服务器上"的提醒，之后不再重复，也不带本机远程控制说明
    const phone = await client(secretA, true);
    await phone.next((f) => f.kind === 'cf_hello');
    const sendAndSee = async (id: string, content: string) => {
      phone.frames.length = 0;
      phone.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionM, content, clientMessageId: id }));
      return String((await phone.next((f) => f.kind === 'stream_delta')).contentSeen);
    };
    const first = await sendAndSee('mob1', '帮我写首诗');
    expect(first.startsWith('帮我写首诗\n\n这台服务器（VPS）的硬盘不大')).toBe(true);
    expect(first).toContain('严禁在这台服务器（VPS）上运行 CPU 或内存密集的任务');
    expect(first).toContain('LaTeX 公式');
    expect(first).not.toContain('ssh -F');
    await phone.next((f) => f.kind === 'complete');
    expect(await sendAndSee('mob2', '再来一首')).toBe('再来一首');
    await phone.next((f) => f.kind === 'complete');
    // 定时消息同样不要求文件夹
    const when = new Date(Date.now() + 3_600_000).toISOString();
    const res = await fetch(`${base}/v1/sessions/${sessionM}/scheduled`, { method: 'POST', headers: { authorization: 'Bearer ' + secretA, 'content-type': 'application/json', 'x-smartrouter-client': 'mobile' }, body: JSON.stringify({ content: '提醒我', scheduledFor: when }) });
    expect(res.status).toBe(201);
    // 手机掉线（锁屏、切后台）：任务继续，不触发离线停止
    phone.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionM, content: 'hold', clientMessageId: 'mob3' }));
    await phone.next((f) => f.kind === 'stream_delta' && phone.frames.some((x) => x.clientMessageId === 'mob3'));
    phone.ws.terminate();
    await new Promise((r) => setTimeout(r, 2_200));
    expect(gateway.admission.activeOf(gateway.state.byDigest(digestOf(secretA))!.id)).toContain(sessionM);
    const back = await client(secretA, true);
    await back.next((f) => f.kind === 'cf_hello');
    back.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sessionM }));
    await back.next((f) => f.kind === 'complete' && f.sessionId === sessionM);
    back.ws.close();
  });

  it('shows a turn started on the phone on the computer that has the conversation open', async () => {
    const sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    const other = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    const pc = await client(secretA);
    await pc.next((f) => f.kind === 'cf_hello');
    // 电脑打开着这个对话（空闲时订阅不会接上任何一轮）
    pc.ws.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId, lastSeq: 0 }] }));
    await pc.next((f) => f.kind === 'chat_subscribed' && f.sessionId === sessionId);
    const phone = await client(secretA, true);
    await phone.next((f) => f.kind === 'cf_hello');
    // 第一条消息会附上说明，先发一条
    phone.ws.send(JSON.stringify({ type: 'chat.send', sessionId, content: 'hi', clientMessageId: 'sync0' }));
    await phone.next((f) => f.kind === 'complete' && f.sessionId === sessionId);
    await new Promise((r) => setTimeout(r, 100));
    // 另一台设备不必等这一轮结束就能看到发了什么，而且只有原话
    expect(await pc.next((f) => f.kind === 'cf_user_message' && f.clientMessageId === 'sync0')).toMatchObject({ sessionId, content: 'hi' });
    expect(phone.frames.some((f) => f.kind === 'cf_user_message')).toBe(false);
    pc.frames.length = 0;
    phone.frames.length = 0;
    // 手机发起新的一轮：电脑同样收到正在运行和流式输出
    phone.ws.send(JSON.stringify({ type: 'chat.send', sessionId, content: 'hold', clientMessageId: 'sync1' }));
    await phone.next((f) => f.kind === 'stream_delta' && f.sessionId === sessionId);
    expect((await pc.next((f) => f.kind === 'chat_subscribed' && f.sessionId === sessionId && f.isProcessing === true)).isProcessing).toBe(true);
    expect((await pc.next((f) => f.kind === 'stream_delta' && f.sessionId === sessionId)).seq).toBe(1);
    phone.ws.send(JSON.stringify({ type: 'chat.abort', sessionId }));
    await phone.next((f) => f.kind === 'complete' && f.sessionId === sessionId);
    // 电脑没打开过的对话不推给它
    phone.ws.send(JSON.stringify({ type: 'chat.send', sessionId: other, content: 'hi', clientMessageId: 'sync2' }));
    await phone.next((f) => f.kind === 'complete' && f.sessionId === other);
    await new Promise((r) => setTimeout(r, 200));
    expect(pc.frames.some((f) => f.sessionId === other && f.kind !== 'session_upserted')).toBe(false);
    phone.ws.close();
    pc.ws.close();
  });

  it('tells every device of the key when projects or conversations change, and no other key', async () => {
    const pc = await client(secretA);
    const phone = await client(secretA, true);
    const stranger = await client(secretB);
    for (const c of [pc, phone, stranger]) await c.next((f) => f.kind === 'cf_hello');
    const changed = async (act: () => Promise<unknown>) => {
      pc.frames.length = 0;
      phone.frames.length = 0;
      await act();
      const frame = await phone.next((f) => f.kind === 'cf_projects_changed');
      expect(await pc.next((f) => f.kind === 'cf_projects_changed')).toEqual(frame);
      return frame;
    };
    let projectId = '';
    let sessionId = '';
    await changed(async () => (projectId = (await api(secretA, 'POST', '/v1/projects', { name: '同步' })).body.project.projectId));
    await changed(async () => (sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId })).body.sessionId));
    await changed(() => api(secretA, 'PUT', `/v1/projects/${projectId}/folder`, { folder: 'C:\\sync' }));
    await changed(() => api(secretA, 'PUT', `/v1/sessions/${sessionId}`, { summary: '新名字' }));
    expect(await changed(() => api(secretA, 'DELETE', `/v1/sessions/${sessionId}`))).toMatchObject({ removedSession: sessionId });
    expect(await changed(() => api(secretA, 'DELETE', `/v1/projects/${projectId}`))).toMatchObject({ removedProject: projectId });
    expect(stranger.frames.some((f) => f.kind === 'cf_projects_changed')).toBe(false);
    for (const c of [pc, phone, stranger]) c.ws.close();
  });

  it('hands an interjection that missed the turn to one device only and tells the others', async () => {
    const sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    const phone = await client(secretA, true);
    const pc = await client(secretA);
    const idle = await client(secretA, true); // 最后连上，但没打开这个对话
    for (const c of [phone, pc, idle]) await c.next((f) => f.kind === 'cf_hello');
    for (const c of [phone, pc]) {
      c.ws.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId, lastSeq: 0 }] }));
      await c.next((f) => f.kind === 'chat_subscribed' && f.sessionId === sessionId);
    }
    expect(gateway.hub.fallbackInterject(gateway.state.keys()[0]!.id, sessionId, { kind: 'cf_interject_fallback', sessionId, clientMessageIds: ['x1'], content: '补充' })).toBe(true);
    expect((await pc.next((f) => f.kind === 'cf_interject_fallback')).content).toBe('补充');
    const told = await phone.next((f) => f.kind === 'cf_interject_fallback');
    expect(told.clientMessageIds).toEqual(['x1']);
    expect(told.content).toBeUndefined();
    expect(idle.frames.some((f) => f.kind === 'cf_interject_fallback')).toBe(false);
    for (const c of [phone, pc, idle]) c.ws.close();
  });

  it('pushes the cached server quota to clients when they connect and whenever it is read', async () => {
    const view = { state: 'available', fiveHourUsed: 30, sevenDayUsed: 40, at: Date.now() };
    (gateway.quota as unknown as { cache: unknown }).cache = view;
    const a = await client(secretA);
    expect((await a.next((f) => f.kind === 'cf_quota')).quota).toEqual(view);
    const b = await client(secretB, true);
    await b.next((f) => f.kind === 'cf_quota');
    // 一次查询的结果推给所有在线客户端（不分 Key）
    a.frames.length = 0;
    b.frames.length = 0;
    gateway.hub.broadcast({ kind: 'cf_quota', quota: { ...view, fiveHourUsed: 31 } });
    expect(((await a.next((f) => f.kind === 'cf_quota')).quota as { fiveHourUsed: number }).fiveHourUsed).toBe(31);
    expect(((await b.next((f) => f.kind === 'cf_quota')).quota as { fiveHourUsed: number }).fiveHourUsed).toBe(31);
    expect(gateway.hub.anyOnline()).toBe(true);
    a.ws.close();
    b.ws.close();
  });

  it('queries quota only when someone asks for it (manager, or a client\'s button), never automatically, and removes the project the query leaves behind', async () => {
    const probe = gateway.quota as unknown as { opts: { runner?: () => Promise<unknown> }; checkedAt: number };
    let runs = 0;
    probe.opts.runner = async () => (runs++, { state: 'available', fiveHourUsed: 12, sevenDayUsed: 34, at: Date.now() });
    // 客户端（包括旧客户端带 refresh=1）只读缓存
    const before = (await api(secretA, 'GET', '/v1/quota?refresh=1')).body as { fiveHourUsed?: number };
    expect(runs).toBe(0);
    expect(gateway.manage({ op: 'status' })).toHaveProperty('quota');
    // 管理端：不带 refresh 也只读缓存；带 refresh 才查询
    expect(await gateway.manageAsync({ op: 'quota' })).toEqual(gateway.quota.peek() ?? null);
    expect(runs).toBe(0);
    probe.checkedAt = 0;
    expect(await gateway.manageAsync({ op: 'quota', refresh: true })).toMatchObject({ fiveHourUsed: 12 });
    expect(runs).toBe(1);
    expect(((await api(secretA, 'GET', '/v1/quota')).body as { fiveHourUsed: number }).fiveHourUsed).toBe(12);
    expect(before.fiveHourUsed).not.toBe(12);
    // 客户端手动点"查询额度"：查一次并推给所有在线客户端（20 秒内重复点不再查）
    const a = await client(secretA);
    const b = await client(secretB);
    await a.next((f) => f.kind === 'cf_hello');
    await b.next((f) => f.kind === 'cf_hello');
    a.frames.length = 0;
    b.frames.length = 0;
    probe.checkedAt = 0;
    probe.opts.runner = async () => (runs++, { state: 'available', fiveHourUsed: 56, sevenDayUsed: 34, at: Date.now() });
    const refreshed = (await api(secretA, 'POST', '/v1/quota/refresh')).body as { fiveHourUsed: number; codex?: unknown };
    expect(refreshed.fiveHourUsed).toBe(56);
    // Codex 的额度在同一次刷新里经 app-server 读出（按 limitId=codex 的那一组）
    expect(refreshed.codex).toMatchObject({ state: 'available', primaryUsed: 25, primaryWindowMins: 300, primaryResetsAt: 1900000000_000, secondaryUsed: 40, secondaryWindowMins: 10080, plan: 'plus' });
    expect(runs).toBe(2);
    expect(((await b.next((f) => f.kind === 'cf_quota' && (f.quota as { fiveHourUsed?: number }).fiveHourUsed === 56)).quota as { fiveHourUsed: number }).fiveHourUsed).toBe(56);
    await a.next((f) => f.kind === 'cf_quota' && (f.quota as { fiveHourUsed?: number }).fiveHourUsed === 56);
    await api(secretB, 'POST', '/v1/quota/refresh');
    expect(runs).toBe(2);
    expect(gateway.manage({ op: 'status' })).toMatchObject({ quota: { fiveHourUsed: 56 } });
    a.ws.close();
    b.ws.close();
    // 查询留下的项目：只删查询目录对应的那个，以及以前定时查询留下的 /tmp/safe-code-usage-*；Key 名下的项目不动
    const probeDir = join(gateway.config.stateDir, 'usage-probe');
    projects.push({ projectId: 'probe', path: probeDir, displayName: 'usage-probe' });
    projects.push({ projectId: 'old1', path: '/tmp/safe-code-usage-abc', displayName: 'x' });
    projects.push({ projectId: 'old2', path: '/tmp/safe-code-usage-def', displayName: 'y' });
    deletedProjects.length = 0;
    expect(await gateway.removeProbeProjects(probeDir, 0)).toBe(1);
    expect(deletedProjects).toEqual(['probe:force']);
    expect(await gateway.manageAsync({ op: 'quota.cleanupLegacy' })).toEqual({ removed: 2 });
    expect(deletedProjects).toEqual(['probe:force', 'old1:force', 'old2:force']);
    expect(projects.some((p) => p.path.startsWith('/tmp/safe-code-usage-') || p.path === probeDir)).toBe(false);
    expect(projects.length).toBeGreaterThan(0);
  });

  it('sends history pages compressed and without tool output the interface never shows', async () => {
    const res = await fetch(`${base}/v1/sessions/${sessionA}/messages?limit=7`, { headers: { authorization: 'Bearer ' + secretA, 'accept-encoding': 'gzip' } });
    expect(res.headers.get('content-encoding')).toBe('gzip');
    const page = (await res.json()) as { messages: Array<{ content?: string; toolInput?: { command?: string; plan?: string }; toolResult?: { content: string } }> };
    // 正文照旧完整；工具的参数和输出截到 4000 字以内，并注明原长度；计划这类界面完整显示的不截
    expect(page.messages[0]!.content).toHaveLength(50_000);
    expect(page.messages[1]!.toolResult!.content.length).toBeLessThanOrEqual(4000);
    expect(page.messages[1]!.toolResult!.content).toContain('共 50000 字');
    expect(page.messages[1]!.toolInput!.command!.length).toBeLessThanOrEqual(4000);
    expect(page.messages[2]!.toolInput!.plan).toHaveLength(50_000);
    // 不接受压缩的旧客户端照旧收到原文
    const plain = await new Promise<{ encoding?: string; body: string }>((resolve, reject) => {
      httpsGet(`${base}/v1/sessions/${sessionA}/messages?limit=7`, { headers: { authorization: 'Bearer ' + secretA }, rejectUnauthorized: false }, (r) => {
        let body = '';
        r.on('data', (c) => (body += c));
        r.on('end', () => resolve({ encoding: r.headers['content-encoding'], body }));
      }).on('error', reject);
    });
    expect(plain.encoding).toBeUndefined();
    expect(JSON.parse(plain.body).messages).toHaveLength(3);
  });

  it('compresses chat traffic for clients that support it and still serves those that do not', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    expect(a.ws.extensions).toContain('permessage-deflate');
    const plain = new WebSocket(base.replace('https', 'wss') + '/v1/ws?client=mobile', { headers: { authorization: 'Bearer ' + secretA }, perMessageDeflate: false });
    const hello = await new Promise<Frame>((r, no) => (plain.once('message', (d) => r(JSON.parse(String(d)) as Frame)), plain.once('error', no)));
    expect(plain.extensions).toBe('');
    expect(hello.kind).toBe('cf_hello');
    a.ws.close();
    plain.close();
  });

  it('allows one computer per key (the newest wins) while phones are unlimited', async () => {
    const first = await client(secretA);
    await first.next((f) => f.kind === 'cf_hello');
    const kicked = new Promise<number>((r) => first.ws.once('close', (code) => r(code)));
    const second = await client(secretA);
    await second.next((f) => f.kind === 'cf_hello');
    expect(await kicked).toBe(4002);
    const phone = await client(secretA, true);
    await phone.next((f) => f.kind === 'cf_hello');
    await new Promise((r) => setTimeout(r, 200));
    expect(second.ws.readyState).toBe(WebSocket.OPEN);
    expect(phone.ws.readyState).toBe(WebSocket.OPEN);
    second.ws.close();
    phone.ws.close();
  });

  it('lets the phone direct the computer when it is online, and says so when it is not', async () => {
    const pc = await client(secretA);
    await pc.next((f) => f.kind === 'cf_hello');
    pc.ws.send(JSON.stringify({ type: 'cf.host.register', username: 'me', hostname: 'MY-PC', hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' }));
    await pc.next((f) => f.kind === 'cf_host_ready');
    const phone = await client(secretA, true);
    await phone.next((f) => f.kind === 'cf_hello');
    const seen = async (id: string) => {
      const sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
      phone.frames.length = 0;
      phone.ws.send(JSON.stringify({ type: 'chat.send', sessionId, content: '看看项目', clientMessageId: id }));
      const text = String((await phone.next((f) => f.kind === 'stream_delta')).contentSeen);
      await phone.next((f) => f.kind === 'complete');
      return text;
    };
    // 电脑在线：手机发的消息同样附上本机说明，Claude 会通过 SSH 操作电脑上的项目文件夹
    const online = await seen('remote1');
    expect(online).toContain('本机是 MY-PC');
    expect(online).toContain('ssh -F ');
    // 电脑下线：告诉 Claude 这次操作不了电脑
    const gone = new Promise((r) => pc.ws.once('close', r));
    pc.ws.close();
    await gone;
    await new Promise((r) => setTimeout(r, 100));
    const offline = await seen('remote2');
    expect(offline).toContain('电脑当前不在线');
    expect(offline).not.toContain('ssh -F ');
    phone.ws.close();
  });

  it('treats a session with only background work left as still working: interjections wait instead of starting a new turn', async () => {
    const sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    backgroundOnly.add(sessionId);
    await gateway.reconcileNow();
    expect((await api(secretA, 'GET', '/v1/running')).body.running).toContainEqual({ sessionId, projectId: projectA, background: true, tasks: [{ taskId: 'bg-1', taskType: 'local_bash', description: 'npm test', startedAt: 1 }] });
    expect((await api(secretB, 'GET', '/v1/running')).body.running.map((r: any) => r.sessionId)).not.toContain(sessionId);
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'cf.interject', sessionId, content: '后台跑完后顺便总结一下', clientMessageId: 'bgi1' }));
    await a.next((f) => f.kind === 'cf_interject_queued' && f.clientMessageId === 'bgi1');
    await new Promise((r) => setTimeout(r, 600));
    expect(a.frames.some((f) => f.kind === 'cf_interject_fallback')).toBe(false);
    // 后台任务结束且 Claude 没有再开一轮：会话彻底空闲后改作下一条消息
    backgroundOnly.delete(sessionId);
    await gateway.reconcileNow();
    expect((await a.next((f) => f.kind === 'cf_interject_fallback', 4000)).content).toBe('后台跑完后顺便总结一下');
    a.ws.close();
  });

  it('sends now by stopping the running turn first, then sending as a normal message', async () => {
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'hold', clientMessageId: 'sn0' }));
    await a.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'sn0');
    a.ws.send(JSON.stringify({ type: 'cf.sendNow', sessionId: sessionA, content: '换个方向', clientMessageId: 'sn1', options: { model: 'opus' } }));
    await a.next((f) => f.kind === 'cf_sendnow_stopping' && f.clientMessageId === 'sn1');
    // 先停：CloudCLI 收到停止并结束这一轮
    expect((await a.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'sn1', 6000)).sessionId).toBe(sessionA);
    expect(aborts).toContain(sessionA);
    // 再发：新消息作为普通消息到达 CloudCLI
    const delta = await a.next((f) => f.kind === 'stream_delta' && String(f.contentSeen).startsWith('换个方向'), 4000);
    expect(delta.sessionId).toBe(sessionA);
    // 重连后重发同一条"立即发送"：不会再停一次、发一次
    a.ws.send(JSON.stringify({ type: 'cf.sendNow', sessionId: sessionA, content: '换个方向', clientMessageId: 'sn1' }));
    expect((await a.next((f) => f.kind === 'cf_duplicate' && f.clientMessageId === 'sn1')).sessionId).toBe(sessionA);
    await a.next((f) => f.kind === 'complete' && f.sessionId === sessionA && !f.aborted);
    a.ws.close();
  });

  it('sends now right away when only background work is left: the tasks are stopped and the new turn takes over', async () => {
    const sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    backgroundOnly.add(sessionId);
    stubbornTasks.add(sessionId);
    stoppedTasks.length = 0;
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    const started = Date.now();
    a.ws.send(JSON.stringify({ type: 'cf.sendNow', sessionId, content: '别等了', clientMessageId: 'snbg' }));
    // 不等后台任务真的停下（CloudCLI 开始新的一轮时会自己接管），也不会被当成"停不下来"而丢掉这条消息
    await a.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'snbg', 3000);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(stoppedTasks).toContain(`${sessionId}:bg-1`);
    expect(a.frames.some((f) => f.kind === 'protocol_error' && f.clientMessageId === 'snbg')).toBe(false);
    stubbornTasks.delete(sessionId);
    backgroundOnly.delete(sessionId);
    a.ws.close();
  });

  it('re-sends a background task stop CloudCLI ignores, then stops the whole session when it was the last task', async () => {
    const sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    backgroundOnly.add(sessionId);
    stubbornTasks.add(sessionId);
    stoppedTasks.length = 0;
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.stop-task', sessionId, taskId: 'bg-1' }));
    // 复查后重发，最后交给停止兜底（测试环境里找不到 Claude 进程，最终报告失败）
    expect((await a.next((f) => f.kind === 'cf_stop_status' && f.sessionId === sessionId && f.state === 'stopping', 3000)).sessionId).toBe(sessionId);
    expect(stoppedTasks.filter((x) => x === `${sessionId}:bg-1`).length).toBeGreaterThanOrEqual(3);
    await a.next((f) => f.kind === 'cf_stop_status' && f.sessionId === sessionId && f.state === 'failed', 4000);
    // CloudCLI 恢复正常后：停一次就停了，不再复查重发
    stubbornTasks.delete(sessionId);
    stoppedTasks.length = 0;
    a.ws.send(JSON.stringify({ type: 'chat.stop-task', sessionId, taskId: 'bg-1' }));
    await new Promise((r) => setTimeout(r, 500));
    expect(stoppedTasks).toEqual([`${sessionId}:bg-1`]);
    a.ws.close();
  });

  it('tells the client which message CloudCLI refused because another turn was already running', async () => {
    const sessionId = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    busyElsewhere.add(sessionId);
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId, content: '你好', clientMessageId: 'rip1' }));
    const refused = await a.next((f) => f.kind === 'protocol_error' && f.code === 'RUN_IN_PROGRESS');
    expect(refused.clientMessageId).toBe('rip1');
    busyElsewhere.delete(sessionId);
    gateway.admission.release(sessionId);
    a.ws.close();
  });

  it('stops background-only work too when a key stops everything, but never another key\'s', async () => {
    const mine = (await api(secretA, 'POST', '/v1/sessions', { projectId: projectA })).body.sessionId;
    backgroundOnly.add(mine);
    backgroundOnly.add(sessionB);
    stoppedTasks.length = 0;
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'cf.stopAll', requestId: 'bgstop' }));
    await a.next((f) => f.kind === 'cf_stopped' && f.requestId === 'bgstop');
    const end = Date.now() + 4000;
    while (!stoppedTasks.includes(`${mine}:bg-1`) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    expect(stoppedTasks).toContain(`${mine}:bg-1`);
    expect(stoppedTasks.some((x) => x.startsWith(sessionB + ':'))).toBe(false);
    backgroundOnly.delete(sessionB);
    a.ws.close();
  });

  it('tunnels TCP connections on the VPS to the client machine over its main connection', async () => {
    // "客户端电脑上的 sshd"：一个回显服务
    const echo = createTcpServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()));
    const echoPort = (echo.address() as { port: number }).port;
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'cf.host.register', username: 'me', hostname: 'MY-PC', hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' }));
    const ready = await a.next((f) => f.kind === 'cf_host_ready');
    // 客户端：收到开流通知就连本机服务，数据经同一条主连接以二进制帧收发（前 16 字节是数据流编号）
    const locals = new Map<string, ReturnType<typeof connect>>();
    let closedByGateway = 0;
    a.ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        const buf = raw as Buffer;
        locals.get(buf.subarray(0, 16).toString('hex'))?.write(buf.subarray(16));
        return;
      }
      const f = JSON.parse(String(raw)) as Frame;
      if (f.kind === 'cf_tunnel_close') {
        closedByGateway++;
        locals.get(f.streamId as string)?.end();
        return;
      }
      if (f.kind !== 'cf_tunnel_open') return;
      const id = String(f.streamId);
      const local = connect(echoPort, '127.0.0.1', () => a.ws.send(JSON.stringify({ type: 'cf.tunnel.ready', streamId: id })));
      locals.set(id, local);
      local.on('data', (d) => a.ws.send(Buffer.concat([Buffer.from(id, 'hex'), d])));
    });
    // 服务器上的 ssh：连网关为这把 Key 分配的回环端口；两条同时进行，数据各走各的
    const roundTrip = (text: string) =>
      new Promise<string>((resolve, reject) => {
        const s = connect(Number(ready.port), '127.0.0.1', () => s.write(text));
        let got = '';
        s.on('data', (d) => {
          got += String(d);
          if (got.length >= text.length) (resolve(got), s.end());
        });
        s.on('error', reject);
        setTimeout(() => reject(new Error('tunnel timeout')), 5000);
      });
    const big = 'x'.repeat(300_000);
    const [one, two] = await Promise.all([roundTrip('ping-through-tunnel'), roundTrip(big)]);
    expect(one).toBe('ping-through-tunnel');
    expect(two).toBe(big);
    // ssh 那一侧关闭时通知客户端关掉本机连接
    const end = Date.now() + 3000;
    while (closedByGateway < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(closedByGateway).toBe(2);
    // 另一把 Key 不能往这些数据流里塞数据（编号对不上它的连接）
    const b = await client(secretB);
    await b.next((f) => f.kind === 'cf_hello');
    b.ws.send(Buffer.concat([Buffer.alloc(16), Buffer.from('intrusion')]));
    // 已没有单独的回连通道入口
    const old = new WebSocket(base.replace('https', 'wss') + '/v1/tunnel?stream=x', { headers: { authorization: 'Bearer ' + secretA } });
    expect(await new Promise((r) => old.on('unexpected-response', (_q, res) => r(res.statusCode)))).toBe(404);
    a.ws.close();
    b.ws.close();
    echo.close();
  });

  it('uploads attachments and only lets a key send its own uploads', async () => {
    const res = await fetch(base + '/v1/assets?name=shot.png&type=image/png', { method: 'POST', headers: { authorization: 'Bearer ' + secretA }, body: Buffer.from('fakepng') });
    expect(res.status).toBe(201);
    const own = (await res.json()) as { path: string; kind: string };
    expect(own.kind).toBe('image');
    const theirs = (await (await fetch(base + '/v1/assets?name=x.txt&type=text/plain', { method: 'POST', headers: { authorization: 'Bearer ' + secretB }, body: Buffer.from('b') })).json()) as { path: string; kind: string };
    expect(theirs.kind).toBe('file');
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'look', options: { images: [{ path: own.path }, { path: theirs.path }, { path: '/etc/passwd' }] }, clientMessageId: 'att-1' }));
    const delta = await a.next((f) => f.kind === 'stream_delta' && Array.isArray(f.imagesSeen));
    expect(delta.imagesSeen).toEqual([own.path]);
    await a.next((f) => f.kind === 'complete');
    a.ws.close();
  });

  it('serves a key its own uploaded images as thumbnails, 404 once cleaned up', async () => {
    const me = (await (await fetch(base + '/v1/me', { headers: { authorization: 'Bearer ' + secretA } })).json()) as { keyId: string };
    const png = join(mkdtempSync(join(tmpdir(), 'cfgw-assets-')), 'shot.png');
    writeFileSync(png, Buffer.from('fakepng'));
    gateway.uploads.set(png, { keyId: me.keyId, at: Date.now(), name: 'shot.png' });
    const get = (secret: string, p: string) => fetch(base + '/v1/assets/image?path=' + encodeURIComponent(p), { headers: { authorization: 'Bearer ' + secret } });
    const ok = await get(secretA, png);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { dataUrl: string }).dataUrl).toBe('data:image/png;base64,' + Buffer.from('fakepng').toString('base64'));
    // 别的 Key、没登记过的路径都取不到
    expect((await get(secretB, png)).status).toBe(404);
    expect((await get(secretA, '/etc/passwd')).status).toBe(404);
    // 到期被清理后 404，客户端改显示文件图标
    unlinkSync(png);
    expect((await get(secretA, png)).status).toBe(404);
  });

  it('serves images an AI reply points to, only within the key\'s own conversation', async () => {
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('x')]);
    mkdirSync(join(cloudRootDir, 'tmp'), { recursive: true });
    writeFileSync(join(cloudRootDir, 'tmp', '截图.png'), png);
    const get = (secret: string, qs: string) => api(secret, 'GET', `/v1/sessions/${sessionA}/image?${qs}`);
    const path = 'path=' + encodeURIComponent('/tmp/截图.png');
    const first = await get(secretA, path);
    expect(first).toMatchObject({ status: 200, body: { dataUrl: 'data:image/png;base64,' + png.toString('base64') } });
    expect((await get(secretA, `${path}&known=${first.body.tag}`)).body).toEqual({ same: true, tag: first.body.tag });
    expect((await get(secretB, path)).status).toBe(404);
    expect((await get(secretA, 'path=/tmp/none.png')).status).toBe(404);
    expect((await get(secretA, '')).status).toBe(404);
  });

  it('replaces Claude history images with paths so a reload does not download them again', async () => {
    const me = (await (await fetch(base + '/v1/me', { headers: { authorization: 'Bearer ' + secretA } })).json()) as { keyId: string };
    const png = join(mkdtempSync(join(tmpdir(), 'cfgw-assets-')), 'up.png');
    writeFileSync(png, UPLOADED_PNG);
    gateway.uploads.set(png, { keyId: me.keyId, at: Date.now(), name: '截图.png', digest: imageDigest(UPLOADED_PNG.toString('base64')) });
    const page = (await api(secretA, 'GET', `/v1/sessions/${sessionA}/messages?limit=9`)).body as { messages: Array<{ images: Array<{ data?: string; path?: string; name?: string }> }> };
    const [own, other, svg] = page.messages[0]!.images;
    // 自己上传、还在的图：给原路径（客户端刚发时已有预览）
    expect(own).toEqual({ name: '截图.png', path: png });
    // 其余的图：网关存一份，只给路径
    expect(other!.data).toBeUndefined();
    expect(other!.path).toMatch(/^cf-history\/[0-9a-f]{64}\.jpg$/);
    // 不认得的格式照旧
    expect(svg).toEqual({ data: 'data:image/svg+xml;base64,PHN2Zy8+' });
    const get = (p: string) => fetch(base + '/v1/assets/image?path=' + encodeURIComponent(p), { headers: { authorization: 'Bearer ' + secretA } });
    const res = await get(other!.path!);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { dataUrl: string }).dataUrl).toBe('data:image/jpeg;base64,' + Buffer.from('other-jpg').toString('base64'));
    expect((await get('cf-history/../cert.pem')).status).toBe(404);
    expect((await get('cf-history/' + '0'.repeat(64) + '.png')).status).toBe(404);
    // 上传的文件清理掉之后，同一张图改由网关存一份
    unlinkSync(png);
    const again = (await api(secretA, 'GET', `/v1/sessions/${sessionA}/messages?limit=9`)).body as typeof page;
    expect(again.messages[0]!.images[0]!.path).toMatch(/^cf-history\/[0-9a-f]{64}\.png$/);
    expect(again.messages[0]!.images[0]!.name).toBe('图片');
  });

  it('reads huge Claude conversations itself instead of asking CloudCLI', async () => {
    const provider = 'prov-' + sessionA;
    const dir = join(claudeProjectsDir, encodeProjectDir(sessions.get(sessionA)!));
    const file = join(dir, provider + '.jsonl');
    mkdirSync(dir, { recursive: true });
    const line = (i: number, content: unknown, role = 'assistant') => JSON.stringify({ type: role, uuid: 'big' + i, sessionId: provider, timestamp: new Date(1_800_000_000_000 + i * 1000).toISOString(), message: { role, model: 'claude-opus-5-6', content, usage: { input_tokens: 10, output_tokens: 5 } } }) + '\n';
    type Page = { messages: Array<{ id: string; sessionId: string; content?: string; images?: Array<{ path?: string; data?: string }> }>; hasMore: boolean; tokenUsage: { used: number; total: number } };
    const read = async (qs: string, secret = secretA) => (await api(secret, 'GET', `/v1/sessions/${sessionA}/messages?${qs}`)) as { status: number; body: Page };
    const png = Buffer.from('big-png').toString('base64');

    // 小文件：照旧由 CloudCLI 读
    writeFileSync(file, line(0, '小'));
    historyAsked.length = 0;
    expect((await read('limit=3')).body.messages[0]!.content).toBe('hello');
    expect(historyAsked).toEqual([sessionA]);

    historyAsked.length = 0;
    writeFileSync(file, Array.from({ length: 300 }, (_, i) => line(i, '回答' + i)).join('') + line(300, [{ type: 'text', text: '看图' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }], 'user') + line(301, '完'));
    const page = await read('limit=3');
    expect(page.status).toBe(200);
    expect(page.body.messages.map((m) => m.id)).toEqual(['big299', 'big300_text_0', 'big301']);
    expect(page.body.messages[0]!.sessionId).toBe(sessionA);
    expect(page.body.messages[1]!.images![0]!.path).toMatch(/^cf-history\/[0-9a-f]{64}\.png$/);
    expect(page.body.messages[1]!.images![0]!.data).toBeUndefined();
    expect(page.body).toMatchObject({ hasMore: true, tokenUsage: { used: 15 } });
    expect((await read('limit=3&offset=3')).body.messages.at(-1)!.content).toBe('回答298');
    // 不带条数：最多 500 条；别的 Key 看不到
    expect((await read('')).body.messages).toHaveLength(302);
    expect((await read('limit=3', secretB)).status).toBe(404);
    expect((await api(secretA, 'GET', `/v1/sessions/${sessionA}/token-usage`)).body).toMatchObject({ used: 15 });

    // 读不了：报错，绝不退回 CloudCLI
    const broken = gateway as unknown as { bigHistory: { page: unknown } };
    const original = broken.bigHistory.page;
    broken.bigHistory.page = () => Promise.reject(new Error('EIO'));
    expect((await read('limit=3')).status).toBe(503);
    broken.bigHistory.page = original;
    expect(historyAsked).toEqual([]);
    unlinkSync(file);
  });

  it('sends Word attachments as the original file only', async () => {
    const res = await fetch(base + '/v1/assets?name=' + encodeURIComponent('报告.docx') + '&type=application/vnd.openxmlformats-officedocument.wordprocessingml.document', { method: 'POST', headers: { authorization: 'Bearer ' + secretA }, body: Buffer.from('PK fake docx') });
    const rec = (await res.json()) as { path: string; name: string };
    const a = await client(secretA);
    await a.next((f) => f.kind === 'cf_hello');
    a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sessionA, content: 'read', options: { files: [{ path: rec.path, name: '报告.docx' }] }, clientMessageId: 'att-docx' }));
    const delta = await a.next((f) => f.kind === 'stream_delta' && Array.isArray(f.filesSeen) && (f.filesSeen as unknown[]).length > 0);
    expect(delta.filesSeen).toEqual(['报告.docx']);
    await a.next((f) => f.kind === 'complete');
    a.ws.close();
  });

  it('accepts the key in the websocket subprotocol (iPhone web version)', async () => {
    const url = base.replace('https', 'wss') + '/v1/ws?client=mobile';
    const ws = new WebSocket(url, ['smartrouter', 'key.' + secretA]);
    const hello = await new Promise<Frame>((resolve, reject) => {
      ws.once('message', (raw) => resolve(JSON.parse(String(raw)) as Frame));
      ws.once('unexpected-response', (_q, r) => reject(new Error('status ' + r.statusCode)));
    });
    expect(ws.protocol).toBe('smartrouter');
    expect(hello.kind).toBe('cf_hello');
    ws.close();
    const bad = new WebSocket(url, ['smartrouter', 'key.' + 'x'.repeat(43)]);
    expect(await new Promise((r) => bad.once('unexpected-response', (_q, res) => r(res.statusCode)))).toBe(401);
  });

  it('runs Antigravity conversations in the gateway itself, kept to their key like the others', async () => {
    const idA = gateway.state.byDigest(digestOf(secretA))!.id;
    // A 现在只开通了 Claude 与 Codex
    const denied = await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'agy' });
    expect(denied.status).toBe(403);
    expect(denied.body.error.message).toBe('这把 Key 没有开通 Antigravity，请联系管理员');
    // 旧客户端（不带 agy=1）看不到这一家
    expect(((await api(secretA, 'GET', '/v1/providers')).body.providers as Array<{ id: string }>).map((p) => p.id)).toEqual(['claude', 'codex']);
    gateway.manage({ op: 'keys.update', id: idA, providers: ['claude', 'codex', 'agy'] });
    try {
      const listed = (await api(secretA, 'GET', '/v1/providers?agy=1')).body.providers as Array<{ id: string; ready: boolean }>;
      expect(listed.map((p) => [p.id, p.ready])).toEqual([
        ['claude', true],
        ['codex', true],
        ['agy', true],
      ]);
      const created = await api(secretA, 'POST', '/v1/sessions', { projectId: projectA, provider: 'agy' });
      expect(created.status).toBe(201);
      const sid = created.body.sessionId as string;
      expect(sid).toMatch(/^agy-/);
      expect((await api(secretA, 'GET', '/v1/models?provider=agy')).body.models.OPTIONS[0].value).toBe('gemini-4-neon');
      // 不经 CloudCLI 也出现在项目的对话列表里
      const page = (await api(secretA, 'GET', `/v1/projects/${projectA}/sessions?limit=50&offset=0`)).body as { sessions: Array<{ id: string; provider: string }> };
      expect(page.sessions.find((x) => x.id === sid)?.provider).toBe('agy');

      const a = await client(secretA);
      await a.next((f) => f.kind === 'cf_hello');
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sid, content: 'say hello', clientMessageId: 'gem-1', options: { model: 'gemini-4-neon', effort: 'low' } }));
      await a.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'gem-1');
      expect((await a.next((f) => f.kind === 'tool_use' && f.sessionId === sid)).toolName).toBe('run_command');
      await a.next((f) => f.kind === 'complete' && f.sessionId === sid);
      const history = (await api(secretA, 'GET', `/v1/sessions/${sid}/messages?limit=50&offset=0`)).body as { messages: Array<{ kind: string; role?: string; content?: string }> };
      expect(history.messages[0]).toMatchObject({ kind: 'text', role: 'user', content: 'say hello' });
      expect(history.messages.at(-1)).toMatchObject({ kind: 'text', role: 'assistant', content: 'Done.' });
      expect(((await api(secretA, 'GET', '/v1/usage?days=7')).body.agy as { totals: { requests: number } }).totals.requests).toBe(1);
      const summary = (await gateway.manageAsync({ op: 'usage.summary', days: 7 })) as { keys: Array<{ id: string; agy: { totals: { requests: number } } }>; agy: { totals: { requests: number } } };
      expect(summary.keys.find((k) => k.id === idA)!.agy.totals.requests).toBe(1);
      expect(summary.agy.totals.requests).toBe(1);

      // 别的 Key 既看不到也发不了
      expect((await api(secretB, 'GET', `/v1/sessions/${sid}/messages`)).status).toBe(404);
      const b = await client(secretB);
      await b.next((f) => f.kind === 'cf_hello');
      b.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sid, content: 'steal' }));
      await b.next((f) => f.code === 'SESSION_NOT_OWNED');

      // 停止：一直不结束的一轮，点停止后结束，名额释放，可以接着发
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sid, content: 'hold on', clientMessageId: 'gem-2' }));
      await a.next((f) => f.kind === 'stream_delta' && f.sessionId === sid && f.content === 'working');
      expect(((await api(secretA, 'GET', '/v1/running')).body.running as Array<{ sessionId: string }>).map((r) => r.sessionId)).toContain(sid);
      a.ws.send(JSON.stringify({ type: 'chat.abort', sessionId: sid }));
      expect((await a.next((f) => f.kind === 'complete' && f.sessionId === sid && f.aborted === true)).aborted).toBe(true);
      a.ws.send(JSON.stringify({ type: 'chat.send', sessionId: sid, content: 'plain', clientMessageId: 'gem-3' }));
      await a.next((f) => f.kind === 'cf_dispatched' && f.clientMessageId === 'gem-3');
      await a.next((f) => f.kind === 'text' && f.sessionId === sid && f.content === 'ok');
      // 定时消息暂不支持
      expect((await api(secretA, 'POST', `/v1/sessions/${sid}/scheduled`, { content: 'x', scheduledFor: new Date(Date.now() + 3_600_000).toISOString() })).status).toBe(400);
      // 改名与删除
      await api(secretA, 'PUT', `/v1/sessions/${sid}`, { summary: '双子座' });
      const renamed = (await api(secretA, 'GET', `/v1/projects/${projectA}/sessions?limit=50&offset=0`)).body.sessions as Array<{ id: string; summary: string }>;
      expect(renamed.find((x) => x.id === sid)?.summary).toBe('双子座');
      await api(secretA, 'DELETE', `/v1/sessions/${sid}`);
      expect(((await api(secretA, 'GET', `/v1/projects/${projectA}/sessions?limit=50&offset=0`)).body.sessions as Array<{ id: string }>).some((x) => x.id === sid)).toBe(false);
      a.ws.close();
      b.ws.close();
    } finally {
      gateway.manage({ op: 'keys.update', id: idA, providers: ['claude', 'codex'] });
    }
  });
});
