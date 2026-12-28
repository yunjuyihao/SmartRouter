import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approvedFolders, LinuxFolders } from '../src/main/linux-folders';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Linux folder approvals', () => {
  it('keeps each key and project separate and survives a restart', () => {
    const root = mkdtempSync(join(tmpdir(), 'smartrouter-folders-'));
    roots.push(root);
    const first = new LinuxFolders(root);
    first.set('key-a', '/home/me/a', '/home/me/a');
    first.set('key-a', '/home/me/b', '/home/me/b');
    first.set('key-b', '/home/me/a', '/home/me/a');

    const second = new LinuxFolders(root);
    expect(second.get('key-a', '/home/me/a')).toBe('/home/me/a');
    expect(second.get('key-a', '/home/me/b')).toBe('/home/me/b');
    expect(second.get('key-b', '/home/me/a')).toBe('/home/me/a');
    expect(second.get('key-b', '/home/me/b')).toBeUndefined();
    expect(second.approved('key-a', '/home/me/a', '/home/me/a')).toBe('/home/me/a');
    expect(second.approved('key-a', '/home/me/a', '/home/me/other')).toBeUndefined();
    expect(statSync(join(root, 'linux-folders.json')).mode & 0o777).toBe(0o600);
  });

  it('prunes approvals whose project no longer exists', () => {
    const root = mkdtempSync(join(tmpdir(), 'smartrouter-folders-'));
    roots.push(root);
    const folders = new LinuxFolders(root);
    folders.set('key-a', '/home/me/a', '/home/me/a');
    folders.set('key-a', '/home/me/b', '/home/me/b');
    folders.prune('key-a', ['/home/me/a']);
    expect(folders.get('key-a', '/home/me/a')).toBe('/home/me/a');
    expect(folders.get('key-a', '/home/me/b')).toBeUndefined();
    expect(JSON.parse(readFileSync(join(root, 'linux-folders.json'), 'utf8'))).toEqual({ 'key-a': { '/home/me/a': '/home/me/a' } });
  });

  it('ignores malformed data instead of treating it as an approval', () => {
    const root = mkdtempSync(join(tmpdir(), 'smartrouter-folders-'));
    roots.push(root);
    const path = join(root, 'linux-folders.json');
    writeFileSync(path, JSON.stringify({ 'key-a': { '/home/me/a': 42 }, 'key-b': 'broken' }));
    const folders = new LinuxFolders(root);
    expect(folders.get('key-a', '/home/me/a')).toBeUndefined();
    expect(folders.get('key-b', '/home/me/a')).toBeUndefined();
  });

  it('only mounts locally approved folders that still match the server project', () => {
    const root = mkdtempSync(join(tmpdir(), 'smartrouter-folders-'));
    roots.push(root);
    const folders = new LinuxFolders(root);
    folders.set('key-a', '/project/a', '/workspace/a');
    folders.set('key-a', '/project/b', '/workspace/b');
    folders.set('key-a', '/project/gone', '/workspace/gone');
    const projects = [
      { path: '/project/a', localFolder: '/workspace/a' },
      { path: '/project/b', localFolder: '/workspace/changed-by-server' },
      { path: '/project/c', localFolder: '/workspace/c' },
    ];
    expect(approvedFolders(projects, 'key-a', folders)).toEqual(['/workspace/a']);
    expect(folders.get('key-a', '/project/gone')).toBeUndefined();
    expect(folders.get('key-a', '/project/b')).toBe('/workspace/b');
  });
});
