import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { LinuxHostBridge, normalizeLinuxFolder } from '../src/main/linuxbridge';

const run = promisify(execFile);
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const tools = ['bwrap', 'sshd', 'ssh', 'ssh-keygen'].every(
  (tool) => spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', tool]).status === 0,
);
const canRun = process.platform === 'linux' && tools && typeof process.getuid === 'function' && process.getuid() !== 0;
const linuxIt = canRun ? it : it.skip;
const linuxDescribe = canRun ? describe : describe.skip;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Linux local folders', () => {
  it('resolves a project folder but rejects the home/system directories', async () => {
    const root = mkdtempSync(join(tmpdir(), 'smartrouter-folder-'));
    roots.push(root);
    const project = join(root, 'project');
    mkdirSync(project);
    expect(await normalizeLinuxFolder(project)).toBe(project);
    await expect(normalizeLinuxFolder(homedir())).rejects.toThrow(/不要选择系统目录或整个主目录/);
    await expect(normalizeLinuxFolder('/')).rejects.toThrow(/不要选择系统目录或整个主目录/);
    await expect(normalizeLinuxFolder('/etc')).rejects.toThrow(/不要选择系统目录或整个主目录/);
    await expect(normalizeLinuxFolder(join(root, 'missing'))).rejects.toThrow(/不存在/);
  });
});

linuxDescribe('Linux host bridge sandbox', () => {
  linuxIt('only mounts bound project folders and never writes the system authorized_keys', async () => {
    const root = mkdtempSync(join(tmpdir(), 'smartrouter-linux-host-'));
    roots.push(root);
    const project = join(root, "a project's files");
    const outside = join(root, 'outside');
    mkdirSync(project);
    mkdirSync(outside);
    writeFileSync(join(project, 'hello.txt'), 'hello from project\n');
    writeFileSync(join(outside, 'secret.txt'), 'TOP-SECRET\n');
    symlinkSync(join(outside, 'secret.txt'), join(project, 'leak.txt'));
    for (const name of ['gateway', 'browser']) await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(root, name)]);
    const publicKey = readFileSync(join(root, 'gateway.pub'), 'utf8');
    const authorizedKeys = join(homedir(), '.ssh', 'authorized_keys');
    const fingerprint = () => (existsSync(authorizedKeys) ? createHash('sha256').update(readFileSync(authorizedKeys)).digest('hex') : 'missing');
    const before = fingerprint();

      const bridge = new LinuxHostBridge();
    try {
      const status = await bridge.status([project]);
      expect(status).toMatchObject({ state: 'ready', platform: 'linux', username: userInfo().username });
      if (status.state !== 'ready') throw new Error(status.message);
      bridge.authorize(publicKey);

      const knownHosts = join(root, 'known_hosts');
      writeFileSync(knownHosts, `[127.0.0.1]:${status.port} ${status.hostKey}\n`);
      const ssh = (command: string, identity = 'gateway') =>
        run('ssh', [
          '-F', 'none', '-p', String(status.port), '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
          '-o', 'IdentityAgent=none', '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=' + knownHosts,
          '-i', join(root, identity), `${status.username}@127.0.0.1`, command,
        ], { timeout: 10_000 });

      const read = await ssh(`cd ${quote(project)} && cat hello.txt`);
      expect(read.stdout).toBe('hello from project\n');
      await ssh(`cd ${quote(project)} && printf ok > output.txt`);
      expect(readFileSync(join(project, 'output.txt'), 'utf8')).toBe('ok');

      // 项目外的文件、工作区里指向外部的符号链接、真实主目录和 /control 都不能访问。
      await expect(ssh(`cat ${quote(join(outside, 'secret.txt'))}`)).rejects.toThrow();
      await expect(ssh(`cat ${quote(join(project, 'leak.txt'))}`)).rejects.toThrow();
      await ssh(`test ! -e ${quote(homedir())} && test ! -e /control`);

      // 另一把密钥没有授权。
      await expect(ssh(`cd ${quote(project)} && true`, 'browser')).rejects.toThrow();
      expect(fingerprint()).toBe(before);
    } finally {
      await bridge.close();
    }
  });
});
