import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { safeStorage } from 'electron';
import type { HostKeyStore } from '@claudefans/core';

export interface ServerRecord {
  id: string;
  host: string;
  port: number;
  username: string;
  password: string;
  addedAt: number;
}

interface StoredServer extends Omit<ServerRecord, 'password'> {
  /** safeStorage（Windows 下为 DPAPI，绑定当前 Windows 账户）加密后的 base64 */
  passwordEnc: string;
}

/** 先写临时文件并 fsync，再原子替换：断电或崩溃时不会留下半截配置。 */
export function atomicWriteJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  const fd = openSync(temp, 'w', 0o600);
  try {
    writeSync(fd, JSON.stringify(value, null, 2));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export class ServerStore {
  private readonly path: string;
  private servers: ServerRecord[];

  constructor(dataDir: string) {
    this.path = join(dataDir, 'servers.json');
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密存储不可用，无法安全保存服务器密码。');
    const stored = readJson<{ version: number; servers: StoredServer[] }>(this.path, { version: 1, servers: [] });
    this.servers = stored.servers.map(({ passwordEnc, ...rest }) => ({
      ...rest,
      password: safeStorage.decryptString(Buffer.from(passwordEnc, 'base64')),
    }));
  }

  list(): ServerRecord[] {
    return this.servers.map((s) => ({ ...s }));
  }

  get(id: string): ServerRecord | undefined {
    const found = this.servers.find((s) => s.id === id);
    return found && { ...found };
  }

  add(input: Omit<ServerRecord, 'id' | 'addedAt'>): ServerRecord {
    if (this.servers.some((s) => s.host === input.host && s.port === input.port && s.username === input.username)) {
      throw new Error('这台服务器已经添加过了。');
    }
    const record: ServerRecord = { ...input, id: randomUUID(), addedAt: Date.now() };
    this.servers = [...this.servers, record];
    this.save();
    return { ...record };
  }

  update(id: string, patch: Partial<Omit<ServerRecord, 'id' | 'addedAt'>>): ServerRecord {
    const index = this.servers.findIndex((s) => s.id === id);
    if (index < 0) throw new Error('服务器不存在。');
    const next = { ...this.servers[index]!, ...patch };
    this.servers = this.servers.map((s, i) => (i === index ? next : s));
    this.save();
    return { ...next };
  }

  remove(id: string): void {
    this.servers = this.servers.filter((s) => s.id !== id);
    this.save();
  }

  private save() {
    const servers: StoredServer[] = this.servers.map(({ password, ...rest }) => ({
      ...rest,
      passwordEnc: safeStorage.encryptString(password).toString('base64'),
    }));
    atomicWriteJson(this.path, { version: 1, servers });
  }
}

/** 主机指纹不是秘密，明文保存即可；与服务器列表分开，移除服务器后再添加仍会核对指纹。 */
export class FileHostKeyStore implements HostKeyStore {
  private readonly path: string;
  private entries: Record<string, string>;

  constructor(dataDir: string) {
    this.path = join(dataDir, 'known_hosts.json');
    this.entries = readJson<Record<string, string>>(this.path, {});
  }

  get(host: string, port: number) {
    return this.entries[`${host}:${port}`];
  }

  set(host: string, port: number, fingerprint: string) {
    this.entries = { ...this.entries, [`${host}:${port}`]: fingerprint };
    atomicWriteJson(this.path, this.entries);
  }
}

/**
 * 签发过的 Key（完整的 cf1. 凭证），按服务器、Key ID 保存，可随时再复制。
 * 与服务器密码同样用 safeStorage（Windows DPAPI，绑定当前 Windows 账户）加密，只在签发它的这台电脑上可用。
 */
export class TicketStore {
  private readonly path: string;
  private entries: Record<string, Record<string, string>>;

  constructor(dataDir: string) {
    this.path = join(dataDir, 'tickets.json');
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密存储不可用，无法安全保存 Key。');
    this.entries = readJson<{ version: number; servers: Record<string, Record<string, string>> }>(this.path, { version: 1, servers: {} }).servers ?? {};
  }

  private save() {
    atomicWriteJson(this.path, { version: 1, servers: this.entries });
  }

  set(serverId: string, keyId: string, ticket: string) {
    this.entries = { ...this.entries, [serverId]: { ...(this.entries[serverId] ?? {}), [keyId]: safeStorage.encryptString(ticket).toString('base64') } };
    this.save();
  }

  has(serverId: string, keyId: string): boolean {
    return Boolean(this.entries[serverId]?.[keyId]);
  }

  get(serverId: string, keyId: string): string | undefined {
    const enc = this.entries[serverId]?.[keyId];
    return enc ? safeStorage.decryptString(Buffer.from(enc, 'base64')) : undefined;
  }

  remove(serverId: string, keyId: string) {
    if (!this.entries[serverId]?.[keyId]) return;
    const { [keyId]: _gone, ...rest } = this.entries[serverId]!;
    this.entries = { ...this.entries, [serverId]: rest };
    this.save();
  }

  removeServer(serverId: string) {
    if (!this.entries[serverId]) return;
    const { [serverId]: _gone, ...rest } = this.entries;
    this.entries = rest;
    this.save();
  }
}
