import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { safeStorage } from 'electron';
import type { SavedKey } from '../shared/types';
import { parseTicket, type Ticket } from './ticket';

interface Stored extends SavedKey {
  /** safeStorage（Windows DPAPI）加密的完整凭证 */
  ticketEnc: string;
}

function atomicWriteJson(path: string, value: unknown) {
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

/** 本机保存的 Key：同一时间只保存一把。凭证加密保存，界面只能看到名称与地址。 */
export class KeyStore {
  private readonly path: string;
  private items: Stored[];

  constructor(dataDir: string) {
    this.path = join(dataDir, 'keys.json');
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密存储不可用，无法安全保存 Key');
    this.items = existsSync(this.path) ? (JSON.parse(readFileSync(this.path, 'utf8')) as { keys: Stored[] }).keys : [];
  }

  current(): SavedKey | null {
    const entry = this.items[this.items.length - 1];
    if (!entry) return null;
    const { ticketEnc: _t, ...rest } = entry;
    return rest;
  }

  /** 保存新 Key 并替换旧的。 */
  set(raw: string, name?: string): SavedKey {
    const ticket = parseTicket(raw);
    const entry: Stored = {
      id: ticket.id,
      name: (name?.trim() || ticket.name || new URL(ticket.origin).hostname).slice(0, 40),
      origin: ticket.origin,
      addedAt: Date.now(),
      ticketEnc: safeStorage.encryptString(raw.trim()).toString('base64'),
    };
    this.items = [entry];
    this.save();
    const { ticketEnc: _t, ...rest } = entry;
    return rest;
  }

  remove() {
    this.items = [];
    this.save();
  }

  ticket(): Ticket {
    const entry = this.items[this.items.length - 1];
    if (!entry) throw new Error('还没有保存 Key');
    return parseTicket(safeStorage.decryptString(Buffer.from(entry.ticketEnc, 'base64')));
  }

  private save() {
    atomicWriteJson(this.path, { keys: this.items });
  }
}
