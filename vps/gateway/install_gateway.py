"""claudefans 网关安装/更新器。由管理端经 SSH 以 root 运行，可重复执行（幂等）。

用法：python3 -I - <base64(JSON 参数)>，脚本本身经标准输入传入。参数：
  bundle     已上传的网关程序路径（root 可读）
  sha256     网关程序的 SHA-256，校验通过才安装
  version    期望的网关版本，安装后用健康检查核对
  host       客户端访问网关用的公网地址（管理端 SSH 所连的 IP），按它申请证书、写入凭证
  cloudcli   可选 {username, password}：CloudCLI 网页账户。缺省时依次沿用现有配置、部署时自动创建的账户、Safe Code 网关配置

0.18.0 起网关监听 443（HTTPS）和 80（Let's Encrypt 验证 + 跳转），证书由网关自己向 Let's Encrypt 申请并自动续期；
以普通用户运行，由 systemd 授予绑定这两个低端口的权限。

步骤：校验 → 安装程序（保留上一版用于回滚）→ 写配置 → 停掉旧的手动运行实例 → 写 systemd 单元并重启 →
健康检查（失败则回滚）→ 放行防火墙端口 → 等待证书申请完成。
已有的 Key、项目归属全部保留。输出最后一行：CF_RESULT:<json> 或 CF_ERROR:<json>。
"""
import base64
import hashlib
import ipaddress
import json
import os
import pwd
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

INSTALL_DIR = Path('/opt/claudefans/gateway')
BUNDLE_NAME = 'claudefans-gateway.mjs'
MANIFEST = Path('/etc/claudefans/gateway.json')
UNIT = Path('/etc/systemd/system/claudefans-gateway.service')
NODE_CANDIDATES = [Path('/opt/claudefans/node/bin/node'), Path('/opt/safe-code/node/bin/node')]
STATE_DIRS = [Path('/var/lib/claudefans'), Path('/var/lib/safe-code')]
CLOUDCLI_UNITS = ['claudefans-cloudcli', 'safe-code-cloudcli']
CLOUDCLI_UNIT = Path('/etc/systemd/system/safe-code-cloudcli.service')
# systemctl set-property 写的设置文件，优先级高于服务单元
CONTROL_DIR = Path('/etc/systemd/system.control')


class InstallError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def log(message):
    print(time.strftime('%H:%M:%S') + ' ' + message, flush=True)


def run(args, check=True, timeout=60, **kw):
    p = subprocess.run(args, capture_output=True, text=True, timeout=timeout, **kw)
    if check and p.returncode:
        raise InstallError('command_failed', (p.stderr or p.stdout or '命令失败').strip()[-800:])
    return p


def as_user(user, args, **kw):
    entry = pwd.getpwnam(user)
    env = ['env', '-i', 'HOME=' + entry.pw_dir, 'PATH=/usr/bin:/bin', 'LANG=C.UTF-8']
    return run(['runuser', '-u', user, '--'] + env + args, **kw)


def atomic_write(path, data, mode, owner=None):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + '.cf-new')
    with open(temp, 'wb') as f:
        f.write(data if isinstance(data, bytes) else data.encode())
        f.flush()
        os.fsync(f.fileno())
    os.chmod(temp, mode)
    if owner:
        os.chown(temp, owner.pw_uid, owner.pw_gid)
    os.replace(temp, path)


def work_account():
    for state in STATE_DIRS:
        try:
            username = json.loads((state / 'account.json').read_text())['username']
            entry = pwd.getpwnam(username)
        except (OSError, ValueError, KeyError, TypeError):
            continue
        if entry.pw_uid != 0:
            return entry
    raise InstallError('work_account_missing', '尚未部署工作用户，请先在部署模块中创建工作用户并安装 CloudCLI。')


def find_node():
    for node in NODE_CANDIDATES:
        if node.is_file():
            version = run([str(node), '-v'], check=False).stdout.strip()
            try:
                major = int(version.lstrip('v').split('.')[0])
            except ValueError:
                continue
            if major >= 20:
                return node
    raise InstallError('node_missing', '服务器上没有可用的 Node.js（需要 20 以上）。请先在部署模块中安装 CloudCLI。')


def cloudcli_base():
    for unit in CLOUDCLI_UNITS:
        if run(['systemctl', 'is-active', '--quiet', unit], check=False).returncode == 0:
            env = run(['systemctl', 'show', unit, '-p', 'Environment', '--value'], check=False).stdout
            port = next((item.split('=', 1)[1] for item in env.split() if item.startswith('SERVER_PORT=')), '3001')
            return unit, 'http://127.0.0.1:' + port
    raise InstallError('cloudcli_inactive', 'CloudCLI 没有运行。请先在部署模块中安装或修复 CloudCLI。')


def check_login(base, creds):
    body = json.dumps({'username': creds['username'], 'password': creds['password']}).encode()
    request = urllib.request.Request(base + '/api/auth/login', data=body, headers={'content-type': 'application/json'})
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return bool(json.loads(response.read()).get('token'))
    except Exception:
        return False


def resolve_credentials(base, account, provided, existing):
    """CloudCLI 网页账户：本次填写 > 现有 claudefans 配置 > 部署时自动创建的账户 > Safe Code 网关配置。逐个实际登录验证。"""
    candidates = []
    if provided:
        candidates.append(('本次填写', provided))
    if existing:
        candidates.append(('现有配置', existing))
    # 部署模块安装 CloudCLI 时自动创建的网页账户（SmartRouter 1.11 起；只有 root 可读）
    for state in STATE_DIRS:
        try:
            saved = json.loads((state / 'cloudcli-account.json').read_text())
        except (OSError, ValueError):
            continue
        if isinstance(saved, dict) and saved.get('username') and saved.get('password'):
            candidates.append(('部署时自动创建的账户', {'username': saved['username'], 'password': saved['password']}))
    legacy = Path(account.pw_dir) / '.config/safe-code/cloudcli-gateway.json'
    try:
        q = json.loads(legacy.read_text()).get('desktopQuestions') or {}
        if q.get('username') and q.get('password'):
            candidates.append(('Safe Code 网关配置', {'username': q['username'], 'password': q['password']}))
    except (OSError, ValueError, AttributeError):
        pass
    for source, creds in candidates:
        if check_login(base, creds):
            log('CloudCLI 网页账户验证通过（来源：' + source + '）。')
            return {'username': creds['username'], 'password': creds['password']}
        if source == '本次填写':
            raise InstallError('cloudcli_login_failed', '填写的 CloudCLI 网页账户无法登录，请检查用户名和密码。')
    if needs_setup(base):
        raise InstallError('cloudcli_credentials_required', 'CloudCLI 还没有网页账户。请在部署模块重新运行“安装 CloudCLI”（会自动创建账户），再回来安装网关。')
    raise InstallError('cloudcli_credentials_required', '需要 CloudCLI 网页账户的用户名和密码，网关用它代为操作 CloudCLI。')


def needs_setup(base):
    try:
        with urllib.request.urlopen(base + '/api/auth/status', timeout=10) as response:
            return bool(json.loads(response.read()).get('needsSetup'))
    except Exception:
        return False


HTTPS_PORT = 443
HTTP_PORT = 80


def gateway_status(user, node, bundle, config):
    """经管理通道（本机 Unix 套接字）读取网关状态；网关没起来时返回 None。"""
    p = as_user(user, [str(node), str(bundle), 'admin', '--config', str(config), '{"op":"status"}'], check=False, timeout=40)
    try:
        return json.loads(p.stdout.strip().splitlines()[-1]).get('value')
    except (ValueError, IndexError, AttributeError):
        return None


def health(user, node, bundle, config, expected, timeout=30):
    deadline = time.monotonic() + timeout
    last = ''
    while time.monotonic() < deadline:
        status = gateway_status(user, node, bundle, config)
        if status and status.get('version') == expected:
            return True
        last = '版本为 %s' % status.get('version') if status else '管理通道没有响应'
        time.sleep(1)
    log('健康检查未通过：' + last)
    return False


def wait_certificate(user, node, bundle, config, timeout=240):
    """等网关向 Let's Encrypt 申请到证书。返回 (成功, 说明)。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        tls = (gateway_status(user, node, bundle, config) or {}).get('tls') or {}
        if tls.get('state') == 'ok':
            return True, tls.get('notAfter', '')
        if tls.get('state') == 'error':
            return False, tls.get('error') or '未知原因'
        time.sleep(2)
    return False, '等待超时'


def unit_text(user, home, node, config):
    return '\n'.join([
        '[Unit]',
        'Description=claudefans gateway',
        'After=network-online.target safe-code-cloudcli.service claudefans-cloudcli.service',
        'Wants=network-online.target',
        '',
        '[Service]',
        'Type=simple',
        'User=' + user,
        'WorkingDirectory=' + home,
        'Environment=HOME=' + home,
        'ExecStart=%s %s serve --config %s' % (node, INSTALL_DIR / BUNDLE_NAME, config),
        # 以普通用户运行，只授予绑定 80/443 这两个低端口的权限
        'AmbientCapabilities=CAP_NET_BIND_SERVICE',
        'CapabilityBoundingSet=CAP_NET_BIND_SERVICE',
        'Restart=always',
        'RestartSec=2',
        'NoNewPrivileges=true',
        'PrivateTmp=true',
        'ProtectSystem=strict',
        'ReadWritePaths=' + home,
        # 不设 MemoryMax：agy 由网关直接启动，它和它跑的命令都算在网关名下，设了上限（原来 768M）长对话会中途被杀。
        # 整机内存不足时只结束被选中的进程（优先 agy，见 agy.ts 的 preferOomKill），不连带停掉网关
        'OOMPolicy=continue',
        '',
        '[Install]',
        'WantedBy=multi-user.target',
        '',
    ])


def relax_memory_limits():
    """网关 0.33.0 起：去掉 CloudCLI 服务的内存硬上限，内存不足时只结束被选中的进程，不再连带停掉整个服务。

    只改部署模块生成的 CloudCLI 单元（Description 为 Safe Code CloudCLI）：MemoryMax 行换成 OOMPolicy=continue，
    结果与部署脚本新版生成的文字一致，以后重新"安装 CloudCLI"不会因文字不同而重启。
    同时删掉手动 systemctl set-property 留下的内存上限（CloudCLI 和网关的）。
    只需 daemon-reload（安装流程随后就会执行），新设置立即作用于正在运行的 CloudCLI，不重启、不中断对话。
    """
    try:
        if CLOUDCLI_UNIT.is_file() and not CLOUDCLI_UNIT.is_symlink():
            text = CLOUDCLI_UNIT.read_text()
            if 'Description=Safe Code CloudCLI\n' in text:
                lines = text.split('\n')
                has_policy = any(l.startswith('OOMPolicy=') for l in lines)
                out = []
                for l in lines:
                    if l.startswith('MemoryMax='):
                        if not has_policy:
                            out.append('OOMPolicy=continue')
                            has_policy = True
                        continue
                    if l == '[Install]' and not has_policy:
                        out.append('OOMPolicy=continue')
                        has_policy = True
                    out.append(l)
                updated = '\n'.join(out)
                if updated != text:
                    atomic_write(CLOUDCLI_UNIT, updated, 0o644)
                    log('CloudCLI 服务已去掉内存硬上限，内存不足时不再连带中断所有对话。')
    except OSError as e:
        log('CloudCLI 服务的内存设置未能更新（%s），不影响网关安装。' % e)
    for unit in ['safe-code-cloudcli', 'claudefans-gateway']:
        drop = CONTROL_DIR / (unit + '.service.d') / '50-MemoryMax.conf'
        try:
            if drop.is_file() and not drop.is_symlink():
                drop.unlink()
                log('已移除 %s 之前手动设置的内存上限。' % unit)
        except OSError as e:
            log('%s 手动设置的内存上限未能移除（%s）。' % (unit, e))


def limit_cpu(unit_name):
    """网关 0.44.0 起：限制 CloudCLI 和网关（AI 及其脚本都在这两个服务里）的 CPU，AI 跑重活时 SSH 仍能登录。

    - CPUQuota：各自最多用全部核的 75%；
    - CPUWeight：CPU 不够分时 CloudCLI 只占默认服务（ssh 等）的一半。
    set-property 立即作用于正在运行的服务，不重启、不中断对话；设置单独存放，重新安装 CloudCLI 不会丢。
    """
    quota = 'CPUQuota=%d%%' % ((os.cpu_count() or 1) * 75)
    for unit, extra in ((unit_name, ['CPUWeight=50']), ('claudefans-gateway', [])):
        try:
            r = run(['systemctl', 'set-property', unit, quota] + extra, check=False)
            error = r.stderr.strip() if r.returncode else ''
        except (OSError, subprocess.SubprocessError) as e:
            error = str(e)
        if error:
            log('%s 的 CPU 上限未能设置（%s），不影响网关安装。' % (unit, error))
        else:
            log('%s 最多使用全部 CPU 的 75%%。' % unit)


def stop_legacy(user):
    """停掉开发阶段在 tmux 里手动运行的网关（同一端口），由 systemd 接管。"""
    if run(['runuser', '-u', user, '--', 'tmux', '-L', 'claudefans', 'has-session'], check=False).returncode == 0:
        log('停止手动运行的旧网关实例…')
        run(['runuser', '-u', user, '--', 'tmux', '-L', 'claudefans', 'kill-server'], check=False)
        time.sleep(1)


def open_firewall(old_port):
    if shutil.which('ufw') and 'Status: active' in run(['ufw', 'status'], check=False).stdout:
        for port in (HTTP_PORT, HTTPS_PORT):
            run(['ufw', 'allow', '%d/tcp' % port], check=False)
        log('已在 UFW 防火墙放行 TCP %d、%d。' % (HTTP_PORT, HTTPS_PORT))
        if old_port and old_port not in (HTTP_PORT, HTTPS_PORT):
            run(['ufw', 'delete', 'allow', '%d/tcp' % old_port], check=False)
            log('已关闭以前的端口 %d。' % old_port)


def install(options):
    if os.geteuid() != 0:
        raise InstallError('root_required', '安装网关需要 root 或免密 sudo。')
    bundle = Path(options['bundle'])
    data = bundle.read_bytes()
    if hashlib.sha256(data).hexdigest() != options['sha256']:
        raise InstallError('bundle_corrupt', '网关程序上传不完整（校验和不符），请重试。')
    port = HTTPS_PORT
    host = str(options['host'])
    if ipaddress.ip_address(host).version != 4:  # 证书按 IP 签发；域名接入以后再支持
        raise InstallError('invalid_argument', '网关地址必须是 IPv4。')
    version = str(options['version'])

    account = work_account()
    user, home = account.pw_name, account.pw_dir
    node = find_node()
    unit_name, base = cloudcli_base()
    log('工作用户 %s，CloudCLI 服务 %s（%s），Node %s。' % (user, unit_name, base, node))

    config_path = Path(home) / '.config/claudefans-gateway/config.json'
    state_dir = Path(home) / '.local/state/claudefans-gateway'
    try:
        existing = json.loads(config_path.read_text())
    except (OSError, ValueError):
        existing = {}
    creds = resolve_credentials(base, account, options.get('cloudcli'), existing.get('cloudcli'))

    # 1. 安装程序：旧版保留为 .prev 以便回滚
    INSTALL_DIR.mkdir(parents=True, exist_ok=True)
    os.chmod(INSTALL_DIR, 0o755)
    target = INSTALL_DIR / BUNDLE_NAME
    previous = INSTALL_DIR / (BUNDLE_NAME + '.prev')
    had_previous = target.exists()
    if had_previous:
        shutil.copy2(target, previous)
    atomic_write(target, data, 0o644)
    log('网关程序 %s 已安装。' % version)

    # 2. 配置（工作用户所有，0600）；保留未知字段
    config = {**existing,
              'listen': {'host': '0.0.0.0', 'port': port},
              'httpPort': HTTP_PORT,
              'stateDir': str(state_dir),
              'workRoot': existing.get('workRoot') or str(Path(home) / 'claudefans-projects'),
              'cloudcli': {'baseUrl': base, **creds},
              'publicOrigin': 'https://%s' % host}
    config.pop('tls', None)
    config.pop('acmeDirectory', None)
    old_port = (existing.get('listen') or {}).get('port')
    for directory in (config_path.parent, state_dir, Path(config['workRoot'])):
        as_user(user, ['mkdir', '-p', str(directory)])
    atomic_write(config_path, json.dumps(config, indent=2, ensure_ascii=False), 0o600, account)

    # 3. 状态与工作目录（证书由网关启动后向 Let's Encrypt 申请）
    as_user(user, [str(node), str(target), 'init', '--config', str(config_path)])

    # 4. systemd 接管（随同这次 daemon-reload 放宽 CloudCLI 的内存设置，不重启 CloudCLI）
    stop_legacy(user)
    relax_memory_limits()
    atomic_write(UNIT, unit_text(user, home, node, config_path), 0o644)
    run(['systemctl', 'daemon-reload'])
    run(['systemctl', 'enable', 'claudefans-gateway'], check=False)
    run(['systemctl', 'restart', 'claudefans-gateway'])
    # 先放行防火墙：证书验证要从外网访问 80 端口
    open_firewall(old_port)
    if not health(user, node, target, config_path, version):
        journal = run(['journalctl', '-u', 'claudefans-gateway', '-n', '20', '--no-pager'], check=False).stdout[-1500:]
        if had_previous:
            log('新版网关未能启动，正在回滚到上一版…')
            shutil.copy2(previous, target)
            run(['systemctl', 'restart', 'claudefans-gateway'], check=False)
        raise InstallError('health_failed', '网关启动后健康检查未通过，已回滚。日志：\n' + journal)

    limit_cpu(unit_name)

    # 新版已在运行：先登记清单（证书申请失败时管理端也能看到新版本和新地址）
    manifest = {'version': version, 'user': user, 'home': home, 'node': str(node), 'bundle': str(target),
                'config': str(config_path), 'port': port, 'origin': config['publicOrigin'], 'installedAt': int(time.time())}
    atomic_write(MANIFEST, json.dumps(manifest, indent=2), 0o644)
    bundle.unlink(missing_ok=True)

    # 5. 证书：首次安装或证书到期时，网关要向 Let's Encrypt 申请（通常十几秒）
    log('正在向 Let\'s Encrypt 申请证书（需要服务商安全组放行 TCP 80 和 443）…')
    ok, detail = wait_certificate(user, node, target, config_path)
    if not ok:
        if detail == '等待超时':
            detail += '。网关日志：\n' + run(['journalctl', '-u', 'claudefans-gateway', '-n', '15', '--no-pager'], check=False).stdout[-1200:]
        raise InstallError('cert_failed', '网关 %s 已安装并运行，但证书申请没有成功：%s\n'
                           '请在服务商控制台的安全组（防火墙）里放行 TCP 80 和 443。网关会每 20 分钟自动重试，'
                           '也可以放行后在管理端重新点"更新网关"。' % (version, detail))
    log('证书有效期至 %s，之后自动续期。' % detail)

    log('网关已运行：' + config['publicOrigin'])
    return manifest


if __name__ == '__main__':
    try:
        result = install(json.loads(base64.b64decode(sys.argv[1])))
        print('CF_RESULT:' + json.dumps(result, ensure_ascii=False), flush=True)
    except InstallError as error:
        print('CF_ERROR:' + json.dumps({'code': error.code, 'message': str(error)}, ensure_ascii=False), flush=True)
        sys.exit(1)
    except Exception as error:  # 意外错误也给出结构化结果，避免管理端只看到退出码
        print('CF_ERROR:' + json.dumps({'code': 'unexpected', 'message': '%s: %s' % (type(error).__name__, error)}, ensure_ascii=False), flush=True)
        sys.exit(1)
