import { describe, expect, it } from 'vitest';
import { explainNoResult } from '../src/main/hostbridge';

describe('hostbridge install errors', () => {
  it('recognises a cancelled UAC prompt', () => {
    expect(explainNoResult({ code: 1223, out: 'CF_UAC_CANCELED' }, [])).toBe('你取消了管理员授权');
    expect(explainNoResult({ code: 2, out: '操作已被用户取消。' }, [])).toBe('你取消了管理员授权');
  });

  it('explains a PowerShell that cannot start', () => {
    expect(explainNoResult({ code: 1, out: 'spawn C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe ENOENT' }, [])).toMatch(/^无法启动 PowerShell/);
  });

  it('blames security software when the script never ran', () => {
    expect(explainNoResult({ code: 1, out: '' }, [])).toMatch(/安装脚本没有运行.*退出码 1/);
  });

  it('reports the last step when the script stopped midway', () => {
    const msg = explainNoResult({ code: -1, out: '' }, ['10:00:00 开始 PowerShell 5.1 语言模式 FullLanguage', '10:00:01 校验并解压 OpenSSH']);
    expect(msg).toContain('最后一步：校验并解压 OpenSSH');
    expect(msg).toContain('退出码 -1');
  });
});
