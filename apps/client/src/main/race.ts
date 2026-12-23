import { Agent } from 'node:https';
import { isIP } from 'node:net';
import { connect, type ConnectionOptions, type TLSSocket } from 'node:tls';

/**
 * 线路丢包时，新建连接的第一个包丢了，系统要等 1 秒以上才重发，连丢几次就是好几秒。
 * 所以一条连接迟迟没建好，就按下面的时刻（毫秒）再各开一条，谁先建好用谁，其余立即关掉。
 * 线路正常时第一条在第二条开始之前就建好了，不会多开。
 *
 * 比的是 TLS 握手（证书校验通过才算建好），之后的 HTTP / WebSocket 请求只在胜出的那一条上发一次，
 * 所以网关不会看到同一台电脑的两条 WebSocket（那样会互相挤下线）。
 */
const STARTS = [0, 600, 1_500, 3_000, 6_000];
/** 全部尝试加起来的时限 */
const GIVE_UP = 12_000;

export interface RaceTarget {
  host: string;
  port: number;
  ca: string[];
}

type Done = (error: Error | null, socket?: TLSSocket) => void;

/** 建立一条到网关的 TLS 连接。返回取消函数；done 只会被调用一次。 */
export function raceTls(target: RaceTarget, done: Done, starts = STARTS, giveUp = GIVE_UP): () => void {
  const options: ConnectionOptions = {
    host: target.host,
    port: target.port,
    ca: target.ca,
    rejectUnauthorized: true,
    // 证书按 IP 签发：IP 不能作为 SNI 发送，校验时 Node 会核对 host
    servername: isIP(target.host) ? '' : target.host,
  };
  const open = new Set<TLSSocket>();
  const timers: NodeJS.Timeout[] = [];
  let finished = false;

  const finish = (error: Error | null, winner?: TLSSocket) => {
    if (finished) return;
    finished = true;
    for (const t of timers) clearTimeout(t);
    for (const s of open) if (s !== winner) s.destroy();
    open.clear();
    done(error, winner);
  };

  const attempt = () => {
    const socket = connect(options);
    open.add(socket);
    socket.setNoDelay(true);
    const onError = (error: Error) => {
      if (finished) return;
      open.delete(socket);
      socket.destroy();
      // 还有别的在试就等它们；都失败了（拒绝连接、证书不对、断网）立即报错，由外层决定何时重试
      if (!open.size) finish(error);
    };
    const onClose = () => onError(new Error('连接在建立时被关闭'));
    socket.on('error', onError); // 落选后被关掉的连接也可能再报错，留着监听
    socket.once('close', onClose);
    socket.once('secureConnect', () => {
      if (finished) return;
      socket.off('error', onError);
      socket.off('close', onClose);
      finish(null, socket);
    });
  };

  timers.push(setTimeout(() => finish(new Error('连接服务器超时')), giveUp));
  for (const at of starts) {
    if (at === 0) attempt();
    else timers.push(setTimeout(attempt, at));
  }
  return () => finish(new Error('已取消连接'));
}

/** 普通 HTTPS 请求也用同样的方式建立连接；用完的连接保留 20 秒供下一个请求接着用
 * （界面每 6～8 秒问一次状态，保留得比这短就每次都要重新连接；网关自己保留 30 秒）。 */
export class RaceAgent extends Agent {
  constructor(private readonly target: RaceTarget) {
    super({ keepAlive: true, scheduling: 'lifo', timeout: 20_000 });
  }

  /** 关掉闲置的连接：主连接断过，说明网络可能换了，留着的多半也失效了。正在用的不动。 */
  dropIdle(): void {
    for (const list of Object.values(this.freeSockets)) for (const socket of [...(list ?? [])]) socket.destroy();
  }

  override createConnection(_options: unknown, callback?: (error: Error | null, socket: TLSSocket) => void): undefined {
    raceTls(this.target, (error, socket) => callback?.(error, socket as TLSSocket));
    return undefined;
  }
}
