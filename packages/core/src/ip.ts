import { Client } from 'ssh2';
import type { Agent } from './deploy.js';
import { quote } from './remote.js';
import { sleep } from './retry.js';
import { fingerprintOf } from './ssh/hostTrust.js';
import type { SshTarget } from './ssh/supervisor.js';

/**
 * 出入口 IP 切换。移植自 Safe Code 的 IpPolicy.cs（MIT License, Copyright (c) 2026 Safe Code contributors）。
 *
 * 安全机制：服务器先启动一个 120 秒后自动回退的独立任务；管理端必须经新入口建立一条全新的 SSH 连接、
 * 主机指纹与原来一致，才提交变更。任何一步失败都会回退（先经新、旧入口新建连接回退，再经当前会话回退）。
 */
export interface IpPolicy {
  ingressIp: string;
  egressIp: string;
  /** 只允许经入口 IP 登录 SSH */
  lockIngress: boolean;
  /** 所有出站流量只走出口 IP，否则阻断 */
  lockEgress: boolean;
  sshPort?: number;
}

interface Probe {
  client: Client;
  run(command: string, timeoutMs: number): Promise<{ code: number | null; stdout: string }>;
}

/** 用同一组账号密码、要求同一主机指纹，经指定地址新建 SSH 连接。 */
function probeIngress(target: SshTarget, host: string, fingerprint: string, timeoutMs: number): Promise<Probe> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    const timer = setTimeout(() => {
      client.end();
      reject(new Error('连接新入口超时'));
    }, timeoutMs);
    client.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => finish(prompts.map(() => target.password)));
    client.once('ready', () => {
      clearTimeout(timer);
      resolve({
        client,
        run: (command, ms) =>
          new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error('命令超时')), ms);
            client.exec(command, (error, stream) => {
              if (error) return clearTimeout(t), rej(error);
              let out = '';
              let code: number | null = null;
              stream.on('data', (d: Buffer) => (out += d));
              stream.stderr.on('data', () => undefined);
              stream.on('exit', (c: number) => (code = c));
              stream.on('close', () => (clearTimeout(t), res({ code, stdout: out })));
            });
          }),
      });
    });
    client.once('error', (e) => (clearTimeout(timer), reject(e)));
    client.connect({
      host,
      port: target.port,
      username: target.username,
      password: target.password,
      tryKeyboard: true,
      readyTimeout: timeoutMs,
      hostVerifier: (key: Buffer) => fingerprintOf(key) === fingerprint,
    });
  });
}

export async function applyIpPolicy(opts: {
  agent: Agent;
  target: SshTarget;
  /** 当前服务器已信任的主机指纹 */
  fingerprint: string;
  prefix: string;
  policy: IpPolicy;
  onLog(line: string): void;
}): Promise<{ policy: IpPolicy; observedEgress: string }> {
  const { agent, target, fingerprint, prefix, onLog } = opts;
  const policy = { ...opts.policy, sshPort: target.port };
  onLog('正在检查已分配 IP 和当前路由…');
  const prepared = await agent.request<{ token: string }>('ip_prepare', policy, { timeoutMs: 180_000 });
  const token = prepared.token;
  if (!/^[a-f0-9]{24}$/.test(token)) throw new Error('网络变更标识无效');
  const helper = (action: string) => `${prefix}python3 -u ${quote('/opt/safe-code/network-apply-' + token + '.py')} ${action} ${token}`;
  let applied = false;
  try {
    onLog('已确认 IP 绑定，启动独立网络任务与 120 秒自动回退…');
    await agent.request('ip_apply', { token }, { timeoutMs: 60_000 });
    applied = true;
    onLog('服务器正在独立应用设置，断线也不会中止自动回退…');
    // 等新入口可连且规则生效（最长 55 秒）
    const deadline = Date.now() + 55_000;
    let ready = false;
    while (!ready && Date.now() < deadline) {
      try {
        const probe = await probeIngress(target, policy.ingressIp, fingerprint, 18_000);
        try {
          const r = await probe.run(helper('status'), 5_000);
          ready = r.code === 0 && JSON.parse(r.stdout).ready === true;
        } finally {
          probe.client.end();
        }
      } catch {
        onLog('等待网络规则生效，正在重新验证入口…');
      }
      if (!ready) await sleep(750);
    }
    if (!ready) throw new Error('等待新入口生效超时。请检查新地址的 SSH 端口和服务商入站规则。');
    onLog('规则已生效，经新入口验证全新 SSH 连接与实际出口…');
    const probe = await probeIngress(target, policy.ingressIp, fingerprint, 18_000);
    try {
      // 必须在新建的连接上提交，不能复用变更前建立的会话
      const r = await probe.run(`${prefix}python3 -u -c ${quote(`import sys;sys.path.insert(0,'/opt/safe-code');sys.argv=['x'];import json,importlib.util;s=importlib.util.spec_from_file_location('n','/opt/safe-code/network-apply-${token}.py');n=importlib.util.module_from_spec(s);s.loader.exec_module(n);print(json.dumps(n.commit('${token}')))`)}`, 30_000);
      const out = r.stdout.trim().split('\n').pop() ?? '';
      const committed = JSON.parse(out) as { committed?: boolean; observedEgress?: string; policy?: IpPolicy };
      if (r.code !== 0 || !committed.committed) throw new Error('网络设置未能提交');
      onLog('新入口与出口验证通过，已提交。');
      return { policy: committed.policy ?? policy, observedEgress: committed.observedEgress ?? '' };
    } finally {
      probe.client.end();
    }
  } catch (error) {
    // 回退：先经原入口/新入口新建连接回退，再退回当前会话
    let rolledBack = false;
    for (const host of [...new Set([target.host, policy.ingressIp])]) {
      try {
        const probe = await probeIngress(target, host, fingerprint, 12_000);
        try {
          const r = await probe.run(helper('rollback'), 10_000);
          rolledBack = r.code === 0 && JSON.parse(r.stdout).rolledBack === true;
        } finally {
          probe.client.end();
        }
      } catch {
        /* 换下一个入口 */
      }
      if (rolledBack) break;
    }
    if (!rolledBack) {
      try {
        const r = await agent.request<{ rolledBack?: boolean }>('ip_rollback', { token }, { timeoutMs: 15_000 });
        rolledBack = r.rolledBack === true;
      } catch {
        /* 交给服务器端 120 秒自动回退 */
      }
    }
    const suffix = rolledBack ? '验证未通过，已回退到原设置。' : applied ? '验证未通过；服务器设有 120 秒独立自动回退，请稍后重新连接原入口确认状态。' : '未能应用网络变更。';
    throw new Error(`${(error as Error).message}\n${suffix}`);
  }
}
