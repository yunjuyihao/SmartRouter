import WebSocket from 'ws';

export class UpstreamError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code = 'UPSTREAM_ERROR',
  ) {
    super(message);
  }
}

export interface CloudCliOptions {
  baseUrl: string;
  username: string;
  password: string;
  timeoutMs?: number;
}

/**
 * CloudCLI 的 HTTP/WebSocket 客户端。用网页账户登录换取 JWT（有效期 7 天），
 * 遇到 401 自动重新登录一次；服务器返回的续期令牌直接替换。
 */
export class CloudCli {
  private token: string | undefined;
  private login: Promise<string> | undefined;

  constructor(private readonly opts: CloudCliOptions) {}

  private async authenticate(force = false): Promise<string> {
    if (this.token && !force) return this.token;
    if (!this.login) {
      this.login = (async () => {
        const response = await fetch(this.opts.baseUrl + '/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: this.opts.username, password: this.opts.password }),
          signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
        });
        const body = (await response.json().catch(() => ({}))) as { token?: string; error?: string };
        if (!response.ok || !body.token) throw new UpstreamError(502, 'CloudCLI 登录失败：' + (body.error ?? response.status), 'CLOUDCLI_LOGIN_FAILED');
        this.token = body.token;
        return body.token;
      })().finally(() => {
        this.login = undefined;
      });
    }
    return this.login;
  }

  async request<T = unknown>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
    const token = await this.authenticate();
    let response: Response;
    try {
      response = await fetch(this.opts.baseUrl + path, {
        method,
        headers: { authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
      });
    } catch (error) {
      throw new UpstreamError(502, 'CloudCLI 无法连接：' + (error as Error).message, 'CLOUDCLI_UNREACHABLE');
    }
    const refreshed = response.headers.get('x-refreshed-token');
    if (refreshed) this.token = refreshed;
    if (response.status === 401 && !retried) {
      await this.authenticate(true);
      return this.request<T>(method, path, body, true);
    }
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { error: text.slice(0, 300) };
    }
    if (!response.ok) {
      const p = parsed as { error?: unknown; message?: string; code?: string } | null;
      const message = typeof p?.error === 'string' ? p.error : ((p?.error as { message?: string })?.message ?? p?.message ?? `HTTP ${response.status}`);
      throw new UpstreamError(response.status, message, (p?.error as { code?: string })?.code ?? p?.code ?? 'UPSTREAM_ERROR');
    }
    return parsed as T;
  }

  /** 以 multipart 上传一个文件到 CloudCLI 的上传目录。field 为 images 或 files。 */
  async upload(field: 'images' | 'files', name: string, type: string, data: Buffer, retried = false): Promise<Array<{ path: string; name: string; size: number; mimeType: string }>> {
    const token = await this.authenticate();
    const form = new FormData();
    form.append(field, new Blob([data], { type }), name);
    let response: Response;
    try {
      response = await fetch(`${this.opts.baseUrl}/api/assets/${field}`, { method: 'POST', headers: { authorization: 'Bearer ' + token }, body: form, signal: AbortSignal.timeout(60_000) });
    } catch (error) {
      throw new UpstreamError(502, 'CloudCLI 无法连接：' + (error as Error).message, 'CLOUDCLI_UNREACHABLE');
    }
    if (response.status === 401 && !retried) {
      await this.authenticate(true);
      return this.upload(field, name, type, data, true);
    }
    const body = (await response.json().catch(() => ({}))) as { images?: unknown[]; attachments?: unknown[]; error?: string };
    if (!response.ok) throw new UpstreamError(response.status, body.error ?? '上传失败', 'UPLOAD_FAILED');
    return ((field === 'images' ? body.images : body.attachments) ?? []) as Array<{ path: string; name: string; size: number; mimeType: string }>;
  }

  /**
   * CloudCLI 自带的对话全文搜索（ripgrep）。接口以 SSE 逐个项目推送结果，这里读到 done 为止，
   * 最多等 20 秒；超时则返回已收到的部分。
   */
  async searchSessions(query: string, limit = 100, retried = false): Promise<Array<{ projectId?: string | null; projectName?: string; sessions?: Array<{ sessionId?: unknown; matches?: unknown }> }>> {
    const token = await this.authenticate();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    const results: Array<{ projectId?: string | null; projectName?: string; sessions?: Array<{ sessionId?: unknown; matches?: unknown }> }> = [];
    try {
      const response = await fetch(`${this.opts.baseUrl}/api/providers/search/sessions?q=${encodeURIComponent(query)}&limit=${limit}`, {
        headers: { authorization: 'Bearer ' + token, accept: 'text/event-stream' },
        signal: controller.signal,
      });
      if (response.status === 401 && !retried) {
        clearTimeout(timer);
        await this.authenticate(true);
        return this.searchSessions(query, limit, true);
      }
      if (!response.ok || !response.body) throw new UpstreamError(response.status, '搜索失败', 'SEARCH_FAILED');
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.+)$/m.exec(block)?.[1]?.trim();
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (event === 'done' || event === 'error') return results;
          if (event === 'result' && data) {
            try {
              const r = (JSON.parse(data) as { projectResult?: (typeof results)[number] }).projectResult;
              if (r) results.push(r);
            } catch {
              /* 忽略无法解析的一块 */
            }
          }
        }
      }
      return results;
    } catch (error) {
      if (controller.signal.aborted) return results;
      if (error instanceof UpstreamError) throw error;
      throw new UpstreamError(502, 'CloudCLI 无法连接：' + (error as Error).message, 'CLOUDCLI_UNREACHABLE');
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  /** CloudCLI 的成功响应多为 { success, data }，统一拆包。 */
  async data<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const result = await this.request<{ data?: T } & T>(method, path, body);
    return (result && typeof result === 'object' && 'data' in result ? result.data : result) as T;
  }

  async openSocket(): Promise<WebSocket> {
    const token = await this.authenticate();
    const url = this.opts.baseUrl.replace(/^http/, 'ws') + '/ws?token=' + encodeURIComponent(token);
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { handshakeTimeout: 10_000 });
      socket.once('open', () => resolve(socket));
      socket.once('unexpected-response', async (_req, res) => {
        if (res.statusCode === 401) this.token = undefined;
        reject(new UpstreamError(502, `CloudCLI WebSocket 握手失败：${res.statusCode}`, 'CLOUDCLI_WS_FAILED'));
      });
      socket.once('error', (error) => reject(new UpstreamError(502, 'CloudCLI WebSocket 连接失败：' + error.message, 'CLOUDCLI_WS_FAILED')));
    });
  }
}
