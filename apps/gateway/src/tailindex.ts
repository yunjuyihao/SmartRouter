import { createReadStream, existsSync } from 'node:fs';
import { appendFile, mkdir, open, readdir, rename, rm, stat, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { UsageRecord } from './usage.js';

/** 每次读 1 MB，读完一块就把执行权让出来：网关只有一个线程，不能因为统计用量卡住所有人 */
const CHUNK = 1 << 20;
/** 一轮读取超过这么多时算"大量读取"：每干一会儿歇同样久，最多占半个核 */
const BULK_BYTES = 32 << 20;
/** 最近这么久内写过的文件一直保持打开：Claude Code 裁剪对话时会换成新文件，旧文件里还没读到的部分靠它读完 */
const HOLD_MS = 15 * 60_000;
/** 正在写的文件多久看一次；每隔几次把整个目录过一遍，找新文件 */
const POLL_MS = 5_000;
const WALK_EVERY = 3;
/** 用量最多看 90 天，多留几天 */
const KEEP_MS = 100 * 86_400_000;
const MARK = 64;

const pause = (ms: number) => new Promise<void>((r) => (ms > 0 ? setTimeout(r, ms) : setImmediate(r)));

export interface TailFile {
  /** 相对根目录的路径，用 / 分隔 */
  name: string;
  /** 已解析到的字节位置（总在换行符之后），以及它前面的 64 字节：对不上说明文件换过内容 */
  offset: number;
  mark: string;
  /** 上次读完时文件的大小、修改时间；都没变就不用再读 */
  size: number;
  mtimeMs: number;
  /** 记录里的工作目录（第一条带 cwd 的行） */
  cwd: string | null;
  /** 只增不减：对话被裁剪、删除后，已经统计过的用量仍然算数 */
  records: Map<string, UsageRecord>;
  /** 有变化、还没存盘的记录 */
  fresh: Map<string, UsageRecord>;
  dirty: boolean;
  handle?: FileHandle;
  ino?: string;
}

/** 存盘时一条记录的写法：[id, 时间, 模型, 输入, 输出, 缓存读, 缓存写, 其中 1 小时缓存写, 按次计费] */
type Packed = [string, number, string, number, number, number, number, number, number?];

/**
 * 逐行统计一个目录下的 .jsonl 对话记录（Claude、Codex 各一个）。
 *
 * 进度和结果都存在网关自己的状态目录里（只追加的日志，偶尔整理）：
 * - 网关重启后接着上次的位置读，不用把十几 GB 的对话记录重读一遍；
 * - 对话记录被 Claude Code 裁剪、清理或删除后，用量仍然在。
 * 全部读取都是异步的，由后台定时进行；records() 只查内存。
 */
export abstract class TailIndex<F extends TailFile> {
  protected readonly files = new Map<string, F>();
  private readonly buffer = Buffer.allocUnsafe(CHUNK);
  private readonly models = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticks = 0;
  private stopped = false;
  private loaded: Promise<void> | undefined;
  private running: Promise<void> | undefined;
  private next: Promise<void> | undefined;
  private lock: Promise<unknown> = Promise.resolve();
  /** 第一遍是否已经全部读完 */
  private complete = false;
  private total = 0;
  private done = 0;
  private bulk = 0;
  /** 日志里已有的条目数，用来判断要不要整理 */
  private logged = 0;
  private tornTail = false;
  private saveFailed = false;

  constructor(
    protected readonly root: string,
    private readonly depth: number,
    /** 存盘文件；不给就只放在内存里 */
    private readonly store?: string,
    private readonly log: (message: string) => void = () => undefined,
  ) {}

  protected abstract create(base: TailFile): F;
  protected abstract parse(file: F, line: Buffer): void;
  /** 换了内容、要从头重读：清掉只在顺序读取时有意义的状态 */
  protected restart(_file: F): void {}
  /** 存盘时不写是哪一家的，读回来时补上 */
  protected provider(): UsageRecord['provider'] {
    return undefined;
  }
  /** 除记录以外要存盘的状态 */
  protected extra(_file: F): unknown {
    return undefined;
  }
  protected restore(_file: F, _extra: unknown): void {}

  /** 第一遍读完了没有。没读完时用量偏少，客户端会提示。 */
  get ready(): boolean {
    return this.complete;
  }

  /** 第一遍读到百分之几；读完后没有 */
  get progress(): number | undefined {
    return this.complete ? undefined : Math.min(99, Math.floor((100 * this.done) / Math.max(1, this.total)));
  }

  protected put(file: F, r: UsageRecord) {
    // 模型名就那么几个，共用同一个字符串
    let model = this.models.get(r.model);
    if (model === undefined) this.models.set((model = r.model), model);
    r.model = model;
    file.records.set(r.id, r); // 同一消息保留最后一行（用量最终值）
    file.fresh.set(r.id, r);
  }

  /** 开始在后台统计。 */
  start() {
    void this.refresh();
    this.timer = setInterval(() => {
      if (this.running) return;
      if (++this.ticks % WALK_EVERY === 0) void this.refresh();
      else void this.begin(() => this.poll());
    }, POLL_MS);
    this.timer.unref();
  }

  /** 停止前把正在写的文件再读一次并存盘 */
  async stop() {
    clearInterval(this.timer);
    if (!this.running && this.loaded) await this.begin(() => this.poll());
    this.stopped = true;
    await this.running;
    for (const f of this.files.values()) {
      await f.handle?.close().catch(() => undefined);
      f.handle = undefined;
    }
  }

  /** 把新写的内容都读进来。maxWaitMs：最多等这么久，没读完也先返回（在后台继续读）。 */
  async refresh(maxWaitMs?: number): Promise<void> {
    if (this.stopped) return;
    // 正在读的那一轮可能已经错过刚写的内容，等它结束后再来一轮
    const work = this.running
      ? (this.next ??= this.running.then(() => {
          this.next = undefined;
          return this.begin(() => this.scan());
        }))
      : this.begin(() => this.scan());
    if (maxWaitMs === undefined) return work;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([work, new Promise<void>((r) => (timer = setTimeout(r, maxWaitMs)))]);
    clearTimeout(timer);
  }

  private begin(work: () => Promise<void>): Promise<void> {
    const run = (async () => {
      try {
        await (this.loaded ??= this.load());
        if (!this.stopped) await work();
        await this.exclusive(() => this.save());
      } catch (error) {
        this.log('统计用量时出错：' + (error as Error).message);
      }
    })().finally(() => {
      if (this.running === run) this.running = undefined;
    });
    this.running = run;
    return run;
  }

  /** 同一时间只读一个文件（共用一块缓冲区） */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.lock.then(work);
    this.lock = result.catch(() => undefined);
    return result;
  }

  private async walk(): Promise<Array<{ name: string; size: number; mtimeMs: number }>> {
    const out: Array<{ name: string; size: number; mtimeMs: number }> = [];
    const visit = async (dir: string, prefix: string, depth: number): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const name = prefix + entry.name;
        if (entry.isDirectory()) {
          if (depth < this.depth) await visit(join(dir, entry.name), name + '/', depth + 1);
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          const st = await stat(join(dir, entry.name)).catch(() => undefined);
          if (st) out.push({ name, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
        }
      }
    };
    await visit(this.root, '', 0);
    return out;
  }

  private async scan() {
    const found = await this.walk();
    // 最近用过的先读：第一遍还没读完时，今天的用量先出来
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    this.bulk = 0;
    if (!this.complete) {
      this.total = found.reduce((n, f) => n + f.size, 0);
      this.done = 0;
    }
    const present = new Set<string>();
    for (const f of found) {
      if (this.stopped) return;
      present.add(f.name);
      const known = this.files.get(f.name);
      if (known && !known.handle && known.size === f.size && known.mtimeMs === f.mtimeMs) this.done += f.size;
      else {
        const before = this.done;
        await this.update(f.name);
        this.done = before + f.size;
      }
    }
    // 打开着、但路径已经没有了的（删除）：把剩下的读完再关
    for (const f of [...this.files.values()]) if (f.handle && !present.has(f.name)) await this.update(f.name);
    if (!this.complete && !this.stopped) {
      this.complete = true;
      await this.exclusive(() => this.append([{ ready: 1 }], 0));
      if (this.bulk > BULK_BYTES) this.log(`用量统计：已读完 ${found.length} 个对话记录`);
    }
  }

  private async poll() {
    this.bulk = 0;
    for (const f of [...this.files.values()]) if (f.handle && !this.stopped) await this.update(f.name);
  }

  protected entry(name: string): F {
    let f = this.files.get(name);
    if (!f) {
      f = this.create({ name, offset: 0, mark: '', size: -1, mtimeMs: 0, cwd: null, records: new Map(), fresh: new Map(), dirty: false });
      this.files.set(name, f);
    }
    return f;
  }

  /** 读一个文件新增的部分。单个文件读失败不影响其他。 */
  protected update(name: string): Promise<void> {
    return this.exclusive(async () => {
      const f = this.entry(name);
      const path = join(this.root, name);
      try {
        await this.follow(f, path);
      } catch (error) {
        const handle = f.handle;
        f.handle = undefined;
        await handle?.close().catch(() => undefined);
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`读取 ${name} 失败：` + (error as Error).message);
      }
    });
  }

  private async follow(f: F, path: string) {
    if (f.handle) {
      const now = await stat(path, { bigint: true }).catch(() => undefined);
      if (!now || String(now.ino) !== f.ino) {
        // 被换成了新文件（裁剪）或删除了：先把旧文件读到底
        const old = f.handle;
        await this.drain(f, old);
        f.handle = undefined;
        f.size = -1;
        await old.close();
        if (!now) return;
      }
    }
    const handle = f.handle ?? (await open(path, 'r'));
    let keep = false;
    try {
      const st = await handle.stat({ bigint: true });
      const [size, mtimeMs] = [Number(st.size), Number(st.mtimeMs)];
      f.ino = String(st.ino);
      if (f.size !== size || f.mtimeMs !== mtimeMs) {
        await this.drain(f, handle);
        // 读的过程中又写了新内容的话，下一轮会发现大小不一样
        if (!this.stopped) Object.assign(f, { size, mtimeMs, dirty: true });
      }
      keep = !this.stopped && Date.now() - mtimeMs < HOLD_MS;
    } finally {
      if (keep) f.handle = handle;
      else {
        f.handle = undefined;
        await handle.close();
      }
    }
  }

  private async markAt(handle: FileHandle, offset: number): Promise<string> {
    const from = Math.max(0, offset - MARK);
    const b = Buffer.alloc(offset - from);
    const { bytesRead } = await handle.read(b, 0, b.length, from);
    return b.subarray(0, bytesRead).toString('base64');
  }

  /** 从上次的位置读到文件末尾；没写完的最后一行留到下次。 */
  private async drain(f: F, handle: FileHandle) {
    if (f.offset > 0 && (await this.markAt(handle, f.offset)) !== f.mark) {
      f.offset = 0;
      f.mark = '';
      this.restart(f);
    }
    let pos = f.offset;
    let carry: Buffer[] = [];
    let unsaved = 0;
    while (!this.stopped) {
      const started = performance.now();
      const { bytesRead } = await handle.read(this.buffer, 0, CHUNK, pos);
      if (bytesRead <= 0) break;
      const view = this.buffer.subarray(0, bytesRead);
      let start = 0;
      for (let end = view.indexOf(10); end >= 0; end = view.indexOf(10, start)) {
        const rest = view.subarray(start, end);
        this.parse(f, carry.length ? Buffer.concat([...carry, rest]) : rest);
        carry = [];
        start = end + 1;
      }
      if (start < bytesRead) carry.push(Buffer.from(view.subarray(start)));
      pos += bytesRead;
      this.done += bytesRead;
      this.bulk += bytesRead;
      if (start > 0) {
        f.offset = pos - bytesRead + start;
        f.dirty = true;
        // 大文件读到一半也存盘，中途重启不用从头来
        if ((unsaved += bytesRead) >= BULK_BYTES) {
          f.mark = await this.markAt(handle, f.offset);
          f.size = -1;
          await this.save();
          unsaved = 0;
        }
      }
      await pause(this.bulk > BULK_BYTES ? performance.now() - started : 0);
    }
    f.mark = await this.markAt(handle, f.offset);
    if (unsaved >= BULK_BYTES / 4) await this.save();
  }

  // ---- 存盘 ----

  private line(f: F, records: Iterable<UsageRecord>): string {
    const packed: Packed[] = [];
    for (const r of records) {
      const p: Packed = [r.id, r.ts, r.model, r.input, r.output, r.cacheRead, r.cacheWrite, r.cacheWrite1h];
      if (r.fixedNanos !== undefined) p.push(r.fixedNanos);
      packed.push(p);
    }
    return JSON.stringify({ f: f.name, o: f.offset, m: f.mark, s: f.size, t: f.mtimeMs, c: f.cwd, e: this.extra(f), r: packed });
  }

  /** 位置和这段位置里的记录写在同一行：要么都在，要么都不在，不会漏算。 */
  private async save() {
    if (!this.store) return;
    const batch = [...this.files.values()].filter((f) => f.dirty || f.fresh.size);
    if (!batch.length) return;
    const count = batch.reduce((n, f) => n + f.fresh.size + 1, 0);
    if (!(await this.append(batch.map((f) => this.line(f, f.fresh.values())), count))) return;
    for (const f of batch) {
      f.fresh.clear();
      f.dirty = false;
    }
    let live = this.files.size;
    for (const f of this.files.values()) live += f.records.size;
    if (this.logged > 2 * live + 20_000) await this.compact();
  }

  private async append(lines: Array<string | object>, count: number): Promise<boolean> {
    if (!this.store) return true;
    try {
      await mkdir(dirname(this.store), { recursive: true, mode: 0o700 });
      await appendFile(this.store, (this.tornTail ? '\n' : '') + lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l)) + '\n').join(''), { mode: 0o600 });
      this.tornTail = false;
      this.saveFailed = false;
      this.logged += count;
      return true;
    } catch (error) {
      // 可能只写进去半行：下次先换行。没存上的留在内存里，下次一起存
      this.tornTail = true;
      if (!this.saveFailed) this.log('保存用量统计失败：' + (error as Error).message);
      this.saveFailed = true;
      return false;
    }
  }

  private prune() {
    const oldest = Date.now() - KEEP_MS;
    for (const f of this.files.values()) for (const r of f.records.values()) if (r.ts < oldest) f.records.delete(r.id);
  }

  /** 整理日志：每个文件只留一行最新状态，写好后再替换。 */
  private async compact() {
    const temp = this.store + '.tmp';
    this.prune();
    let logged = 0;
    try {
      const out = await open(temp, 'w', 0o600);
      try {
        for (const f of this.files.values()) {
          await out.appendFile(this.line(f, f.records.values()) + '\n');
          logged += f.records.size + 1;
          await pause(0);
        }
        if (this.complete) await out.appendFile('{"ready":1}\n');
        await out.sync();
      } finally {
        await out.close();
      }
      await rename(temp, this.store!);
      this.logged = logged;
      this.tornTail = false;
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      this.log('整理用量统计失败：' + (error as Error).message);
    }
  }

  private async load() {
    if (!this.store || !existsSync(this.store)) return;
    try {
      let carry: Buffer[] = [];
      for await (const chunk of createReadStream(this.store, { highWaterMark: CHUNK }) as AsyncIterable<Buffer>) {
        let start = 0;
        for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
          const rest = chunk.subarray(start, end);
          this.apply((carry.length ? Buffer.concat([...carry, rest]) : rest).toString('utf8'));
          carry = [];
          start = end + 1;
        }
        if (start < chunk.length) carry.push(chunk.subarray(start));
        await pause(0);
      }
      this.tornTail = carry.length > 0; // 最后一行没写完：不要它，那一段会重新读
    } catch (error) {
      this.log('读取已保存的用量统计失败：' + (error as Error).message);
    }
    this.prune();
    for (const f of this.files.values()) f.fresh.clear();
  }

  private apply(line: string) {
    let d: { ready?: number; f?: string; o?: number; m?: string; s?: number; t?: number; c?: string | null; e?: unknown; r?: Packed[] };
    try {
      d = JSON.parse(line);
    } catch {
      return;
    }
    if (d.ready) this.complete = true;
    if (typeof d.f !== 'string' || !Array.isArray(d.r)) return;
    const f = this.entry(d.f);
    Object.assign(f, { offset: d.o ?? 0, mark: d.m ?? '', size: d.s ?? -1, mtimeMs: d.t ?? 0, cwd: d.c ?? null });
    this.restore(f, d.e);
    const provider = this.provider();
    for (const [id, ts, model, input, output, cacheRead, cacheWrite, cacheWrite1h, fixedNanos] of d.r)
      this.put(f, { id, ts, model, input, output, cacheRead, cacheWrite, cacheWrite1h, ...(provider ? { provider } : {}), ...(fixedNanos === undefined ? {} : { fixedNanos }) });
    this.logged += d.r.length + 1;
  }
}
