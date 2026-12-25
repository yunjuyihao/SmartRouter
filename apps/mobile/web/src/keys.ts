// 手机上保存的 Key：与电脑客户端 apps/client/src/main/keys.ts 同样的规则——最多三把，同一时间只连其中一把（"当前 Key"）。
import type { SavedKey } from '@shared/types';
import { parseTicket, type Ticket } from './ticket';

/** 最多保存几把 Key（与电脑客户端一致） */
export const MAX_KEYS = 3;
/** 2.8 起：{ keys, current } */
const SLOT = 'keys';
/** 2.8 以前只存一把 Key 的位置，读到后自动搬进新位置 */
const OLD_SLOT = 'key';

interface Stored extends SavedKey {
  ticket: string;
}
interface Data {
  keys: Stored[];
  current: string | null;
}

/** 加密存储：安卓是 Keystore（原生层），iPhone 网页版是本站的 localStorage */
export interface SecureSlots {
  get(name: string): string | null;
  set(name: string, value: string): void;
  remove(name: string): void;
}

const strip = ({ ticket: _t, ...rest }: Stored): SavedKey => rest;
const nameOf = (t: Ticket, name?: string) => (name?.trim() || t.name || new URL(t.origin).hostname).slice(0, 40);

export class PhoneKeys {
  constructor(private readonly slots: SecureSlots) {}

  /**
   * 每次都从存储里读，不留副本。读取失败会抛错（不能当成"没有 Key"，否则下一次保存会把已有的盖掉）。
   * 修改时"读—改—存"之间不能有 await，免得两次操作互相覆盖。
   */
  private read(): Data {
    const raw = this.slots.get(SLOT);
    let data: Partial<Data> | null = null;
    try {
      data = raw ? (JSON.parse(raw) as Partial<Data>) : null;
    } catch {
      /* 内容损坏：按没有处理 */
    }
    const keys = Array.isArray(data?.keys) ? data.keys : [];
    return { keys, current: keys.some((k) => k.id === data?.current) ? data!.current! : (keys[0]?.id ?? null) };
  }

  private write(data: Data) {
    if (data.keys.length) this.slots.set(SLOT, JSON.stringify(data));
    else this.slots.remove(SLOT);
    // 新位置写成功后才清掉旧位置
    this.slots.remove(OLD_SLOT);
  }

  private oldKey(): { ticket: string; name?: string; addedAt?: number } | null {
    if (this.slots.get(SLOT)) return null;
    try {
      const old = JSON.parse(this.slots.get(OLD_SLOT) ?? 'null') as { ticket?: unknown; name?: string; addedAt?: number } | null;
      return typeof old?.ticket === 'string' ? { ...old, ticket: old.ticket } : null;
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }

  /** 把 2.8 以前保存的那把 Key 搬进新位置。用不了的旧格式 Key 留在原处，由 ticket() 说明原因。 */
  private async migrate() {
    const old = this.oldKey();
    if (!old) return;
    const t = await parseTicket(old.ticket).catch(() => null);
    // 等待期间可能已经搬过，或保存了新的 Key
    if (!t || !this.oldKey()) return;
    this.write({ keys: [{ id: t.id, name: nameOf(t, old.name), origin: t.origin, addedAt: old.addedAt ?? Date.now(), ticket: old.ticket }], current: t.id });
  }

  async list(): Promise<{ keys: SavedKey[]; current: string | null }> {
    await this.migrate();
    const { keys, current } = this.read();
    return { keys: keys.map(strip), current };
  }

  async current(): Promise<SavedKey | null> {
    const { keys, current } = await this.list();
    return keys.find((k) => k.id === current) ?? null;
  }

  /** 还放不放得下这把 Key：已满三把且不是其中之一时抛错。 */
  async checkRoom(id: string) {
    await this.migrate();
    this.room(this.read(), id);
  }

  private room(data: Data, id: string) {
    if (data.keys.length >= MAX_KEYS && !data.keys.some((k) => k.id === id)) throw new Error(`最多保存 ${MAX_KEYS} 把 Key，请先删除一把`);
  }

  /** 保存一把 Key 并设为当前（已保存过的同一把 Key 更新凭证，不占新位置）。 */
  async set(raw: string, name?: string): Promise<SavedKey> {
    const t = await parseTicket(raw);
    await this.migrate();
    const data = this.read();
    this.room(data, t.id);
    const old = data.keys.find((k) => k.id === t.id);
    const entry: Stored = { id: t.id, name: nameOf(t, name), origin: t.origin, addedAt: old?.addedAt ?? Date.now(), ticket: raw.trim() };
    this.write({ keys: old ? data.keys.map((k) => (k.id === entry.id ? entry : k)) : [...data.keys, entry], current: entry.id });
    return strip(entry);
  }

  /** 切换当前 Key；返回是否真的换了一把。 */
  async use(id: string): Promise<boolean> {
    await this.migrate();
    const data = this.read();
    if (!data.keys.some((k) => k.id === id)) throw new Error('没有找到这把 Key');
    if (data.current === id) return false;
    this.write({ ...data, current: id });
    return true;
  }

  /** 删除一把 Key（不传则删当前的）；删的是当前 Key 时改用剩下的第一把。返回删的是不是当前 Key。 */
  async remove(id?: string): Promise<boolean> {
    await this.migrate();
    const data = this.read();
    const target = id ?? data.current;
    const wasCurrent = target === data.current;
    const keys = data.keys.filter((k) => k.id !== target);
    this.write({ keys, current: wasCurrent ? (keys[0]?.id ?? null) : data.current });
    return wasCurrent;
  }

  /** 当前 Key 的凭证；没有保存过时为 null，用不了时抛出原因。 */
  async ticket(): Promise<Ticket | null> {
    await this.migrate();
    const { keys, current } = this.read();
    const raw = keys.find((k) => k.id === current)?.ticket ?? this.oldKey()?.ticket;
    return raw ? parseTicket(raw) : null;
  }
}
