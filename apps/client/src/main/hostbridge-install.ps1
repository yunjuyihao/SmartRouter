# claudefans 本机远程控制安装脚本（以管理员身份运行一次）。
# 改编自 Safe Code 的 HostBridgeInstall.ps1（MIT License, Copyright (c) 2026 Safe Code contributors）。
# 与原版不同：sshd 作为开机自启的 SYSTEM 计划任务常驻，只监听 127.0.0.1；
# 能否从服务器连进来由客户端的回连通道决定，客户端未运行时服务器无法连入。
$ErrorActionPreference = 'Stop'
# 进度记录：客户端据此判断脚本有没有运行、停在哪一步。只用受限语言模式下也能用的命令，出错不影响安装
$log = $env:CF_HOSTBRIDGE_REQUEST + '.log'
function Note($text) { try { Add-Content -LiteralPath $log -Value ((Get-Date -Format 'HH:mm:ss') + ' ' + $text) -Encoding UTF8 } catch {} }
Note ('开始 PowerShell ' + $PSVersionTable.PSVersion + ' 语言模式 ' + $ExecutionContext.SessionState.LanguageMode)
$root = $env:ProgramData + '\claudefans\hostbridge'
$taskName = 'claudefans-HostBridge'
$result = $root + '\result.json'

# 结果文件只用普通命令写，受限语言模式下也能把失败原因带回客户端
function Fail($message) {
  Note ('失败：' + $message)
  try {
    New-Item -ItemType Directory -Force -Path $root | Out-Null
    @{ Nonce = $env:CF_HOSTBRIDGE_NONCE; Ready = $false; Error = [string]$message } | ConvertTo-Json | Set-Content -LiteralPath $result -Encoding UTF8
  } catch { Note ('写结果失败：' + $_) }
  exit 1
}

if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
  Fail ('这台电脑限制了 PowerShell（' + $ExecutionContext.SessionState.LanguageMode + '，通常是公司或学校的安全策略），无法安装本机远程控制。请联系电脑管理员')
}
function Protect($path, [bool]$userCanModify) {
  $acl = New-Object Security.AccessControl.FileSecurity
  $acl.SetAccessRuleProtection($true, $false)
  $acl.SetOwner((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')))
  foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) { $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($sid)), 'FullControl', 'Allow'))) }
  if ($userCanModify) { $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($request.Sid)), 'Modify', 'Allow'))) }
  Set-Acl -LiteralPath $path -AclObject $acl
}

try {
  $request = Get-Content -LiteralPath $env:CF_HOSTBRIDGE_REQUEST -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($request.Nonce -ne $env:CF_HOSTBRIDGE_NONCE) { Fail '安装请求不匹配，请重试' }
  Note ('已读取请求，端口 ' + $request.Port)
  New-Item -ItemType Directory -Force -Path $root | Out-Null
  if ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint) { Fail '管理目录不能是链接' }
  $dirAcl = New-Object Security.AccessControl.DirectorySecurity
  $dirAcl.SetAccessRuleProtection($true, $false)
  $dirAcl.SetOwner((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')))
  foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) { $dirAcl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($sid)), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))) }
  $dirAcl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-545')), 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
  Set-Acl -LiteralPath $root -AclObject $dirAcl

  # 停掉旧任务（重装或修复时）
  $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if ($existing) { Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 800 }

  # 官方 OpenSSH：校验包的 SHA-256 与程序的微软签名
  Note '校验并解压 OpenSSH'
  $zip = $request.Zip
  if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $request.ZipSha256.ToUpper()) { Fail 'OpenSSH 安装包校验失败' }
  $bin = $root + '\bin'
  if (Test-Path -LiteralPath $bin) { Remove-Item -LiteralPath $bin -Recurse -Force }
  Expand-Archive -LiteralPath $zip -DestinationPath $bin -Force
  $ssh = $bin + '\OpenSSH-Win64'
  foreach ($name in @('sshd.exe', 'sshd-auth.exe', 'sshd-session.exe', 'ssh-keygen.exe')) {
    $sig = Get-AuthenticodeSignature -LiteralPath ($ssh + '\' + $name)
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '(^|,\s*)CN=Microsoft Corporation(,|$)') { Fail ('OpenSSH 程序签名无效：' + $name) }
  }

  Note '程序签名有效'
  $hostKey = $root + '\host_ed25519'
  if (-not (Test-Path -LiteralPath $hostKey)) {
    & "$ssh\ssh-keygen.exe" -q -t ed25519 -N '""' -C claudefans-host -f $hostKey
    if ($LASTEXITCODE -ne 0) { Fail '生成主机密钥失败' }
  }
  Protect $hostKey $false
  $auth = $root + '\authorized_keys'
  if (-not (Test-Path -LiteralPath $auth)) { [IO.File]::WriteAllText($auth, '', [Text.Encoding]::ASCII) }
  Protect $auth $true   # 客户端以普通权限更新网关公钥，无需再次请求管理员
  foreach ($name in @('sshd.log')) { $p = $root + '\' + $name; if (-not (Test-Path -LiteralPath $p)) { [IO.File]::WriteAllText($p, '') }; Protect $p $false }

  $r = $root.Replace('\', '/')
  # 用户名可能含中文、空格、#、@ 等：写成带引号的匹配模式。
  # AllowUsers 里 @ 表示"用户@来源主机"、开头的 ! 表示排除，这两处换成匹配任意单个字符的 ?
  $name = $request.Username.ToLowerInvariant()
  if ($name -match '["\\]' -or $name.Trim() -ne $name -or $name.Length -eq 0) { Fail ('Windows 用户名无法写入 sshd 配置：' + $request.Username) }
  $pattern = $name.Replace('@', '?')
  if ($pattern.StartsWith('!')) { $pattern = '?' + $pattern.Substring(1) }
  $config = @"
Port $($request.Port)
AddressFamily inet
ListenAddress 127.0.0.1
HostKey "$r/host_ed25519"
PidFile "$r/sshd.pid"
AuthorizedKeysFile "$r/authorized_keys"
PubkeyAuthentication yes
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitEmptyPasswords no
AllowUsers "$pattern"
AllowAgentForwarding no
AllowTcpForwarding no
GatewayPorts no
PermitTunnel no
X11Forwarding no
PermitUserEnvironment no
StrictModes yes
LogLevel VERBOSE
Subsystem sftp "$r/bin/OpenSSH-Win64/sftp-server.exe"
"@
  [IO.File]::WriteAllText($root + '\sshd_config', $config, (New-Object Text.UTF8Encoding($false)))   # 不带 BOM 的 UTF-8：中文用户名不会变成问号
  & "$ssh\sshd.exe" -t -f ($root + '\sshd_config')
  if ($LASTEXITCODE -ne 0) { Fail 'sshd 配置校验失败' }

  Note '配置校验通过，注册开机任务'
  # 开机自启的 SYSTEM 任务；进程意外退出时每分钟重试
  $action = New-ScheduledTaskAction -Execute "$ssh\sshd.exe" -Argument ('-D -E "' + $root + '\sshd.log" -f "' + $root + '\sshd_config"')
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName $taskName

  Note '已启动，等待监听端口'
  $ready = $false
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    $listener = Get-NetTCPConnection -State Listen -LocalPort $request.Port -ErrorAction SilentlyContinue
    if ($listener -and @($listener | Where-Object LocalAddress -ne '127.0.0.1').Count -gt 0) { Fail 'sshd 没有限制在本机回环地址' }
    if ($listener) { $ready = $true; break }
  }
  if (-not $ready) { Fail ('sshd 没有启动，日志：' + $root + '\sshd.log') }

  $state = @{ Port = [int]$request.Port; Username = $request.Username; Sid = $request.Sid; HostKey = ([IO.File]::ReadAllText($hostKey + '.pub').Trim()); Version = 1 }
  [IO.File]::WriteAllText($root + '\state.json', ($state | ConvertTo-Json), [Text.Encoding]::UTF8)
  [IO.File]::WriteAllText($result, (@{ Nonce = $request.Nonce; Ready = $true } | ConvertTo-Json), [Text.Encoding]::UTF8)
  Note '完成'
} catch {
  Note ('出错位置：第 ' + $_.InvocationInfo.ScriptLineNumber + ' 行')
  Fail $_.Exception.Message
}
