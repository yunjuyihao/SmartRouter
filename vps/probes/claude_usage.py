# Derived from Safe Code (https://github.com/Muchuaner/safe-code), MIT License,
# Copyright (c) 2026 Safe Code contributors. See NOTICE.md.
"""Read subscription windows with Claude Code's interactive /usage command."""

import codecs
import errno
import fcntl
import json
import contextlib
import os
from pathlib import Path
import pty
import re
import selectors
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
import unicodedata


WINDOW_NAMES = {
    'current session': 'five_hour',
    'current week (all models)': 'seven_day',
    'current week': 'seven_day',
}
ESCAPES = re.compile(r'\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Za-z0-9]|[@-_])')
COLUMNS = re.compile(r'\x1b\[[0-9]*[CG]')
# 全屏界面（2.1.355 起）用光标定位换行，不输出换行符
ROWS = re.compile(r'\x1b\[[0-9;]*[Hf]')
USED = re.compile(r'(?<![\d.])(\d{1,3}(?:\.\d+)?)\s*%\s*(used|remaining|left)\b', re.IGNORECASE)
PROMPT = re.compile(r'(?m)^\s*[❯›]\s*(?:Try [^\n]*|Ask [^\n]*|Type [^\n]*)?$')
USAGE_COMMAND = re.compile(r'(?im)^[ \t]*(?:[❯›][ \t]*)?/usage[ \t]+(?:[–-][ \t]*)?(?:show|display|view|check)\b')
TRUST_YES = re.compile(r'(?im)^[ \t]*[❯›][ \t]*(?:1\.[ \t]*)?Yes,[ \t]+I trust this folder[ \t]*$')
TRUST_NO = re.compile(r'(?im)^[ \t]*[❯›][ \t]*(?:2\.[ \t]*)?No,[ \t]+exit[ \t]*\n[ \t]*Yes,[ \t]+I trust this folder[ \t]*$')
TRUST_OPTION = re.compile(r'(?:[❯›]\s*)?(?:[12]\.\s*)?(?:No,\s+exit|Yes,\s+I trust this folder)|enter to confirm\b.*', re.IGNORECASE)


def trust_folder(text):
    """信任文件夹确认框里显示的路径；没有出现确认框时返回 None。

    标题旧版是 "Accessing workspace:"，2.1.355 起是 "Trust this folder?"。路径在标题下面，太长时折成几行（新版折行时带竖线）。
    """
    for title in ('Trust this folder?', 'Accessing workspace:'):
        if title in text:
            path = ''
            for line in text.rsplit(title, 1)[1].splitlines():
                line = line.strip().lstrip('│').strip()
                if line:
                    path += line
                elif path:
                    break
            return path
    return None


ROWS_COUNT, COLUMNS_COUNT = 40, 120
SEQUENCE = re.compile(r'\x1b(?:\[([0-?]*)[ -/]*([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Za-z0-9]|[ -Z\\^-~])')


class Screen:
    """按光标移动和擦除把输出还原成屏幕上的样子。Claude Code 只重画有变化的几个字，光看输出流读不出完整的数值。"""

    def __init__(self, rows=ROWS_COUNT, columns=COLUMNS_COUNT):
        self.rows, self.columns = rows, columns
        self.cells = [[' '] * columns for _ in range(rows)]
        self.row = self.column = 0
        self.decoder = codecs.getincrementaldecoder('utf-8')('replace')
        self.pending = ''

    def text(self):
        return '\n'.join(''.join(line).rstrip() for line in self.cells)

    def newline(self):
        if self.row < self.rows - 1:
            self.row += 1
        else:
            self.cells = self.cells[1:] + [[' '] * self.columns]

    def feed(self, data):
        text, at = self.pending + self.decoder.decode(data), 0
        self.pending = ''
        while at < len(text):
            char = text[at]
            if char == '\x1b':
                match = SEQUENCE.match(text, at)
                if match:
                    if match[2]:
                        self.control(match[1], match[2])
                    at = match.end()
                    continue
                if len(text) - at < 4096:
                    # 控制序列还没收全，等下一段
                    self.pending = text[at:]
                    return
            elif char == '\r':
                self.column = 0
            elif char == '\n':
                self.newline()
            elif char == '\b':
                self.column = max(0, self.column - 1)
            elif char >= ' ' and not unicodedata.combining(char):
                if self.column >= self.columns:
                    self.column = 0
                    self.newline()
                self.cells[self.row][self.column] = char
                self.column += 2 if unicodedata.east_asian_width(char) in 'WF' else 1
            at += 1

    def control(self, parameters, final):
        if parameters[:1] in ('?', '>', '<', '='):
            if final in 'hl' and parameters in ('?1049', '?47', '?1047'):
                self.cells = [[' '] * self.columns for _ in range(self.rows)]
            return
        numbers = [int(number) if number.isdigit() else 0 for number in parameters.split(';')]
        count = max(1, numbers[0])
        line, column = self.cells[self.row], min(self.column, self.columns - 1)
        if final in 'Hf':
            self.row = min(count, self.rows) - 1
            self.column = min(max(1, numbers[1]) if len(numbers) > 1 else 1, self.columns) - 1
        elif final == 'G':
            self.column = min(count, self.columns) - 1
        elif final == 'd':
            self.row = min(count, self.rows) - 1
        elif final in 'AF':
            self.row = max(0, self.row - count)
        elif final in 'BE':
            self.row = min(self.rows - 1, self.row + count)
        elif final == 'C':
            self.column = min(self.columns - 1, self.column + count)
        elif final == 'D':
            self.column = max(0, column - count)
        elif final == 'X':
            line[column:column + count] = [' '] * len(line[column:column + count])
        elif final in 'KJ':
            start = 0 if numbers[0] in (1, 2, 3) else column
            end = column + 1 if numbers[0] == 1 else self.columns
            line[start:end] = [' '] * (end - start)
            if final == 'J':
                others = range(self.row + 1, self.rows) if numbers[0] == 0 else range(self.row) if numbers[0] == 1 else range(self.rows)
                for index in others:
                    self.cells[index] = [' '] * self.columns
        if final in 'EF':
            self.column = 0


class UsageUnavailable(ValueError):
    pass


def terminal_text(text):
    return ESCAPES.sub('', COLUMNS.sub(' ', ROWS.sub('\n', text))).replace('\r\r\n', '\n').replace('\r\n', '\n').replace('\r', '\n')


RESETS = re.compile(r'^\s*Resets\s+(.+?)\s*\(([^)]+)\)\s*(?:·.*)?$', re.IGNORECASE)
RESET_WHEN = re.compile(
    r'^(?:(?P<mon>[A-Za-z]{3,9})\.?\s+(?P<day>\d{1,2})(?:,?\s+(?P<year>\d{4}))?(?:,|\s+at)?\s+)?'
    r'(?P<hour>\d{1,2})(?::(?P<minute>\d{2}))?\s*(?P<ampm>am|pm)$', re.IGNORECASE)
MONTHS = {m: i for i, m in enumerate(('jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'), 1)}


def reset_epoch(when, zone, now=None):
    """把 "2:50pm" / "Nov 30, 9am" 这类重置时间（附时区）换成 Unix 秒；无法识别时返回 None。"""
    from datetime import datetime, timedelta
    try:
        from zoneinfo import ZoneInfo
        tz = ZoneInfo(zone.strip())
    except Exception:
        return None
    m = RESET_WHEN.match(when.strip())
    if not m:
        return None
    hour = int(m['hour']) % 12 + (12 if m['ampm'].lower() == 'pm' else 0)
    minute = int(m['minute'] or 0)
    current = datetime.fromtimestamp(now if now is not None else time.time(), tz)
    try:
        if m['mon']:
            month = MONTHS.get(m['mon'][:3].lower())
            if not month:
                return None
            year = int(m['year']) if m['year'] else current.year
            moment = datetime(year, month, int(m['day']), hour, minute, tzinfo=tz)
            if not m['year'] and moment < current - timedelta(days=2):
                moment = moment.replace(year=year + 1)
        else:
            moment = current.replace(hour=hour, minute=minute, second=0, microsecond=0)
            if moment < current - timedelta(minutes=1):
                moment += timedelta(days=1)
    except ValueError:
        return None
    return int(moment.timestamp())


def usage_windows(text, complete=None):
    """Keep only aggregate plan windows, percentages and reset times.

    complete（可选 dict）：两个窗口的用量行之后都已出现下一行时置 complete['done']=True，
    说明重置时间行（如果 Claude Code 会显示）也已经到达。
    """
    windows, window, last, waiting = {}, None, None, set()
    for line in terminal_text(text).splitlines():
        stripped = line.strip(' │┃#*\t')
        if not stripped:
            continue
        if last:
            waiting.discard(last)
            if (reset := RESETS.match(stripped)) and (epoch := reset_epoch(reset[1], reset[2])):
                windows[last]['resets_at'] = epoch
            last = None
        # 促销期间标题后面会带倍数，例如 "Current week (all models) · Up to 2x"
        label = stripped.split(' · ')[0].strip().rstrip(':').casefold()
        if label in WINDOW_NAMES:
            window = WINDOW_NAMES[label]
        elif label.startswith(('current ', 'extra usage', 'usage credits')):
            window = None
        if window and (match := USED.search(line)):
            percent = float(match[1])
            if 0 <= percent <= 100:
                used = percent if match[2].casefold() == 'used' else 100 - percent
                windows[window] = {'used': used}
                last = window
                waiting.add(window)
            window = None
    if complete is not None:
        complete['done'] = len(windows) == 2 and not waiting
    return windows


def read_subscription(timeout=20, workdir=None, fallback=40):
    # TODO: Replace this direct CLI probe with a CloudCLI-backed source and remove the launcher.
    if any(os.environ.get(name) for name in (
        'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
        'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
    )):
        raise UsageUnavailable('当前 Claude Code 使用 API 或第三方认证。')
    cli = Path.home()/'.local/bin/claude'
    if not os.access(cli, os.X_OK):
        raise UsageUnavailable('VPS 工作账户尚未安装 Claude Code。')

    deadline = time.monotonic() + timeout
    env = {**os.environ, 'TERM': 'xterm-256color', 'LANG': 'C.UTF-8', 'DISABLE_AUTOUPDATER': '1'}
    env['PATH'] = str(cli.parent) + ':/opt/safe-code/node/bin:' + env.get('PATH', '/usr/bin:/bin')
    # 网关传入固定的工作目录：Claude Code 每个目录只记一个项目，查完由网关经 CloudCLI 删掉，不会越积越多。
    # 没有传入时（旧版管理端直接调用）沿用一次性的临时目录。
    if workdir:
        os.makedirs(workdir, mode=0o700, exist_ok=True)
        holder = contextlib.nullcontext(workdir)
    else:
        holder = tempfile.TemporaryDirectory(prefix='safe-code-usage-')
    with holder as workspace:
        auth = subprocess.run([str(cli), 'auth', 'status', '--json'], cwd=workspace, env=env,
                              capture_output=True, timeout=min(timeout, 4), check=False)
        try:
            account = json.loads(auth.stdout)
        except ValueError:
            account = {}
        if auth.returncode or not isinstance(account, dict) or account.get('loggedIn') is not True:
            raise UsageUnavailable('请先在 VPS 工作账户的 Claude Code 中登录订阅账户。')
        if account.get('authMethod') != 'claude.ai' and not (
            account.get('apiProvider') == 'firstParty' and account.get('subscriptionType')
        ):
            raise UsageUnavailable('VPS 工作账户未使用 Claude 订阅登录。')

        try:
            return screen_usage(cli, workspace, env, deadline)
        except UsageUnavailable:
            # 界面改版后可能读不出来
            if windows := print_usage(cli, workspace, env, fallback):
                return windows
            raise


def screen_usage(cli, workspace, env, deadline):
    command = [str(cli), '--safe-mode', '--setting-sources', '', '--tools', '',
               '--strict-mcp-config', '--permission-mode', 'dontAsk']
    master, slave = pty.openpty()
    try:
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', ROWS_COUNT, COLUMNS_COUNT, 0, 0))
            child = subprocess.Popen(command, cwd=workspace, env=env, stdin=slave, stdout=slave,
                                     stderr=slave, start_new_session=True)
        finally:
            os.close(slave)
        try:
            return query_usage(master, deadline, str(Path(workspace).resolve()))
        finally:
            if child.poll() is None:
                try:
                    os.killpg(child.pid, signal.SIGTERM)
                    child.wait(timeout=0.5)
                except ProcessLookupError:
                    pass
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(child.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    child.wait()
    finally:
        os.close(master)


REFRESH_SECONDS = 8
REFRESHING = re.compile(r'Refreshing usage', re.IGNORECASE)
# 5 小时窗口的重置时间不可能在 5 小时以后：超出说明显示的是旧窗口（重置时间已过、被当成了明天）
FIVE_HOUR_LIMIT = 5 * 3600 + 15 * 60


def sane(windows, now=None):
    now = now if now is not None else time.time()
    five = windows.get('five_hour')
    if five and five.get('resets_at') and not (now - 60 <= five['resets_at'] <= now + FIVE_HOUR_LIMIT):
        del five['resets_at']
    return windows


# claude -p "/usage" 的一行，例如 "Current session: 3% used · 1h 11m of 5h · resets Dec 22, 11pm (Asia/Seoul)"
PRINTED = re.compile(r'^\s*(current [^:]+):\s*(\d{1,3}(?:\.\d+)?)\s*%\s*(used|remaining|left)\b(.*)$', re.IGNORECASE)


def printed_windows(text):
    windows = {}
    for line in text.splitlines():
        if not (match := PRINTED.match(line)):
            continue
        window, percent = WINDOW_NAMES.get(match[1].split(' · ')[0].strip().casefold()), float(match[2])
        if not window or percent > 100:
            continue
        windows[window] = {'used': percent if match[3].casefold() == 'used' else 100 - percent}
        reset = RESETS.match(match[4].split(' · ')[-1])
        if reset and (epoch := reset_epoch(reset[1], reset[2])):
            windows[window]['resets_at'] = epoch
    return windows


def print_usage(cli, workspace, env, timeout):
    """备用：让 Claude Code 直接打印 /usage（不调用模型，不花额度）。

    不依赖界面布局，但会先统计完本机会话才输出，要二十多秒，所以只在读不出界面时用。
    """
    command = [str(cli), '-p', '/usage', '--safe-mode', '--setting-sources', '', '--tools', '',
               '--strict-mcp-config', '--no-session-persistence', '--output-format', 'json']
    child = subprocess.Popen(command, cwd=workspace, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        printed = json.loads(child.communicate(timeout=timeout)[0])
    except (ValueError, subprocess.TimeoutExpired):
        return {}
    finally:
        if child.poll() is None:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(child.pid, signal.SIGKILL)
            child.communicate()
    result = printed.get('result') if isinstance(printed, dict) else None
    return sane(printed_windows(result)) if isinstance(result, str) else {}


def query_usage(terminal, deadline, workspace):
    """启动后输入 /usage 读取额度。

    /usage 先显示上次缓存的数值（带 "Refreshing usage…"），约两秒后换成从服务器取到的新数值，
    所以要等 "Refreshing" 消失再读。它一直不消失（网络慢）时用缓存的数值。
    """
    phase = 'startup'
    output = b''
    trust_confirmations = 0
    selecting_trust = False
    screen = Screen()
    cached, refreshing, give_up, ready_at = None, False, 0, None
    with selectors.DefaultSelector() as selector:
        selector.register(terminal, selectors.EVENT_READ)
        while time.monotonic() < deadline:
            wait = max(0, deadline - time.monotonic())
            if ready_at:
                wait = min(wait, max(0, ready_at - time.monotonic()))
            if not selector.select(wait):
                break
            try:
                chunk = os.read(terminal, 65536)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
            if not chunk:
                break
            if b'\x1b[6n' in chunk:
                os.write(terminal, b'\x1b[1;1R')
            screen.feed(chunk)
            output = (output + chunk)[-128*1024:]
            text = terminal_text(output.decode('utf-8', errors='replace'))
            if phase == 'startup':
                # After selecting the private temporary folder the CLI can repaint only
                # the menu. A different path or any unrelated text requires fresh verification.
                redraw = (selecting_trust or trust_confirmations > 0) and all(
                    TRUST_OPTION.fullmatch(line.strip()) for line in text.splitlines() if line.strip())
                verified = trust_confirmations < 2 and (trust_folder(text) == workspace or redraw)
                if verified and TRUST_YES.search(text):
                    # The CLI is in the fresh empty directory created only for this query.
                    if selecting_trust:
                        time.sleep(0.12)
                    os.write(terminal, b'\r')
                    trust_confirmations += 1
                    selecting_trust, output = False, b''
                elif verified and not selecting_trust and TRUST_NO.search(text):
                    # 确认框刚弹出时会重置一次选项（2.1.355），等它稳定再按键
                    time.sleep(0.6)
                    os.write(terminal, b'\x1b[B')
                    selecting_trust, output = True, b''
                elif PROMPT.search(text):
                    os.write(terminal, b'/usage')
                    phase, output = 'preview', b''
            elif phase == 'preview' and USAGE_COMMAND.search(text):
                # Enter is sent only after Claude Code shows the registered slash command.
                os.write(terminal, b'\r')
                phase, output = 'usage', b''
            elif phase == 'usage':
                state, now = {}, time.monotonic()
                windows = usage_windows(screen.text(), state)
                if not state.get('done'):
                    ready_at = None
                    continue
                cached = windows
                give_up = give_up or now + REFRESH_SECONDS
                if REFRESHING.search(screen.text()):
                    refreshing, ready_at = True, give_up
                elif not refreshing:
                    # 刷新提示可能稍后才画出来
                    ready_at = ready_at or now + 1
                elif not ready_at or ready_at == give_up:
                    # 刷新完成：再等一下，让这一屏画完整
                    ready_at = min(give_up, now + 0.3)
                if now >= ready_at:
                    break
    if cached:
        return sane(cached)
    if phase == 'startup':
        text = terminal_text(output.decode('utf-8', errors='replace'))
        if re.search(r'\b(?:ENOSPC|no space left on device)\b', text, re.I):
            raise UsageUnavailable('VPS 磁盘空间不足，Claude Code 无法启动用量查询。')
        raise UsageUnavailable('订阅已登录，但 Claude Code 未在限时内显示提示符。请在 VPS 终端启动 Claude Code，检查启动提示后运行 /usage。')
    if phase == 'preview':
        raise UsageUnavailable('Claude Code 未显示内置 /usage 命令。请检查 VPS 上的 Claude Code 版本。')
    raise UsageUnavailable('Claude Code /usage 未返回订阅额度，请稍后手动刷新。')


if __name__ == '__main__':
    try:
        windows = read_subscription(workdir=sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else None)
        print(json.dumps({'state': 'available', 'windows': windows, 'sampled_at': int(time.time())}))
    except UsageUnavailable as error:
        print(json.dumps({'state': 'unavailable', 'windows': {}, 'reason': str(error)}))
    except (OSError, subprocess.SubprocessError) as error:
        reason = ('VPS 磁盘空间不足，Claude Code 无法启动用量查询。'
                  if isinstance(error, OSError) and error.errno == errno.ENOSPC
                  else 'VPS 上的 Claude Code 用量查询未完成。')
        print(json.dumps({'state': 'unavailable', 'windows': {}, 'reason': reason}))
