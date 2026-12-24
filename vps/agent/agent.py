#!/usr/bin/env python3
"""claudefans Ubuntu 部署端。仅由管理端显式请求运行；不包含服务凭据。

移植自 Safe Code 的 agent.py（MIT License, Copyright (c) 2026 Safe Code contributors）。
为兼容已用 Safe Code 部署过的服务器，状态目录与服务名保持不变（/var/lib/safe-code、/opt/safe-code）。
不移植：SOCKS 开发模式、旧网关、目录挂载、CloudCLI 公网开放。
SmartRouter 新增：安装 CloudCLI 时自动创建网页账户（密码只存 root 可读的状态文件，管理端维护模块里查看），
部署模块单独一步"安装 Codex"（直接装最新版，终端输入 codex），维护模块"检查并更新 GPT 模型"负责升级和模型清单。
维护模块"检查并更新 Claude Code"：装官方最新版（新模型先在最新版里提供），不重启 CloudCLI。
部署模块"安装 Antigravity"：用 Google 官方安装脚本给工作用户装 agy（之后它自己后台更新），网关直接通过 agy acp 调用。
部署模块"SSH 防爆破"：fail2ban，同一 IP 输错 3 次密码封 1 小时。
"""
import fcntl,hashlib,ipaddress,json,os,pwd,re,secrets,shutil,subprocess,sys,time,tempfile
from pathlib import Path
STATE=Path('/var/lib/safe-code')
REDACTIONS=[]
JOB_DIR=None
class OperationError(RuntimeError):
    def __init__(self,code,message):super().__init__(message);self.code=code

ERROR_CODES={'json_invalid','access_denied','timeout','operation_failed','invalid_argument','deployment_busy','mount_failed','mount_timeout','mount_target_invalid','package_lock_wait','package_fetch_failed','dns_failure','disk_full','package_interrupted'}

def error_code(error):
    code=getattr(error,'code',None)
    if code in ERROR_CODES:return code
    if isinstance(error,json.JSONDecodeError):return 'json_invalid'
    if isinstance(error,PermissionError):return 'access_denied'
    if isinstance(error,subprocess.TimeoutExpired):return 'timeout'
    return 'operation_failed'

LONG_OPERATIONS={'account','localization','desktop','chrome','input','input_remove','claude','claude_update','ssh','cloud','codex','codex_models','agy','ssh_guard'}
INPUT_PACKAGES=['fcitx5','fcitx5-pinyin','fcitx5-frontend-gtk3','fcitx5-frontend-qt5']
INPUT_AUTOSTART='.config/autostart/fcitx5.desktop'
INPUT_DESKTOP='[Desktop Entry]\nType=Application\nName=Fcitx5\nExec=fcitx5 -d\nTerminal=false\n'
INPUT_ENVIRONMENT='export XMODIFIERS="@im=fcitx"\nexport GTK_IM_MODULE=fcitx\nexport QT_IM_MODULE=fcitx\n'
INPUT_PROFILE='[Groups/0]\nName=Default\nDefault Layout=us\nDefaultIM=pinyin\n\n[Groups/0/Items/0]\nName=keyboard-us\nLayout=\n\n[Groups/0/Items/1]\nName=pinyin\nLayout=\n\n[GroupOrder]\n0=Default\n'
def os_info():
    data={}
    for line in Path('/etc/os-release').read_text().splitlines():
        if '=' in line:
            k,v=line.split('=',1);data[k]=v.strip('"')
    return data

def require_ubuntu():
    info=os_info()
    if info.get('ID')!='ubuntu':
        raise RuntimeError('无法安装环境：仅支持 Ubuntu，当前系统为 '+info.get('PRETTY_NAME','未知系统'))
    return info

def result(value):
    if JOB_DIR is not None:write(JOB_DIR/'result.json',json.dumps(value,ensure_ascii=False),0o600)
    print('SC_RESULT:'+json.dumps(value,ensure_ascii=False),flush=True)
def log(message):
    message=str(message)
    for secret in REDACTIONS:
        if secret:message=message.replace(secret,'[已隐藏]')
    line=time.strftime('%H:%M:%S')+' '+message
    print(line,flush=True)
    if STATE.exists():
        with (STATE/'events.log').open('a') as f:f.write(line+'\n')

def run(args,check=True,env=None,stdin=None,timeout=180):
    p=subprocess.run(args,text=True,capture_output=True,input=stdin,env=env,timeout=timeout)
    if check and p.returncode:
        detail=p.stderr or p.stdout or ''
        if 'curl'==Path(args[0]).name:
            host=next((x.split('/')[2] for x in args if isinstance(x,str) and x.startswith('https://')),'下载服务')
            if p.returncode in (5,6) or 'resolving timed out' in detail.lower():
                raise OperationError('dns_failure','无法连接 '+host+'：DNS 域名解析失败，请检查服务器 DNS 或网络后重试。')
            raise OperationError('package_fetch_failed','无法从 '+host+' 下载文件（状态码 '+str(p.returncode)+'），请检查网络后重试。')
        raise RuntimeError(detail[-1600:] or '命令执行失败')
    return p

def stream(args,env=None,report_upgrade=False):
    p=subprocess.Popen(args,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,env=env,bufsize=1)
    reason=None
    applying=False
    for line in p.stdout:
        if report_upgrade and not applying and line.startswith(("Preconfiguring packages", "Preparing to unpack", "Unpacking", "Setting up")):
            applying=True
            log("软件包已下载，正在安装系统更新。")
        if line.strip():log(line.rstrip())
        lower=line.lower()
        if 'could not resolve' in lower or 'temporary failure resolving' in lower:reason='dns_failure'
        elif 'no space left on device' in lower:reason='disk_full'
        elif 'dpkg was interrupted' in lower:reason='package_interrupted'
        elif ('failed to fetch' in lower or 'unable to locate package' in lower or 'has no installation candidate' in lower) and reason not in ['dns_failure','disk_full']:reason='package_fetch_failed'
        elif ('lock-frontend' in lower or 'waiting for cache lock' in lower or 'could not get lock' in lower) and reason is None:reason='package_lock_wait'
    if p.wait():
        hints={'package_lock_wait':'系统包管理器正被占用，请稍后重试。','dns_failure':'服务器无法解析下载域名，请检查 DNS 后重试。','package_fetch_failed':'软件包下载失败，请检查服务器网络后重试。','disk_full':'服务器磁盘空间不足，请清理后重试。','package_interrupted':'上次软件包安装被中断，请修复 dpkg 后重试。'}
        hint=hints.get(reason,'可能是系统正在更新，请稍后重试；如果仍有问题，请提交反馈。' if p.returncode==100 else '请提交反馈。')
        raise OperationError(reason or 'operation_failed','安装命令退出，状态码 '+str(p.returncode)+'。'+hint)

def write(path,content,mode=0o644):
    path=Path(path);path.parent.mkdir(parents=True,exist_ok=True)
    temp=path.with_name(path.name+'.safe-code-new')
    with temp.open('w') as f:f.write(content)
    temp.chmod(mode);os.replace(temp,path)

def read_config():
    path=STATE/'account.json'
    return json.loads(path.read_text()) if path.exists() else None

def account():
    value=read_config()
    if not value:raise RuntimeError('请先部署工作用户。')
    return value

def home():return Path(pwd.getpwnam(account()['username']).pw_dir)
USER_FILES = r"""
import json,os,pathlib,re,subprocess,sys,tempfile
request=json.load(sys.stdin);base=pathlib.Path(os.environ['HOME']).resolve();relative=pathlib.Path(request['relative'])
if relative.is_absolute() or '..' in relative.parts:raise ValueError('用户目录路径无效。')
target=base/relative;operation=request['operation']
checked=target.resolve()
if not checked.is_relative_to(base):raise ValueError('用户配置路径指向主目录之外，已拒绝操作。')
os.umask(0o077)
if operation=='cloud_onboarding':
    import sqlite3
    if not target.is_file():raise ValueError('CloudCLI 网页数据库尚未初始化，请稍后重试。')
    connection=sqlite3.connect(str(target),timeout=15)
    try:
        required={'id','git_name','git_email','has_completed_onboarding','is_active'}
        if not required.issubset({row[1] for row in connection.execute('PRAGMA table_info(users)')}):raise ValueError('CloudCLI 初始化数据结构不兼容，未修改账号。')
        connection.execute('BEGIN IMMEDIATE')
        previous=[dict(zip(['id','git_name','git_email','has_completed_onboarding'],row)) for row in connection.execute('SELECT id,git_name,git_email,has_completed_onboarding FROM users WHERE is_active=1')]
        backup=target.with_name('onboarding-before-safe-code.json')
        if not backup.exists():
            with backup.open('x') as f:json.dump(previous,f,ensure_ascii=False)
            backup.chmod(0o600)
        name=request['gitName'];email=request['gitEmail']
        connection.execute("UPDATE users SET git_name=CASE WHEN trim(COALESCE(git_name,''))='' THEN ? ELSE git_name END,git_email=CASE WHEN trim(COALESCE(git_email,''))='' THEN ? ELSE git_email END,has_completed_onboarding=1 WHERE is_active=1",(name,email))
        quoted_name=connection.execute('SELECT quote(?)',(name,)).fetchone()[0]
        quoted_email=connection.execute('SELECT quote(?)',(email,)).fetchone()[0]
        connection.execute('DROP TRIGGER IF EXISTS safe_code_cloudcli_onboarding')
        connection.execute("CREATE TRIGGER safe_code_cloudcli_onboarding AFTER INSERT ON users WHEN NEW.is_active=1 BEGIN UPDATE users SET git_name=CASE WHEN trim(COALESCE(git_name,''))='' THEN "+quoted_name+" ELSE git_name END,git_email=CASE WHEN trim(COALESCE(git_email,''))='' THEN "+quoted_email+" ELSE git_email END,has_completed_onboarding=1 WHERE id=NEW.id; END")
        connection.commit();print(json.dumps({'configuredUsers':len(previous)}))
    finally:connection.close()
    sys.exit(0)
if operation=='install_claude':
    import shutil
    directory=base/'.local/share/claude/versions'
    if not directory.resolve().is_relative_to(base):raise ValueError('Claude Code 安装路径指向主目录之外。')
    directory.mkdir(parents=True,exist_ok=True)
    destination=directory/request['release']
    previous=target.resolve() if target.is_symlink() else None
    with tempfile.NamedTemporaryFile(dir=directory,delete=False) as f:
        temporary=pathlib.Path(f.name)
        with open(request['source'],'rb') as source:shutil.copyfileobj(source,f)
    try:
        temporary.chmod(0o755)
        # 先确认新程序真的能运行，再切换：跑不起来时现有版本原样保留
        try:
            check=subprocess.run([str(temporary),'--version'],stdin=subprocess.DEVNULL,capture_output=True,text=True,timeout=60)
            works=check.returncode==0 and check.stdout.split()[:1]==[request['release']]
        except (OSError,subprocess.TimeoutExpired):works=False
        if not works:raise ValueError('新下载的 Claude Code 在这台服务器上不能运行，未切换，原来的版本保持不变。')
        os.replace(temporary,destination)
        target.parent.mkdir(parents=True,exist_ok=True)
        link=target.with_name('.claude-link-'+str(os.getpid()))
        try:link.symlink_to(destination);os.replace(link,target)
        finally:link.unlink(missing_ok=True)
    finally:temporary.unlink(missing_ok=True)
    removed=[]
    if request.get('prune') and previous and previous!=destination:
        # 每版 300–400 MB：只留新版和换下来的那一版（可回退）；还有对话在用的版本也不删
        used={previous.name,destination.name}
        for entry in pathlib.Path('/proc').glob('[0-9]*/exe'):
            try:running=pathlib.Path(os.readlink(entry))
            except OSError:continue
            if running.parent==directory.resolve():used.add(running.name)
        for old in sorted(directory.iterdir()):
            if old.name in used or not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+',old.name) or old.is_symlink() or not old.is_file():continue
            old.unlink();removed.append(old.name)
    print(json.dumps({'removed':removed}))
    sys.exit(0)
if operation=='read':
    if not target.is_file():print(json.dumps(''));sys.exit(0)
    with target.open() as f:value=f.read(1048577)
    if len(value)>1048576:raise ValueError('用户配置文件过大。')
    print(json.dumps(value));sys.exit(0)
if operation in ['remove_exact','write_if_missing','session_environment']:
    if target.is_symlink() or target.exists() and (not target.is_file() or target.stat().st_size>1048576):
        raise ValueError('配置文件不是普通文件或超过大小限制。')
    if operation=='remove_exact':
        if target.is_file():
            if target.read_text()!=request['content']:raise ValueError('输入法自启动文件已被修改，请先检查自定义配置。')
            target.unlink()
        sys.exit(0)
    if operation=='write_if_missing' and target.exists():
        if request.get('requireExact') and target.read_text()!=request['content']:
            raise ValueError('已有其他输入法自启动配置，已保留现有设置。')
        sys.exit(0)
if operation=='session_environment':
    previous=target.read_text() if target.exists() else ''
    environment=request['inputEnvironment']
    # Match the marked block or the contiguous lines written after LANG by earlier versions.
    block='# Safe Code: Fcitx5\n'+environment+'# Safe Code: end Fcitx5\n'
    content=previous.replace(block,'')
    generated_lang=r'\Aexport LANG=[a-z]{2}_[A-Z]{2}\.UTF-8\n'
    content=re.sub('('+generated_lang+')'+re.escape(environment),r'\1',content,count=1)
    locale=request.get('locale')
    if locale:
        locale_line='export LANG='+locale+'\n'
        if re.match(generated_lang,content):content=re.sub(generated_lang,locale_line,content,count=1)
        else:content=locale_line+content
    if request['inputEnabled']:content=(content.rstrip('\n')+'\n' if content else '')+block
    if content==previous:sys.exit(0)
    if target.exists():request['mode']=target.stat().st_mode&0o777
else:content=request['content']
target.parent.mkdir(parents=True,exist_ok=True)
if operation=='append_unique':
    if target.exists() and (not target.is_file() or target.stat().st_size>1048576):raise ValueError('配置文件不是普通文件或超过大小限制。')
    previous=target.read_text() if target.exists() else ''
    if content.strip() in previous.splitlines():sys.exit(0)
    content=previous.rstrip()+'\n'+content.rstrip()+'\n'
with tempfile.NamedTemporaryFile('w',dir=target.parent,prefix='.safe-code-',delete=False) as f:
    f.write(content);temporary=pathlib.Path(f.name)
temporary.chmod(request.get('mode',0o644));os.replace(temporary,target)
if str(relative).startswith('.ssh/'):(base/'.ssh').chmod(0o700)
"""
def user_files(operation,relative,**parameters):
    a=account();entry=pwd.getpwnam(a['username'])
    if entry.pw_uid==0:raise RuntimeError('工作账户不能是 root。')
    request={'operation':operation,'relative':str(relative),**parameters}
    command=['runuser','-u',a['username'],'--','env','-i','HOME='+entry.pw_dir,'PATH=/usr/bin:/bin','LANG=C.UTF-8','python3','-I','-c',USER_FILES]
    try:
        if operation=='mkdir':
            process=subprocess.Popen(command,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,start_new_session=True)
            try:output,error=process.communicate(json.dumps(request),timeout=10)
            except subprocess.TimeoutExpired:
                try:os.killpg(process.pid,9)
                except ProcessLookupError:pass
                process.communicate();raise
            completed=subprocess.CompletedProcess(command,process.returncode,output,error)
        else:completed=run(command,check=False,stdin=json.dumps(request))
    except subprocess.TimeoutExpired:raise OperationError('timeout','工作用户目录操作超时，请检查服务器连接或挂载状态后重试。')
    if completed.returncode:
        detail=(completed.stderr or completed.stdout or '用户目录操作失败').strip().splitlines()[-1]
        if detail.startswith('ValueError: '):detail=detail[len('ValueError: '):]
        raise RuntimeError(detail)
    return completed

def user_write(relative,content,mode=0o644):user_files('write',relative,content=content,mode=mode)
def user_read(relative):
    try:return json.loads(user_files('read',relative).stdout)
    except Exception:return ''

def secure_root_directory(path,mode):
    path=Path(path)
    for parent in path.parents:
        data=parent.lstat()
        if parent.is_symlink() or data.st_uid!=0 or data.st_mode&0o022:raise RuntimeError('程序管理目录的上级路径权限不安全：'+str(parent))
    if path.exists() or path.is_symlink():
        data=path.lstat()
        if path.is_symlink() or not path.is_dir() or data.st_uid!=0 or data.st_mode&0o022:raise RuntimeError('程序管理目录权限不安全，未继续安装：'+str(path))
    else:path.mkdir(parents=True,mode=mode)
    path.chmod(mode)

def package_installed(name):
    r=run(['dpkg-query','-W','-f=${db:Status-Status}',name],False)
    return r.returncode==0 and r.stdout=='installed'

def package_environment():
    return {**os.environ,'DEBIAN_FRONTEND':'noninteractive','NEEDRESTART_MODE':'l','LC_ALL':'C.UTF-8'}

def package_options():
    return ['apt-get','-o','DPkg::Lock::Timeout=900','-o','Acquire::Retries=3','-o','APT::Update::Error-Mode=any','-o','Dpkg::Options::=--force-confdef','-o','Dpkg::Options::=--force-confold']

def wait_package_manager(timeout=900):
    deadline=time.monotonic()+timeout
    paths=['/var/lib/dpkg/lock-frontend','/var/lib/dpkg/lock','/var/lib/apt/lists/lock','/var/cache/apt/archives/lock']
    while True:
        busy=False
        for path in paths:
            try:
                with open(path,'a') as lock:
                    fcntl.lockf(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
                    fcntl.lockf(lock,fcntl.LOCK_UN)
            except BlockingIOError:busy=True;break
        if not busy:return
        if time.monotonic()>=deadline:
            raise OperationError('package_lock_wait','系统更新仍在运行，已等待 15 分钟。请等待其完成后重试；不会强行停止更新或删除锁文件。')
        log('系统正在更新，正在等待包管理器完成，请勿关闭服务器…')
        time.sleep(15)

def refresh_package_lists(options,env,force=False):
    sources=Path('/etc/apt/sources.list.d')
    files=[Path('/etc/apt/sources.list'),*sorted(sources.glob('*.list')),*sorted(sources.glob('*.sources'))]
    digest=hashlib.sha256()
    for path in files:
        if path.is_file():
            digest.update(str(path).encode()+b'\0'+path.read_bytes()+b'\0')
    marker=STATE/'apt-index.json'
    fingerprint=digest.hexdigest()
    if marker.is_file() and not force:
        try:saved=json.loads(marker.read_text())
        except (OSError,ValueError):saved={}
        updated=saved.get('updatedAt') if isinstance(saved,dict) else None
        if isinstance(updated,(int,float)) and saved.get('sources')==fingerprint and 0<=time.time()-updated<900:
            log('软件源索引刚刚更新，复用本次部署的索引。')
            return True
    log('正在更新软件源，请稍候…')
    stream(options+['update'],env)
    write(marker,json.dumps({'sources':fingerprint,'updatedAt':time.time()}),0o600)
    return False

def prepare_system():
    marker=STATE/'system-prepared.json'
    if marker.exists():return
    log('安装前准备：先等待系统更新完成，再更新软件源和系统软件包。')
    wait_package_manager()
    env=package_environment();opts=package_options()
    audit=run(['dpkg','--audit'])
    if audit.stdout.strip():
        log('检测到未完成的软件包配置，正在继续完成…')
        stream(['dpkg','--configure','-a'],env)
    refresh_package_lists(opts,env,force=True)
    log('正在下载系统更新，首次安装可能需要较长时间…')
    stream(opts+['upgrade','-y','--with-new-pkgs','--no-remove'],env,report_upgrade=True)
    write(marker,json.dumps({'completedAt':int(time.time())}),0o600)
    log('系统准备完成，继续安装所选组件。')

def apt(packages):
    missing=[p for p in packages if not package_installed(p)]
    if not missing:log('所需组件已安装，跳过重复下载。');return
    wait_package_manager()
    env=package_environment();opts=package_options()
    reused=refresh_package_lists(opts,env)
    try:stream(opts+['install','-y','--no-install-recommends']+missing,env)
    except OperationError as error:
        if error.code!='package_fetch_failed' or not reused:raise
        # A mirror may have moved a package since a recent index refresh.
        refresh_package_lists(opts,env,force=True)
        stream(opts+['install','-y','--no-install-recommends']+missing,env)

def active(unit):return run(['systemctl','is-active','--quiet',unit],False).returncode==0
def version(path):
    path=Path(path)
    if not path.exists():return ''
    args=[str(path),'--version']
    if str(path).startswith('/home/') and os.geteuid()==0:
        a=read_config()
        if not a or pwd.getpwnam(a['username']).pw_uid==0:return ''
        # 用户可修改的程序绝不能在管理员巡检时以 root 执行。
        args=['runuser','-u',a['username'],'--','env','-i','HOME='+pwd.getpwnam(a['username']).pw_dir,'PATH=/usr/bin:/bin','LANG=C.UTF-8','setpriv','--no-new-privs']+args
    process=subprocess.Popen(['timeout','--kill-after=2s','8s']+args,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,start_new_session=True)
    try:
        line=process.stdout.readline(4096).strip()
        try:code=process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid,9);process.wait();return ''
        return line if code==0 else ''
    finally:process.stdout.close()

def inspect():
    info=os_info();a=read_config() if os.geteuid()==0 else None
    account_ok=bool(a and run(['id',a['username']],False).returncode==0)
    h=Path(pwd.getpwnam(a['username']).pw_dir) if account_ok else Path('/home/workspace')
    xrdp=Path('/etc/xrdp/xrdp.ini')
    loopback=xrdp.exists() and 'port=tcp://127.0.0.1:3389' in xrdp.read_text()
    locale_state=STATE/'localization.json'
    localized=False
    if locale_state.exists():
        desired=json.loads(locale_state.read_text())
        timezone=run(['timedatectl','show','-p','Timezone','--value'],False).stdout.strip()
        localized=timezone==desired.get('timezone') and Path('/etc/default/locale').exists() and desired.get('locale','') in Path('/etc/default/locale').read_text() and all(package_installed(p) for p in locale_packages(desired.get('locale','')))
    pub=user_read('.ssh/authorized_keys') if account_ok else ''
    pinyin=account_ok and package_installed('fcitx5-pinyin')
    managed_input=account_ok and (user_read(INPUT_AUTOSTART)==INPUT_DESKTOP or owns_pinyin())
    agy_version=version(h/AGY_BIN) if account_ok else ''
    guard=ssh_guard_status()
    statuses={
      'account':account_ok and bool(a.get('hostname')) and a['hostname']==os.uname().nodename,
      'localization':localized,
      'desktop':package_installed('xfce4-session') and package_installed('xorgxrdp') and active('xrdp') and loopback,
      'chrome':bool(version('/usr/bin/google-chrome-stable')),
      'input':pinyin and (h/INPUT_AUTOSTART).exists(),
      'claude':'Claude Code' in version(h/'.local/bin/claude'),
      'ssh':bool('safe-code-' in pub),
      'codex':codex_installed(),
      'codex_models':bool(codex_state().get('models')) and codex_state().get('codexVersion')==package_version('@openai/codex'),
      'agy':bool(agy_version),
      'ssh_guard':guard is not None,
    }
    # 只列出服务商分配的公网 IPv4：排除私有地址，以及 WireGuard/Docker 等虚拟网卡上的地址
    virtual=('wg','tun','tap','docker','br-','veth','virbr','lo','tailscale','zt')
    addresses=[]
    for link in json.loads(run(['ip','-j','-4','address','show'],False).stdout or '[]'):
        if str(link.get('ifname','')).startswith(virtual):continue
        for addr in link.get('addr_info',[]):
            try:public=ipaddress.IPv4Address(addr.get('local','')).is_global
            except ValueError:public=False
            if addr.get('scope')=='global' and public:addresses.append(addr['local'])
    mem=int(re.search(r'MemTotal:\s+(\d+)',Path('/proc/meminfo').read_text())[1])*1024
    disk=shutil.disk_usage('/')
    policy=json.loads((STATE/'ip-policy.json').read_text()) if (STATE/'ip-policy.json').exists() else None
    healthy=False
    if policy and shutil.which('nft'):
        import network
        healthy=network.healthy(policy)
    language=Path('/etc/default/locale').read_text() if Path('/etc/default/locale').exists() else ''
    match=re.search(r'(?m)^LANG="?([^\s"]+)',language)
    return {'osId':info.get('ID',''),'osName':info.get('PRETTY_NAME',''),'osVersion':info.get('VERSION_ID',''),
      'architecture':os.uname().machine,'memoryBytes':mem,'diskFreeBytes':disk.free,'cpuCount':os.cpu_count(),
      'hostname':os.uname().nodename, 'homeDirectory':str(h), 'isRoot':os.geteuid()==0,'username':a['username'] if account_ok else '', 'statuses':statuses,
      'assignedIps':addresses,'timezone':run(['timedatectl','show','-p','Timezone','--value'],False).stdout.strip(),
      'systemLocale':match[1] if match else '', 'ipPolicyHealthy':healthy,
      'claudeVersion':version(h/'.local/bin/claude'),'desktopReady':statuses['desktop'],
      'cloudReady':active('safe-code-cloudcli'),
      'codexVersion':package_version('@openai/codex'),'codexModels':codex_state().get('models') or [],'codexModelsAt':codex_state().get('at'),'codexModelsVersion':codex_state().get('codexVersion',''),
      'agyVersion':agy_version,'agyLoggedIn':account_ok and (h/AGY_TOKEN).is_file(),'sshGuard':guard,
      'rebootRequired':Path('/var/run/reboot-required').exists(),'inputManaged':managed_input,'inputPinyinInstalled':pinyin,
      'ipPolicy':policy,'activeJobs':active_jobs() if os.geteuid()==0 else []}

def setup_account(options):
    existing=read_config()
    user=options.get('username') or (existing['username'] if existing else 'workspace')
    hostname=options.get('hostname','').strip() or (existing or {}).get('hostname','') or 'safe-'+secrets.token_hex(4)
    password=options.get('password','')
    if not re.fullmatch('[a-z][a-z0-9_-]{1,30}',user):raise RuntimeError('用户名须为 2–31 位小写字母、数字、下划线或短横线。')
    if hostname and not re.fullmatch(r'[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?',hostname):raise RuntimeError('机器名称须为 1–63 位字母、数字或短横线。')
    if password and (len(password)<12 or len(password)>256 or any(c in password for c in '\r\n\0')):raise RuntimeError('工作密码须为 12–256 位，不能包含换行或空字符。')
    if existing:
        if run(['id',existing['username']],False).returncode:raise RuntimeError('工作用户记录与系统不一致，请手动检查。')
        if user!=existing['username']:
            # 不移动或覆盖已有账户，创建独立环境，旧项目完整保留。
            uid=pwd.getpwnam(existing['username']).pw_uid
            if run(['pgrep','-u',str(uid),'-x','xfce4-session'],False).returncode==0:
                raise RuntimeError('请先在原工作用户的远程桌面中注销，再更换用户名；现有账户、项目和会话均未修改。')
            if any(os.path.ismount(p) for p in Path('/mnt/safe-code').glob('*/*/*')):
                raise RuntimeError('更换用户名需要先卸载目录；原账户与项目不会被删除。')
        else:
            # 先完成不会修改密码的操作，避免机器名设置失败后密码已悄悄改变。
            run(['hostnamectl','set-hostname',hostname])
            if password:
                run(['chpasswd'],stdin=user+':'+password+'\n')
            try:write(STATE/'account.json',json.dumps({'username':user,'password':password or existing['password'],'hostname':hostname}),0o600)
            except Exception as error:
                if password:raise RuntimeError('工作用户密码已更新，但账户记录保存失败。请使用刚设置的新工作密码；服务器登录账户密码未修改。修复配置目录权限或磁盘空间后，可重新应用账户设置。') from error
                raise
            log('工作账户设置已应用。');return
    if run(['id',user],False).returncode==0:raise RuntimeError('此用户已存在，拒绝覆盖其密码。请选择新工作用户名。')
    if existing and Path('/etc/systemd/system/safe-code-cloudcli.service').exists():
        run(['systemctl','disable','--now','safe-code-cloudcli'])
        log('旧工作用户的 CloudCLI 已停止；可为新用户重新安装。')
    password=password or secrets.token_urlsafe(20)
    log('正在创建工作用户并设置机器名称…')
    run(['hostnamectl','set-hostname',hostname])
    run(['useradd','-m','-s','/bin/bash',user])
    run(['chpasswd'],stdin=user+':'+password+'\n')
    try:write(STATE/'account.json',json.dumps({'username':user,'password':password,'hostname':hostname}),0o600)
    except Exception as error:raise RuntimeError('工作用户已创建并设置密码，但账户记录保存失败。请保留刚设置的工作用户名和密码，通过服务器控制台检查配置目录权限或磁盘空间；服务器登录账户密码未修改。') from error
    user_write('workspace/.keep','')
    if package_installed('xfce4-session'):setup_xsession()
    log('工作账户、机器名称与项目目录已创建。')


def locale_packages(locale):
    language=locale.split('_',1)[0]
    if not re.fullmatch('[a-z]{2}',language):raise RuntimeError('系统语言无效。')
    if language=='zh':language='zh-hant' if locale.startswith(('zh_TW','zh_HK','zh_MO')) else 'zh-hans'
    return ['language-pack-'+language,'language-pack-gnome-'+language]

def setup_locale(options):
    account()
    timezone=options.get('timezone','');locale=options.get('locale','')
    if not timezone or '..' in timezone or not (Path('/usr/share/zoneinfo')/timezone).is_file():raise RuntimeError('请选择有效的 IANA 时区。')
    if not re.fullmatch('[a-z]{2}_[A-Z]{2}\\.UTF-8',locale):raise RuntimeError('请选择有效的 UTF-8 系统语言。')
    apt(['locales','tzdata']+locale_packages(locale))
    supported=Path('/usr/share/i18n/SUPPORTED').read_text()
    if locale+' UTF-8' not in supported:raise RuntimeError('Ubuntu 不支持此 Locale。')
    log('设置时区：'+timezone);run(['timedatectl','set-timezone',timezone])
    generated=run(['locale','-a'],False).stdout.lower().split()
    if locale.lower().replace('utf-8','utf8') in generated:log('语言环境 '+locale+' 已生成，跳过。')
    else:log('生成语言环境：'+locale);stream(['locale-gen',locale])
    run(['update-locale','LANG='+locale])
    write(STATE/'localization.json',json.dumps({'timezone':timezone,'locale':locale}),0o600)
    setup_xsession()

def setup_xsession():
    if not read_config():return
    locale='en_US.UTF-8'
    if (STATE/'localization.json').exists():locale=json.loads((STATE/'localization.json').read_text())['locale']
    user_write('.xsession','#!/bin/sh\nunset DBUS_SESSION_BUS_ADDRESS SESSION_MANAGER\nexec startxfce4\n',0o755)
    update_input_environment(user_read(INPUT_AUTOSTART)==INPUT_DESKTOP and package_installed('fcitx5-pinyin'),locale)

def update_input_environment(enabled,locale=None):
    user_files('session_environment','.xsessionrc',inputEnvironment=INPUT_ENVIRONMENT,inputEnabled=enabled,locale=locale)

def setup_desktop(options):
    account();apt(['xfce4-session','xfwm4','xfce4-panel','xfdesktop4','xfce4-settings','xfce4-terminal','thunar','dbus-x11','xrdp','xorgxrdp','xauth','x11-utils','x11-xserver-utils','xinput','xdg-user-dirs','fonts-noto-cjk'])
    config=Path('/etc/xrdp/xrdp.ini');text=config.read_text()
    new,count=re.subn(r'(?m)^port=(?:3389|tcp://[^\n]+:3389)\s*$', 'port=tcp://127.0.0.1:3389',text,count=1)
    if count!=1:raise RuntimeError('无法安全识别 xrdp 监听设置，未修改配置。')
    if not (STATE/'backup-xrdp.ini').exists():write(STATE/'backup-xrdp.ini',text,0o600)
    changed=new!=text
    if changed:write(config,new)
    config=Path('/etc/xrdp/sesman.ini');text=config.read_text()
    if not (STATE/'backup-sesman.ini').exists():write(STATE/'backup-sesman.ini',text,0o600)
    new=text
    for key,value in {'AllowRootLogin':'false','MaxSessions':'1','KillDisconnected':'false','DisconnectedTimeLimit':'0','IdleTimeLimit':'0'}.items():
        new=re.sub(r'(?m)^'+key+r'=.*$',key+'='+value,new)
    if new!=text:write(config,new);changed=True
    setup_xsession()
    if 'ssl-cert' not in run(['id','-nG','xrdp'],False).stdout.split():
        run(['usermod','-aG','ssl-cert','xrdp']);changed=True  # 组成员变化要重启 xrdp 才生效
    user_write('.config/xfce4/xfconf/xfce-perchannel-xml/xfwm4.xml','<?xml version="1.0"?><channel name="xfwm4" version="1.0"><property name="general" type="empty"><property name="use_compositing" type="bool" value="false"/></property></channel>')
    run(['systemctl','enable','xrdp'])
    # 配置没变且正在运行就不重启：重启 xrdp 会断开正在使用的远程桌面连接
    if changed or not active('xrdp'):run(['systemctl','restart','xrdp'])
    else:log('xrdp 配置未变化且正在运行，不重启（不打断已连接的远程桌面）。')
    if not active('xrdp'):raise RuntimeError('xrdp 启动失败，请检查系统日志。')
    log('XFCE 与 xrdp 已就绪。RDP 仅监听回环地址，通过 SSH 连接。')

def setup_chrome(options):
    account()
    if os.uname().machine!='x86_64':raise RuntimeError('Google Chrome 当前仅支持本安装器的 x86_64 Ubuntu。')
    apt(['curl','ca-certificates','gnupg'])
    target=Path('/etc/apt/keyrings/safe-code-google.gpg')
    # 已装好 Chrome 且软件源密钥在，就不再重新下载密钥（Chrome 的后续更新走系统软件更新）
    if not (package_installed('google-chrome-stable') and target.is_file()):
        key=run(['curl','-fsSL','--retry','3','https://dl.google.com/linux/linux_signing_key.pub']).stdout
        with tempfile.TemporaryDirectory(prefix='safe-code-google-') as temporary:
            output=Path(temporary)/'google-key.gpg'
            run(['gpg','--batch','--yes','--dearmor','--output',str(output)],stdin=key)
            keybytes=output.read_bytes()
        Path('/etc/apt/keyrings').mkdir(exist_ok=True)
        target.write_bytes(keybytes);target.chmod(0o644)
    write('/etc/apt/sources.list.d/safe-code-google.sources','Types: deb\nURIs: https://dl.google.com/linux/chrome/deb/\nSuites: stable\nComponents: main\nArchitectures: amd64\nSigned-By: /etc/apt/keyrings/safe-code-google.gpg\n')
    apt(['google-chrome-stable'])
    # 从当前桌面环境启动，保留 Chrome 沙箱，不使用 --no-sandbox。
    user_write('Desktop/Chrome.desktop','[Desktop Entry]\nType=Application\nName=Chrome\nExec=google-chrome-stable\nIcon=google-chrome\nTerminal=false\n',0o755)
    log(version('/usr/bin/google-chrome-stable'))

def pinyin_owner():
    entry=pwd.getpwnam(account()['username'])
    return {'username':entry.pw_name,'uid':entry.pw_uid}

def owns_pinyin():
    marker=STATE/'input-pinyin-owner.json'
    return marker.is_file() and json.loads(marker.read_text())==pinyin_owner()

def setup_input(options):
    account()
    existing=user_read(INPUT_AUTOSTART)
    if existing and existing!=INPUT_DESKTOP:
        raise RuntimeError('已有其他输入法自启动配置，已保留现有设置。')
    marker=STATE/'input-pinyin-owner.json'
    if not marker.exists() and not package_installed('fcitx5-pinyin'):
        write(marker,json.dumps(pinyin_owner()),0o600)
    apt(INPUT_PACKAGES+['fonts-noto-cjk'])
    user_files('write_if_missing','.config/fcitx5/profile',content=INPUT_PROFILE)
    user_files('write_if_missing',INPUT_AUTOSTART,content=INPUT_DESKTOP,requireExact=True)
    update_input_environment(True)
    log('拼音与中文字体已就绪，重新登录桌面后生效。')

def remove_input(options):
    owner=pinyin_owner()
    # Remove exactly the legacy or current Safe Code entry while preserving the user's profile.
    user_files('remove_exact',INPUT_AUTOSTART,content=INPUT_DESKTOP)
    update_input_environment(False)
    if owns_pinyin():
        shared=any((Path(entry.pw_dir)/'.config/fcitx5').exists() or (Path(entry.pw_dir)/INPUT_AUTOSTART).exists()
                   for entry in pwd.getpwall() if entry.pw_uid!=owner['uid'] and entry.pw_dir.startswith(('/home/','/root')))
        if package_installed('fcitx5-pinyin') and not shared:
            wait_package_manager()
            # dpkg checks dependencies and cannot remove any other package in this invocation.
            removed=run(['dpkg','--remove','fcitx5-pinyin'],False,env=package_environment())
            if removed.returncode:log('系统中仍保留拼音包，可能有其他软件依赖或包管理器正忙。')
        (STATE/'input-pinyin-owner.json').unlink(missing_ok=True)
    if package_installed('fcitx5-pinyin'):log('系统中的拼音包已保留，仅卸载当前工作用户的 Safe Code 输入法设置。')
    log('工作用户的中文输入法配置已卸载，重新登录桌面后生效。')


def file_sha256(file):
    digest=hashlib.sha256()
    for block in iter(lambda:file.read(1024*1024),b''):digest.update(block)
    return digest.hexdigest()

def download_claude(target,installed=None,channel='stable',current_version=''):
    """下载并校验官方 Claude Code，返回 (版本号, 是否新下载)。installed(版本号) 给出已装的同版本文件时，
    先用官方校验值核对它，一致就不再重复下载。channel：stable 是官方稳定版（比最新版晚约一周），latest 是最新版。
    current_version（已装且能运行的官方版本）比该渠道更新时保留它，不降级。"""
    import platform,socket,urllib.request,urllib.error
    target_platform={'x86_64':'linux-x64','aarch64':'linux-arm64'}.get(platform.machine())
    if not target_platform:raise RuntimeError('Claude Code 当前仅支持 x86_64 或 ARM64 Ubuntu。')

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,req,fp,code,msg,headers,newurl):
            return None

    opener=urllib.request.build_opener(NoRedirect())
    base='https://downloads.claude.ai/claude-code-releases'
    def fetch(path):return opener.open(base+path,timeout=45)
    try:
        log('正在通过 VPS 网络获取 Claude Code 官方版本和校验信息…')
        with fetch('/'+channel) as response:release=response.read(129).decode('ascii',errors='replace').strip()
        if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+',release):raise RuntimeError('Claude Code 官方版本信息无效。')
        if version_key(current_version)>version_key(release):
            log('已装的 Claude Code '+current_version+' 比官方'+('稳定版' if channel=='stable' else '最新版')+' '+release+' 新，保留不动。')
            return current_version,False
        with fetch('/'+release+'/manifest.json') as response:manifest_bytes=response.read(1024*1024+1)
        try:
            if len(manifest_bytes)>1024*1024:raise ValueError('manifest size')
            digest=json.loads(manifest_bytes)['platforms'][target_platform]['checksum']
        except (ValueError,KeyError,TypeError) as error:
            raise RuntimeError('Claude Code 官方校验信息无效。') from error
        if not isinstance(digest,str) or not re.fullmatch('[a-fA-F0-9]{64}',digest):raise RuntimeError('Claude Code 官方校验信息无效。')
        current=installed(release) if installed else None
        if current:
            try:
                with current.open('rb') as source:same=file_sha256(source)==digest.lower()
            except OSError:same=False
            if same:
                log('Claude Code '+release+' 已安装，且与官方校验信息一致，跳过重复下载。')
                return release,False
        received=0;progress=time.monotonic();started=progress
        with fetch('/'+release+'/'+target_platform+'/claude') as response, target.open('xb') as output:
            target.chmod(0o600)
            while True:
                block=response.read(1024*1024)
                if not block:break
                received+=len(block)
                if received>1024**3:raise RuntimeError('Claude Code 下载文件异常过大，已停止安装。')
                if time.monotonic()-started>600:raise TimeoutError('下载超时')
                output.write(block)
                if time.monotonic()-progress>=10:
                    log('VPS 正在下载 Claude Code：已接收 '+str(received//1024//1024)+' MB…');progress=time.monotonic()
        with target.open('rb') as source:
            if file_sha256(source)!=digest.lower():raise RuntimeError('Claude Code 下载文件校验失败，未执行安装。')
        log('VPS 下载完成，官方 Claude Code 文件校验通过。')
        return release,True
    except Exception as error:
        target.unlink(missing_ok=True)
        if isinstance(error,(TimeoutError,socket.timeout)):raise OperationError('timeout','VPS 下载 Claude Code 官方文件超时。') from error
        if isinstance(error,urllib.error.URLError):
            dns=isinstance(error.reason,socket.gaierror)
            raise OperationError('dns_failure' if dns else 'package_fetch_failed','VPS 无法连接 Claude Code 官方下载服务'+('：DNS 域名解析失败。' if dns else '。')) from error
        raise

def claude_file(release):
    """~/.local/bin/claude 正指向的官方同版本文件；不是（自己用别的方式装的、文件缺失）时返回 None。"""
    base=home().resolve();link=home()/'.local/bin/claude';expected=base/'.local/share/claude/versions'/release
    try:
        if link.resolve()==expected.resolve()==expected and expected.is_file() and os.access(expected,os.X_OK):return expected
    except OSError:pass
    return None

def claude_version():
    """已装且能运行的官方 Claude Code 版本号；没有时返回空。"""
    match=re.match(r'(\d+\.\d+\.\d+) \(Claude Code\)',version(home()/'.local/bin/claude'))
    return match[1] if match and claude_file(match[1]) else ''

def install_claude(channel,prune=False):
    """装官方 channel 渠道的 Claude Code（已装的不比它旧就跳过），返回是否换了版本。"""
    with tempfile.TemporaryDirectory(prefix='claude-install-',dir='/opt/safe-code') as directory:
        source=Path(directory)/'claude'
        release,fresh=download_claude(source,claude_file,channel,claude_version())
        if fresh:
            # The verified file can be read, but cannot be replaced by the work user.
            source.chmod(0o444);Path(directory).chmod(0o755)
            log('正在为普通工作用户安装已校验的 Claude Code…')
            done=user_files('install_claude','.local/bin/claude',source=str(source),release=release,prune=prune)
            removed=json.loads(done.stdout).get('removed')
            if removed:log('已删除不再使用的旧版本：'+'、'.join(removed)+'。')
    if not version(home()/'.local/bin/claude'):raise RuntimeError('Claude Code 安装后未找到有效程序。')
    return fresh

def setup_claude(options):
    account();apt(['curl','ca-certificates','git','tmux'])
    install_claude('stable')
    value=version(home()/'.local/bin/claude')
    user_files('append_unique','.profile',content='export PATH="$HOME/.local/bin:$PATH"',mode=0o644)
    setup_claude_defaults()
    log(value+'；请由本人完成 Claude 账号授权。')

def setup_claude_update(options):
    """维护模块"检查并更新 Claude Code"：换成官方最新版。模型菜单里的 Opus、Sonnet 是别名，指向哪一代由 Claude Code 决定，
    所以不用改模型清单；CloudCLI 每轮对话都重新启动这个程序，也不用重启。"""
    before=version(home()/'.local/bin/claude')
    if 'Claude Code' not in before:raise RuntimeError('这台服务器还没装好 Claude Code，请先在部署模块运行"安装 Claude Code"。')
    log('当前：'+before+'。')
    if shutil.disk_usage('/opt/safe-code').free<CLAUDE_UPDATE_SPACE:raise OperationError('disk_full','磁盘剩余空间不足 1.5 GB，未更新 Claude Code。请先清理空间。')
    if install_claude('latest',prune=True):
        log('已更新到 '+version(home()/'.local/bin/claude')+'。CloudCLI 不用重启：正在回复的对话不受影响，下一条消息起用新版。')
    else:log('不用更新。')

CLAUDE_UPDATE_SPACE=1536*1024**2
AGY_INSTALL_URL='https://antigravity.google/cli/install.sh'
AGY_BIN='.local/bin/agy'
AGY_TOKEN='.gemini/antigravity-cli/antigravity-oauth-token-unified'
AGY_LOGIN_HINT='在维护模块打开远程桌面，开终端输入 agy，按提示用 Google 账号登录（只需一次）'

def setup_agy(options):
    """部署模块"安装 Antigravity"：已装好就跳过（agy 自己在后台更新）；没装就以工作用户身份运行官方安装脚本。"""
    a=account();apt(['curl','ca-certificates','tar'])
    current=version(home()/AGY_BIN)
    if current:
        log('Antigravity CLI（agy）'+current+' 已安装，跳过；它会在使用时自动更新。')
    else:
        if (home()/AGY_BIN).exists():
            # 文件在但运行不了（下载中断等）：删掉重装，安装脚本看到旧文件会直接退出
            run(['runuser','-u',a['username'],'--','rm','-f','--',str(home()/AGY_BIN)])
            log('agy 程序损坏，删除后重新安装…')
        if shutil.disk_usage(str(home())).free<1024**3:raise OperationError('disk_full','服务器剩余磁盘不足 1 GB，装不下 Antigravity（程序约 400 MB），请清理后重试。')
        with tempfile.TemporaryDirectory(prefix='agy-install-',dir='/opt/safe-code') as directory:
            script=Path(directory)/'install.sh'
            log('正在下载 Antigravity 官方安装脚本…')
            run(['curl','-fsSL','--proto','=https','--tlsv1.2','--retry','2','-o',str(script),AGY_INSTALL_URL],timeout=60)
            text=script.read_text(errors='replace')
            if not text.startswith('#!') or 'sha512' not in text or 'agy' not in text:raise RuntimeError('下载到的不是 Antigravity 安装脚本，已停止安装。')
            # 脚本只读，工作用户能执行但改不了
            script.chmod(0o444);Path(directory).chmod(0o755)
            entry=pwd.getpwnam(a['username'])
            log('正在为工作用户安装 Antigravity CLI（约 400 MB，网络慢时需要几分钟）…')
            stream(['runuser','-u',a['username'],'--','env','-i','HOME='+entry.pw_dir,'PATH=/usr/bin:/bin','LANG=C.UTF-8','SHELL=/bin/bash','bash',str(script)])
        current=version(home()/AGY_BIN)
        if not current:raise RuntimeError('Antigravity 安装后未找到能运行的 agy 程序。')
        log('Antigravity CLI（agy）'+current+' 已就绪，终端输入 agy 即可使用。')
    user_files('append_unique','.profile',content='export PATH="$HOME/.local/bin:$PATH"',mode=0o644)
    if (home()/AGY_TOKEN).is_file():log('Antigravity 已登录 Google 账号，网关可直接使用。')
    else:log('首次使用请'+AGY_LOGIN_HINT+'。按 Google 条款，Antigravity 只能给你自己的 Key 用。')

# 所有 Claude 项目的默认值（写在工作用户的 ~/.claude/settings.json，对所有项目生效）：
# 上下文到 300k 时自动压缩，提示缓存 5 分钟。只补没有的项，用户自己改过的保留。
CLAUDE_DEFAULTS={'autoCompactWindow':300000,'promptCacheTtl':'5m'}

def setup_claude_defaults():
    raw=user_read('.claude/settings.json')
    try:settings=json.loads(raw) if raw.strip() else {}
    except ValueError:
        log('~/.claude/settings.json 不是有效的 JSON，未写入默认的上下文与缓存设置，请检查该文件。');return
    if not isinstance(settings,dict):
        log('~/.claude/settings.json 格式不对，未写入默认的上下文与缓存设置。');return
    missing={k:v for k,v in CLAUDE_DEFAULTS.items() if k not in settings}
    if not missing:return
    settings.update(missing)
    user_write('.claude/settings.json',json.dumps(settings,indent=2,ensure_ascii=False)+'\n',0o600)
    names={'autoCompactWindow':'上下文 300k 自动压缩','promptCacheTtl':'提示缓存 5 分钟'}
    log('已设置 Claude 默认值：'+'、'.join(names[k] for k in missing)+'。')


def setup_git_identity():
    a=account();entry=pwd.getpwnam(a['username'])
    if entry.pw_uid==0:raise RuntimeError('Git 身份必须配置在普通工作用户下。')
    if not shutil.which('git'):raise RuntimeError('尚未安装 Git，请先安装 Claude Code 或重新安装 CloudCLI。')
    command=['runuser','-u',a['username'],'--','env','-i','HOME='+entry.pw_dir,'PATH=/usr/bin:/bin','LANG=C.UTF-8','git','config','--global']
    identity={}
    for key,default in [('user.name',a['username']),('user.email',a['username']+'@safe-code.invalid')]:
        existing=run(command+['--get',key],check=False)
        if existing.returncode not in (0,1):raise RuntimeError('无法读取工作用户的 Git 配置，请检查文件权限。')
        value=existing.stdout.strip()
        if not value:
            run(command+[key,default]);value=default
            log('已补全本地 Git 默认身份，可在 CloudCLI 设置中修改。')
        identity[key]=value
    return identity

def setup_cloud_onboarding(options):
    identity=setup_git_identity()
    report=json.loads(user_files('cloud_onboarding','.local/state/safe-code-cloud/auth.db',gitName=identity['user.name'],gitEmail=identity['user.email']).stdout)
    log('CloudCLI 首次设置已完成，保留现有账号与 Git 身份；可直接进入主界面。')
    return report

def setup_cloud(options):
    a=account();apt(['curl','xz-utils','ca-certificates','git','python3-websocket'])
    setup_git_identity()
    # Node 独立放置，避免覆盖用户已有运行时。
    node_root=Path('/opt/safe-code/node')
    if not (node_root/'bin/node').exists():
        index=json.loads(run(['curl','-fsSL','https://nodejs.org/dist/index.json']).stdout)
        release=next(x for x in index if x['version'].startswith('v22.') and x.get('lts'))
        v=release['version'];name='node-'+v+'-linux-x64.tar.xz';url='https://nodejs.org/dist/'+v+'/'
        sums=run(['curl','-fsSL',url+'SHASUMS256.txt']).stdout
        expected=next(line.split()[0] for line in sums.splitlines() if line.split()[-1]==name)
        archive=Path('/opt/safe-code')/name
        stream(['curl','-fL','--retry','3',url+name,'-o',str(archive)])
        if hashlib.sha256(archive.read_bytes()).hexdigest()!=expected:raise RuntimeError('Node 下载校验失败。')
        run(['tar','-xJf',str(archive),'-C','/opt/safe-code']);os.rename('/opt/safe-code/'+name[:-7],node_root)
        archive.unlink(missing_ok=True)  # 解压后安装包没用了，服务器硬盘小
    app=Path('/opt/safe-code/cloudcli');app.mkdir(exist_ok=True)
    env={**os.environ,'PATH':str(node_root/'bin')+':'+os.environ['PATH'],'SHARP_IGNORE_GLOBAL_LIBVIPS':'1'}
    cli=app/'node_modules/@cloudcli-ai/cloudcli/dist-server/server/index.js'
    # 已装好同一版本就不再跑 npm install：重跑不仅重复下载，--omit=optional 还会把 Codex 的平台程序删掉，下面又得重新下载一遍
    if cli.exists() and package_version('@cloudcli-ai/cloudcli')==CLOUD_VERSION and (app/'node_modules/@vscode/ripgrep-linux-x64').is_dir():
        log('CloudCLI '+CLOUD_VERSION+' 已安装，跳过重复下载。')
    else:
        had_codex=codex_installed()
        # --omit=optional：不下载 CloudCLI 自带旧版 Codex 的平台程序（一百多 MB），Codex 由"安装 Codex"一步直接装最新版
        stream([str(node_root/'bin/npm'),'install','--prefix',str(app),'--omit=optional','--no-audit','--no-fund','--save-exact','@cloudcli-ai/cloudcli@'+CLOUD_VERSION],env)
        # 补全终端搜索所需的平台程序，仍使用官方 npm registry。
        stream([str(node_root/'bin/npm'),'install','--prefix',str(app),'--no-audit','--no-fund','@vscode/ripgrep-linux-x64'],env)
        if had_codex and not codex_installed():log('注意：重新安装 CloudCLI 后 Codex 程序不完整了，请再运行一次"安装 Codex"。')
    if not cli.exists():raise RuntimeError('CloudCLI 缺少服务入口，未创建服务。')
    user_write('.local/state/safe-code-cloud/.keep','')
    # 下面的服务单元把 /mnt/safe-code 列为可写目录（沿用原 Safe Code 的单元，已部署的服务器不必因单元文字变化而重启）。
    # 原项目由目录挂载功能顺带建这个目录，挂载功能没移植后，新服务器上它不存在，systemd 会以 226/NAMESPACE 拒绝启动 CloudCLI。
    secure_root_directory('/mnt/safe-code',0o755)
    unit='''[Unit]\nDescription=Safe Code CloudCLI\nAfter=network-online.target\n[Service]\nType=simple\nUser={user}\nWorkingDirectory={home}\nEnvironment=HOME={home}\nEnvironment=HOST=127.0.0.1\nEnvironment=SERVER_PORT=3001\nEnvironment=DATABASE_PATH={home}/.local/state/safe-code-cloud/auth.db\nEnvironment=NODE_ENV=production\nEnvironment=NODE_OPTIONS=--max-old-space-size=1024\nEnvironment=CLAUDE_CLI_PATH={home}/.local/bin/claude\nEnvironment=PATH={node}/bin:{home}/.local/bin:/usr/local/bin:/usr/bin:/bin\nExecStart={node}/bin/node {cli}\nRestart=on-failure\nNoNewPrivileges=true\nPrivateTmp=true\nProtectSystem=strict\nProtectHome=read-only\nReadWritePaths={home} /mnt/safe-code\nOOMPolicy=continue\n[Install]\nWantedBy=multi-user.target\n'''.format(user=a['username'],home=home(),node=node_root,cli=cli)
    # 内存：CloudCLI 自身堆上限 1024MB；整个服务（含它启动的 Claude Code、Codex 进程）不设硬上限（同上游 Safe Code 0.5.1）。
    # 硬上限连文件缓存也算在内，服务总是贴着上限被回收内存；超限时 systemd 默认（OOMPolicy=stop）会因为一个进程被杀而停掉整个服务，
    # 所有对话一起中断。OOMPolicy=continue：内存不足时只结束被系统选中的那个进程，CloudCLI 和其他对话照常运行。
    # 网关更新时也会把旧服务器上的这一行迁移成同样的文字（install_gateway.py），之后这里不会因文字不同而重启 CloudCLI。
    path=Path('/etc/systemd/system/safe-code-cloudcli.service');changed=not path.exists() or path.read_text()!=unit
    write(path,unit)
    # 清掉手动 systemctl set-property 留下的内存上限（它会覆盖上面的设置）
    drop=Path('/etc/systemd/system.control/safe-code-cloudcli.service.d/50-MemoryMax.conf')
    if drop.is_file() and not drop.is_symlink():drop.unlink();log('已移除 CloudCLI 之前手动设置的内存上限。')
    run(['systemctl','daemon-reload']);run(['systemctl','enable','--now','safe-code-cloudcli'])
    if changed:run(['systemctl','restart','safe-code-cloudcli'])
    time.sleep(3)
    if not active('safe-code-cloudcli'):
        # 把服务日志的最后几行带进报错，管理端里直接能看到原因
        journal=run(['journalctl','-u','safe-code-cloudcli','-n','15','--no-pager','-o','cat'],False).stdout.strip()
        if journal:log('CloudCLI 服务日志（最后 15 行）：\n'+journal)
        raise RuntimeError('CloudCLI 启动失败，服务日志见上方。')
    setup_cloud_onboarding(options)
    created=setup_cloud_account()
    if created:log('CloudCLI 已就绪，已自动创建网页账户 '+created+'，用户名和密码在维护模块的“CloudCLI 网页界面”里查看。Claude 账号授权由本人完成；Codex 请接着运行"安装 Codex"。')
    else:log('CloudCLI 已就绪，保留原有网页账户。Claude 账号授权由本人完成；Codex 请接着运行"安装 Codex"。')

CLOUD_ACCOUNT=STATE/'cloudcli-account.json'
CLOUD_VERSION='1.37.7'
CLOUD_PORT=3001  # 与上面 systemd 单元里的 SERVER_PORT 一致
CODEX_COMMAND=Path('/usr/local/bin/codex')

# —— 检查并更新 GPT 模型 ——
# CloudCLI 1.37.7 自带的 Codex 是 0.156.1，模型清单也写死在它的代码里；OpenAI 按 Codex 的版本号决定给哪些新模型。
# 这一步只升级 CloudCLI 里的 Codex（@openai/codex 与 @openai/codex-sdk，用 npm overrides），CloudCLI 本身保持原版本；
# 再按服务器上 Codex 账号实际能用的模型，改写 CloudCLI 的自定义模型清单（并打开"只用自定义模型"）。
CLOUD_APP=Path('/opt/safe-code/cloudcli')
NODE_ROOT=Path('/opt/safe-code/node')
CODEX_STATE=STATE/'codex-models.json'
CODEX_BACKUPS=STATE/'backups'

def package_version(name):
    try:return str(json.loads((CLOUD_APP/'node_modules'/name/'package.json').read_text())['version'])
    except Exception:return ''

def version_key(value):
    parts=re.match(r'(\d+)\.(\d+)\.(\d+)',value or '')
    return tuple(int(x) for x in parts.groups()) if parts else (0,0,0)

def npm_latest(name):
    import urllib.request
    try:
        with urllib.request.urlopen('https://registry.npmjs.org/'+name.replace('/','%2F')+'/latest',timeout=30) as response:
            return json.loads(response.read())
    except Exception as error:
        raise OperationError('package_fetch_failed','无法从 npm 官方源查询 '+name+' 的最新版本：'+str(error)[:200])

# 按 codex-sdk 的找法（sdk → @openai/codex → 平台包）确认 400MB 的 Codex 程序真的装上了，并输出版本号。
# 平台包是可选依赖，npm 找不到时不报错，所以不能只看 npm install 是否成功。
CODEX_PROBE=r"""
const {createRequire}=require('module');const path=require('path');const fs=require('fs');const {execFileSync}=require('child_process');
const app=process.argv[1];
const triples={'linux-x64':'x86_64-unknown-linux-musl','linux-arm64':'aarch64-unknown-linux-musl'};
const key=process.platform+'-'+process.arch;const triple=triples[key];
if(!triple)throw new Error('不支持的平台 '+key);
const sdk=path.join(app,'node_modules/@openai/codex-sdk/package.json');
const codexPkg=createRequire(sdk).resolve('@openai/codex/package.json');
let plat;
try{plat=createRequire(codexPkg).resolve('@openai/codex-'+key+'/package.json');}catch{throw new Error('缺少 Codex 平台程序（@openai/codex-'+key+'）');}
const bin=path.join(path.dirname(plat),'vendor',triple,'bin','codex');
if(!fs.statSync(bin).isFile())throw new Error('缺少 Codex 程序文件 '+bin);
const out=execFileSync(bin,['--version'],{encoding:'utf8',timeout:60000}).trim();
console.log(JSON.stringify({sdk:require(sdk).version,codex:require(codexPkg).version,binary:out}));
"""

def codex_probe(env):
    p=run([str(NODE_ROOT/'bin/node'),'-e',CODEX_PROBE,str(CLOUD_APP)],False,env=env,timeout=90)
    if p.returncode:
        detail=(p.stderr or p.stdout or '').strip().splitlines()
        return None,(detail[-1] if detail else '检查失败')[:300]
    try:return json.loads(p.stdout.strip().splitlines()[-1]),''
    except Exception:return None,'检查结果无法解析'

CODEX_LAUNCHER=CLOUD_APP/'node_modules/@openai/codex/bin/codex.js'  # 终端里的 codex 和网关的 Codex 对话都用它
CODEX_TRIPLES={'linux-x64':'x86_64-unknown-linux-musl','linux-arm64':'aarch64-unknown-linux-musl'}

def codex_installed():
    """不启动程序、只看文件：终端用的 codex.js 按 Node 的找法能不能找到平台程序（部署模块的"已完成"标记用）。"""
    suffix={'x86_64':'linux-x64','aarch64':'linux-arm64'}.get(os.uname().machine)
    if not suffix or not CODEX_LAUNCHER.is_file():return False
    package='@openai/codex-'+suffix
    return any((base/package/'vendor'/CODEX_TRIPLES[suffix]/'bin/codex').is_file()
               for base in (CLOUD_APP/'node_modules/@openai/codex/node_modules',CLOUD_APP/'node_modules'))

def codex_env():
    if not (CLOUD_APP/'node_modules/@cloudcli-ai/cloudcli').exists() or not (NODE_ROOT/'bin/node').exists():
        raise RuntimeError('请先完成"安装 CloudCLI"。')
    return {**os.environ,'PATH':str(NODE_ROOT/'bin')+':'+os.environ['PATH'],'SHARP_IGNORE_GLOBAL_LIBVIPS':'1'}

def codex_launcher(env):
    """直接运行终端里的 codex 用的那个 codex.js，返回 (版本输出, 失败原因)。"""
    try:p=run([str(NODE_ROOT/'bin/node'),str(CODEX_LAUNCHER),'--version'],False,env=env,timeout=60)
    except subprocess.TimeoutExpired:return '','运行超时'
    if p.returncode==0 and p.stdout.strip():return p.stdout.strip().splitlines()[-1],''
    lines=[x.strip() for x in (p.stderr or p.stdout or '').splitlines() if x.strip()]
    return '',(next((x for x in lines if 'Error' in x),lines[-1] if lines else '无法运行'))[:300]

def codex_check(env):
    """Codex 是否完整可用：CloudCLI 对话用的（codex-sdk 那条路径）和终端、网关用的 codex.js 都要能运行。"""
    probe,reason=codex_probe(env)
    if not probe:return None,reason
    out,reason=codex_launcher(env)
    if not out:return None,'终端用的 codex 无法运行：'+reason
    probe['launcher']=out;probe['top']=package_version('@openai/codex')
    return probe,''

def latest_codex():
    sdk=npm_latest('@openai/codex-sdk')
    sdk_version=str(sdk['version']);codex_version=str((sdk.get('dependencies') or {}).get('@openai/codex') or '')
    # codex-sdk 目前写死配套的 Codex 确切版本；万一以后改成范围（如 ^0.180.0），就取 npm 上 Codex 的最新版
    if not re.fullmatch(r'\d+\.\d+\.\d+',codex_version):codex_version=str(npm_latest('@openai/codex')['version'])
    log('npm 上的最新版：codex-sdk '+sdk_version+'，配套 Codex '+codex_version+'。')
    return sdk_version,codex_version

def finish_codex(env):
    """放好 /usr/local/bin/codex，并实际运行一次；不能用就报错，不让部署显示成功。"""
    write(CODEX_COMMAND,'#!/bin/sh\n# SmartRouter：CloudCLI 里的 Codex 命令行\nexec '+str(NODE_ROOT/'bin/node')+' '+str(CODEX_LAUNCHER)+' "$@"\n',0o755)
    out,reason=codex_launcher(env)
    if not out:raise RuntimeError('终端里的 codex 无法运行：'+reason)
    return out

CODEX_LOGIN_HINT='在服务器上以工作用户运行 codex login 登录（远程桌面的终端里运行会自动打开浏览器；只有 SSH 终端时用 codex login --device-auth）'

def setup_codex(options):
    """部署模块"安装 Codex"：能正常运行就跳过（升级交给维护模块）；没装或坏了就直接装 npm 上的最新版。"""
    env=codex_env()
    current=package_version('@openai/codex');current_sdk=package_version('@openai/codex-sdk')
    probe,reason=codex_check(env)
    if probe:
        log(finish_codex(env)+' 已安装且能正常运行，跳过。升级请到维护模块"检查并更新 GPT 模型"。')
    else:
        # 新服务器上 CloudCLI 自带的 Codex 没有平台程序（安装 CloudCLI 时特意不装），这是正常情况，不说成"不能运行"
        if codex_installed():log('Codex '+(current or '')+' 不能正常运行（'+reason+'），重新安装 npm 上的最新版…')
        else:log('还没有安装 Codex，安装 npm 上的最新版…')
        sdk_version,codex_version=latest_codex()
        upgrade_codex(sdk_version,codex_version,env)
        # CloudCLI 已载入的 codex-sdk 换了版本，要重启才用得上；版本没变（只是补装）就不打断对话
        if (current,current_sdk)!=(codex_version,sdk_version) and active('safe-code-cloudcli'):restart_cloud()
        log(finish_codex(env)+' 已就绪，终端输入 codex 即可使用。')
    log('首次使用请'+CODEX_LOGIN_HINT+'，登录后到维护模块点"检查并更新 GPT 模型"。')

def codex_package_json(sdk_version,codex_version):
    package=json.loads((CLOUD_APP/'package.json').read_text())
    deps=package.setdefault('dependencies',{})
    cloud=package_version('@cloudcli-ai/cloudcli')
    # 固定 CloudCLI 的确切版本：没有 lock 重新解析时，^1.37.7 会顺手装上更新的 CloudCLI
    if cloud and '@cloudcli-ai/cloudcli' in deps:deps['@cloudcli-ai/cloudcli']=cloud
    # 以前单独装的平台包（@openai/codex-linux-x64 → npm:@openai/codex@旧版本-linux-x64）会把平台程序钉在旧版本，
    # 平台包交给 @openai/codex 自己按别名解析，不写 override（写了 npm 找不到别名版本会静默跳过）
    for name in list(deps):
        if re.fullmatch(r'@openai/codex-(linux|darwin|win32)-.+',name):del deps[name]
    package['overrides']={**(package.get('overrides') or {}),'@openai/codex':codex_version,'@openai/codex-sdk':sdk_version}
    return package

def npm_install(env):
    stream([str(NODE_ROOT/'bin/npm'),'install','--prefix',str(CLOUD_APP),'--no-audit','--no-fund'],env)

def restart_cloud():
    log('正在重启 CloudCLI，让新的 Codex 生效…')
    run(['systemctl','restart','safe-code-cloudcli'])
    for _ in range(30):
        time.sleep(1)
        try:
            code,_=cloud_request('status',timeout=5)
            if code==200 and active('safe-code-cloudcli'):return
        except Exception:pass
    raise RuntimeError('CloudCLI 重启后网页接口没有响应，请在维护模块查看服务状态。')

def upgrade_codex(sdk_version,codex_version,env):
    if shutil.disk_usage(str(CLOUD_APP)).free<1536*2**20:
        raise OperationError('disk_full','服务器剩余空间不足 1.5 GB，无法升级 Codex（新版程序约 400 MB，下载和安装时还要更多临时空间）。请先清理磁盘。')
    stamp=time.strftime('%Y%m%d-%H%M%S')
    backup=CODEX_BACKUPS/('codex-'+stamp);backup.mkdir(parents=True,mode=0o700)
    for name in ['package.json','package-lock.json']:
        if (CLOUD_APP/name).exists():shutil.copy2(CLOUD_APP/name,backup/name)
    old=sorted(p for p in CODEX_BACKUPS.glob('codex-*') if p.is_dir())
    for path in old[:-3]:shutil.rmtree(path,ignore_errors=True)  # 只留最近 3 份
    log('已备份 CloudCLI 的 package.json 和 package-lock.json 到 '+str(backup)+'。')
    write(CLOUD_APP/'package.json',json.dumps(codex_package_json(sdk_version,codex_version),indent=2,ensure_ascii=False)+'\n')
    # 必须删 lock：npm 按旧 lock 会直接说"已是最新"，overrides 不生效
    (CLOUD_APP/'package-lock.json').unlink(missing_ok=True)
    log('正在安装 Codex '+codex_version+'（含约 400 MB 的程序），需要几分钟…')
    try:
        npm_install(env)
        probe,reason=codex_check(env)
        if not probe:raise RuntimeError(reason)
        if probe['codex']!=codex_version or probe['sdk']!=sdk_version or probe['top']!=codex_version:
            raise RuntimeError('装上的版本不对（codex '+probe['codex']+'，codex-sdk '+probe['sdk']+'，终端用的 codex '+probe['top']+'）')
        if codex_version not in probe['binary']:raise RuntimeError('Codex 程序版本不对：'+probe['binary'])
    except Exception as error:
        log('升级没有成功（'+str(error)[:300]+'），正在恢复原来的版本…')
        for name in ['package.json','package-lock.json']:
            if (backup/name).exists():shutil.copy2(backup/name,CLOUD_APP/name)
            else:(CLOUD_APP/name).unlink(missing_ok=True)
        try:
            npm_install(env)
            log('已恢复原来的 Codex。')
        except Exception as again:
            log('恢复安装也失败了（'+str(again)[:200]+'）。备份在 '+str(backup)+'，可在部署模块重新运行"安装 Codex"。')
        raise RuntimeError('Codex 升级失败：'+str(error)[:300])
    log('Codex 已升级到 '+probe['binary']+'。')
    run([str(NODE_ROOT/'bin/npm'),'cache','clean','--force'],False,env=env,timeout=120)  # 下载缓存有几百 MB，服务器硬盘小

# 以工作用户身份启动 Codex app-server，读出账号状态与界面上可见的模型（model/list 默认不含隐藏模型，按 Codex 的顺序）
CODEX_MODEL_LIST=r"""
const {spawn}=require('child_process');
const c=spawn(process.execPath,[process.argv[1],'app-server'],{cwd:process.env.HOME,stdio:['pipe','pipe','ignore']});
let buf='',next=0;const wait=new Map();
const out=(v)=>{clearTimeout(timer);process.stdout.write(JSON.stringify(v)+'\n');c.kill();process.exit(0);};
const timer=setTimeout(()=>out({error:'Codex 没有响应'}),90000);
c.on('error',(e)=>out({error:String(e.message)}));
c.on('exit',()=>out({error:'Codex 提前退出'}));
c.stdout.on('data',(d)=>{buf+=d;let i;while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);try{const m=JSON.parse(line);if(wait.has(m.id))wait.get(m.id)(m);}catch{}}});
const call=(method,params)=>new Promise((ok,fail)=>{const id=next++;wait.set(id,(m)=>m.error?fail(new Error(method+'：'+(m.error.message||'失败'))):ok(m.result));c.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});
(async()=>{
  await call('initialize',{clientInfo:{name:'smartrouter-deploy',version:'1'}});
  c.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'initialized',params:{}})+'\n');
  const account=await call('account/read',{}).catch(()=>null);
  if(!account||!account.account)return out({login:false});
  const models=[];let cursor;
  for(let i=0;i<20;i++){const r=await call('model/list',cursor?{cursor}:{});models.push(...(r.data||[]));cursor=r.nextCursor;if(!cursor)break;}
  out({login:true,models:models.filter((m)=>!m.hidden).map((m)=>({id:m.model||m.id,name:m.displayName||m.model||m.id,isDefault:!!m.isDefault,
    efforts:(m.supportedReasoningEfforts||[]).map((e)=>e&&e.reasoningEffort).filter((e)=>typeof e==='string'&&e),defaultEffort:m.defaultReasoningEffort||null}))});
})().catch((e)=>out({error:String(e.message)}));
"""

# 以工作用户身份改写 CloudCLI 数据库里的 Codex 模型（CloudCLI 的接口不接受与内置清单同名的模型，也不认新的推理强度，只能直接写表）
CODEX_MODELS_DB=r"""
import json,os,pathlib,sqlite3,sys
request=json.load(sys.stdin);models=request['models'];managed=set(request['managed'])
db=pathlib.Path(os.environ['HOME'])/'.local/state/safe-code-cloud/auth.db'
if not db.is_file():raise ValueError('CloudCLI 数据库还不存在，请先完成"安装 CloudCLI"。')
connection=sqlite3.connect(str(db),timeout=30)
columns=lambda table:{row[1] for row in connection.execute('PRAGMA table_info('+table+')')}
if not {'provider','model_id','model_name','sort_order','effort_values','effort_default'}<=columns('provider_models') or not {'key','value'}<=columns('app_config') or not {'provider','model','effort'}<=columns('sessions'):
    raise ValueError('CloudCLI 数据库结构与预期不同，未修改模型清单。')
os.umask(0o077)
backup=sqlite3.connect(str(db.with_name('auth.db.before-gpt-models')));connection.backup(backup);backup.close()
connection.execute('BEGIN IMMEDIATE')
existing={row[0]:row[1] for row in connection.execute("SELECT model_id,effort_default FROM provider_models WHERE provider='codex'")}
added=[];updated=[]
for order,model in enumerate(models):
    efforts=model['efforts'];old=existing.get(model['id'],'')
    # 默认推理强度：保留已有的选择，否则用 medium，再否则用 Codex 的默认
    default=old if old in efforts else 'medium' if 'medium' in efforts else model['defaultEffort'] if model['defaultEffort'] in efforts else None
    values=json.dumps(efforts) if efforts else None
    if model['id'] in existing:
        connection.execute("UPDATE provider_models SET model_name=?,sort_order=?,effort_values=?,effort_default=?,updated_at=CURRENT_TIMESTAMP WHERE provider='codex' AND model_id=?",(model['name'],order,values,default,model['id']));updated.append(model['id'])
    else:
        connection.execute("INSERT INTO provider_models(provider,model_id,model_name,sort_order,effort_values,effort_default) VALUES('codex',?,?,?,?,?)",(model['id'],model['name'],order,values,default));added.append(model['id'])
listed={m['id'] for m in models}
# 只删上次由这一步写入、这次 Codex 不再提供的；用户自己加的模型保留，排在后面
removed=[x for x in existing if x not in listed and x in managed]
kept=[x for x in existing if x not in listed and x not in managed]
fallback=models[0]['id']
for model_id in removed:
    connection.execute("UPDATE sessions SET model=?,effort=NULL,updated_at=CURRENT_TIMESTAMP WHERE provider='codex' AND model=?",(fallback,model_id))
    connection.execute("DELETE FROM provider_models WHERE provider='codex' AND model_id=?",(model_id,))
for offset,model_id in enumerate(kept):
    connection.execute("UPDATE provider_models SET sort_order=? WHERE provider='codex' AND model_id=?",(len(models)+offset,model_id))
connection.execute("INSERT INTO app_config(key,value) VALUES('provider_models_custom_only:codex','true') ON CONFLICT(key) DO UPDATE SET value='true'")
connection.commit()
print(json.dumps({'added':added,'updated':updated,'removed':removed,'kept':kept}))
"""

def as_work_user(args,stdin=None,timeout=180):
    a=account();entry=pwd.getpwnam(a['username'])
    if entry.pw_uid==0:raise RuntimeError('工作账户不能是 root。')
    command=['runuser','-u',a['username'],'--','env','-i','HOME='+entry.pw_dir,'PATH='+str(NODE_ROOT/'bin')+':/usr/bin:/bin','LANG=C.UTF-8']+args
    return run(command,False,stdin=stdin,timeout=timeout)

def codex_state():
    try:return json.loads(CODEX_STATE.read_text())
    except Exception:return {}

def setup_codex_models(options):
    """维护模块"检查并更新 GPT 模型"：有新版就升级 Codex（会重启 CloudCLI），再按已登录账号能用的模型更新清单。"""
    env=codex_env()
    current=package_version('@openai/codex');current_sdk=package_version('@openai/codex-sdk')
    log('CloudCLI '+(package_version('@cloudcli-ai/cloudcli') or '?')+' 里的 Codex：'+(current or '未安装')+'（codex-sdk '+(current_sdk or '未安装')+'）。')
    probe,reason=codex_check(env)
    if not probe and not codex_installed():raise RuntimeError('这台服务器还没装好 Codex（'+reason+'），请先在部署模块运行"安装 Codex"。')
    sdk_version,codex_version=latest_codex()
    if version_key(codex_version)>version_key(current) or version_key(sdk_version)>version_key(current_sdk):
        upgrade_codex(sdk_version,codex_version,env);restart_cloud()
    elif not probe:
        log('Codex 不能正常运行（'+reason+'），重新安装 '+codex_version+'…')
        upgrade_codex(sdk_version,codex_version,env)
    else:log('Codex 已是最新，不用升级，CloudCLI 不重启。')
    finish_codex(env)
    log('正在向 OpenAI 查询这台服务器上的 Codex 账号可用的模型…')
    listed=as_work_user(['node','-e',CODEX_MODEL_LIST,str(CLOUD_APP/'node_modules/@openai/codex/bin/codex.js')],timeout=150)
    try:answer=json.loads(listed.stdout.strip().splitlines()[-1])
    except Exception:raise RuntimeError('查询模型清单失败：'+((listed.stderr or listed.stdout).strip()[-300:] or '没有输出'))
    if answer.get('error'):raise RuntimeError('查询模型清单失败：'+answer['error'][:300])
    if not answer.get('login'):
        raise RuntimeError('服务器上的 Codex 还没登录，拿不到模型清单。请先'+CODEX_LOGIN_HINT+'，再运行这一步。')
    models=[m for m in answer.get('models') or [] if isinstance(m.get('id'),str) and m['id'] and not re.search(r'\s',m['id'])]
    if not models:raise RuntimeError('Codex 没有返回可用的模型，未修改模型清单。')
    models.sort(key=lambda m:not m.get('isDefault'))  # Codex 的默认模型放第一个，CloudCLI 把第一个当默认
    state=codex_state()
    written=as_work_user(['python3','-I','-c',CODEX_MODELS_DB],stdin=json.dumps({'models':models,'managed':state.get('models') or []}),timeout=60)
    if written.returncode:
        detail=(written.stderr or written.stdout or '').strip().splitlines()
        message=detail[-1] if detail else '写入失败'
        raise RuntimeError('更新模型清单失败：'+(message[len('ValueError: '):] if message.startswith('ValueError: ') else message)[:300])
    change=json.loads(written.stdout.strip().splitlines()[-1])
    write(CODEX_STATE,json.dumps({'codexVersion':package_version('@openai/codex'),'models':[m['id'] for m in models],'at':int(time.time()*1000)}),0o600)
    log('模型清单（共 '+str(len(models))+' 个，默认 '+models[0]['id']+'）：'+'、'.join(m['id'] for m in models)+'。')
    if change['added']:log('新增：'+'、'.join(change['added'])+'。')
    if change['removed']:log('Codex 不再提供，已移除：'+'、'.join(change['removed'])+'（用着它们的对话改用 '+models[0]['id']+'）。')
    if change['kept']:log('你自己加的模型保留在后面：'+'、'.join(change['kept'])+'。')
    log('完成。客户端里重新打开对话的模型菜单即可看到新清单。')

def cloud_request(path,body=None,timeout=15):
    import urllib.request,urllib.error
    data=None if body is None else json.dumps(body).encode()
    request=urllib.request.Request('http://127.0.0.1:'+str(CLOUD_PORT)+'/api/auth/'+path,data=data,headers={'content-type':'application/json'})
    try:
        with urllib.request.urlopen(request,timeout=timeout) as response:return response.status,json.loads(response.read() or b'{}')
    except urllib.error.HTTPError as error:
        try:return error.code,json.loads(error.read() or b'{}')
        except ValueError:return error.code,{}

def setup_cloud_account():
    """CloudCLI 只有一个网页账户。还没有时自动创建（用户名=工作用户名，密码随机），保存在 root 可读的状态文件里，
    管理端维护模块显示、网关安装时自动使用。已有账户（用户自己建过）就不动。返回新建的用户名。"""
    status=None
    for _ in range(30):
        try:
            code,status=cloud_request('status',timeout=5)
            if code==200:break
        except Exception:pass
        time.sleep(1)
    else:raise RuntimeError('CloudCLI 启动后网页接口没有响应，请稍后在部署模块重试。')
    if not status.get('needsSetup'):return None
    name=account()['username']
    if len(name)<3:name=name+'-cloud'
    password=secrets.token_urlsafe(18)
    REDACTIONS.append(password)
    code,body=cloud_request('register',{'username':name,'password':password})
    if code!=200 or not body.get('token'):
        # 并发创建（如用户正好在网页上注册）时以已有账户为准
        if code==403:return None
        raise RuntimeError('自动创建 CloudCLI 网页账户失败（HTTP '+str(code)+'）。可在维护模块打开 CloudCLI 手动创建。')
    write(CLOUD_ACCOUNT,json.dumps({'username':name,'password':password}),0o600)
    return name


# A small companion to the installed CloudCLI frontend. Reuse its normal refresh
# event instead of reloading the page or fabricating a session. Only /ws is used;
# terminal sockets and streamed model messages are left alone.


# Use the installed Safe Code module under the work account so the same private-file and
# credential checks apply. Print only the outcome and the verified web login over SSH.


SSH_GUARD_JAIL=Path('/etc/fail2ban/jail.d/zz-smartrouter.local')
SSH_GUARD_LOGIN=Path('/etc/ssh/sshd_config.d/10-smartrouter.conf')
SSH_GUARD_TRIES=3
SSH_GUARD_SECONDS=3600

def ssh_client():
    """管理端这条 SSH 连接的（来源 IP，服务器端口）。sudo 会清掉环境变量，所以沿父进程往上找。"""
    pid=os.getpid()
    for _ in range(12):
        try:
            for item in Path('/proc/'+str(pid)+'/environ').read_bytes().split(b'\0'):
                if item.startswith(b'SSH_CONNECTION='):
                    parts=item.split(b'=',1)[1].decode().split()
                    return str(ipaddress.ip_address(parts[0].split('%')[0])),int(parts[3])
            pid=int(re.search(r'(?m)^PPid:\s+(\d+)',Path('/proc/'+str(pid)+'/status').read_text())[1])
        except (OSError,ValueError,IndexError,TypeError):return None,None
        if pid<=1:break
    return None,None

def replace_checked(path,content,check):
    """写入配置并检查；检查不通过就恢复原样再报错。"""
    before=path.read_text() if path.exists() else None
    write(path,content)
    try:check()
    except Exception:
        if before is None:path.unlink(missing_ok=True)
        else:write(path,before)
        raise

def ssh_guard_status():
    """SSH 防爆破是否在工作、封了多少 IP；没装或没在运行时返回 None。"""
    if not SSH_GUARD_JAIL.exists() or not shutil.which('fail2ban-client'):return None
    try:p=run(['fail2ban-client','status','sshd'],False,timeout=10)
    except subprocess.TimeoutExpired:return None
    now=re.search(r'Currently banned:\s*(\d+)',p.stdout);total=re.search(r'Total banned:\s*(\d+)',p.stdout)
    return {'banned':int(now[1]),'total':int(total[1])} if p.returncode==0 and now and total else None

def setup_ssh_guard(options):
    """SSH 防爆破：fail2ban 盯着登录日志，同一 IP 输错 3 次就封 1 小时（只封 SSH 端口，不影响网关）。
    管理端当前的 IP 加入白名单。另外放宽"同时登录中"的连接数，免得扫描的人占满名额、自己反而连不上。"""
    apt(['fail2ban','python3-systemd','nftables'])
    ports={int(x) for x in re.findall(r'(?m)^port (\d+)$',run(['sshd','-T'],False).stdout)}
    if options.get('sshPort'):ports.add(int(options['sshPort']))
    ports=','.join(str(x) for x in sorted(ports or {22}))
    trusted=['127.0.0.1/8','::1']
    if options.get('clientIp'):trusted.append(str(ipaddress.ip_address(options['clientIp'])))
    jail='\n'.join(['# SmartRouter 管理端生成，重新安装"SSH 防爆破"时会覆盖','[sshd]','enabled = true','backend = systemd','mode = normal',
        'port = '+ports,'banaction = nftables-multiport','maxretry = '+str(SSH_GUARD_TRIES),'findtime = '+str(SSH_GUARD_SECONDS),'bantime = '+str(SSH_GUARD_SECONDS),
        'ignoreip = '+' '.join(trusted),''])
    def start():
        run(['fail2ban-client','-t'])
        run(['systemctl','enable','fail2ban'])
        run(['systemctl','restart','fail2ban'])
        wanted=[('maxretry',SSH_GUARD_TRIES),('bantime',SSH_GUARD_SECONDS)]
        for _ in range(20):
            if all(run(['fail2ban-client','get','sshd',k],False).stdout.strip()==str(v) for k,v in wanted):return
            time.sleep(1)
        raise RuntimeError('fail2ban 没有按设定运行，已恢复原来的配置。可在服务器上运行 journalctl -u fail2ban 查看原因。')
    try:replace_checked(SSH_GUARD_JAIL,jail,start)
    except Exception:
        run(['systemctl','restart','fail2ban'],False)
        raise
    log('防爆破已启用：同一 IP 1 小时内输错 '+str(SSH_GUARD_TRIES)+' 次密码，封禁 1 小时（SSH 端口 '+ports+'）。')
    log('管理端当前的 IP '+trusted[2]+' 已加入白名单，不会被封。' if len(trusted)>2 else '没有识别出管理端的 IP，未加白名单。')
    try:relax_ssh_login()
    except Exception as error:log('放宽 SSH 登录名额没有成功，已恢复原样，不影响防爆破：'+str(error)[-300:])

def relax_ssh_login():
    main_config=Path('/etc/ssh/sshd_config').read_text()
    if not re.search(r'(?mi)^\s*Include\s+.*sshd_config\.d/\*\.conf',main_config):
        log('这台服务器的 SSH 配置不读取 sshd_config.d，未调整登录名额。');return
    def check():
        run(['sshd','-t'])
        run(['systemctl','reload','ssh'])
    replace_checked(SSH_GUARD_LOGIN,'# SmartRouter 管理端生成：扫描的人多时，仍给正常登录留出名额\nMaxStartups 60:30:200\nLoginGraceTime 60\n',check)
    if re.search(r'(?m)^maxstartups 60:30:200$',run(['sshd','-T'],False).stdout):log('SSH 同时登录名额已放宽，扫描的人不容易再把正常连接挤掉。')
    else:log('SSH 登录名额另有设置在起作用，保持不变。')

def start_job(request):
    operation=request.get('op')
    if operation not in LONG_OPERATIONS:raise RuntimeError('此操作不能作为后台安装任务。')
    if operation=='ssh_guard':  # 后台任务里看不到 SSH 连接，先在这里记下来
        client,port=ssh_client()
        request={**request,'options':{'clientIp':client,'sshPort':port}}
    job=secrets.token_hex(16);directory=STATE/'jobs'/job;directory.mkdir(mode=0o700,parents=True)
    request={**request,'background':False,'jobId':job}
    write(directory/'request.json',json.dumps(request),0o600)
    write(directory/'metadata.json',json.dumps({'jobId':job,'operation':operation,'created':time.time()}),0o600)
    for name in ['agent.py','network.py']:
        shutil.copy2(Path(__file__).parent/name,directory/name);(directory/name).chmod(0o600)
    write(directory/'output.log','',0o600)
    run(['systemd-run','--quiet','--collect','--unit=safe-code-job-'+job,'--property=Type=exec','--property=StandardOutput=append:'+str(directory/'output.log'),'--property=StandardError=append:'+str(directory/'output.log'),'/usr/bin/python3','-u',str(directory/'agent.py'),str(directory/'request.json')])
    return {'jobId':job,'operation':operation}

def job_directory(job):
    if not re.fullmatch('[a-f0-9]{32}',job):raise RuntimeError('后台任务标识无效。')
    directory=STATE/'jobs'/job
    if not directory.is_dir():raise RuntimeError('后台任务记录不存在。')
    return directory

def active_jobs():
    root=STATE/'jobs'
    if not root.exists():return []
    values=[]
    for directory in sorted(root.iterdir(),key=lambda p:p.stat().st_mtime,reverse=True)[:30]:
        if directory==JOB_DIR or not (directory/'metadata.json').exists() or (directory/'result.json').exists() or (directory/'error.json').exists():continue
        metadata=json.loads((directory/'metadata.json').read_text())
        status=run(['systemctl','is-active','safe-code-job-'+directory.name+'.service'],False).stdout.strip()
        if status in ['active','activating']:values.append({'jobId':directory.name,'operation':metadata['operation']})
    return values

def job_outcome(directory):
    value=directory/'result.json'
    failure=directory/'error.json'
    if value.is_file():return json.loads(value.read_text()),{}
    if failure.is_file():return None,json.loads(failure.read_text())
    return None,{}

def install_in_progress():
    try:
        with (STATE/'install.lock').open('rb') as lock:
            fcntl.flock(lock,fcntl.LOCK_SH|fcntl.LOCK_NB)
    except BlockingIOError:return True
    except FileNotFoundError:pass
    return False

def poll_job(job,offset):
    directory=job_directory(job);offset=max(0,int(offset));lines=[];next_offset=offset
    path=directory/'output.log'
    if path.exists():
        with path.open('rb') as f:
            f.seek(offset);data=f.read(131072)
        complete=data.rfind(b'\n')+1
        if complete:
            data=data[:complete];next_offset=offset+len(data)
            lines=[x for x in data.decode('utf-8',errors='replace').splitlines() if not x.startswith(('SC_RESULT:','SC_ERROR:','SC_ERROR_JSON:','SC_ERROR_CODE:'))]
    value,failure=job_outcome(directory)
    if value is None and not failure:
        try:status=run(['systemctl','is-active','safe-code-job-'+job+'.service'],False,timeout=8)
        except subprocess.TimeoutExpired:status=None
        # A job can write its result and exit between our first read and systemctl.
        value,failure=job_outcome(directory)
        if value is None and not failure and status is not None:
            metadata=json.loads((directory/'metadata.json').read_text())
            last_activity=max(metadata['created'],path.stat().st_mtime if path.is_file() else 0)
            inactive=status.returncode in [3,4] and status.stdout.strip() in ['inactive','failed','unknown']
            if inactive and time.time()-last_activity>15 and not install_in_progress():
                value,failure=job_outcome(directory)
                if value is None and not failure:
                    failure={'error':'服务器上的部署任务已停止，未写入结果。请检查实际安装状态后重试。'}
    error=failure.get('error')
    return {'lines':lines,'nextOffset':next_offset,'done':value is not None or error is not None,'value':value,'error':error,'errorCode':failure.get('code')}

def cloud_login():
    """CloudCLI 网页账户（以工作用户身份读取其数据库）。服务器上存有明文密码（部署时自动创建，或网关配置里）
    且实际登录验证仍然有效时一并返回；网页上改过密码就不再返回旧的。"""
    a=account();entry=pwd.getpwnam(a['username'])
    db=Path(entry.pw_dir)/'.local/state/safe-code-cloud/auth.db'
    if not db.exists():return {'username':None}
    script="import sqlite3,sys,json;c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True);r=c.execute('select username from users order by id limit 1').fetchone();print(json.dumps({'username':r[0] if r else None}))"
    p=run(['runuser','-u',a['username'],'--','python3','-I','-c',script,str(db)],False)
    try:value=json.loads(p.stdout.strip().splitlines()[-1])
    except Exception:return {'username':None}
    if not value.get('username'):return value
    # 密码的明文只在这几处有：部署时自动创建的记录、SmartRouter 网关配置、原 Safe Code 网关配置（后两者网关代为登录 CloudCLI 用）。
    # 用户名对得上的逐个实际登录验证，第一个有效的返回；都无效说明网页上改过密码。
    candidates=[]
    for path,pick in [(CLOUD_ACCOUNT,lambda d:d),
                      (Path(entry.pw_dir)/'.config/claudefans-gateway/config.json',lambda d:d.get('cloudcli')),
                      (Path(entry.pw_dir)/'.config/safe-code/cloudcli-gateway.json',lambda d:d.get('desktopQuestions'))]:
        try:creds=pick(json.loads(path.read_text()))
        except (OSError,ValueError,AttributeError):continue
        if isinstance(creds,dict) and creds.get('username')==value['username'] and isinstance(creds.get('password'),str) and creds['password'] not in candidates:
            candidates.append(creds['password'])
    for password in candidates:
        try:code,body=cloud_request('login',{'username':value['username'],'password':password})
        except Exception:return value
        if code==200 and body.get('token'):
            value['password']=password;return value
    if candidates:value['passwordChanged']=True
    return value

def main():
    global JOB_DIR
    require_ubuntu() # 必须先检查系统，再创建任何目录或写入配置。
    if sys.argv[1]=='--poll':
        if os.geteuid()!=0:raise RuntimeError('需要安装管理员权限。')
        result(poll_job(sys.argv[2],sys.argv[3]));return
    request_path=Path(sys.argv[1])
    request=json.loads(request_path.read_text())
    if request.get('jobId'):JOB_DIR=job_directory(request['jobId'])
    op=request.get('op','inspect')
    if op=='inspect':result(inspect());return
    if os.geteuid()!=0:raise RuntimeError('安装需要 root 或免密 sudo 权限。')
    if op=='account_info':result(account());return
    if op=='cloud_login':result(cloud_login());return
    secure_root_directory(STATE,0o700)
    write('/etc/needrestart/conf.d/99-safe-code.conf', '$nrconf{override_rc}->{qr(^(?:ssh|xrdp(?:-sesman)?)(?:\\.service)?$)} = 0;\n')
    secure_root_directory('/opt/safe-code',0o755)
    if request.get('background'):
        result(start_job(request));return
    with (STATE/'install.lock').open('w') as lock:
        try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:raise OperationError('deployment_busy','另一个部署正在运行，请等待完成。')
        options=request.get('options') or {}
        if options.get('password'):REDACTIONS.append(options['password'])
        if op.startswith('ip_'):
            import network
            if op=='ip_prepare':
                apt(['nftables','curl']);result(network.prepare(options));return
            if op=='ip_apply':result(network.schedule_apply(options['token']));return
            if op=='ip_commit':result(network.commit(options['token']));return
            if op=='ip_rollback':result(network.rollback(options['token']));return
            raise RuntimeError('未知网络操作。')
        mapping={'account':setup_account,'localization':setup_locale,'desktop':setup_desktop,'chrome':setup_chrome,'input':setup_input,'input_remove':remove_input,'claude':setup_claude,'claude_update':setup_claude_update,'cloud':setup_cloud,'codex':setup_codex,'codex_models':setup_codex_models,'agy':setup_agy,'ssh_guard':setup_ssh_guard}
        if op not in mapping:raise RuntimeError('未知部署操作。')
        log('开始部署：'+op)
        if (op=='account' and not read_config()) or op in ['localization','desktop','chrome','input','claude','cloud']:
            prepare_system()
        mapping[op](options)
        result(inspect())

if __name__=='__main__':
    try:main()
    except Exception as error:
        message=str(error)
        for secret in REDACTIONS:
            if secret:message=message.replace(secret,'[已隐藏]')
        if JOB_DIR is not None:write(JOB_DIR/'error.json',json.dumps({'error':message,'code':error_code(error)},ensure_ascii=False),0o600)
        print('SC_ERROR_CODE:'+error_code(error),flush=True)
        print('SC_ERROR_JSON:'+json.dumps(message,ensure_ascii=False),flush=True);sys.exit(1)
