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

/** 最多保存几把 Key */
export const MAX_KEYS = 3;

/** 加密凭证用的接口（正式运行用 Electron 的 safeStorage，测试时替换） */
export interface Crypt {
  isEncryptionAvailable(): boolean;
  encryptString(text: string): Buffer;
  decryptString(data: Buffer): string;
}

/**
 * 本机保存的 Key：最多三把，同一时间只连其中一把（"当前 Key"）。凭证加密保存，界面只能看到名称与地址。
 * 文件格式 { keys, current }；旧版只有 keys（最后一把即当前）。
 */
export class KeyStore {
  private readonly path: string;
  private items: Stored[];
  private currentId: string | null;

  constructor(dataDir: string, private readonly crypt: Crypt = safeStorage) {
    this.path = join(dataDir, 'keys.json');
    if (!crypt.isEncryptionAvailable()) throw new Error('系统加密存储不可用，无法安全保存 Key');
    const data = existsSync(this.path) ? (JSON.parse(readFileSync(this.path, 'utf8')) as { keys?: Stored[]; current?: string | null }) : {};
    this.items = Array.isArray(data.keys) ? data.keys : [];
    this.currentId = typeof data.current === 'string' && this.items.some((k) => k.id === data.current) ? data.current : (this.items[this.items.length - 1]?.id ?? null);
  }

  private entry(): Stored | undefined {
    return this.items.find((k) => k.id === this.currentId);
  }

  current(): SavedKey | null {
    const entry = this.entry();
    return entry ? strip(entry) : null;
  }

  list(): { keys: SavedKey[]; current: string | null } {
    return { keys: this.items.map(strip), current: this.currentId };
  }

  /** 保存一把 Key 并设为当前（已保存过的同一把 Key 更新凭证）。已满三把时拒绝。 */
  set(raw: string, name?: string): SavedKey {
    const ticket = parseTicket(raw);
    const old = this.items.find((k) => k.id === ticket.id);
    if (!old && this.items.length >= MAX_KEYS) throw new Error(`最多保存 ${MAX_KEYS} 把 Key，请先删除一把`);
    const entry: Stored = {
      id: ticket.id,
      name: (name?.trim() || ticket.name || new URL(ticket.origin).hostname).slice(0, 40),
      origin: ticket.origin,
      addedAt: old?.addedAt ?? Date.now(),
      ticketEnc: this.crypt.encryptString(raw.trim()).toString('base64'),
    };
    this.items = old ? this.items.map((k) => (k.id === entry.id ? entry : k)) : [...this.items, entry];
    this.currentId = entry.id;
    this.save();
    return strip(entry);
  }

  /** 切换当前 Key。 */
  use(id: string): SavedKey {
    const entry = this.items.find((k) => k.id === id);
    if (!entry) throw new Error('没有找到这把 Key');
    this.currentId = id;
    this.save();
    return strip(entry);
  }

  /** 删除一把 Key（不传则删当前的）。删的是当前 Key 时，改用剩下的第一把；返回删除后的当前 Key。 */
  remove(id: string | null = this.currentId): SavedKey | null {
    this.items = this.items.filter((k) => k.id !== id);
    if (id === this.currentId) this.currentId = this.items[0]?.id ?? null;
    this.save();
    return this.current();
  }

  ticket(): Ticket {
    const entry = this.entry();
    if (!entry) throw new Error('还没有保存 Key');
    return parseTicket(this.crypt.decryptString(Buffer.from(entry.ticketEnc, 'base64')));
  }

  private save() {
    atomicWriteJson(this.path, { keys: this.items, current: this.currentId });
  }
}

function strip(entry: Stored): SavedKey {
  const { ticketEnc: _t, ...rest } = entry;
  return rest;
}
