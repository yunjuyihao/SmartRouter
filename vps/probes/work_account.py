"""以 root 运行：读取已部署的工作账户名与主目录（不输出密码）。"""
import json
import pwd
from pathlib import Path

for state in (Path('/var/lib/claudefans'), Path('/var/lib/safe-code')):
    path = state/'account.json'
    try:
        username = json.loads(path.read_text())['username']
        entry = pwd.getpwnam(username)
    except (OSError, ValueError, KeyError, TypeError):
        continue
    if entry.pw_uid == 0:
        continue
    print(json.dumps({'username': username, 'home': entry.pw_dir, 'source': str(state)}))
    break
else:
    print(json.dumps({'username': None}))
