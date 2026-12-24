"""部署端"SSH 防爆破"（setup_ssh_guard）的流程测试：系统命令是假的，配置文件写在临时目录。只能在 Linux 上跑。
运行：python3 -I tools/test_ssh_guard.py"""
import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

module = Path(__file__).resolve().parents[1] / 'vps/agent/agent.py'
spec = importlib.util.spec_from_file_location('agent', module)
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)


class SshGuard(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.jail, self.login, self.main = root / 'jail.local', root / 'login.conf', root / 'sshd_config'
        self.main.write_text('Include /etc/ssh/sshd_config.d/*.conf\n')
        self.lines, self.commands, self.broken = [], [], set()
        self.settings = {'maxretry': '3', 'bantime': '3600'}

        def run(args, check=True, env=None, stdin=None, timeout=180):
            line = ' '.join(args)
            self.commands.append(line)
            out = ''
            if line == 'sshd -T':
                out = 'port 22\nport 2222\nmaxstartups ' + ('60:30:200' if self.login.exists() else '10:30:100') + '\n'
            elif line.startswith('fail2ban-client get sshd '):
                out = self.settings[args[-1]] + '\n'
            elif line == 'fail2ban-client status sshd':
                out = '|- Filter\n`- Actions\n   |- Currently banned:\t2\n   |- Total banned:\t7\n'
            if line in self.broken:
                if check:
                    raise RuntimeError('坏了：' + line)
                return SimpleNamespace(returncode=1, stdout='', stderr='')
            return SimpleNamespace(returncode=0, stdout=out, stderr='')

        real = Path

        def path(value, *rest):
            return self.main if str(value) == '/etc/ssh/sshd_config' else real(value, *rest)

        for name, value in [('run', run), ('apt', lambda p: None), ('log', self.lines.append), ('SSH_GUARD_JAIL', self.jail),
                            ('SSH_GUARD_LOGIN', self.login), ('Path', path)]:
            p = patch.object(agent, name, value)
            p.start()
            self.addCleanup(p.stop)
        for target, value in [('time.sleep', lambda s: None), ('shutil.which', lambda n: '/usr/bin/' + n)]:
            p = patch(target, value)
            p.start()
            self.addCleanup(p.stop)

    def test_install(self):
        agent.setup_ssh_guard({'clientIp': '203.0.113.9', 'sshPort': 2200})
        text = self.jail.read_text()
        for line in ['maxretry = 3', 'bantime = 3600', 'port = 22,2200,2222', 'ignoreip = 127.0.0.1/8 ::1 203.0.113.9']:
            self.assertIn(line + '\n', text)
        self.assertIn('MaxStartups 60:30:200', self.login.read_text())
        self.assertLess(self.commands.index('sshd -t'), self.commands.index('systemctl reload ssh'))
        self.assertEqual(agent.ssh_guard_status(), {'banned': 2, 'total': 7})

    def test_unknown_or_bad_address(self):
        agent.setup_ssh_guard({'clientIp': None})
        self.assertIn('ignoreip = 127.0.0.1/8 ::1\n', self.jail.read_text())
        with self.assertRaises(ValueError):
            agent.setup_ssh_guard({'clientIp': '1.2.3.4\nmaxretry = 99'})

    def test_bad_jail_is_restored(self):
        self.broken.add('fail2ban-client -t')
        with self.assertRaises(RuntimeError):
            agent.setup_ssh_guard({})
        self.assertFalse(self.jail.exists())
        self.jail.write_text('旧的')
        with self.assertRaises(RuntimeError):
            agent.setup_ssh_guard({})
        self.assertEqual(self.jail.read_text(), '旧的')
        self.assertFalse(self.login.exists())

    def test_settings_not_applied(self):
        self.settings['maxretry'] = '5'
        with self.assertRaises(RuntimeError):
            agent.setup_ssh_guard({})
        self.assertFalse(self.jail.exists())

    def test_bad_sshd_config_is_removed_without_reload(self):
        self.broken.add('sshd -t')
        agent.setup_ssh_guard({})
        self.assertTrue(self.jail.exists())
        self.assertFalse(self.login.exists())
        self.assertNotIn('systemctl reload ssh', self.commands)

    def test_no_include(self):
        self.main.write_text('# Include /etc/ssh/sshd_config.d/*.conf\n')
        agent.setup_ssh_guard({})
        self.assertFalse(self.login.exists())

    def test_status_when_missing(self):
        self.assertIsNone(agent.ssh_guard_status())
        self.jail.write_text('')
        self.broken.add('fail2ban-client status sshd')
        self.assertIsNone(agent.ssh_guard_status())

    def test_client_address_from_parent(self):
        """父进程有 SSH_CONNECTION、自己没有（sudo 清掉了）时也找得到。"""
        code = ("import importlib.util as u;s=u.spec_from_file_location('a',%r);m=u.module_from_spec(s);s.loader.exec_module(m);print(m.ssh_client())" % str(module))
        shell = f'env -u SSH_CONNECTION {sys.executable} -I -c "$CODE"; true'
        done = subprocess.run(['sh', '-c', shell], text=True, capture_output=True, env={**os.environ, 'CODE': code, 'SSH_CONNECTION': '198.51.100.7 50000 10.0.0.2 2200'})
        self.assertEqual(done.stdout.strip(), "('198.51.100.7', 2200)", done.stderr)


if __name__ == '__main__':
    unittest.main()
