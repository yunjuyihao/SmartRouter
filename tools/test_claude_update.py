"""部署端安装 / 更新 Claude Code（setup_claude、setup_claude_update）的流程测试：官方下载服务是假的，
写用户目录的脚本真的在临时主目录里运行。只能在 Linux 上跑。
运行：python3 -I tools/test_claude_update.py"""
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

module = Path(__file__).resolve().parents[1] / 'vps/agent/agent.py'
spec = importlib.util.spec_from_file_location('agent', module)
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)


def program(release, code=0):
    return f'#!/bin/sh\necho "{release} (Claude Code)"\nexit {code}\n'.encode()


class ClaudeUpdate(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.home = self.folder / 'home'
        self.versions = self.home / '.local/share/claude/versions'
        self.link = self.home / '.local/bin/claude'
        self.versions.mkdir(parents=True)
        self.link.parent.mkdir(parents=True)
        self.lines, self.fetched = [], []
        self.channels = {'stable': '2.1.352', 'latest': '2.1.355'}
        self.files = {v: program(v) for v in ('2.1.352', '2.1.355')}
        self.checksums = {}
        self.free = 10 * 2**30

        def user_files(operation, relative, **parameters):
            done = subprocess.run([sys.executable, '-I', '-c', agent.USER_FILES], text=True, capture_output=True, env={'HOME': str(self.home), 'PATH': '/usr/bin:/bin'},
                                  input=json.dumps({'operation': operation, 'relative': relative, **parameters}))
            if done.returncode:
                raise RuntimeError(done.stderr.strip().splitlines()[-1])
            return done

        def fetch(opener, url, timeout=None):
            path = url.split('/claude-code-releases/')[1]
            self.fetched.append(path)
            if path in self.channels:
                return io.BytesIO(self.channels[path].encode())
            release, name = path.split('/', 1)
            digest = self.checksums.get(release) or hashlib.sha256(self.files[release]).hexdigest()
            if name == 'manifest.json':
                return io.BytesIO(json.dumps({'platforms': {p: {'checksum': digest} for p in ('linux-x64', 'linux-arm64')}}).encode())
            return io.BytesIO(self.files[release])

        def version(path):
            return subprocess.run([str(path), '--version'], text=True, capture_output=True).stdout.strip() if Path(path).exists() else ''

        real_temporary = tempfile.TemporaryDirectory
        for target, name, value in [
            (agent, 'home', lambda: self.home), (agent, 'account', lambda: {'username': 'x'}), (agent, 'apt', lambda packages: None),
            (agent, 'setup_claude_defaults', lambda: None), (agent, 'user_files', user_files), (agent, 'version', version), (agent, 'log', self.lines.append),
            (agent.tempfile, 'TemporaryDirectory', lambda prefix=None, dir=None: real_temporary(prefix=prefix, dir=self.folder)),
            (agent.shutil, 'disk_usage', lambda path: type('U', (), {'free': self.free})()),
        ]:
            self.enterContext(patch.object(target, name, value))
        self.enterContext(patch('urllib.request.OpenerDirector.open', fetch))

    def have(self, *releases):
        """装好这些版本，当前用最后一个。"""
        for release in releases:
            (self.versions / release).write_bytes(program(release))
            (self.versions / release).chmod(0o755)
        self.link.symlink_to(self.versions / releases[-1])

    def state(self):
        return self.link.resolve().name, sorted(p.name for p in self.versions.iterdir())

    def downloaded(self):
        return [p for p in self.fetched if p.endswith('/claude')]

    def test_update_takes_latest_and_keeps_only_the_previous_version(self):
        self.have('2.1.300', '2.1.311', '2.1.332')
        agent.setup_claude_update({})
        self.assertEqual(self.state(), ('2.1.355', ['2.1.332', '2.1.355']))
        self.assertTrue(any('2.1.300、2.1.311' in line for line in self.lines))

    def test_version_still_running_is_not_deleted(self):
        self.have('2.1.311', '2.1.332')
        (self.versions / '2.1.311').write_bytes(Path('/bin/sleep').read_bytes())
        running = subprocess.Popen([self.versions / '2.1.311', '60'])
        try:
            agent.setup_claude_update({})
        finally:
            running.kill()
            running.wait()
        self.assertEqual(self.state(), ('2.1.355', ['2.1.311', '2.1.332', '2.1.355']))

    def test_already_latest_downloads_nothing(self):
        self.have('2.1.332', '2.1.355')
        agent.setup_claude_update({})
        self.assertEqual(self.downloaded(), [])
        self.assertEqual(self.state(), ('2.1.355', ['2.1.332', '2.1.355']))
        self.assertIn('不用更新。', self.lines)

    def test_install_does_not_downgrade(self):
        self.have('2.1.355')
        agent.setup_claude({})
        self.assertEqual(self.downloaded(), [])
        self.assertEqual(self.state(), ('2.1.355', ['2.1.355']))

    def test_install_upgrades_older_and_installs_fresh(self):
        agent.setup_claude({})
        self.assertEqual(self.state(), ('2.1.352', ['2.1.352']))
        self.link.unlink()
        self.have('2.1.332')
        agent.setup_claude({})
        self.assertEqual(self.state()[0], '2.1.352')

    def test_newer_but_broken_program_is_reinstalled(self):
        self.have('2.1.355')
        (self.versions / '2.1.355').write_bytes(b'#!/bin/sh\nexit 1\n')
        agent.setup_claude({})
        self.assertEqual(self.state()[0], '2.1.352')

    def test_bad_checksum_or_unrunnable_download_keeps_current(self):
        self.have('2.1.332')
        self.checksums['2.1.355'] = '0' * 64
        with self.assertRaisesRegex(RuntimeError, '校验失败'):
            agent.setup_claude_update({})
        self.checksums.clear()
        self.files['2.1.355'] = program('2.1.355', 1)
        with self.assertRaisesRegex(RuntimeError, '不能运行'):
            agent.setup_claude_update({})
        self.assertEqual(self.state(), ('2.1.332', ['2.1.332']))

    def test_update_needs_install_and_disk_space(self):
        with self.assertRaisesRegex(RuntimeError, '安装 Claude Code'):
            agent.setup_claude_update({})
        self.have('2.1.332')
        self.free = 2**30
        with self.assertRaises(agent.OperationError) as caught:
            agent.setup_claude_update({})
        self.assertEqual(caught.exception.code, 'disk_full')
        self.assertEqual(self.fetched, [])


if __name__ == '__main__':
    unittest.main()
