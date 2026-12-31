import { mkdirSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { adminSocketPath } from './cert.js';
import { Gateway, log, type GatewayConfig } from './server.js';
import { GATEWAY_VERSION } from './version.js';
import { atomicWrite, digestOf, newSecret } from './state.js';

/**
 * 用法：
 *   claudefans-gateway.mjs init  --config <path>                    创建状态与工作目录（证书由 serve 向 Let's Encrypt 申请）
 *   claudefans-gateway.mjs serve --config <path>
 *   claudefans-gateway.mjs admin --config <path> '<json>'          调用管理通道
 *   claudefans-gateway.mjs issue --config <path> --origin https://ip [--note 备注]
 *        在服务器上直接签发一把 Key（调试用；正式流程由管理端本地生成秘密，只把摘要发给网关）
 */
const args = process.argv.slice(2);
const command = args[0];
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function loadConfig(): GatewayConfig {
  const path = option('--config');
  if (!path) throw new Error('缺少 --config');
  return JSON.parse(readFileSync(path, 'utf8')) as GatewayConfig;
}

/**
 * 接入凭证（0.18.0 起）：cf2. + base64url(JSON)。u=网关地址（https://IP），k=秘密，n=服务器名称。
 * 客户端只信任 Let's Encrypt 的根证书，并核对证书写的正是这个 IP；Key 里不再携带证书。
 */
export function makeTicket(origin: string, secret: string, name = ''): string {
  return 'cf2.' + Buffer.from(JSON.stringify({ u: origin, k: secret, n: name })).toString('base64url');
}

function adminCall(stateDir: string, request: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = connect(adminSocketPath(stateDir));
    let data = '';
    socket.setTimeout(30_000, () => socket.destroy(new Error('管理通道超时')));
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', (chunk) => (data += chunk));
    socket.on('end', () => {
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('管理通道返回无效数据'));
      }
    });
    socket.on('error', (error) => reject(new Error('无法连接网关管理通道：' + error.message)));
  });
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

async function main() {
  if (command === 'version') {
    console.log(GATEWAY_VERSION);
    return;
  }
  const config = loadConfig();
  if (command === 'init') {
    mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(config.workRoot, { recursive: true, mode: 0o755 });
    console.log(JSON.stringify({ ok: true }));
    return;
  }
  if (command === 'serve') {
    const gateway = new Gateway(config);
    await gateway.start();
    const shutdown = () => {
      log('收到停止信号，正在退出');
      const exit = () => process.exit(0);
      setTimeout(exit, 3_000).unref();
      // 至少留 500 毫秒让断开连接的通知发出去
      void Promise.all([gateway.stop(), new Promise((r) => setTimeout(r, 500))]).then(exit, exit);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
    return;
  }
  if (command === 'admin') {
    // 请求可放在参数里，也可经标准输入传入（管理端经 SSH 调用时用后者，避免命令行转义问题）
    const inline = args.filter((a, i) => i > 0 && !a.startsWith('--') && args[i - 1] !== '--config').pop();
    const request = inline ?? (process.stdin.isTTY ? '{}' : (await readStdin()).trim() || '{}');
    console.log(JSON.stringify(await adminCall(config.stateDir, JSON.parse(request))));
    return;
  }
  if (command === 'issue') {
    const origin = option('--origin');
    if (!origin || !/^https:\/\/[^/\s]+$/.test(origin)) throw new Error('缺少 --origin https://ip');
    const secret = newSecret();
    const reply = (await adminCall(config.stateDir, { op: 'keys.issue', digest: digestOf(secret), note: option('--note') ?? '' })) as { value?: { id: string }; error?: string };
    if (reply.error) throw new Error(reply.error);
    const out = option('--out');
    const ticket = makeTicket(origin, secret, option('--name') ?? '');
    if (out) atomicWrite(out, ticket + '\n');
    else console.log(ticket);
    console.error(`Key ID: ${reply.value!.id}`);
    return;
  }
  throw new Error('未知命令：' + command);
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exit(1);
});
