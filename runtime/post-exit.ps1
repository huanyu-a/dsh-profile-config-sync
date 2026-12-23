<#
退出后执行同步：等 DSH 完全退出，再跑 pull 或 push（插件在 DSH 进程里，自己等不了自己退出）

由插件在 DSH 运行期用 detached 方式拉起：
  powershell -NoProfile -ExecutionPolicy Bypass -File post-exit.ps1 -Mode pull|push -WatchPid <dsh pid> `
      -RepoRoot G:\dsh-config -DshHome C:\Users\xx\.dsh -AppRoot G:\DeepSeekHarness [-Restart]

要点
  - 只认 WatchPid：那个进程消失（DSH 真退出，含托盘）后才动手，避免在运行中的客户端上 apply。
  - pull 用 apply 落地配置，必须 DSH 不在；push 要抓配置同样必须退出。
  - pull 失败要**自动回滚**：仓库 reset 回拉取前的 HEAD，配置用这次 apply 之前刚建的快照
    （backups\config-<时间戳>）还原，然后照常重启，让客户端回到动手前的样子。
  - -Restart：pull / push 都支持 —— 动作做完（无论成败）把客户端重新拉起来。
    pull：成功=用新配置，失败=用回滚后的原配置；push：成功=回到刚推完的状态，失败=回到原状。
  - 不论成败都写 <DshHome>\auto-sync-result.json，客户端下次启动读它弹 5 秒提示。
  - 本脚本由插件以**可见窗口**启动：进度用 Write-Host 实时打到窗口，同时照旧写日志文件
    <DshHome>\logs\auto-sync-<时间戳>.log（窗口被关/没显示时也能查）。
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('pull', 'push', 'restore', 'update', 'relaunch')][string]$Mode,
  [int]$WatchPid = 0,
  # wait：隐藏进程，只等 DSH 退出，退出后换一个**可见窗口**跑 run
  # run ：真正执行同步（默认，直接调用时不用传）
  [ValidateSet('wait', 'run')][string]$Phase = 'run',
  [string]$RepoRoot,
  [string]$DshHome = $(Join-Path $env:USERPROFILE '.dsh'),
  [string]$AppRoot = '',
  [switch]$Restart,
  [int]$MaxWaitMinutes = 30,
  [string]$LogFile,
  # 仅 Phase=wait 用：由外部启动器（如 ShellExecute 脱离 Job Object）回读本进程真实 PID
  [string]$PidFile = '',
  # 强杀残留客户端只在「插件自己请求过关闭」时允许（见 index.js closeRequested）；
  # 被动等待不该偷偷杀掉用户收进托盘的客户端。
  [switch]$CloseWhenIdle,
  # 用户在面板明确点了「立即推送 / 拉取（退出后执行）」：不受自动推送/拉取开关约束
  [switch]$Manual,
  # ---- 仅 -Mode restore 用：还原到哪份快照 ----
  [string]$BackupDir = '',
  # 备份类型：profile（配置快照，默认）/ plugin（插件本体备份）/ session（会话目录备份）
  [ValidateSet('profile', 'plugin', 'session')]
  [string]$SnapshotKind = 'profile',
  # ---- 仅 -Mode update 用：插件自身更新 ----
  [string]$PluginDir = '',
  [string]$UpdateVersion = '',
  [string]$UpdateTgz = '',
  [string]$UpdateSha256 = '',
  # 0.6.47：npm registry 给的权威校验值。integrity 是 SRI（sha512-base64），shasum 是 sha1 十六进制。
  # 更新源改成 npm 之后，校验值必须与被校验物同源 —— npm 的 tarball 与 GitHub release 资产
  # 不是同一份字节流（实测 npm pack 与 registry 上的 tarball 逐字节一致，但与 pnpm pack 的不同），
  # 所以旧的「用打包时的 sha256 校验 npm 下载」必然失败。
  [string]$UpdateIntegrity = '',
  [string]$UpdateSha1 = '',
  # 仓库是私有库时必须带的只读令牌（Gitee 私人令牌）；留空就按匿名方式下载
  [string]$UpdateToken = '',
  # 结果展示窗口的停留秒数（默认 360 = 6 分钟）。自动化验收传小值，避免每套夹具干等 6 分钟。
  [int]$HoldSeconds = 360
)

# ---------- Phase=wait：只等退出，然后换成可见窗口执行 ----------
# 为什么要分两段：窗口必须**在 DSH 退出之后**才出现。排队阶段就弹窗的话，
# 用户从开机到关窗口这段时间会一直挂着一个"等 DSH 退出"的黑窗，什么也干不了还挡着视线。
if ($Phase -eq 'wait') {
  if ($PidFile) {
    try {
      $pdir = Split-Path -Parent $PidFile
      if ($pdir -and -not (Test-Path -LiteralPath $pdir)) { New-Item -ItemType Directory -Path $pdir -Force | Out-Null }
      [IO.File]::WriteAllText($PidFile, [string]$PID, (New-Object Text.UTF8Encoding $false))
    } catch { }
  }
  $deadline = (Get-Date).AddMinutes($MaxWaitMinutes)
  $noWindowTicks = 0
  $toldNoWindow = $false
  $waitLog = Join-Path $DshHome 'logs\auto-sync-wait.log'
  function WaitLog([string]$text) {
    try {
      $dir = Split-Path -Parent $waitLog
      if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
      Add-Content -LiteralPath $waitLog -Value ("[{0}] [{1}] {2}" -f (Get-Date -Format 'HH:mm:ss'), $Mode, $text) -Encoding utf8
    } catch { }
  }
  WaitLog ("等待开始（pid {0}）" -f $WatchPid)
  while ($true) {
    # 按**进程名**判断，而不是只看传进来的 pid：插件传的 pid 未必是「那个活着的客户端」——
    # 实测出现过 watchPid 对应的进程早就不在了、而客户端明明还在跑，等待态于是当场开工，
    # 在 DSH 运行期间拉取/推送（正是绝对不能发生的事）。
    $byName = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
    $byPid = if ($WatchPid -gt 0) { Get-Process -Id $WatchPid -ErrorAction SilentlyContinue } else { $null }
    if ($byName.Count -eq 0 -and -not $byPid) { WaitLog 'DSH 已完全退出'; break }

    # 用户点了窗口右上角的关闭、前台窗口全没了，但进程赖着不走（实测 7 个进程全部 hwnd=0 还活着）。
    # 不能只看「曾经出现过窗口」——等待进程可能是在窗口关掉之后才起来的（实测就这么漏判了），
    # 改用批次年龄：这批客户端进程已经活了 60 秒以上、却一个可见窗口都没有 → 认定用户已关闭。
    $visible = @($byName | Where-Object { $_.MainWindowHandle -ne 0 })
    $newest = $byName | Sort-Object StartTime -Descending | Select-Object -First 1
    $ageSec = if ($newest -and $newest.StartTime) { ((Get-Date) - $newest.StartTime).TotalSeconds } else { 0 }
    if ($visible.Count -eq 0 -and $ageSec -gt 60) { $noWindowTicks++ } else { $noWindowTicks = 0 }
    if ($noWindowTicks -ge 8 -and $CloseWhenIdle) {
      WaitLog '前台窗口已关闭且进程不退，强制结束残留进程'
      try { Stop-Process -Name 'DeepSeek Harness' -Force -ErrorAction SilentlyContinue } catch { }
      Start-Sleep -Seconds 3
      if (@(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue).Count -eq 0) { WaitLog '已全部结束'; break }
      $noWindowTicks = 0
    }
    # 没拿到强杀授权时，把「窗口没了但进程还在」说清楚，让用户知道为什么没同步、
    # 而不是看到一条「等待超时」却不知道是谁在等。
    if ($noWindowTicks -ge 8 -and -not $CloseWhenIdle -and -not $toldNoWindow) {
      $toldNoWindow = $true
      WaitLog '客户端没有任何可见窗口但进程仍在运行；未收到强杀授权，继续等待（收进托盘不会自动同步）'
    }
    if ((Get-Date) -gt $deadline) { WaitLog '等待超时，放弃本次同步'; exit 2 }
    Start-Sleep -Seconds 2
  }
  # 进程刚退时文件句柄还没释放，留一点余量再交给可见实例
  Start-Sleep -Seconds 2
  $pwshExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  if (-not (Test-Path -LiteralPath $pwshExe)) { $pwshExe = 'powershell.exe' }
  $relay = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath,
    '-Mode', $Mode, '-WatchPid', '0', '-Phase', 'run', '-DshHome', $DshHome)
  if ($RepoRoot) { $relay += @('-RepoRoot', $RepoRoot) }
  if ($AppRoot) { $relay += @('-AppRoot', $AppRoot) }
  if ($Restart) { $relay += '-Restart' }
  if ($Manual) { $relay += '-Manual' }
  if ($BackupDir) { $relay += @('-BackupDir', $BackupDir) }
  if ($PluginDir) { $relay += @('-PluginDir', $PluginDir) }
  if ($UpdateVersion) { $relay += @('-UpdateVersion', $UpdateVersion) }
  if ($UpdateTgz) { $relay += @('-UpdateTgz', $UpdateTgz) }
  if ($UpdateSha256) { $relay += @('-UpdateSha256', $UpdateSha256) }
  if ($UpdateIntegrity) { $relay += @('-UpdateIntegrity', $UpdateIntegrity) }
  if ($UpdateSha1) { $relay += @('-UpdateSha1', $UpdateSha1) }
  if ($UpdateToken) { $relay += @('-UpdateToken', $UpdateToken) }
  # PowerShell 5.1 的 Start-Process -ArgumentList 会直接用空格拼接数组元素，不会自动给含空格的路径加引号；
  # AppRoot（例如 ...\DeepSeek Harness）带空格时直接参数绑定失败退出。这里显式按 Windows argv 规则加引号。
  function Quote-WinArg([string]$s) {
    if ($null -eq $s -or $s -eq '') { return '""' }
    if ($s -notmatch '[\s"]') { return $s }
    return '"' + ($s -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
  }
  $quotedRelay = @($relay | ForEach-Object { Quote-WinArg ([string]$_) })
  try { Start-Process -FilePath $pwshExe -ArgumentList $quotedRelay -WindowStyle Normal | Out-Null } catch { }
  exit 0
}

$ErrorActionPreference = 'Continue'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

# 窗口是可见的：给它一个能看懂的标题，并把控制台编码设成 UTF-8（否则中文进度全是乱码）
try { $Host.UI.RawUI.WindowTitle = ('DSH 配置备份与同步 · ' + $(if ($Mode -eq 'update') { '插件更新' } elseif ($Mode -eq 'relaunch') { '重启' } elseif ($Mode -eq 'restore') { '还原' } elseif ($Mode -eq 'pull') { '拉取' } else { '推送' })) } catch { }
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false; $OutputEncoding = [Console]::OutputEncoding } catch { }

if (-not $LogFile) {
  $logDir = Join-Path $DshHome 'logs'
  if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
  $LogFile = Join-Path $logDir ("auto-sync-{0}-{1}.log" -f $Mode, $stamp)
}
function Log([string]$text) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $text
  Add-Content -LiteralPath $LogFile -Value $line -Encoding utf8
  # 同步打到可见窗口；窗口不显示或已被关掉就静默跳过，绝不因为写屏失败中断同步
  try { Write-Host $line } catch { }
}

# ---------- 环境自愈：模块被别的 PowerShell 版本抢走时，这一步决定后面还能不能跑 ----------
# 实测：DSH 从 pwsh（PowerShell 7）里启动时，子进程 powershell.exe 5.1 继承了 PS7 的 PSModulePath，
# 自动加载先撞上 PS7 的 Microsoft.PowerShell.Utility（7.0.0.0，5.1 装不进去），于是
# Get-FileHash / Invoke-WebRequest 直接「无法识别」——更新流程把空 hash 当校验失败，永远装不上。
try {
  if ($PSVersionTable -and $PSVersionTable.PSEdition -ne 'Core') {
    $selfModules = Join-Path $PSHOME 'Modules'
    if ($selfModules -and (Test-Path -LiteralPath $selfModules)) {
      $cur = [string]$env:PSModulePath
      $rest = @($cur -split ';' | Where-Object { $_ -and ($_.TrimEnd('\') -ne $selfModules.TrimEnd('\')) })
      $env:PSModulePath = (@($selfModules) + $rest) -join ';'
    }
  }
} catch { }

# Get-FileHash 的 .NET 等价实现：模块加载失败时也别让一个 cmdlet 决定整条链路生死
if (-not (Get-Command Get-FileHash -ErrorAction SilentlyContinue)) {
  function Get-FileHash {
    param(
      [Parameter(Mandatory = $true)][string]$LiteralPath,
      [ValidateSet('SHA256', 'SHA1', 'MD5')][string]$Algorithm = 'SHA256'
    )
    $algo = [System.Security.Cryptography.HashAlgorithm]::Create($Algorithm)
    $fs = [System.IO.File]::Open($LiteralPath, 'Open', 'Read', 'ReadWrite')
    try { $bytes = $algo.ComputeHash($fs) } finally { $fs.Dispose(); $algo.Dispose() }
    [pscustomobject]@{
      Algorithm = $Algorithm
      Hash      = (($bytes | ForEach-Object { $_.ToString('X2') }) -join '')
      Path      = $LiteralPath
    }
  }
}

# 下载兜底：Invoke-WebRequest 不可用（或被策略挡掉）时直接用 .NET，带上同样的头与超时
function Save-UrlToFile {
  param(
    [Parameter(Mandatory = $true)][string]$Uri,
    [Parameter(Mandatory = $true)][string]$OutFile,
    [hashtable]$Headers = @{},
    [int]$TimeoutSec = 180
  )
  # 这个兜底实现（HttpWebRequest）在 5.1 里会把 Authorization 头吃掉（实测：头存进对象但发不出去），
  # 所以带令牌的下载宁可直接报错并给出办法，也不让用户对着一个没头没脑的 401 猜。
  foreach ($hk in @($Headers.Keys)) {
    if ([string]$hk -ieq 'Authorization') {
      throw '当前 PowerShell 环境不支持带令牌下载（模块被别的 PowerShell 版本占用了）：请在面板里用「更新」，或从开始菜单/桌面重新启动 DSH 后重试'
    }
  }
  $req = [System.Net.HttpWebRequest]::Create($Uri)
  $req.Timeout = $TimeoutSec * 1000
  $req.ReadWriteTimeout = $TimeoutSec * 1000
  $req.UserAgent = 'dsh-profile-config-sync'
  foreach ($k in @($Headers.Keys)) {
    $v = [string]$Headers[$k]
    if ($k -eq 'User-Agent') { $req.UserAgent = $v } else { $req.Headers[$k] = $v }
  }
  $resp = $req.GetResponse()
  try {
    $in = $resp.GetResponseStream()
    $out = [System.IO.File]::Create($OutFile)
    try { $in.CopyTo($out) } finally { $out.Dispose() }
  } finally { $resp.Close() }
}

# 统一下载入口：优先 cmdlet，缺失时自动走 Save-UrlToFile
function Invoke-DownloadFile {
  param(
    [Parameter(Mandatory = $true)][string]$Uri,
    [Parameter(Mandatory = $true)][string]$OutFile,
    [hashtable]$Headers = @{},
    [int]$TimeoutSec = 180
  )
  Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
  # 注意：Get-Command 只表示「命令能被发现」，不代表能执行 —— PS7 的模块目录排在 PSModulePath 前面时，
  # Invoke-WebRequest 会被解析到装不进 5.1 的版本，调用当场抛装配错误（实测）。所以必须 try/catch 兜底，
  # 而不是只看命令在不在。
  if (Get-Command Invoke-WebRequest -ErrorAction SilentlyContinue) {
    try {
      Invoke-WebRequest -Uri $Uri -Headers $Headers -OutFile $OutFile -UseBasicParsing -TimeoutSec $TimeoutSec
      return
    } catch {
      Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
    }
  }
  Save-UrlToFile -Uri $Uri -OutFile $OutFile -Headers $Headers -TimeoutSec $TimeoutSec
}
# 本脚本刻意不 dot-source common（它要在客户端退出后独立运行）。
# 但 workspace.json / state / lock 这些文件别的进程会同时读，裸写会留半截内容，
# 所以这里带一份最小的原子写：临时文件 + Move-Item -Force（同卷 rename 原子），失败短重试。
function Write-TextAtomic([string]$path, [string]$text) {
  $dir = Split-Path -Parent $path
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $tmp = $path + ".tmp-" + $PID
  [IO.File]::WriteAllText($tmp, $text, (New-Object Text.UTF8Encoding($false)))
  for ($i = 0; $i -lt 20; $i++) {
    try { Move-Item -LiteralPath $tmp -Destination $path -Force -ErrorAction Stop; return $true }
    catch { Start-Sleep -Milliseconds (10 * ($i + 1)) }
  }
  try { [IO.File]::WriteAllText($path, $text, (New-Object Text.UTF8Encoding($false))); return $false }
  finally { if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue } }
}
$ResultFile = Join-Path $DshHome 'auto-sync-result.json'
# 接管互斥锁：等待阶段记的是那个等候进程的 pid，这里换成真正干活的进程；
# 别的同步动作看到这把锁（且 pid 活着）就会排队等待/放弃，不会两个一起改配置。
try {
  $null = Write-TextAtomic (Join-Path $DshHome 'auto-sync.lock') ([ordered]@{ pid = $PID; mode = $Mode; manual = [bool]$Manual; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json)
} catch { }
# 结果文件给客户端下次启动读：ok/mode/at/code/message/restored/log (+ notices)
function Write-Result([bool]$ok, [int]$code, [string]$message, [bool]$restored) {
  # 未同步文件清单（sync.ps1 / capture.ps1 / apply.ps1 攒下的）：面板要常驻显示，
  # 所以它必须跟着结果一起落盘，而不是只留在本次的日志里。
  $notices = $null
  try {
    $np = Join-Path $DshHome 'sync-notices.json'
    if (Test-Path -LiteralPath $np) {
      $notices = Get-Content -LiteralPath $np -Raw -Encoding utf8 | ConvertFrom-Json
      if ($notices -and [int]$notices.total -le 0) { $notices = $null }
    }
  } catch { $notices = $null }
  $obj = [ordered]@{
    mode      = $Mode
    ok        = $ok
    at        = [long]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
    code      = $code
    message   = $message
    restored  = $restored
    log       = $LogFile
    appRoot   = $AppRoot
    restart   = [bool]$Restart
    notices   = $notices
  }
  try {
    $dir = Split-Path -Parent $ResultFile
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $json = $obj | ConvertTo-Json -Depth 6
    $null = Write-TextAtomic $ResultFile $json
    Log ("结果已写入：{0}" -f $ResultFile)
  } catch { Log ("写结果文件失败：{0}" -f $_.Exception.Message) }
}

# 进度窗口末尾的小结：哪些文件这次没同步、为什么。顺序按「必须该修」在前。
function Show-NoticesSummary {
  $np = Join-Path $DshHome 'sync-notices.json'
  if (-not (Test-Path -LiteralPath $np)) { return }
  $n = $null
  try { $n = Get-Content -LiteralPath $np -Raw -Encoding utf8 | ConvertFrom-Json } catch { return }
  if (-not $n -or [int]$n.total -le 0) { return }
  $groups = @(
    @{ Kind = 'plugin-missing'; Title = '插件没装在本机（先装插件，再重新拉取一次）' }
    @{ Kind = 'context-state';  Title = '会话缺 billion-context 压缩状态（可能报上下文超长）' }
    @{ Kind = 'history';   Title = '历史提交里的超限文件（远端会拒收，需换仓库或清史）' }
    @{ Kind = 'too-large'; Title = '超过单文件上限，未进仓库' }
    @{ Kind = 'failed';    Title = '写入/推送失败' }
    @{ Kind = 'skipped';   Title = '按规则跳过' }
  )
  Write-Host ''
  Write-Host ("---------------- 未同步的文件 {0} 个 ----------------" -f $n.total) -ForegroundColor Yellow
  foreach ($g in $groups) {
    $items = @($n.items | Where-Object { $_.kind -eq $g.Kind })
    if ($items.Count -eq 0) { continue }
    Write-Host ("  [{0}] {1}" -f $items.Count, $g.Title) -ForegroundColor Yellow
    $i = 0
    foreach ($it in $items) {
      if ($i -ge 5) { break }
      $size = if ($it.bytes) { '（{0:N1} MB）' -f ([double]$it.bytes / 1MB) } else { '' }
      Write-Host ("    - {0}{1}：{2}" -f $it.path, $size, $it.reason)
      $i++
    }
    if ($items.Count -gt 5) { Write-Host ("    …还有 {0} 个，完整清单：{1}" -f ($items.Count - 5), $np) }
  }
  Write-Host ("  清单文件：{0}" -f $np)
  Write-Host '--------------------------------------------------------' -ForegroundColor Yellow
}

# 失败原因集中展示：从本次日志里挑出 Die 的红字 [X] 行（含紧随的多行详情）+ 相关警告，
# 统一打在窗口末尾，用户不必再从几十行进度里翻失败点。只在失败时调用。
function Show-FailureSummary {
  if (-not (Test-Path -LiteralPath $LogFile)) { return }
  $lines = @()
  try { $lines = @(Get-Content -LiteralPath $LogFile -Encoding utf8) } catch { return }
  if ($lines.Count -eq 0) { return }
  $errIdx = @()
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '\[X\]' -or $lines[$i] -match '执行体调用异常|ParserError|终止错误|fatal:|NativeCommandError|未正常结束|没正常跑完|badTimezone') { $errIdx += $i }
  }
  $warns = @($lines | Where-Object { $_ -match '\[!\]' })
  if ($errIdx.Count -eq 0 -and $warns.Count -eq 0) { return }
  Write-Host ''
  Write-Host '================ 失败原因集中展示 ================' -ForegroundColor Red
  $printed = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($i in ($errIdx | Select-Object -First 6)) {
    for ($j = $i; $j -lt [Math]::Min($i + 6, $lines.Count); $j++) {
      if ($printed.Add($j)) { Write-Host ('  ' + $lines[$j].TrimEnd()) -ForegroundColor Red }
    }
  }
  if ($warns.Count -gt 0) {
    Write-Host ('  --- 相关警告（前 8 条）---') -ForegroundColor Yellow
    foreach ($w in ($warns | Select-Object -First 8)) { Write-Host ('  ' + $w.TrimEnd()) -ForegroundColor Yellow }
  }
  Write-Host ('  完整日志：{0}' -f $LogFile)
  Write-Host '==================================================' -ForegroundColor Red
}

function Finish([int]$code, [string]$note) {
  Log ("结束：{0}（退出码 {1}）" -f $note, $code)
  Log ("日志：{0}" -f $LogFile)
  # 放开互斥锁：只删自己写的那把（锁里 pid 不是本进程就别动，可能是后来者）
  try {
    $lockPath = Join-Path $DshHome 'auto-sync.lock'
    if (Test-Path -LiteralPath $lockPath) {
      $lock = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json
      if ([int]$lock.pid -eq $PID) { Remove-Item -LiteralPath $lockPath -Force }
    }
  } catch { }

  # 结果展示后窗口随进程自动关闭：不再要求「按任意键」（远程桌面/无焦点时 ReadKey 会一直卡住）。
  # 用户可直接点右上角 × 提前关闭；客户端由 explorer 代启，与本窗口无父子关系，关窗不会带走它。
  if ($Mode -eq 'pull' -or $Mode -eq 'push' -or $Mode -eq 'update' -or $Mode -eq 'restore') {
    $title = if ($Mode -eq 'update') { '插件更新已完成' } elseif ($Mode -eq 'restore') { '还原已完成' } else { '同步已完成' }
    try {
      Show-NoticesSummary
      if ($code -ne 0) { Show-FailureSummary }
      Write-Host ''
      Write-Host ("================ {0} ================" -f $title)
      Write-Host ("  窗口将在 {0}后自动关闭；也可直接点右上角 × 关闭（客户端在后台运行，不受影响）。" -f $(if ($HoldSeconds -ge 60) { ('{0} 分钟' -f [Math]::Round($HoldSeconds / 60, 1)) } else { ('{0} 秒' -f $HoldSeconds) }))
      if ($code -ne 0) { Write-Host '  失败原因已集中在上面「失败原因集中展示」一段，不必再翻日志。' -ForegroundColor Red }
      Write-Host '==========================================='
    } catch { }
    try { if ($HoldSeconds -gt 0) { Start-Sleep -Seconds $HoldSeconds } } catch { }
  } else {
    try { Start-Sleep -Seconds 3 } catch { }
  }
  exit $code
}

# git 位置探测的正主在 dsh-sync-common.ps1（Get-GitExe）。本脚本故意保留一份最小实现：
# 它的职责是「仓库/插件目录残了也要能等退出并重启」，不能反过来依赖仓库里的公共文件。
# 改位置表时两边一起改（这里只有兜底逻辑，不参与路径归一）。
if (-not (Get-Command Get-GitExe -ErrorAction SilentlyContinue)) {
  function Get-GitExe {
    foreach ($p in @("$env:ProgramFiles\Git\cmd\git.exe", "$env:LOCALAPPDATA\Programs\Git\cmd\git.exe", "${env:ProgramFiles(x86)}\Git\cmd\git.exe")) {
      if ($p -and (Test-Path -LiteralPath $p)) { return $p }
    }
    $c = Get-Command git.exe -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    return $null
  }
}

Log ("开始：mode={0} watchPid={1}" -f $Mode, $WatchPid)
Log ("仓库：{0}" -f $RepoRoot)

# ---------- 动手前重读开关（第二道闸）----------
# 为什么必须在这里再判一次：本脚本是 detached 进程，排队时开关是开的，但用户可能在
# DSH 退出之前把它关掉。宿主那边 cancelWatcher 会尽力杀进程，可跨平台 kill 不保证成功
# （explorer 中转、权限、进程已改组）——所以脚本自己也要看一眼设置，关了就放弃。
# 实测缺陷：Windows 上关掉「退出时自动推送」后重启，仍然自动推了一次。
if (($Mode -eq 'push' -or $Mode -eq 'pull') -and -not $Manual) {
  $switchOn = $true
  try {
    $sf = Join-Path $DshHome 'dsh-config-sync.json'
    if (Test-Path -LiteralPath $sf) {
      $st = Get-Content -LiteralPath $sf -Raw -Encoding UTF8 | ConvertFrom-Json
      $key = if ($Mode -eq 'push') { 'autoPush' } else { 'autoPull' }
      # 只有显式 false 才算关；字段缺失按默认关处理（与 readSettings 的 raw.autoPush === true 一致）
      $val = $null
      if ($st -and $st.PSObject.Properties[$key]) { $val = $st.$key }
      $switchOn = ($val -eq $true)
    } else { $switchOn = $false }
  } catch { $switchOn = $false }
  if (-not $switchOn) {
    Log ("开关已关闭（{0}），放弃本次{1}：排队之后用户改过设置" -f $(if ($Mode -eq 'push') { 'autoPush' } else { 'autoPull' }), $(if ($Mode -eq 'push') { '推送' } else { '拉取' }))
    Finish 0 '开关已关，未执行'
  }
}

# ---------- 等 DSH 退出（只在被直接调用、还带着 pid 时；正常链路由 Phase=wait 干这件事） ----------
if ($WatchPid -gt 0) {
  Log ("等 DSH 完全退出（pid {0}，最多 {1} 分钟）…关掉客户端窗口就行，同步会自动开始" -f $WatchPid, $MaxWaitMinutes)
  $deadline = (Get-Date).AddMinutes($MaxWaitMinutes)
  while ($true) {
    $p = Get-Process -Id $WatchPid -ErrorAction SilentlyContinue
    if (-not $p) { break }
    if ((Get-Date) -gt $deadline) {
      Log ("等待超时（{0} 分钟），DSH 仍在运行，放弃本次同步" -f $MaxWaitMinutes)
      Finish 2 '等待超时'
    }
    Start-Sleep -Seconds 2
  }
  Log 'DSH 已退出'
  # 进程刚退时文件句柄可能还没释放，留一点余量
  Start-Sleep -Seconds 3
}


# ---------- 自动重启：动作做完就把客户端拉起来（pull / push / update 共用） ----------

# 为什么不能直接用 Start-Process 拉客户端：
#   进度窗口是个控制台程序，从它里面 Start-Process 出来的客户端会跟着进那个控制台的作业；
#   用户点窗口的 × 关掉进度显示时，conhost 清理作业会把刚重启的客户端一起结束（实测复现：
#   结束探测窗口进程后，它用 Start-Process 起的子进程同时消失）。
#   而窗口自己跑完、进程正常退出时不做这次清理，所以"等它自己关"看起来是好的。
# 实测三种启动方式（visible 控制台 + notepad 做探针）：
#   Start-Process  → 关窗口后子进程被连坐
#   explorer 代启  → 子进程存活（Explorer 长期驻留，不在本窗口的作业里）
#   自建 DETACHED/BREAKAWAY 进程 → 进程起不活，不可用（所以没保留这条分支）
function Start-Detached([string]$exe) {
  $workDir = Split-Path -Parent $exe
  $explorer = Join-Path $env:SystemRoot 'explorer.exe'
  if (Test-Path -LiteralPath $explorer) {
    try {
      Start-Process -FilePath $explorer -ArgumentList ('"' + $exe + '"') | Out-Null
      return 'explorer'
    } catch { Log ("explorer 代启失败：{0}" -f $_.Exception.Message) }
  }
  # 兜底：原方式。会把客户端挂进本窗口的作业，手动关进度窗口时仍有被连坐的风险。
  try {
    Start-Process -FilePath $exe -WorkingDirectory $workDir | Out-Null
    return 'plain'
  } catch {
    Log ("启动命令失败：{0}" -f $_.Exception.Message)
    return $null
  }
}

# ---------- 默认工作区校正（0.3.28） ----------
# 客户端重启后会自己开一个新会话，落点由 <DshHome>\storages\workspace.json 的
# global.defaultWorkspaceId 决定。这个值只在本机首次初始化时被 DSH 写过一次，之后
# 谁都不会自动改 —— 于是同步过几次之后它可能停在某个「上次用的工作区」上。
#
# 时机：必须在客户端**完全退出之后、重新拉起之前**写。客户端持有这份登记表并在退出时
#      回写，早写会被盖回去（apply.ps1 也是同一个道理）。
# 目标：默认取「标题或路径是 default-workspace 的那个工作区」；
#      设置文件里的 defaultWorkspace 可以指定工作区路径或 ID，填 off/none 则不干预。
# 安全：只在值真的不同时才动，动之前原样备份一份 workspace.json.bak-<时间>，写完回读校验。
function Get-NormPath([string]$p) {
  if (-not $p) { return '' }
  return ($p.Replace('/', '\').TrimEnd('\')).ToLowerInvariant()
}

function Set-DefaultWorkspace {
  if (-not $DshHome) { return }
  $reg = Join-Path $DshHome 'storages/workspace.json'
  if (-not (Test-Path -LiteralPath $reg)) { Log '没有 workspace.json，跳过默认工作区校正'; return }

  $spec = ''
  try {
    $sf = Join-Path $DshHome 'dsh-config-sync.json'
    if (Test-Path -LiteralPath $sf) {
      $s = Get-Content -LiteralPath $sf -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($s -and $s.PSObject.Properties['defaultWorkspace']) { $spec = [string]$s.defaultWorkspace }
    }
  } catch { $spec = '' }
  $spec = $spec.Trim()

  if ($spec -match '^(off|none|false|0)$') { Log '默认工作区校正已关闭（defaultWorkspace=off）'; return }

  try {
    $obj = Get-Content -LiteralPath $reg -Raw -Encoding UTF8 | ConvertFrom-Json
    $tables = $obj.tables.workspaces
    if (-not $tables) { Log 'workspace.json 里没有 workspaces 表，跳过默认工作区校正'; return }

    $cur = [string]$obj.global.defaultWorkspaceId
    $target = ''
    if ($spec) {
      if (@($tables.PSObject.Properties.Name) -contains $spec) { $target = $spec }
      else {
        $want = Get-NormPath $spec
        foreach ($p in $tables.PSObject.Properties) {
          if ((Get-NormPath ([string]$p.Value.path)) -eq $want) { $target = $p.Name; break }
        }
      }
      if (-not $target) { Log ("设置里的 defaultWorkspace 找不到对应工作区：{0}（跳过，不改）" -f $spec); return }
    } else {
      foreach ($p in $tables.PSObject.Properties) {
        $path = Get-NormPath ([string]$p.Value.path)
        $title = ([string]$p.Value.title).Trim().ToLowerInvariant()
        if ($title -eq 'default-workspace' -or $path.EndsWith('\deepseek-harness\default-workspace')) { $target = $p.Name; break }
      }
      if (-not $target) { Log '本机没有名为 default-workspace 的工作区，跳过默认工作区校正'; return }
    }

    $targetEntry = $tables.PSObject.Properties[$target].Value
    if ($cur -eq $target) { Log ("默认工作区已经是 {0}（{1}），不动" -f (Get-NormPath ([string]$targetEntry.path)), $target); return }

    $stamp = (Get-Date).ToString('yyyyMMddHHmmss')
    Copy-Item -LiteralPath $reg -Destination ($reg + '.bak-' + $stamp) -Force
    $obj.global.defaultWorkspaceId = $target
    $text = (($obj | ConvertTo-Json -Depth 12) -replace "`r`n", "`n") + "`n"
    $null = Write-TextAtomic $reg $text

    # 回读校验：值改对了、工作区条数没变，才算成功；否则静默保持原样会让「新会话落在哪」继续不对。
    $back = Get-Content -LiteralPath $reg -Raw -Encoding UTF8 | ConvertFrom-Json
    $countBefore = @($tables.PSObject.Properties).Count
    $countAfter = @($back.tables.workspaces.PSObject.Properties).Count
    if ([string]$back.global.defaultWorkspaceId -ne $target -or $countAfter -ne $countBefore) {
      Log ("默认工作区写入后校验不通过（{0} 个工作区，期望 {1} 个），已留备份 {2}" -f $countAfter, $countBefore, ($reg + '.bak-' + $stamp))
      return
    }
    Log ("默认工作区：{0} → {1}（{2}），重启后新会话落在 {3}" -f $cur, $target, [string]$targetEntry.title, [string]$targetEntry.path)
  } catch {
    Log ("默认工作区校正失败（不影响重启）：{0}" -f $_.Exception.Message)
  }
}

function RestartClient([switch]$SkipWatermark) {
  $exe = $null
  if ($AppRoot) { $candidate = Join-Path $AppRoot 'DeepSeek Harness.exe'; if (Test-Path -LiteralPath $candidate) { $exe = $candidate } }
  if (-not $exe) {
    try {
      $reg = Get-ItemProperty -LiteralPath 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -match 'DeepSeek Harness' } | Select-Object -First 1
      if ($reg -and $reg.InstallLocation) {
        $candidate = Join-Path $reg.InstallLocation 'DeepSeek Harness.exe'
        if (Test-Path -LiteralPath $candidate) { $exe = $candidate }
      }
    } catch { }
  }
  if ($exe) {
    # 先定好重启后要落在哪个工作区：客户端已经完全退出，此刻写 workspace.json 才不会被回写盖掉。
    Set-DefaultWorkspace
    # 继承来的环境变量会让客户端「启动了但立刻退出、没有窗口」：
    #   ELECTRON_RUN_AS_NODE=1  → exe 以纯 node 模式跑，不建窗口，几秒后退出
    #   NODE_OPTIONS / NODE_PATH → 预加载或解析路径错乱
    # 这些变量是宿主主进程给「自己派生的子进程」用的，客户端本身不需要，启动前清干净。
    foreach ($name in @('ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'NODE_OPTIONS', 'NODE_PATH')) {
      $value = [Environment]::GetEnvironmentVariable($name)
      if ($value) {
        Log ("清掉继承的环境变量 {0}={1}" -f $name, $value)
        [Environment]::SetEnvironmentVariable($name, $null)
      }
    }
    Log ("启动环境：RUN_AS_NODE={0} NODE_OPTIONS={1} DSH_HOME={2}" -f $env:ELECTRON_RUN_AS_NODE, $env:NODE_OPTIONS, $env:DSH_HOME)

    # 为什么重试：Electron 刚退出时用户数据目录的锁还没释放干净，此时拉起的实例
    # 会启动后立刻静默退出（实测：push 完 19:24:29「已启动」，19:24:57 一查 0 进程；
    # 手动隔 11 秒再启就正常 6 进程）。所以启动后数一下进程，没活就等一会儿重试。
    $ok = $false
    for ($attempt = 1; $attempt -le 3; $attempt++) {
      Log ("重启客户端（第 {0} 次）：{1}" -f $attempt, $exe)
      $how = Start-Detached $exe
      if (-not $how) { continue }
      Log ("启动方式：{0}（不继承进度窗口的控制台与作业）" -f $how)
      Start-Sleep -Seconds 5
      $alive = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue).Count
      if ($alive -gt 0) { Log ("已启动（当前 {0} 个进程）" -f $alive); $ok = $true; break }
      Log '启动后进程又退了（旧实例的锁可能还没释放），等 8 秒重试'
      Start-Sleep -Seconds 8
    }
    if (-not $ok) {
      # 调用方在上面已经把结果文件写成「成功 + 已重启」。同步/安装本身确实做完了，但客户端没起来，
      # 不改写就是假绿：用户看到「已拉取、已重启」，面前却一个进程都没有。这里按模式覆写成失败。
      $restartFailText = switch ($Mode) {
        'update' { '插件已更新，但客户端没能自动重启（连续 3 次没起来）；详见日志' }
        'restore' { '配置已还原，但客户端没能自动重启（连续 3 次没起来）；详见日志' }
        'relaunch' { '客户端没能自动重启（连续 3 次没起来）；详见日志' }
        default { '同步已完成，但客户端没能自动重启（连续 3 次没起来）；详见日志' }
      }
      try { Write-Result $false 4 $restartFailText $SkipWatermark } catch { }
      Finish 4 '重启失败（试了 3 次都没起来）'
    }

    # 重启成功后再刷一次"上次同步时间"。apply/capture 刚写过的文件 mtime 落在这之前，
    # 客户端起来 8 秒的首检会把它们当成"本机有未推送的新内容"，立刻排一个空推送
    #（实测：拉取重启后 19:46:04 又排了一次 push）。把分水岭推到重启之后，首检就安静了。
    #
    # 但**同步失败时绝不能刷**：分水岭一推，面板就认为"已同步"，本机改动再也等不到提示，
    # 等于把一次失败变成静默丢数据（2026-11-12 21:37 就是这么演的）。宁可按一次多余推送。
    if (-not $SkipWatermark) {
      try {
        $stateFile = Join-Path $DshHome 'config-sync-state.json'
        $state = @{ lastSyncAt = (Get-Date).ToString('o'); mode = $Mode; repo = $RepoRoot }
        if (Test-Path -LiteralPath $stateFile) {
          $old = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
          $state = [ordered]@{
            lastSyncAt = (Get-Date).ToString('o')
            mode       = $Mode
            repo       = $(if ($old.repo) { $old.repo } else { $RepoRoot })
            head       = $old.head
          }
        }
        $null = Write-TextAtomic $stateFile ($state | ConvertTo-Json -Depth 4)
        Log '已刷新同步分水岭（重启后的首检不会误报待推送）'
      } catch { Log ("刷新同步分水岭失败：{0}" -f $_.Exception.Message) }
    } else {
      Log '同步未成功：保留原分水岭，下次启动首检仍会提示本机有内容待推送'
    }
  } else {
    Log '找不到 DeepSeek Harness.exe，跳过自动重启'
  }
}

# ---------- 仅重启：不碰仓库、不装插件，纯粹为了让已经装好的新版本生效 ----------
# 0.3.7 起面板不再走这条（改为 update 模式：退出后安装）。保留它是为了兼容两种情况：
# 老的 install-live 已经把新版本覆盖进插件目录、但用户还没重启；以及只换界面语言/清缓存这类
# 不需要装东西的纯重启。做的事只有一件：等退出 → 用 explorer 代启拉回来。
if ($Mode -eq 'relaunch') {
  Log '只重启客户端（新版本插件在重启后生效）'
  if ($Restart) {
    # 先重启再写结果：重启失败时 RestartClient 会把结果覆写成失败，不会被这里的「已重启」盖掉。
    RestartClient
    Write-Result $true 0 '已重启客户端' $false
    Finish 0 '完成（已重启）'
  } else {
    # 旧写法不管有没有真重启都写「已重启客户端」——面板于是显示成功，实际什么都没发生。
    Write-Result $true 0 '本次只做了退出，-Restart 未指定，客户端没有自动重启' $false
    Finish 0 '完成（未重启：本次没有要求重启）'
  }
}

# ---------- 仅更新模式：下载插件包 → 校验 sha256 → 备份旧版 → 覆盖安装 → 重启 ----------
# 更新的是**插件自己**（<AppRoot>\dsh-config-sync-<ver>\），不是配置仓库：
# 所以不能走 sync.ps1，也不能先 apply（那会把旧插件部署回去）。
# 覆盖发生在 DSH 已经退出之后 —— 这样运行中的面板不会被卸载，用户也就不会被弹回默认页。
if ($Mode -eq 'update') {
  if (-not $PluginDir -or -not (Test-Path -LiteralPath $PluginDir)) {
    $msg = '插件更新失败：找不到插件目录（' + $PluginDir + '）'
    Write-Result $false 6 $msg $false
    Finish 6 $msg
  }
  if (-not $UpdateTgz) {
    $msg = '插件更新失败：更新清单里没有安装包（tgz）地址'
    Write-Result $false 6 $msg $false
    Finish 6 $msg
  }

  $currentVersion = ''
  try { $currentVersion = (Get-Content -LiteralPath (Join-Path $PluginDir 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json).version } catch { }
  Log ("插件目录：{0}（当前版本 {1}）" -f $PluginDir, $currentVersion)
  Log ("目标版本：{0}" -f $UpdateVersion)

  $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
  if (-not (Test-Path -LiteralPath $tar)) { $tar = 'tar.exe' }

  $tmp = Join-Path $env:TEMP ("dsh-plugin-{0}-{1}.tgz" -f $UpdateVersion, $stamp)
  if (Test-Path -LiteralPath $UpdateTgz -PathType Leaf) {
    # 宿主在 DSH 运行期只做了「下载 + 校验」，包已经在暂存目录里（面板的
    # 「下载更新 → 重启并安装」就是这个流程）。这里直接用，不再重复下载。
    Log ("使用已下载的安装包：{0}（{1:N0} 字节）" -f $UpdateTgz, (Get-Item -LiteralPath $UpdateTgz).Length)
    try { Copy-Item -LiteralPath $UpdateTgz -Destination $tmp -Force } catch { $tmp = $UpdateTgz }
  } else {
    # 私有仓库：Gitee 走 API raw + access_token；GitHub 直连域走 Bearer 头（绝不传给第三方反代）
    $fetchUrl = $UpdateTgz
    $fetchHeaders = @{}
    if ($UpdateToken) {
      $m = [regex]::Match($UpdateTgz, '^https://gitee\.com/([^/]+)/([^/]+)/raw/([^/]+)/(.+)$')
      if ($m.Success) {
        $fetchUrl = ("https://gitee.com/api/v5/repos/{0}/{1}/raw/{2}?ref={3}" -f $m.Groups[1].Value, $m.Groups[2].Value, $m.Groups[4].Value, $m.Groups[3].Value)
        $sep = if ($fetchUrl.Contains('?')) { '&' } else { '?' }
        $fetchUrl = "$fetchUrl${sep}access_token=$([uri]::EscapeDataString($UpdateToken))"
      } elseif ($UpdateTgz -match '^https://(?:raw\.githubusercontent\.com|github\.com|api\.github\.com)/') {
        $fetchHeaders['Authorization'] = "Bearer $UpdateToken"
        $fetchHeaders['User-Agent'] = 'dsh-profile-config-sync'
      } elseif ($UpdateTgz -match '^https://(?:[^/]+\.)?gitee\.com/') {
        $sep = if ($fetchUrl.Contains('?')) { '&' } else { '?' }
        $fetchUrl = "$fetchUrl${sep}access_token=$([uri]::EscapeDataString($UpdateToken))"
      }
    }
    Log ("下载安装包：{0}{1}" -f $UpdateTgz, $(if ($UpdateToken) { '（私有仓库，带令牌）' } else { '' }))
    $downloadError = $null
    try {
      Invoke-DownloadFile -Uri $fetchUrl -OutFile $tmp -Headers $fetchHeaders -TimeoutSec 180
    } catch {
      $downloadError = $_.Exception.Message
    }
    if ($downloadError -or -not (Test-Path -LiteralPath $tmp)) {
      $msg = "插件更新失败：下载安装包失败（{0}）" -f $(if ($downloadError) { $downloadError } else { '文件没有落盘' })
      Log $msg
      Write-Result $false 7 $msg $false
      Finish 7 '更新失败：下载失败'
    }
    Log ("已下载 {0:N0} 字节：{1}" -f (Get-Item -LiteralPath $tmp).Length, $tmp)
  }

  # ---------- 校验安装包 ----------
  # 0.6.47 起权威校验值来自 npm registry 自己的 dist.integrity（SRI，sha512-base64）/ dist.shasum（sha1）。
  # 优先用 integrity，其次 sha1，最后才是旧的 sha256（兼容老路径）。
  # 三个都没有时**跳过校验**并如实记下 —— 不能在校验没做时假装通过。
  $verifiedBy = ''
  if ($UpdateIntegrity) {
    $algo = ''
    $expectedB64 = ''
    foreach ($part in ($UpdateIntegrity -split '\s+' | Where-Object { $_ })) {
      $dash = $part.IndexOf('-')
      if ($dash -le 0) { continue }
      $a = $part.Substring(0, $dash).ToLower()
      if ($a -notin @('sha256', 'sha384', 'sha512')) { continue }
      $algo = $a
      $expectedB64 = $part.Substring($dash + 1)
      break
    }
    if (-not $algo) {
      $msg = '插件更新失败：更新源给的 integrity 格式无法解析'
      Log $msg
      Write-Result $false 7 $msg $false
      Finish 7 '更新失败：integrity 格式不对'
    }
    $sha = switch ($algo) {
      'sha256' { [System.Security.Cryptography.SHA256]::Create() }
      'sha384' { [System.Security.Cryptography.SHA384]::Create() }
      'sha512' { [System.Security.Cryptography.SHA512]::Create() }
    }
    $gotB64 = ''
    try {
      $bytes = [System.IO.File]::ReadAllBytes($tmp)
      # 0.7.1 修复：旧写法把 FileStream 传给 TransformBlock(byte[], int, int, byte[], int)。
      # .NET 的签名第一参是 byte[]，PowerShell 7 找不到重载 → catch → 报「无法计算 sha512」，
      # 更新在 0.6.47 就死在这（实测 Windows 报 Get-FileHash 不可用）。正确做法是先读成 byte[]。
      $sha.TransformBlock($bytes, 0, $bytes.Length, $bytes, 0) | Out-Null
      $sha.TransformFinalBlock([byte[]]::new(0), 0, 0) | Out-Null
      $gotB64 = [Convert]::ToBase64String($sha.Hash)
    } catch {
      $msg = '插件更新失败：本机 PowerShell 无法计算安装包 ' + $algo + '（Get-FileHash 不可用且 .NET 回退也失败）'
      Log $msg
      Write-Result $false 7 $msg $false
      Finish 7 '更新失败：无法校验安装包'
    }
    Log ("integrity（{0}）：{1}" -f $algo, $gotB64)
    if ($gotB64 -ne $expectedB64) {
      Write-Result $false 7 '插件更新失败：安装包 integrity 校验不通过（可能没下载全或被改动）' $false
      Finish 7 '更新失败：integrity 不符'
    }
    Log 'integrity 校验通过'
    $verifiedBy = 'integrity'
  } elseif ($UpdateSha1) {
    $hash = ''
    try { $hash = [string]((Get-FileHash -LiteralPath $tmp -Algorithm SHA1).Hash) } catch { $hash = '' }
    $hash = $hash.Trim().ToLower()
    Log ("sha1：{0}" -f $(if ($hash) { $hash } else { '（算不出来）' }))
    if (-not $hash) {
      $msg = '插件更新失败：本机 PowerShell 无法计算安装包 sha1'
      Log $msg
      Write-Result $false 7 $msg $false
      Finish 7 '更新失败：无法校验安装包'
    }
    if ($hash -ne $UpdateSha1.ToLower()) {
      Write-Result $false 7 '插件更新失败：安装包 sha1 校验不通过（可能没下载全或被改动）' $false
      Finish 7 '更新失败：sha1 不符'
    }
    Log 'sha1 校验通过'
    $verifiedBy = 'shasum'
  } elseif ($UpdateSha256) {
    $hash = ''
    try { $hash = [string]((Get-FileHash -LiteralPath $tmp -Algorithm SHA256).Hash) } catch { $hash = '' }
    $hash = $hash.Trim().ToLower()
    Log ("sha256：{0}" -f $(if ($hash) { $hash } else { '（算不出来）' }))
    if (-not $hash) {
      # 之前这里会把「本机算不出 hash」写成「包可能被改动」，让人去怀疑网络/文件。
      $msg = '插件更新失败：本机 PowerShell 无法计算安装包 sha256（Get-FileHash 不可用且 .NET 回退也失败）'
      Log $msg
      Write-Result $false 7 $msg $false
      Finish 7 '更新失败：无法校验安装包'
    }
    if ($hash -ne $UpdateSha256.ToLower()) {
      Write-Result $false 7 '插件更新失败：安装包 sha256 校验不通过（可能没下载全或被改动）' $false
      Finish 7 '更新失败：sha256 不符'
    }
    Log 'sha256 校验通过'
    $verifiedBy = 'sha256'
  } else {
    Log '注意：更新源没有给任何校验值，本次未做完整性校验'
    $verifiedBy = 'none'
  }

  $stage = Join-Path $env:TEMP ("dsh-plugin-stage-" + $stamp)
  $stageError = $null
  try {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
    New-Item -ItemType Directory -Path $stage -Force | Out-Null
    & $tar -xzf $tmp -C $stage *>&1 | ForEach-Object { Log ([string]$_) }
    if ($LASTEXITCODE -ne 0) { throw ("解包失败，退出码 {0}" -f $LASTEXITCODE) }
    $payload = Join-Path $stage 'package'
    if (-not (Test-Path -LiteralPath $payload)) { throw '安装包结构不对（里面没有 package 目录）' }
    $newVersion = (Get-Content -LiteralPath (Join-Path $payload 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json).version
    if ($UpdateVersion -and $newVersion -ne $UpdateVersion) { throw ("安装包里的版本是 {0}，与清单 {1} 不一致" -f $newVersion, $UpdateVersion) }
  } catch { $stageError = $_.Exception.Message }
  if ($stageError) {
    Log ("解包/校验失败：{0}" -f $stageError)
    Write-Result $false 7 ("插件更新失败：" + $stageError) $false
    Finish 7 '更新失败：安装包有问题'
  }

  # 装之前先整目录备份：写坏了能手动拷回去（不给自动回滚，是因为回滚本身也要覆盖安装）
  $backup = Join-Path (Join-Path $DshHome 'backups') ("plugin-{0}-{1}" -f $currentVersion, $stamp)
  try {
    New-Item -ItemType Directory -Path (Split-Path -Parent $backup) -Force | Out-Null
    Copy-Item -LiteralPath $PluginDir -Destination $backup -Recurse -Force
    Log ("旧版已备份：{0}" -f $backup)
  } catch { Log ("备份旧版失败（继续安装）：{0}" -f $_.Exception.Message) }

  Log '覆盖安装…'
  $installError = $null
  try {
    foreach ($it in @(Get-ChildItem -LiteralPath $payload -Force)) {
      Copy-Item -LiteralPath $it.FullName -Destination $PluginDir -Recurse -Force
    }
    $installed = (Get-Content -LiteralPath (Join-Path $PluginDir 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json).version
    Log ("安装完成，插件目录现在指向版本 {0}" -f $installed)
  } catch { $installError = $_.Exception.Message }
  if ($installError) {
    Write-Result $false 7 ("插件更新失败：写入失败（" + $installError + "），旧版备份在 " + $backup) $false
    Finish 7 '更新失败：写入失败'
  }

  Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
  Write-Result $true 0 ("插件已更新到 " + $UpdateVersion + "（重启后生效）") $false
  if ($Restart) { RestartClient }
  Finish 0 ('完成（插件已更新到 ' + $UpdateVersion + '）')
}

# ---------- 找 sync.ps1（插件自带优先，仓库副本兜底） ----------
<#
  仓库里的 sync.ps1 是随配置仓库一起同步的一份副本，插件升级后它可能还停在旧版；
  旧版里没有冲突清单、没有 exit 6，pull 会被退回「直接 git pull → 失败就 reset 回滚」，
  面板上选好的「用本机 / 用云端」就永远不会被消费（真实踩过：18 项全选云端却拉不下来）。
  所以顺序反过来：先插件 runtime，再 AppRoot 下最新安装的插件，最后才是仓库那份。
#>
function Find-PluginScript([string]$name = 'sync.ps1') {
  if ($PluginDir) {
    $p = Join-Path $PluginDir ('runtime\' + $name)
    if (Test-Path -LiteralPath $p) { return $p }
  }
  if ($PSScriptRoot) {
    $p = Join-Path $PSScriptRoot $name
    $isRepoCopy = $false
    if ($RepoRoot) {
      try {
        $a = (Resolve-Path -LiteralPath $PSScriptRoot).Path
        $b = (Resolve-Path -LiteralPath $RepoRoot).Path
        if ($a -eq $b) { $isRepoCopy = $true }
      } catch { }
    }
    if ((Test-Path -LiteralPath $p) -and -not $isRepoCopy) { return $p }
  }
  if ($AppRoot) {
    $cands = @(Get-ChildItem -LiteralPath $AppRoot -Directory -Filter 'dsh-config-sync*' -ErrorAction SilentlyContinue |
      Where-Object { -not $_.Name.EndsWith('.old') } | Sort-Object LastWriteTime -Descending)
    foreach ($cand in $cands) {
      $p = Join-Path $cand.FullName ('runtime\' + $name)
      if (Test-Path -LiteralPath $p) { return $p }
    }
  }
  return $null
}

# ---------- restore 模式：执行体是 restore.ps1，不走 sync.ps1 ----------
<#
  为什么要单独一条分支：还原不动仓库、也不跑 apply，靠的是 restore.ps1。
  和 pull 的区别只在「执行体 + 参数」，其余全部沿用同一套（互斥锁、结果文件、日志、自动重启），
  这样面板上的「立即还原」和「立即拉取」在体验上就是同一件事。
#>
if ($Mode -eq 'restore') {
  $restore = Find-PluginScript 'restore.ps1'
  if (-not $restore -and $RepoRoot) { $c = Join-Path $RepoRoot 'restore.ps1'; if (Test-Path -LiteralPath $c) { $restore = $c } }
  if (-not $restore) { Log '找不到 restore.ps1（插件 runtime 和仓库都没有），放弃'; Finish 3 '缺 restore.ps1' }
  if (-not $RepoRoot) { $RepoRoot = Split-Path -Parent $restore }
  Log ("执行体：{0}" -f $restore)
  if ($BackupDir) { Log ("目标快照：{0}" -f $BackupDir) } else { Log '未指定快照，由 restore.ps1 自己取最新一份' }

  $rargs = @{
    RepoRoot = $RepoRoot
    DshHome = $DshHome
    Force = $true
  }
  # 只有 profile 快照是「时点还原」：插件/会话备份只做「备份当前 → 写回」，不撤走任何东西
  if ($SnapshotKind -eq 'profile') { $rargs['RollbackToPoint'] = $true }
  else {
    $rargs['SnapshotKind'] = $SnapshotKind
    Log ("备份类型：{0}" -f $SnapshotKind)
  }
  if ($AppRoot) { $rargs['AppRoot'] = $AppRoot }
  if ($BackupDir) { $rargs['BackupDir'] = $BackupDir }
  # 插件回滚要知道写回哪个目录：优先面板传的 $PluginDir，否则交给 restore.ps1 自己按 AppRoot 探测
  if ($SnapshotKind -eq 'plugin' -and $PluginDir) { $rargs['PluginDir'] = $PluginDir }

  # 返回码可信性与 sync 分支同一套规矩：压哨兵 → try/catch 记日志 → 没跑完即失败
  $LASTEXITCODE = -1
  $invokeOk = $false
  try {
    & $restore @rargs *>&1 | ForEach-Object { Log ([string]$_) }
    $invokeOk = $true
  } catch {
    Log ('执行体调用异常：{0}' -f $_.Exception.Message)
    if ($_.InvocationInfo) { Log ('  位置：{0}' -f (($_.InvocationInfo.PositionMessage) -replace "`r?`n", ' ')) }
    if ($_.ScriptStackTrace) { Log ('  堆栈：{0}' -f (($_.ScriptStackTrace) -replace "`r?`n", ' ')) }
  }
  $code = $LASTEXITCODE
  if (-not $invokeOk) {
    if ($null -eq $code -or $code -le 0) { $code = 1 }
    Log '执行体没有正常跑完，本次按失败处理'
  } elseif ($null -eq $code) {
    $code = 0
  }
  Log ("restore.ps1 还原退出码：{0}" -f $code)

  $okText = switch ($SnapshotKind) {
    'plugin' { '插件已回滚到所选备份；回滚前的插件整份留在 backups\plugin-<版本>-<时间戳>，可再回滚一次' }
    'session' { '会话目录已还原到所选备份；同名目录先前的状态留在 backups\session-<时间戳>' }
    default { '配置已还原到所选快照；快照之后新增的文件与插件已移入 manual 备份，随时可再还原' }
  }
  $failText = switch ($SnapshotKind) {
    'plugin' { '插件回滚失败：详见日志；回滚前的插件状态已整份留在 backups\plugin-<版本>-<时间戳>' }
    'session' { '会话还原失败：详见日志；同名目录先前的状态已留在 backups\session-<时间戳>' }
    default { '还原失败：详见日志；还原前的状态已整份留在 backups\manual-<时间戳>，可再还原一次' }
  }
  if ($code -ne 0) {
    Write-Result $false $code $failText $false
  } else {
    Write-Result $true 0 $okText $false
  }
  if ($Restart) { RestartClient -SkipWatermark:($code -ne 0) }
  if ($code -ne 0) { Finish 5 '还原失败，请打开日志核对' }
  Finish 0 '完成（已还原）'
}

$sync = Find-PluginScript 'sync.ps1'
if (-not $sync -and $RepoRoot) { $candidate = Join-Path $RepoRoot 'sync.ps1'; if (Test-Path -LiteralPath $candidate) { $sync = $candidate } }
if (-not $sync) { Log '找不到 sync.ps1（插件 runtime 和仓库都没有），放弃'; Finish 3 '缺 sync.ps1' }
# 找到了也可能已经不可用（安装覆盖到一半、目录被移走）：真正调用前再确认一次文件在
if (-not (Test-Path -LiteralPath $sync)) { Log ('执行体文件不存在：{0}' -f $sync); Finish 3 '缺 sync.ps1' }
if (-not $RepoRoot) { $RepoRoot = Split-Path -Parent $sync }
Log ("执行体：{0}" -f $sync)

$syncArgs = @{
  Action = $Mode
  RepoRoot = $RepoRoot
  DshHome = $DshHome
  Force = $true
}
if ($AppRoot) { $syncArgs['AppRoot'] = $AppRoot }

# ---------- pull 前留一张底：HEAD + 备份快照清单 ----------
$git = Get-GitExe
$headBefore = ''
$hasGitRepo = $RepoRoot -and (Test-Path -LiteralPath (Join-Path $RepoRoot '.git'))
$backupRoot = Join-Path $DshHome 'backups'
$backupsBefore = @()
if ($Mode -eq 'pull') {
  if ($git -and $hasGitRepo) {
    $headBefore = (& $git -C $RepoRoot rev-parse HEAD 2>$null | Out-String).Trim()
    Log ("拉取前 HEAD：{0}" -f $headBefore)
  } elseif (-not $git) {
    Log '找不到 git.exe，失败时将无法回滚仓库（只能回滚配置）'
  }
  if (Test-Path -LiteralPath $backupRoot) {
    $backupsBefore = @(Get-ChildItem -LiteralPath $backupRoot -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'config-*' } | Select-Object -ExpandProperty FullName)
  }
}

# ---------- 执行 ----------
# 这一步的返回码必须自己保证可信。踩过的坑：& $sync 没真正跑起来时（执行体被覆盖/占用、
# 脚本自身抛终止错误），PowerShell 只把红字喷到控制台，而 $LASTEXITCODE 仍是上一条命令
# 残留的 0 —— 于是整次同步被当成成功：结果写 ok:true、分水岭被刷新，面板从此不再提示
# 「待推送」，本机改动静默滞留（2026-11-12 21:37 实测，控制台报
# 「管道元素中的 & 后面的表达式生成无效的对象」，日志里却一条证据都没有）。
# 所以：先压哨兵值 → 用 try/catch 兜住终止错误并写进日志 → 没跑完一律判失败。
$LASTEXITCODE = -1
$invokeOk = $false
try {
  # 管道会把子脚本的退出码吃掉（实测 exit 3 到这里变成 1），所以同时在输出里认这句话。
  $syncSkipped = $false
  & $sync @syncArgs *>&1 | ForEach-Object {
    $lineText = [string]$_
    if ($lineText -match '另一个同步动作正在进行') { $syncSkipped = $true }
    Log $lineText
  }
  $invokeOk = $true
} catch {
  Log ('执行体调用异常：{0}' -f $_.Exception.Message)
  if ($_.InvocationInfo) { Log ('  位置：{0}' -f (($_.InvocationInfo.PositionMessage) -replace "`r?`n", ' ')) }
  if ($_.ScriptStackTrace) { Log ('  堆栈：{0}' -f (($_.ScriptStackTrace) -replace "`r?`n", ' ')) }
}
$code = $LASTEXITCODE
if (-not $invokeOk) {
  if ($null -eq $code -or $code -le 0) { $code = 1 }
  Log '执行体没有正常跑完，本次按失败处理（不写成功结果、不刷新分水岭）'
} elseif ($null -eq $code) {
  $code = 0
}
Log ("sync.ps1 {0} 退出码：{1}" -f $Mode, $code)

# 3 = 另一个同步动作正在进行（capture/apply 的互斥）：什么都没做，但绝不能算失败 ——
# 否则 pull 会走下面的自动回滚，把一个健康的仓库 reset 回拉取前，纯属自伤。
$skipped = ($code -eq 3) -or $syncSkipped
$failed = ($code -ne 0 -and -not $skipped)

# ---------- 失败自动回滚（仅 pull） ----------
$conflictPending = ($code -eq 6)
$restored = $false
if ($failed -and $Mode -eq 'pull' -and (-not $conflictPending)) {
  Log '拉取失败：开始自动回滚'
  # 1) 仓库回到拉取前的提交（pull 可能已经把仓库更新了，失败的是后面的 apply）
  if ($git -and $headBefore) {
    & $git -C $RepoRoot reset --hard $headBefore *>&1 | ForEach-Object { Log ([string]$_) }
    if ($LASTEXITCODE -eq 0) { Log ("仓库已回滚到 {0}" -f $headBefore) } else { Log ("仓库回滚失败（退出码 {0}），继续回滚配置" -f $LASTEXITCODE) }
  }
  # 2) 配置用「这次动作中新出现的快照」还原（apply 在写盘前必先建一份）
  $snapshot = $null
  if (Test-Path -LiteralPath $backupRoot) {
    $all = @(Get-ChildItem -LiteralPath $backupRoot -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'config-*' } | Sort-Object Name -Descending)
    if ($all.Count -gt 0) {
      $newest = $all[0].FullName
      # 优先用「这次动作中新出现的」快照；没有新的（说明 apply 没走到建快照）就用最新那份，
      # 反正都是本次动作内唯一的候选，多一层数组长度判断是死代码，已删。
      $snapshot = $newest
      if ($backupsBefore -contains $newest) { Log '这次动作没新建快照，退回用最新一份已有快照' }
    }
  }
  if ($snapshot) {
    Log ("用快照还原配置：{0}" -f $snapshot)
    $restore = Join-Path $RepoRoot 'restore.ps1'
    if (-not (Test-Path -LiteralPath $restore)) { $restore = Join-Path $PSScriptRoot 'restore.ps1' }
    if (Test-Path -LiteralPath $restore) {
      $rargs = @{ RepoRoot = $RepoRoot; DshHome = $DshHome; BackupDir = $snapshot; Force = $true }
      if ($AppRoot) { $rargs['AppRoot'] = $AppRoot }
      & $restore @rargs *>&1 | ForEach-Object { Log ([string]$_) }
      if ($LASTEXITCODE -eq 0) { $restored = $true } else { Log ("还原失败（退出码 {0}），请手动处理" -f $LASTEXITCODE) }
      Log ("配置还原退出码：{0}" -f $LASTEXITCODE)
    } else {
      Log '找不到 restore.ps1，无法自动还原配置'
    }
  } else {
    Log '没有可用快照（apply 可能还没开始写盘），跳过配置还原'
  }
  if ($restored) { Log '已回滚到拉取前的状态' } else { Log '回滚不完整，请打开日志核对' }
}

# ---------- 写结果文件（客户端下次启动弹提示用） ----------
if ($Mode -eq 'pull') {
  if ($conflictPending) {
    # 冲突不是"失败"：本机文件挡住了快进，仓库没动、配置没动，等用户在面板里逐项选完再拉
    Write-Result $false 6 '拉取被本机文件挡住：面板「同步冲突」里逐项选「用本机 / 用云端」后再拉取' $false
  } elseif ($skipped) {
    Write-Result $true 0 '另一个同步动作正在进行，本次拉取已跳过（不是故障）' $false
  } elseif ($failed) {
    Write-Result $false $code ("拉取失败" + $(if ($restored) { '，已自动还原上一次的配置' } else { '，且未能完整还原' }) + '；详见日志') $restored
  } else {
    Write-Result $true 0 '云端配置已拉取到本机' $false
  }
} else {
  if ($skipped) { Write-Result $true 0 '另一个同步动作正在进行，本次推送已跳过（不是故障）' $false }
  elseif ($failed) { Write-Result $false $code '推送失败（改动还在本地，下次再推）' $false }
  else { Write-Result $true 0 '本机改动已推送到云端' $false }
}

# 动作做完、结果已落盘，再把客户端拉起来（更新模式在上面自己调过 RestartClient 了）
# 失败时刻意不刷分水岭：否则面板会以为已经同步过，本机改动再也等不到「待推送」提示。
if ($Restart) { RestartClient -SkipWatermark:$failed }

if ($failed) {
  # 文案按动作分开写（旧版一律写「pull 已尝试回滚」，push 失败时也这么报，误导排查）
  if ($Mode -eq 'pull') {
    if ($conflictPending) { Finish 6 '拉取待处理：本机有文件与云端冲突，打开面板「同步冲突」选择' }
    elseif ($restored) { Finish 5 '同步失败：拉取失败，已回滚到同步前的配置' }
    else { Finish 5 '同步失败：拉取失败，回滚不完整，请打开日志核对' }
  } else {
    Finish 5 '同步失败：推送失败，改动仍在本地，下次启动可再推'
  }
}
Finish 0 ('完成' + $(if ($Mode -eq 'pull') { '（已拉取）' } else { '（已推送）' }))
