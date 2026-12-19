"""SmartRouter 插话钩子：由 Claude Code 在每次工具调用后（post）和准备结束一轮时（stop）调用。

网关把用户在运行中补充的信息写成收件箱文件：<收件箱>/<Claude 会话 ID>/<序号>.json。
这里逐个"认领"（改名后读取再删除，避免与网关或另一次钩子调用重复送达），
post 时作为 additionalContext 交给 Claude，stop 时以 block + reason 让 Claude 继续这一轮。

任何异常都静默退出（退出码 0）：钩子绝不能妨碍正常对话。没有收件箱时几毫秒内返回。
"""
import json
import os
import sys

INBOX = __INBOX__
PREFIX = '【用户插话】用户在你工作时补充了以下信息，请结合它调整接下来的工作：\n'


def claim(directory):
    texts = []
    try:
        names = sorted(n for n in os.listdir(directory) if n.endswith('.json'))
    except OSError:
        return texts
    for name in names[:50]:
        path = os.path.join(directory, name)
        taken = path + '.taken.%d' % os.getpid()
        try:
            os.rename(path, taken)
        except OSError:
            continue  # 已被别人认领
        try:
            with open(taken, encoding='utf-8') as f:
                text = json.load(f).get('text')
            if isinstance(text, str) and text.strip():
                texts.append(text.strip())
        except (OSError, ValueError):
            pass
        finally:
            try:
                os.unlink(taken)
            except OSError:
                pass
    return texts


def main():
    event = sys.argv[1] if len(sys.argv) > 1 else ''
    data = json.load(sys.stdin)
    session = data.get('session_id')
    if not isinstance(session, str) or not session or '/' in session or session.startswith('.'):
        return
    directory = os.path.join(INBOX, session)
    if not os.path.isdir(directory):
        return
    texts = claim(directory)
    if not texts:
        return
    message = PREFIX + '\n---\n'.join(texts)
    if event == 'post':
        print(json.dumps({'hookSpecificOutput': {'hookEventName': 'PostToolUse', 'additionalContext': message}}, ensure_ascii=False))
    elif event == 'stop':
        print(json.dumps({'decision': 'block', 'reason': message}, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        pass
    sys.exit(0)
