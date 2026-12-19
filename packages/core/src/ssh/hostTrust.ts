import { createHash } from 'node:crypto';

/** 与 OpenSSH `ssh-keygen -lf` 一致的 SHA256 指纹格式。 */
export function fingerprintOf(hostKey: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(hostKey).digest('base64').replace(/=+$/, '');
}

export type TrustVerdict =
  | { kind: 'trusted' }
  | { kind: 'unknown'; fingerprint: string }
  | { kind: 'changed'; fingerprint: string; previous: string };

/** 主机指纹存储。实现方负责持久化（管理端用加密前的普通 JSON 即可，指纹不是秘密）。 */
export interface HostKeyStore {
  get(host: string, port: number): string | undefined;
  set(host: string, port: number, fingerprint: string): void;
}

export function judgeHostKey(store: HostKeyStore, host: string, port: number, fingerprint: string): TrustVerdict {
  const previous = store.get(host, port);
  if (previous === undefined) return { kind: 'unknown', fingerprint };
  if (previous === fingerprint) return { kind: 'trusted' };
  return { kind: 'changed', fingerprint, previous };
}

export class MemoryHostKeyStore implements HostKeyStore {
  private readonly entries = new Map<string, string>();
  get(host: string, port: number) {
    return this.entries.get(`${host}:${port}`);
  }
  set(host: string, port: number, fingerprint: string) {
    this.entries.set(`${host}:${port}`, fingerprint);
  }
}
