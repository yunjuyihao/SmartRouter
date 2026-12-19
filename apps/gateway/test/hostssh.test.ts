import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostSsh, muxPath } from '../src/hostssh.js';

const keyId = '0123456789abcdef';
const host = { username: 'me', hostname: 'PC', hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample', port: 47100 };
let root = '';
afterEach(() => root && rmSync(root, { recursive: true, force: true }));

describe('host ssh config', () => {
  it('reuses one connection for all commands so each command does not open a new tunnel', () => {
    root = mkdtempSync(join(tmpdir(), 'cf-ssh-'));
    const ssh = new HostSsh(root);
    ssh.write(keyId, host as never);
    const config = readFileSync(ssh.configPath(keyId), 'utf8');
    expect(config).toContain('  ControlMaster auto\n');
    expect(config).toContain(`  ControlPath ${join(root, keyId, 'cm')}\n`);
    expect(config).toContain('  ControlPersist 10m\n');
  });

  it('skips connection reuse when the socket path would be too long for a Unix socket', () => {
    const dir = join('/home/u/.ssh/claudefans-hosts', keyId);
    expect(muxPath(dir)).toBe(join(dir, 'cm'));
    expect(muxPath('/' + 'x'.repeat(120))).toBeUndefined();
  });
});
