import { describe, expect, it } from 'vitest';
import { validFolder } from '../src/state.js';

describe('local folder validation', () => {
  it('keeps Windows drive and UNC paths working', () => {
    expect(validFolder('C:\\Users\\me\\论文\\')).toBe('C:\\Users\\me\\论文');
    expect(validFolder('\\\\server\\share\\project\\')).toBe('\\\\server\\share\\project');
    expect(validFolder('C:')).toBe('C:\\');
  });

  it('accepts POSIX absolute paths used by the Linux client', () => {
    expect(validFolder('/home/me/论文/')).toBe('/home/me/论文');
    expect(validFolder('/tmp/project with spaces')).toBe('/tmp/project with spaces');
  });

  it('rejects relative paths, root and control characters', () => {
    for (const folder of ['relative/path', '/', '//', '/home/me\nproject', '/home/me\u0000project', '']) {
      expect(() => validFolder(folder)).toThrow();
    }
  });
});
