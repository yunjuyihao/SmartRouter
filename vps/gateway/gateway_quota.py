"""以 root 运行：请网关查询一次 Claude 额度（管理端"刷新 Claude 额度"）。输出单行 JSON。

网关查询时用固定目录，查完经 CloudCLI 删掉 Claude Code 留下的对话记录，不会在 CloudCLI 里多出空项目。
网关不存在或版本过旧（不认识这个操作）时输出 {"fallback": true}，管理端改为直接运行查询脚本。
"""
import json
import socket
from pathlib import Path

MANIFEST = Path('/etc/claudefans/gateway.json')


def main():
    try:
        manifest = json.loads(MANIFEST.read_text())
        config = json.loads(Path(manifest['config']).read_text())
        path = str(Path(config['stateDir']) / 'admin.sock')
    except (OSError, ValueError, KeyError, TypeError):
        print(json.dumps({'fallback': True}))
        return
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(70)
            conn.connect(path)
            conn.sendall(b'{"op":"quota","refresh":true}\n')
            data = b''
            while len(data) < 256 * 1024:
                chunk = conn.recv(65536)
                if not chunk:
                    break
                data += chunk
        reply = json.loads(data.decode('utf-8'))
    except (OSError, ValueError) as error:
        print(json.dumps({'error': '网关管理通道没有响应：' + str(error)[:200]}))
        return
    if 'error' in reply:
        print(json.dumps({'fallback': True} if '未知管理操作' in str(reply['error']) else {'error': str(reply['error'])[:300]}))
        return
    print(json.dumps({'quota': reply.get('value')}))


if __name__ == '__main__':
    main()
