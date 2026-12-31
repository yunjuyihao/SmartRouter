import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWrite, type HostRecord } from './state.js';

/** 每把 Key 一套：服务器上的 Claude 用它经回连通道 SSH 登录客户端电脑。 */
export class HostSsh {
  constructor(readonly root = join(homedir(), '.ssh', 'claudefans-hosts')) {}

  alias(keyId: string): string {
    return 'cf-' + keyId.slice(0, 8);
  }

  dir(keyId: string): string {
    if (!/^[a-f0-9]{16}$/.test(keyId)) throw new Error('Key ID 无效');
    return join(this.root, keyId);
  }

  configPath(keyId: string): string {
    return join(this.dir(keyId), 'config');
  }

  /** 生成（或读取已有的）登录密钥，返回公钥一行。 */
  ensureKey(keyId: string): string {
    const dir = this.dir(keyId);
    mkdirSync(join(homedir(), '.ssh'), { recursive: true, mode: 0o700 });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(this.root, 0o700);
    const key = join(dir, 'id_ed25519');
    if (!existsSync(key)) {
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'claudefans-' + keyId, '-f', key], { stdio: 'ignore' });
    }
    return readFileSync(key + '.pub', 'utf8').trim();
  }

  /**
   * 写入 SSH 配置与已知主机：固定端口、固定主机指纹，指纹不符时拒绝连接。
   *
   * 开启连接复用（ControlMaster）：Claude 一次任务要跑几十条命令，不复用时每条命令都让客户端
   * 新开一条 WSS 连接再做一遍 SSH 握手——既慢（200 ms 延迟下每条多等 1 秒多），
   * 又会形成"大量新连接、开头都是 SSH 握手"的隧道特征。复用后十分钟内的命令共用一条连接。
   * 回连通道断开时网关会关掉对应的本地连接，主连接随之退出，不会留下失效的复用。
   * 套接字路径超过 Unix 套接字长度上限时 ssh 会直接报错，所以过长就不开复用。
   *
   * 超时放宽：电脑很卡时 Windows 的 sshd 要十几秒甚至更久才回应握手、心跳，
   * 原来的 15 秒连接超时、45 秒心跳判死会让远程控制在电脑卡顿时频繁失效。
   */
  write(keyId: string, host: HostRecord): void {
    const dir = this.dir(keyId);
    const alias = this.alias(keyId);
    atomicWrite(join(dir, 'known_hosts'), `${alias} ${host.hostKey}\n`);
    const config = [
      `Host ${alias}`,
      '  HostName 127.0.0.1',
      `  Port ${host.port}`,
      `  User "${host.username}"`,
      `  HostKeyAlias ${alias}`,
      `  IdentityFile ${join(dir, 'id_ed25519')}`,
      '  IdentitiesOnly yes',
      `  UserKnownHostsFile ${join(dir, 'known_hosts')}`,
      '  StrictHostKeyChecking yes',
      '  ConnectTimeout 60',
      '  ServerAliveInterval 20',
      '  ServerAliveCountMax 6',
      ...(muxPath(dir) ? ['  ControlMaster auto', `  ControlPath ${muxPath(dir)}`, '  ControlPersist 10m'] : []),
      '',
    ].join('\n');
    atomicWrite(join(dir, 'config'), config);
  }
}

/**
 * Windows 用户名可以含中文、空格、#、@、' 等字符（不能含 " \ 等）。
 * 配置里用户名放在双引号内，所以只拒绝引号、反斜杠、控制字符和首尾空白。
 */
export function validHostUser(username: string): boolean {
  return /^[^"\\\x00-\x1f\x7f]{1,64}$/.test(username) && username === username.trim();
}

/** 复用连接的控制套接字；路径过长（Linux 上限 108 字节）时返回 undefined。 */
export function muxPath(dir: string): string | undefined {
  const path = join(dir, 'cm');
  return Buffer.byteLength(path) <= 100 ? path : undefined;
}

/**
 * 服务器（VPS）硬盘不大：无论用户在电脑还是手机上，都温和地提醒 Claude 别在服务器上长期堆文件。
 * 语气只是建议——用户发来的附件由网关三天后自动清理，不需要 Claude 动手删。
 */
export const DISK_REMINDER =
  '这台服务器（VPS）的硬盘不大，不建议在服务器的 Linux 系统上长期存放大文件：临时生成的大文件和下载的资料，确定不再需要时可以顺手清理，需要保留的成果可以写进回复里。用户发来的附件（~/.cloudcli/assets 下）会在三天后自动清理，请不要手动删除它们。';

/** 服务器配置低、多人共用：重活会拖垮所有人的对话，明确禁止；该去哪里跑由调用处补上。 */
const NO_HEAVY_TASKS = '严禁在这台服务器（VPS）上运行 CPU 或内存密集的任务（例如编译、打包、大型测试、大批量数据处理）：它配置低、由多人共用，会拖慢甚至卡死所有人的对话。';
/** 见 memguard.ts：AI 只会看到命令被强制结束，告诉它原因，免得反复重试 */
const MEMORY_KILL = '占用内存过多的脚本会被服务器自动结束（退出码 137），遇到时不要原样重试。';

/**
 * Claude Code 的系统提示说输出显示在终端里，Claude 因此不太敢用公式和复杂排版。
 * 实际上 SmartRouter 客户端（电脑、手机）会像 Claude 桌面版一样渲染 Markdown 与 LaTeX，这里明确告诉它。
 * 说明附在用户消息后面、客户端也会渲染它，所以不写出成对的美元符号（否则会被画成公式）。
 */
export const RENDER_HINT = '你的回复会在 SmartRouter 图形界面里渲染（不是终端）：可以放心使用 Markdown，以及用美元符号包裹的 LaTeX 公式。';

/**
 * Claude Code 带着 claude.ai 的 Artifact 发布工具（以及 Claude Docs 文档连接器），系统提示还鼓励它把报告、文章发布成网页。
 * 用户只在 SmartRouter 里看回复，发布到 claude.ai 的内容用户看不到、也不需要，所以明确禁止，除非用户自己要求。
 */
export const NO_ARTIFACT_HINT = '不要把文章、报告、方案、页面等内容发布到 claude.ai（不要用 Artifact 发布工具，也不要用 Claude Docs 等 claude.ai 文档工具新建文档）：用户只在 SmartRouter 里看你的回复。内容直接写在回复里；需要保存成文件时，写到项目目录（或用户指定的位置）。只有用户明确要求发布到 claude.ai 时才这样做。';

/**
 * AI 回复里的图片由网关从服务器上读出来给客户端显示，电脑上的路径读不到，所以要先放到服务器上。
 * copy：图片在用户电脑上时怎么传过来（没有本机远程控制时省略）。
 */
const imageHint = (copy = '') =>
  `想让用户在对话里看到图片时：先把图片放到这台服务器的当前工作目录里${copy}（单张不超过 10 MB，png、jpg、gif、webp、svg；用户以后还会回看，不要随手删掉），再在回复里写 \`![说明](图片在服务器上的绝对路径)\`，图片会直接显示出来。写 \`C:\\...\` 这样的电脑路径显示不了。`;

/** 没有本机远程控制时（例如在手机上对话）附给 Claude 的说明。 */
export function serverGuidance(pcOffline = false): string {
  const base = `${DISK_REMINDER}\n\n${NO_HEAVY_TASKS}确实需要时先告诉用户，改在用户的电脑上运行。${MEMORY_KILL}\n\n${RENDER_HINT}\n\n${imageHint()}\n\n${NO_ARTIFACT_HINT}`;
  return pcOffline ? `用户正在手机上对话，用户的电脑当前不在线：这次无法操作电脑上的项目文件夹，需要时请告诉用户先打开电脑上的客户端。\n\n${base}` : base;
}

/** 对话里给 Claude 的本机说明（与 Claude Code 远程会话的说明保持同样的写法）。 */
export function hostGuidance(host: HostRecord, folder: string, configPath: string, alias: string): string {
  return [
    `本机是 ${host.hostname}（\`Windows\`），项目文件夹是 \`${folder}\`。把它当作本次会话的项目根目录，用户说「这里」「这个项目」或「我的电脑」时，就使用这个目录。`,
    '',
    `需要操作项目时，通过 \`ssh -F ${configPath} ${alias}\` 连接本机。通过同一连接读取项目说明、查找和修改文件、运行 Git、构建及测试。项目修改和生成的文件都保存在本机项目目录里。`,
    '',
    `注意：SSH 登录后所在的是 Windows 用户主目录，不是项目目录，默认命令行是 cmd。所以每条命令都要先进入项目目录，例如 \`ssh -F ${configPath} ${alias} 'cd /d "${folder}" && dir'\`；用 PowerShell 时先 \`Set-Location -LiteralPath '${folder}'\`。不要在用户主目录或磁盘根目录下递归列文件（会非常慢），了解项目结构时先看顶层目录，或用 \`git ls-files\`。`,
    '',
    '如果操作失败，先检查实际错误，在现有权限内能解决就继续。仅在需要用户提供信息或确认时再询问。',
    '',
    DISK_REMINDER.replace('需要保留的成果可以写进回复里', '需要保留的成果建议保存到上面的本机项目目录里'),
    '',
    `${NO_HEAVY_TASKS}这类任务放到上面的本机上运行。${MEMORY_KILL}`,
    '',
    RENDER_HINT,
    '',
    imageHint(`，图片在本机上就用 \`scp -F ${configPath} '${alias}:${folder.replace(/\\/g, '/')}/图片.png' .\` 传过来`),
    '',
    NO_ARTIFACT_HINT,
  ].join('\n');
}

/** 附加说明各段的开头，含以前网关的写法。改上面的说明时，新段落的开头要加到这里，否则会显示给用户。 */
const HOST_START = /^本机是 [^\n]{1,100}（`Windows`），/;
const PHONE_START = '用户正在手机上对话，用户的电脑当前不在线';
const DISK_START = '这台服务器（VPS）的硬盘';
const OTHER_STARTS = [
  '需要操作项目时，通过 `ssh -F ',
  '注意：SSH 登录后所在的是 Windows 用户主目录',
  '如果操作失败，先检查实际错误',
  '严禁在这台服务器（VPS）上运行',
  '你的回复会在 SmartRouter 图形界面里渲染',
  '用户是在 SmartRouter 图形客户端',
  '想让用户在对话里看到图片时',
  '不要把文章、报告、方案、页面等内容发布到 claude.ai',
];

/**
 * 去掉网关附在用户消息后面的说明，只留用户的原话（给客户端显示用；交给 AI 的内容不变）。
 * 按段落认：只去掉最后一份；用户自己引用过的那份、以及说明后面 CloudCLI 接的内容都保留。
 */
export function stripGuidance(text: string): string {
  if (!text.includes('本机是 ') && !text.includes(DISK_START)) return text;
  const parts = text.split('\n\n');
  const opens = (p: string) => HOST_START.test(p) || p.startsWith(PHONE_START);
  const known = (p: string) => opens(p) || p.startsWith(DISK_START) || OTHER_STARTS.some((s) => p.startsWith(s));
  let end = parts.length;
  while (end > 0 && !known(parts[end - 1]!)) end--;
  let first = end;
  while (first > 0 && known(parts[first - 1]!)) first--;
  // 一份说明里"硬盘"一段最多出现一次：往前遇到第二次，说明已经是用户引用的另一份
  let start = -1;
  let disk = false;
  for (let i = end - 1; i >= first; i--) {
    if (parts[i]!.startsWith(DISK_START)) {
      if (disk) break;
      disk = true;
      start = i;
    } else if (opens(parts[i]!)) {
      start = i;
      break;
    }
  }
  if (start < 0) return text;
  return [...parts.slice(0, start), ...parts.slice(end)].join('\n\n');
}
