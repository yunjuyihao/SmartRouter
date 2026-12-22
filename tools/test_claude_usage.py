"""额度读取脚本的离线测试：python3 -I tools/test_claude_usage.py（不需要安装 Claude Code）"""
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('claude_usage', Path(__file__).resolve().parent.parent / 'vps/probes/claude_usage.py')
usage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(usage)

# 2.1.355 的画法：光标定位，没有换行符，标题和重置时间后面带附加文字
NEW_SCREEN = (
    '\x1b[?1049h\x1b[2J\x1b[13;3HCurrent session · 2x\r\x1b[B  █▌\x1b[54G3% used\r\x1b[B  Resets 11pm (Asia/Seoul) · 1h 18m of 5h'
    '\x1b[17;3HCurrent week (all models) · Up to 2x\r\x1b[B  ███\x1b[54G34% used\r\x1b[B  Resets Dec 28, 9am (Asia/Seoul) · day 2 of 7'
    '\x1b[21;3HCurrent week (Fable)\r\x1b[B  \x1b[54G0% used\x1b[26;3HRefreshing usage…'
)


class ScreenTest(unittest.TestCase):
    def screen(self, *parts, size=5):
        screen = usage.Screen()
        for part in parts:
            data = part.encode()
            for at in range(0, len(data), size):
                screen.feed(data[at:at + size])
        return screen

    def test_new_layout(self):
        state = {}
        windows = usage.usage_windows(self.screen(NEW_SCREEN).text(), state)
        self.assertTrue(state['done'])
        self.assertEqual((windows['five_hour']['used'], windows['seven_day']['used']), (3, 34))
        self.assertTrue(all('resets_at' in window for window in windows.values()))

    def test_partial_repaint(self):
        # 刷新后只重画变化的一个数字，并擦掉刷新提示
        text = self.screen(NEW_SCREEN, '\x1b[18;55H5', '\x1b[26;1H\x1b[K').text()
        self.assertEqual(usage.usage_windows(text)['seven_day']['used'], 35)
        self.assertFalse(usage.REFRESHING.search(text))

    def test_scroll_and_erase(self):
        screen = self.screen(''.join(f'line {n}\r\n' for n in range(45)))
        self.assertEqual(screen.text().splitlines()[0], 'line 6')
        self.assertEqual(self.screen('abc\x1b[2D\x1b[K中x', '\x1b[1;1H').text().splitlines()[0], 'a中 x')
        self.assertEqual(self.screen('abc\r\nxyz\x1b[2J').text().strip(), '')


class TextTest(unittest.TestCase):
    def test_trust_folder(self):
        for shown in (
            ' Trust this folder?\n\n /srv/usage-probe\n\n Files here can run code',
            ' Trust this folder?\n\n │ /srv/usage\n │ -probe\n\n Files here can run code',
            ' Accessing workspace:\n\n /srv/usage-probe\n\n Quick safety check',
            ' Accessing workspace:\n\n /srv/usage\n -probe\n\n Quick safety check',
        ):
            self.assertEqual(usage.trust_folder(shown), '/srv/usage-probe')
        self.assertIsNone(usage.trust_folder('Welcome back'))

    def test_printed(self):
        windows = usage.printed_windows(
            'You are using your subscription\n\n'
            'Current session: 3% used · 1h 11m of 5h · resets Dec 22, 11pm (Asia/Seoul)\n'
            'Current week (all models): 35% used · resets Dec 28, 9am (Asia/Seoul)\n'
            'Current week (Fable): 0% used\n')
        self.assertEqual({name: window['used'] for name, window in windows.items()}, {'five_hour': 3, 'seven_day': 35})
        self.assertTrue(all('resets_at' in window for window in windows.values()))
        self.assertEqual(usage.printed_windows('Not logged in'), {})


if __name__ == '__main__':
    unittest.main()
