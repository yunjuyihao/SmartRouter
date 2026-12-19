"""连接后一次性读取：系统、权限、工作账户。只读，无依赖。

输出单行 JSON。兼容 claudefans 与 Safe Code 两种部署记录位置。
"""
import json
import os
import pwd
import subprocess
from pathlib import Path

STATE_DIRS = [Path('/var/lib/claudefans'), Path('/var/lib/safe-code')]


def os_release():
    data = {}
    try:
        for line in Path('/etc/os-release').read_text().splitlines():
            if '=' in line:
                key, value = line.split('=', 1)
                data[key] = value.strip().strip('"')
    except OSError:
        pass
    return data


def sudo_ok():
    if os.geteuid() == 0:
        return True
    try:
        return subprocess.run(['sudo', '-n', 'true'], capture_output=True, timeout=5).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def main():
    info = os_release()
    print(json.dumps({
        'osId': info.get('ID', ''),
        'osName': info.get('PRETTY_NAME', ''),
        'osVersion': info.get('VERSION_ID', ''),
        'arch': os.uname().machine,
        'hostname': os.uname().nodename,
        'isRoot': os.geteuid() == 0,
        'sudo': sudo_ok(),
        'loginUser': pwd.getpwuid(os.geteuid()).pw_name,
    }))


if __name__ == '__main__':
    main()
