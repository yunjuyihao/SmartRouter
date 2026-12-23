"""以 root 运行：经管理通道读取 claudefans 网关当前的运行/排队数。只读，输出单行 JSON。

管理端每 10 秒调用一次，所以只用标准库直连 unix socket，不启动 Node。
"""
import json
import socket
from pathlib import Path

MANIFEST = Path('/etc/claudefans/gateway.json')


def main():
    try:
        manifest = json.loads(MANIFEST.read_text())
    except (OSError, ValueError):
        print(json.dumps({'installed': False}))
        return
    try:
        config = json.loads(Path(manifest['config']).read_text())
        path = str(Path(config['stateDir']) / 'admin.sock')
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(5)
            conn.connect(path)
            conn.sendall(b'{"op":"status"}\n')
            data = b''
            while len(data) < 256 * 1024:
                chunk = conn.recv(65536)
                if not chunk:
                    break
                data += chunk
        reply = json.loads(data.decode('utf-8'))
        if 'error' in reply:
            raise ValueError(reply['error'])
        value = reply['value']
        # quota：网关缓存的最近一次额度（只读缓存，不会触发查询）
        # byProvider：Claude、Codex 各自的运行/排队数（网关 0.28.0 起，并发名额分开算）
        # memoryWaiting：有并发名额、在等内存降下来的排队数（网关 0.43.0 起）
        print(json.dumps({'installed': True, 'active': int(value['active']), 'queued': int(value['queued']), 'limits': value.get('limits'), 'byProvider': value.get('byProvider'), 'memoryWaiting': value.get('memoryWaiting'), 'quota': value.get('quota')}))
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(json.dumps({'installed': True, 'error': '网关管理通道没有响应：' + str(error)[:200]}))


if __name__ == '__main__':
    main()
