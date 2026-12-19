"""以 root 运行：报告 claudefans 网关的安装与运行状态。只读。输出单行 JSON。"""
import json
import subprocess
from pathlib import Path

MANIFEST = Path('/etc/claudefans/gateway.json')


def sh(args):
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None


def active(unit):
    r = sh(['systemctl', 'is-active', unit])
    return bool(r) and r.stdout.strip() == 'active'


def main():
    result = {'installed': False, 'active': False, 'legacy': False, 'cloudcli': active('safe-code-cloudcli') or active('claudefans-cloudcli')}
    try:
        manifest = json.loads(MANIFEST.read_text())
        result.update(installed=True, manifest=manifest, active=active('claudefans-gateway'))
    except (OSError, ValueError):
        # 开发阶段手动运行（未装成系统服务）的网关
        r = sh(['pgrep', '-f', 'claudefans-gateway.mjs serve'])
        result['legacy'] = bool(r) and bool(r.stdout.strip())
    print(json.dumps(result))


if __name__ == '__main__':
    main()
