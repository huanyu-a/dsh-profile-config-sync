<#
DSH 配置同步 —— 一条命令入口（把原来的「capture + git add + commit + push」和「git pull + apply」各收成一次调用）

用法
  pwsh -File sync.ps1 status                                  # 看仓库状态、版本契约、bundle 数（不改任何东西）
  pwsh -File sync.ps1 push                                    # 本机 → 仓库 → 远端（改完插件/技能/配置后用这个）
  pwsh -File sync.ps1 pull                                    # 远端 → 本机（换机上工 / 另一台更新后同步用这个）

  pwsh -File sync.ps1 push -AppRoot "D:\DSH"                  # 客户端不在默认目录时必须显式传（两个子脚本都会收到）
  pwsh -File sync.ps1 push -Message "加了 xx 插件"            # 自定义提交信息（默认自动生成带机器名和时间）
  pwsh -File sync.ps1 pull                                    # 两端版本不同时自动保留本机启动配置，继续同步可移植内容
  pwsh -File sync.ps1 push -WorkspaceOnly                     # 只推工作区/会话
  pwsh -File sync.ps1 pull -SkipInstall                       # 只铺配置，不跑 pnpm install
  pwsh -File sync.ps1 push -DeepVerify                        # 文件比较强制全量算哈希（默认大小+mtime 快筛）
  pwsh -File sync.ps1 push -ScanHistory                       # 强制全量重扫历史里的超大文件（默认按提交缓存）

设计要点
  - push 先跑 capture.ps1（本机 → 仓库），再 git add -A / commit / push，任何一步失败就停，不会带着半截状态继续。
  - pull 先 fetch 再 merge --ff-only（等价于 pull --ff-only，但只付一次网络往返；有本地改动或冲突会直接失败，不去猜怎么合并），再跑 apply.ps1（含版本契约校验）。
  - 不动选项语义：所有开关原样透传给 capture.ps1 / apply.ps1，两个脚本仍可单独调用。
#>
param(
  [Parameter(Position = 0)]
  [ValidateSet('status', 'push', 'pull')]
  [string]$Action = 'status',
  [string]$RepoRoot,
  [string]$DshHome = $(Join-Path $env:USERPROFILE '.dsh'),
  [string]$ProfileName = 'desktop',
  [string]$AppRoot = '',
  [string]$WorkspaceHome = $(Join-Path $env:USERPROFILE 'Documents\deepseek-harness'),
  [string]$Message,
  [switch]$WorkspaceOnly,
  [switch]$SkipWorkspace,
  [switch]$SkipInstall,
  # 兼容旧命令：现已无效果；跨版本 pull 默认保留本机启动配置，只同步可移植内容。
  [switch]$AllowVersionDrift,
  # 推送前强制全量重扫历史里的超大文件（默认只在首次或推送被拒时才扫，省 20s）
  [switch]$ScanHistory,
  # 文件比较强制全量算哈希（默认大小+mtime 快筛，只在可疑时算），透传给 capture.ps1
  [switch]$DeepVerify,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
if (-not $RepoRoot) { $RepoRoot = $PSScriptRoot }
. (Join-Path $PSScriptRoot 'dsh-sync-common.ps1')

# 本动作的未同步清单从这里起算（pull 也要清：上一轮 push 的清单不能挂到这次拉取头上）
Reset-SyncNotices $DshHome $Action

function Get-SyncSettings {
  # 面板保存设置走 rename，读者可能撞上极短的占用窗口；重试逻辑放在 common 里，可被夹具直接测。
  return (Read-JsonFileWithRetry (Join-Path $DshHome 'dsh-config-sync.json'))
}

function Test-WebdavActive($s) {
  if (-not $s) { return $false }
  $mode = [string]$s.syncMode
  $url = ([string]$s.webdavUrl).Trim()
  return (($mode -eq 'webdav' -or $mode -eq 'auto') -and [bool]$url)
}

$SyncSettings = Get-SyncSettings
# 文件在但读不出来（占用/损坏）：默认明确报错，绝不能让「读失败」伪装成「没配 WebDAV，走 git」。
# 但 status 是诊断命令：它本身就应该能回答「现在什么状态」，所以降级成警告、继续往下走。
if (-not $SyncSettings -and (Test-Path -LiteralPath (Join-Path $DshHome 'dsh-config-sync.json'))) {
  $settingsUnreadable = "读不出同步设置（文件存在但此刻读不到或解析失败）：{0}。稍后重试；反复出现请在面板里重新保存一次设置。" -f (Join-Path $DshHome 'dsh-config-sync.json')
  if ($Action -eq 'status') { Warn $settingsUnreadable } else { Die $settingsUnreadable }
}
$UseWebdav = Test-WebdavActive $SyncSettings

# git 位置探测统一在 dsh-sync-common.ps1 里（Get-GitExe）；WebDAV 模式不依赖 git
$git = Get-GitExe
if (-not $git -and -not $UseWebdav) { Die "找不到 git.exe。请先安装 Git 并加入 PATH。" }

# 客户端装哪个盘不是固定的（会被卸载重装到别处），所以 -AppRoot 传进来的值先校验，
# 对不上就按注册表/常见位置重新定位 —— 老脚本里写死的旧路径因此不会把整条链路带偏。
$AppRootWasFallback = $false
$resolvedRoot = Resolve-DshAppRoot $AppRoot
if (-not $resolvedRoot) {
  Die ("找不到 DSH 客户端目录（传进来的 -AppRoot 对不上，注册表与常见位置也没有）。" +
       "装上客户端后重跑，或显式传 -AppRoot `<客户端根>`（目录里有 resources\app.asar 或 resources\app\package.json）。")
}
if ($AppRoot -and ($resolvedRoot -ne $AppRoot.TrimEnd('\', '/'))) {
  Warn "参数里的 -AppRoot（$AppRoot）对不上，已自动改用：$resolvedRoot"
  $AppRootWasFallback = $true
}
$AppRoot = $resolvedRoot
Say ""
Say "== DSH 配置同步 / $Action =="
Say "仓库：$RepoRoot"

function Get-RepoState {
  # 不能直接 `& $git ... 2>$null`：$ErrorActionPreference='Stop' 下 native 命令往 stderr 写东西
  # 会被包成终止错误（脚本 94-98 行自己记的就是这条规律）。而空仓库上 `log -1` 必然写 fatal，
  # 于是新 init、还没第一个 commit 时 `sync.ps1 status` 直接崩。统一走 Get-GitText（cmd 转发看退出码）。
  $branch = (Get-GitText 'rev-parse --abbrev-ref HEAD').Text
  $head = (Get-GitText 'log -1 --oneline').Text
  $dirty = @((Get-GitText 'status --porcelain').Text -split "`r?`n" | Where-Object { $_ -and $_.Trim() })
  return [pscustomobject]@{ Branch = $branch; Head = $head; Dirty = $dirty.Count }
}

<#
  本脚本开着 $ErrorActionPreference='Stop'：native 命令只要往 stderr 写了东西就会变成终止错误。
  git 的很多"探询"命令（如查 upstream 不存在时）正是往 stderr 报 fatal，会直接把整个脚本打断。
  所以这类只想要结果的命令统一交给 cmd 转发，丢掉 stderr，只看退出码和标准输出。
#>
function Get-GitText([string]$ArgLine) {
  $cmdLine = '"' + $git + '" -C "' + $RepoRoot + '" ' + $ArgLine + ' 2>nul'
  $raw = & "$env:ComSpec" /c $cmdLine
  # 注意：命令没有输出时 $raw 是 AutomationNull，[string] 转出来是 $null 而不是 ""，
  # 后面 .Trim() 就崩。用数组 join 兜住。
  $text = (@($raw) -join '').Trim()
  return [pscustomobject]@{ Text = $text; Code = $LASTEXITCODE }
}

# 当前分支与它的上游（新机器上 origin 是插件后补的，upstream 可能不存在，push/pull 都要据此决定带不带 -u）
function Get-BranchUpstream {
  $b = (Get-GitText 'rev-parse --abbrev-ref HEAD').Text
  $u = Get-GitText 'rev-parse --abbrev-ref --symbolic-full-name "@{upstream}"'
  $up = if ($u.Code -eq 0 -and $u.Text) { $u.Text } else { $null }
  return [pscustomobject]@{ Branch = $b; Upstream = $up }
}

# 记下「上次与本仓库同步成功」的时刻，只写本机、不入库。
# 面板的「本机待推送」靠它当分水岭：会话/工作区资料写了新东西、但还没 capture 进仓库时，
# git status 是干净的，只看 git 会显示"一致"，把"本机有新内容没推"这件事藏起来。
function Write-SyncState([string]$Mode) {
  try {
    if (-not (Test-Path -LiteralPath $DshHome)) { New-Item -ItemType Directory -Path $DshHome -Force | Out-Null }
    $head = ''
    if ($git -and (Test-Path -LiteralPath (Join-Path $RepoRoot '.git'))) {
      try { $head = ((& $git -C $RepoRoot log -1 --format='%h' 2>$null) | Out-String).Trim() } catch {}
    }
    $state = [ordered]@{
      lastSyncAt = (Get-Date).ToString('o')
      mode       = $Mode
      repo       = $RepoRoot
      head       = $head
    }
    $text = ((($state | ConvertTo-Json -Depth 4) -replace "`r`n", "`n") + "`n")
    $null = Write-FileAtomic (Join-Path $DshHome 'config-sync-state.json') $text (New-Object Text.UTF8Encoding($false, $false))
  } catch {
    Warn ('写同步状态失败（不影响同步本身）：{0}' -f $_.Exception.Message)
  }
}

# git 的提交身份是**每台机器**一份：新机器上全局 user.name/email 往往是空的，
# 直接 commit 只会报 "Author identity unknown"，而 commit 的输出被 Out-Null 吞掉，
# 用户只看到「git commit 失败」，完全查不出原因（真实踩过）。
# 所以提交前先补仓库级身份：优先沿用已有配置，缺失才补一个能认出来的默认值。
function Save-BlockedRepoFile([string]$FullPath, [string]$RelPath, [string]$Kind) {
  # 门禁命中后不直接丢弃仓库镜像副本：先复制到 backups\blocked-<kind>-<stamp>\<rel> 留底，再从镜像移除（绝不上传）。
  if (-not $script:BlockedRepoStamp) { $script:BlockedRepoStamp = Get-Date -Format 'yyyyMMdd-HHmmss' }
  $bkRoot = Join-Path (Join-Path $DshHome 'backups') ('blocked-' + $Kind + '-' + $script:BlockedRepoStamp)
  $bk = Join-Path $bkRoot ([string]$RelPath)
  try {
    $parent = Split-Path -Parent $bk
    if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    Copy-Item -LiteralPath $FullPath -Destination $bk -Force
    Remove-Item -LiteralPath $FullPath -Force -ErrorAction SilentlyContinue
    return $bk
  } catch { return '' }
}

function Initialize-CommitIdentity {
  $name = (Get-GitText 'config user.name').Text
  $mail = (Get-GitText 'config user.email').Text
  if ($name -and $mail) { return }
  $fallbackName = if ($env:COMPUTERNAME) { $env:COMPUTERNAME } else { 'dsh-config-sync' }
  if (-not $name) {
    & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" config user.name "' + $fallbackName + '" 2>&1') | Out-Null
    Warn ("这台机器没设 git user.name，已给本仓库补上：{0}（只影响本仓库，可用 git config user.name 改）" -f $fallbackName)
  }
  if (-not $mail) {
    $fallbackMail = '{0}@localhost' -f ($fallbackName -replace '[^A-Za-z0-9\-_.]', '')
    & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" config user.email "' + $fallbackMail + '" 2>&1') | Out-Null
    Warn ("这台机器没设 git user.email，已给本仓库补上：{0}" -f $fallbackMail)
  }
}

# ---------- 冲突协调（pull 专用） ----------
<#
  pull 被本地文件挡住时，git 只甩一句 "would be overwritten by merge" 就 Aborting；
  旧做法是整仓库 reset 回拉取前 —— 但「失败 → 回滚 → 再失败」会原地打转
  （真实案例：B 机落后 8 个提交，每次快进上去又被回滚打回 84f05a0，十几轮都推不上去）。
  现在改成：不猜、不硬回滚，先把「谁跟云端撞了」算清楚 + 把本机那份备份好 + 写成清单，
  面板列出来让用户逐项选「用本机 / 用云端」；选完再跑一次 pull，由本脚本按选择落地。
#>

function Get-ConflictPath { return (Join-Path $DshHome 'sync-conflicts.json') }

function Read-ConflictFile {
  $p = Get-ConflictPath
  if (-not (Test-Path -LiteralPath $p)) { return $null }
  try { return (Get-Content -LiteralPath $p -Raw -Encoding utf8 | ConvertFrom-Json) } catch { return $null }
}

function Write-ConflictFile($obj) {
  $text = ((($obj | ConvertTo-Json -Depth 8) -replace "`r`n", "`n") + "`n")
  Write-FileAtomic (Get-ConflictPath) $text (New-Object Text.UTF8Encoding($false, $false))
}

<#
  git 在中文目录下的路径输出会被八进制转义（"workspace/DSH\347\240\264..."），
  PowerShell 捕获外部程序输出时还会再按 ANSI 转一次码 —— 直接读 $raw 得到的路径没法用来操作文件。
  所以凡是要「按路径干活」的查询，一律 core.quotepath=false + cmd 字节重定向到临时文件 + 按 UTF-8 读。
#>
function Read-GitLines([string]$ArgLine) {
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('dsh-sync-' + [guid]::NewGuid().ToString('N') + '.txt')
  $cmdLine = '"' + $git + '" -C "' + $RepoRoot + '" -c core.quotepath=false ' + $ArgLine + ' > "' + $tmp + '" 2>nul'
  & "$env:ComSpec" /c $cmdLine | Out-Null
  $code = $LASTEXITCODE
  $lines = @()
  if (Test-Path -LiteralPath $tmp) {
    try {
      $txt = [IO.File]::ReadAllText($tmp, (New-Object Text.UTF8Encoding($false, $false)))
      $lines = @($txt -split "`n" | ForEach-Object { $_.TrimEnd("`r") } | Where-Object { $_ -ne '' })
    } catch { $lines = @() }
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  }
  return [pscustomobject]@{ Lines = $lines; Code = $code }
}

# 取云端某版本文件的内容（文本）；取不到返回 $null
function Get-BlobText([string]$Spec) {
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('dsh-blob-' + [guid]::NewGuid().ToString('N') + '.txt')
  $cmdLine = '"' + $git + '" -C "' + $RepoRoot + '" show "' + $Spec + '" > "' + $tmp + '" 2>nul'
  & "$env:ComSpec" /c $cmdLine | Out-Null
  $code = $LASTEXITCODE
  $text = $null
  if ($code -eq 0 -and (Test-Path -LiteralPath $tmp)) {
    try { $text = [IO.File]::ReadAllText($tmp, (New-Object Text.UTF8Encoding($false, $false))) } catch { $text = $null }
  }
  if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  return $text
}

function Test-BinaryPath([string]$Path) {
  $ext = [IO.Path]::GetExtension($Path).ToLowerInvariant()
  return ($ext -in @('.zstd', '.zip', '.tgz', '.gz', '.png', '.jpg', '.jpeg', '.db', '.sqlite', '.bin', '.exe', '.dll', '.node', '.pdf', '.ico', '.wav', '.mp4'))
}

# ---------- 冲突备份目录：命名、本机/云端两份副本 ----------
# 目录名带中英说明，打开 ~\.dsh\backups 一眼能看出这份是什么；
# 本机版与云端版分目录存放，面板对两边都能单独还原。
$ConflictBackupSuffix = '拉取冲突-Pull-conflict'
$ConflictLocalDirName = '本机-Local'
$ConflictCloudDirName = '云端-Cloud'
$ConflictReadmeName = '说明-README.txt'
$ConflictSnapshotName = '清单-Conflicts.json'

function Get-LocalCopyDir([string]$BackupDir) {
  $new = Join-Path $BackupDir $ConflictLocalDirName
  if (Test-Path -LiteralPath $new) { return $new }
  $old = Join-Path $BackupDir 'files'   # 0.3.17 最早那版用的目录名
  if (Test-Path -LiteralPath $old) { return $old }
  return $new
}

function Get-CloudCopyDir([string]$BackupDir) {
  $new = Join-Path $BackupDir $ConflictCloudDirName
  if (Test-Path -LiteralPath $new) { return $new }
  $old = Join-Path $BackupDir 'files-cloud'
  if (Test-Path -LiteralPath $old) { return $old }
  return $new
}

<#
  把 git 里的某个 blob（ref:path）按字节原样落盘。
  不能用 Get-Content/Set-Content 中转 —— .zstd/.tgz 这类二进制会被转码写坏；
  这里走 cmd 的 > 重定向（与 Read-GitLines 同一套），写完核对字节数。
#>
function Save-BlobToFile([string]$Spec, [string]$DstPath, [int64]$ExpectSize = -1) {
  $dir = Split-Path -Parent $DstPath
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $cmdLine = '"' + $git + '" -C "' + $RepoRoot + '" cat-file blob "' + $Spec + '" > "' + $DstPath + '" 2>nul'
  & "$env:ComSpec" /c $cmdLine | Out-Null
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $DstPath)) { return $false }
  if ($ExpectSize -ge 0) {
    try { if ((Get-Item -LiteralPath $DstPath -Force).Length -ne $ExpectSize) { return $false } } catch { return $false }
  }
  return $true
}

function Write-ConflictReadme([string]$BackupDir, $Report) {
  $lines = @(
    'DSH 配置同步 —— 拉取冲突备份',
    'DSH config sync — pull conflict backup',
    '',
    ('生成时间 / Created at        : ' + $Report.at),
    ('仓库目录 / Repo directory    : ' + $Report.repo),
    ('同步前 HEAD / HEAD before    : ' + $Report.head),
    ('云端引用 / Remote ref        : ' + $Report.remote),
    ('云端 HEAD / Remote head      : ' + $Report.remoteHead),
    ('冲突条目 / Conflicting files : ' + @($Report.items).Count),
    '',
    '目录里有什么 / What is inside',
    ('  ' + $ConflictLocalDirName + '\      每个冲突文件的「本机版本」（冲突发生时工作区的原始内容）'),
    ('  ' + $ConflictCloudDirName + '\      每个冲突文件的「云端版本」（git show ' + $Report.remote + ':<路径>）'),
    ('  ' + $ConflictSnapshotName + '   本次冲突清单快照（JSON，含每项当时的选择）'),
    ('  说明-README.txt             本文件（中英双语）'),
    '',
    '两种副本都在这里，结构与本机仓库一一对应（相对路径相同）。',
    'Both copies are kept here, mirroring the repo layout (same relative paths).',
    '',
    '怎么还原 / How to restore',
    '  面板 / Panel：配置同步 → 同步冲突 → 展开任一项 → 「还原本机副本」或「还原云端副本」。',
    '                Config sync → Sync conflicts → expand a row → "Restore local copy" / "Restore cloud copy".',
    '  命令行 / CLI：把本目录里对应副本复制回仓库的同名路径即可。',
    '                Copy the corresponding file from this folder back to the same path in the repo.',
    '',
    '还原任意一份都不会删除另一份，也不改写 git 历史。',
    'Restoring one never deletes the other and never rewrites git history.',
    '',
    '条目明细 / Files'
  )
  foreach ($it in @($Report.items)) {
    $lines += ('  ' + $it.path + '  [' + $it.kind + ']  本机/Local ' + $it.localSize + 'B（备份 ' + $it.localSaved + '）  云端/Cloud ' + $it.remoteSize + 'B（备份 ' + $it.cloudSaved + '）')
  }
  $text = (($lines -join "`r`n") + "`r`n")
  [IO.File]::WriteAllText((Join-Path $BackupDir $ConflictReadmeName), $text, (New-Object Text.UTF8Encoding($false, $false)))
}

function Get-PreviewText([string]$Text, [int]$Max = 1500) {
  if ($null -eq $Text) { return '' }
  if ($Text.Length -eq 0) { return '' }
  # 二进制内容不往 JSON 里塞：含 NUL 就整体放弃预览
  if ($Text.IndexOf([char]0) -ge 0) { return '' }
  if ($Text.Length -gt $Max) { return ($Text.Substring(0, $Max) + "`n…[已截断，原文共 " + $Text.Length + " 字符]") }
  return $Text
}

<#
  算出「本地会被云端覆盖、因而挡住快进」的文件，落一份备份 + 清单 JSON，返回条目数（0 = 没冲突）。
  只认 ff 可行的场景：本地领先远端时不叫冲突，那是另一回事（pull --ff-only 会明确报 not possible to fast-forward）。
#>
function New-ConflictReport([string]$RemoteRef, [string]$HeadBefore) {
  $cloud = @((Read-GitLines ('diff --name-only HEAD ' + $RemoteRef)).Lines)
  if ($cloud.Count -eq 0) { return 0 }
  $untracked = @((Read-GitLines 'ls-files --others --exclude-standard').Lines)
  $modified = @((Read-GitLines 'diff --name-only').Lines)
  $remoteHead = (Get-GitText ('rev-parse --short ' + $RemoteRef)).Text

  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $backupDir = Join-Path (Join-Path $DshHome 'backups') ('conflict-' + $stamp + '-' + $ConflictBackupSuffix)
  $localDir = Join-Path $backupDir $ConflictLocalDirName
  $cloudDir = Join-Path $backupDir $ConflictCloudDirName
  $items = @()
  foreach ($rel in $cloud) {
    $isUntracked = ($untracked -contains $rel)
    $isModified = ($modified -contains $rel)
    if (-not ($isUntracked -or $isModified)) { continue }
    $full = Join-Path $RepoRoot $rel
    $kind = 'modified'
    if ($isUntracked) { $kind = 'untracked' }
    $localSize = 0
    $localSaved = $false
    if (Test-Path -LiteralPath $full) {
      try { $localSize = (Get-Item -LiteralPath $full -Force).Length } catch { $localSize = 0 }
      $dst = Join-Path $localDir $rel
      New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force | Out-Null
      Copy-Item -LiteralPath $full -Destination $dst -Force
      try { $localSaved = ((Get-Item -LiteralPath $dst -Force).Length -eq $localSize) } catch { $localSaved = $false }
      if (-not $localSaved) { Warn ('本机副本备份校验失败：' + $rel + '（这一项只能用云端副本）') }
    }
    $remoteSize = 0
    $sz = (Get-GitText ('cat-file -s "' + $RemoteRef + ':' + $rel + '"')).Text
    if ($sz -match '^\d+$') { $remoteSize = [int64]$sz }
    # 云端也留一份，且必须字节原样：Save-BlobToFile 走 cmd 重定向，不经 PowerShell 转码
    $cloudSaved = Save-BlobToFile ($RemoteRef + ':' + $rel) (Join-Path $cloudDir $rel) $remoteSize
    if (-not $cloudSaved) { Warn ('云端副本备份失败：' + $rel + '（这一项只能用本机副本）') }
    $binary = Test-BinaryPath $rel
    $localPreview = ''
    $remotePreview = ''
    if (-not $binary) {
      if (Test-Path -LiteralPath $full) {
        try { $localPreview = Get-PreviewText ([IO.File]::ReadAllText($full, (New-Object Text.UTF8Encoding($false, $false))) ) } catch { $localPreview = '' }
      }
      $remotePreview = Get-PreviewText (Get-BlobText ($RemoteRef + ':' + $rel))
    }
    $items += [ordered]@{
      path          = $rel
      kind          = $kind
      localSize     = $localSize
      remoteSize    = $remoteSize
      binary        = $binary
      localPreview  = $localPreview
      remotePreview = $remotePreview
      localSaved    = $localSaved
      cloudSaved    = $cloudSaved
      choice        = ''
    }
  }
  if ($items.Count -eq 0) { return 0 }
  $report = [ordered]@{
    at         = (Get-Date).ToString('o')
    repo       = $RepoRoot
    head       = $HeadBefore
    remote     = $RemoteRef
    remoteHead = $remoteHead
    backupDir  = $backupDir
    items      = $items
  }
  Write-ConflictFile $report
  Write-ConflictReadme $backupDir $report
  # 清单本身留一份在备份目录里，事后能核对「当时给了哪些选项、选了哪边」
  try { [IO.File]::Copy((Get-ConflictPath), (Join-Path $backupDir $ConflictSnapshotName), $true) } catch { }
  return $items.Count
}

<#
  按清单里的 choice 落地：
    cloud —— 删掉工作区那份（备份已在 conflict-<ts>\files），让云端版本能落地
    local —— 同样先删（已备份）；pull 成功后由 Restore-LocalKept 写回，成为本地改动，下次 push 带上
    ''    —— 没选，保持原样（这次 pull 仍会被它挡住）
  只删普通文件：目录/链接不动，避免误删整棵会话树。
#>
function Resolve-ConflictChoices($Report) {
  $items = @($Report.items)
  # 先整批校验：任何 merge 项缺合并文件或含冲突标记都直接拒绝，绝不先删一半本机文件再报未选
  foreach ($it in $items) {
    if ([string]$it.choice -ne 'merge') { continue }
    $mp = Join-Path $Report.backupDir ('合并-Merged\' + [string]$it.path)
    $ok = $false
    if (Test-Path -LiteralPath $mp) {
      try {
        $mt = [IO.File]::ReadAllText($mp)
        $ok = ($mt.Trim().Length -gt 0) -and ($mt -notmatch '(?m)^<{7,}\s') -and ($mt -notmatch '(?m)^>{7,}\s')
      } catch { $ok = $false }
    }
    if (-not $ok) {
      Warn ("合并结果缺失、为空或含冲突标记，拒绝应用：{0}（请在面板重新预览合并）" -f $it.path)
      return [pscustomobject]@{ Cloud = 0; Local = 0; Merge = 0; Pending = $items.Count }
    }
  }
  $cloud = 0; $local = 0; $merge = 0; $pending = 0
  foreach ($it in $items) {
    $choice = [string]$it.choice
    $full = Join-Path $RepoRoot $it.path
    if ($choice -eq 'cloud' -or $choice -eq 'local' -or $choice -eq 'merge') {
      if (Test-Path -LiteralPath $full) {
        try {
          $info = Get-Item -LiteralPath $full -Force
          if (-not $info.PSIsContainer) { Remove-Item -LiteralPath $full -Force }
        } catch { Warn ('清不掉：' + $it.path + ' — ' + $_.Exception.Message) }
      }
      if ($choice -eq 'cloud') { $cloud++ } elseif ($choice -eq 'local') { $local++ } else { $merge++ }
    } else { $pending++ }
  }
  return [pscustomobject]@{ Cloud = $cloud; Local = $local; Merge = $merge; Pending = $pending }
}

function Restore-MergedKept($Report) {
  $n = 0
  foreach ($it in @($Report.items)) {
    if ([string]$it.choice -ne 'merge') { continue }
    $src = Join-Path $Report.backupDir ('合并-Merged\' + [string]$it.path)
    if (-not (Test-Path -LiteralPath $src)) { continue }
    $dst = Join-Path $RepoRoot $it.path
    New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force | Out-Null
    Copy-Item -LiteralPath $src -Destination $dst -Force
    $n++
  }
  return $n
}

function Restore-LocalKept($Report) {
  $n = 0
  foreach ($it in @($Report.items)) {
    if ([string]$it.choice -ne 'local') { continue }
    $src = Join-Path (Get-LocalCopyDir $Report.backupDir) $it.path
    if (-not (Test-Path -LiteralPath $src)) { continue }
    $dst = Join-Path $RepoRoot $it.path
    New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force | Out-Null
    Copy-Item -LiteralPath $src -Destination $dst -Force
    $n++
  }
  return $n
}

function Get-NodeExeForWebdav {
  foreach ($c in @(
    (Join-Path $AppRoot 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'),
    (Join-Path $AppRoot 'resources\runtime\bin\node.exe'),
    (Join-Path $AppRoot 'resources\runtime\node.exe')
  )) {
    if ($c -and (Test-Path -LiteralPath $c)) { return $c }
  }
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Find-WebdavScript {
  foreach ($c in @(
    (Join-Path $PSScriptRoot 'webdav.mjs'),
    (Join-Path $RepoRoot 'webdav.mjs')
  )) {
    if ($c -and (Test-Path -LiteralPath $c)) { return $c }
  }
  return $null
}

# 往 .git\info\exclude 追加一条排除规则（幂等）。
# 坑：Add-Content -Encoding utf8 在文件不存在时会写 UTF-8 BOM（PS 5.1 实测首字节 239,187,191），
# BOM 紧贴第一条规则，git 就认不出 `/路径` —— 症状是「只有第一条排除永远不生效」，
# 含令牌/超限文件每轮被 git add -A 重新收进索引，只能靠门禁每轮再 reset 兜一次。
# 这里统一用不带 BOM 的 UTF8 追加，并把旧版本留下的 BOM 去掉。
function Add-GitExcludeEntry([string]$RelPath) {
  $excludeFile = Join-Path $RepoRoot '.git\info\exclude'
  $excludeDir = Split-Path -Parent $excludeFile
  if (-not (Test-Path -LiteralPath $excludeDir)) { New-Item -ItemType Directory -Path $excludeDir -Force | Out-Null }
  $exLine = '/' + ([string]$RelPath).Replace([string][char]92, '/')
  $enc = New-Object Text.UTF8Encoding($false)
  # 注意：不能用 [IO.File]::ReadAllText —— StreamReader 会自动吃掉 UTF-8 BOM，
  # 于是"去掉历史 BOM"那段永远不生效。必须按字节判断首三字节。
  $bytes = if (Test-Path -LiteralPath $excludeFile) { [IO.File]::ReadAllBytes($excludeFile) } else { [byte[]]@() }
  $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
  $cur = [Text.Encoding]::UTF8.GetString($bytes)
  if ($cur.Length -gt 0 -and $cur[0] -eq [char]0xFEFF) { $cur = $cur.Substring(1) }
  if ($hasBom) { [IO.File]::WriteAllText($excludeFile, $cur, $enc) }
  if ($cur -notmatch [regex]::Escape($exLine)) {
    [IO.File]::AppendAllText($excludeFile, $exLine + "`r`n", $enc)
  }
}

# 清除 .git/info/exclude 里已写入的执行体误排除规则（精确匹配整行 '/<rel>'，不动其他条目，统一无 BOM UTF-8）
function Remove-GitExcludeEntries([string[]]$RelPaths) {
  if (-not $RelPaths -or $RelPaths.Count -eq 0) { return }
  $excludeFile = Join-Path $RepoRoot '.git\info\exclude'
  if (-not (Test-Path -LiteralPath $excludeFile)) { return }
  $bytes = [IO.File]::ReadAllBytes($excludeFile)
  $cur = [Text.Encoding]::UTF8.GetString($bytes)
  if ($cur.Length -gt 0 -and $cur[0] -eq [char]0xFEFF) { $cur = $cur.Substring(1) }
  $want = @{}
  foreach ($r in $RelPaths) {
    $clean = ([string]$r).Replace('\', '/').TrimStart('/')
    if ($clean) { $want['/' + $clean] = $true }
  }
  $keep = New-Object System.Collections.ArrayList
  $changed = $false
  foreach ($line in ($cur -split "`r?`n")) {
    $norm = $line.Trim()
    if ($want.ContainsKey($norm)) { $changed = $true; continue }
    [void]$keep.Add($line)
  }
  if (-not $changed) { return }
  while ($keep.Count -gt 0 -and [string]::IsNullOrWhiteSpace($keep[$keep.Count - 1])) { $keep.RemoveAt($keep.Count - 1) }
  $textOut = if ($keep.Count -gt 0) { ($keep -join "`r`n") + "`r`n" } else { '' }
  [IO.File]::WriteAllText($excludeFile, $textOut, (New-Object Text.UTF8Encoding($false)))
}

function Invoke-WebdavAction([string]$SubCmd) {
  $nodeExe = Get-NodeExeForWebdav
  if (-not $nodeExe) { Die "找不到 node.exe，无法执行 WebDAV 同步（请确认客户端完整或已安装 Node.js）。" }
  $script = Find-WebdavScript
  if (-not $script) { Die "找不到 webdav.mjs，无法执行 WebDAV 同步。" }
  $eap = $ErrorActionPreference
  $eapRestored = $false
  try {
    $ErrorActionPreference = 'Continue'
    if ($SubCmd -eq 'probe') {
      $out = (& $nodeExe $script $SubCmd -DshHome $DshHome -RepoRoot $RepoRoot 2>&1 | Out-String)
      $ErrorActionPreference = $eap
      $eapRestored = $true
      $line = ($out -split "`r?`n" | Where-Object { $_.Trim().StartsWith('{') } | Select-Object -Last 1)
      if (-not $line) { return [pscustomobject]@{ ok = $false; error = ($out.Trim()) } }
      try { return ($line | ConvertFrom-Json) } catch { return [pscustomobject]@{ ok = $false; error = ($out.Trim()) } }
    }
    & $nodeExe $script $SubCmd -DshHome $DshHome -RepoRoot $RepoRoot 2>&1 | ForEach-Object {
      $l = [string]$_
      if ($l -and $l.Trim()) { Say ('  ' + $l.TrimEnd()) }
    }
    $code = $LASTEXITCODE
  } finally {
    # 必须 finally 恢复：以前只在线性路径上恢复，一旦 & $nodeExe 抛错或脚本被删，
    # 整个进程后续都停在 Continue —— 后面的 Die 之外的真错误不再终止，同步会带着错误继续跑。
    if (-not $eapRestored) { $ErrorActionPreference = $eap }
  }
  if ($code -ne 0) { Die ("WebDAV $SubCmd 失败（退出码 $code）。") }
}

# ---------- status ----------
if ($Action -eq 'status') {
  if ($UseWebdav) {
    Say ("传输方式：WebDAV（{0} / {1}）" -f $SyncSettings.webdavUrl, $(if ($SyncSettings.webdavDir) { $SyncSettings.webdavDir } else { 'dsh-config-sync' }))
    $wp = Invoke-WebdavAction 'probe'
    if ($wp.ok) { Ok ("WebDAV 已连通（云端 {0} 项）" -f [int]$wp.files) }
    else { Warn ("WebDAV 探测失败：{0}" -f $wp.error) }
  }
  if ($git -and (Test-Path -LiteralPath (Join-Path $RepoRoot '.git'))) {
    $st = Get-RepoState
    Say "分支：$($st.Branch)"
    Say "HEAD：$($st.Head)"
    if ($st.Dirty -eq 0) { Ok "工作区干净" } else { Warn "工作区有 $($st.Dirty) 项未提交" }
  } elseif (-not $UseWebdav) {
    Warn "目录还没有 .git：$RepoRoot"
  }
  $app = Get-HostAppVersion $AppRoot
  $contract = $null
  $contractDoc = $null
  $cp = Join-Path $RepoRoot 'profile\host-contract.json'
  if (Test-Path -LiteralPath $cp) {
    try { $contractDoc = Get-Content -LiteralPath $cp -Raw -Encoding utf8 | ConvertFrom-Json } catch { $contractDoc = $null }
  }
  if ($contractDoc) {
    # 老格式契约（缺 electronVersion / platforms）不当基准：上游时期它可能把 Electron 版本写进 appVersion，
    # 拿它比会一直报「版本不一致」。这种契约按「待重写」处理，不吓用户。
    if (Test-ContractStale $contractDoc $app) {
      Warn "仓库契约需要按本机版本重写（下一次推送会重写）"
    } else {
      $contract = [string]$contractDoc.appVersion
    }
  }
  if ($app -and $contract) {
    if ($app -eq $contract) { Ok "版本一致：app = $app" }
    else { Warn "版本不一致：本机 app = $app，仓库契约 = $contract（pull 会保留本机启动配置，其余可移植内容继续同步）" }
  } elseif (-not $app) {
    Warn ("读不到本机 app 版本（{0}）：无法做版本校验" -f 'resources\app\package.json / app.asar')
  }
  $pkg = Join-Path $RepoRoot 'profile\package.json'
  if (Test-Path -LiteralPath $pkg) {
    $b = @((Get-Content -LiteralPath $pkg -Raw -Encoding utf8 | ConvertFrom-Json).dsh.profile.bundles)
    Say "仓库 bundle 清单：$($b.Count) 项（其中实验性 $(@($b | Where-Object { $_ -like '@deepseek-ai/dsh-experimental-*' }).Count) 项）"
  }
  Say ""
  return
}

# ---------- 公共：判断 DSH 是否在跑（push 抓配置前提醒，pull 铺配置前必须退出） ----------
function Test-DshRunning {
  return [bool](Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
}

# ---------- 公共：仓库还没克隆时自己拉下来（新机器只装了插件的情况） ----------
<#
  插件在「本机仓库」里配的路径可能是新建的空目录、甚至还不存在（新机器还没 clone）。
  这里做首次初始化：建目录 → git init → 补 origin（地址取插件设置里的云端仓库）→ fetch → 切到 main。
  用 init+fetch+checkout 而不是 git clone，是因为目录里已经躺着插件生成的 同步-*.cmd，
  clone 会拒绝非空目录；这些 .cmd 不在版本库里，checkout 不会动它们。
#>
# 云端地址：插件设置里那份（面板保存的就是它）。读不到返回空串，由调用方决定怎么报。
function Get-SettingsRemoteUrl {
  $settingsFile = Join-Path $DshHome 'dsh-config-sync.json'
  if (-not (Test-Path -LiteralPath $settingsFile)) { return '' }
  try {
    $obj = Get-Content -LiteralPath $settingsFile -Raw -Encoding utf8 | ConvertFrom-Json
    if ($obj.remoteUrl) { return [string]$obj.remoteUrl }
  } catch { }
  return ''
}

<#
  云端仓库有几个分支：0 = 空仓库（还没推过任何东西），-1 = 连不上/没配地址（判不了）。
  只服务一处判断：本机还是空目录时，云端到底有没有东西可拉 —— 没有就允许「初始化推送」。
  用 ls-remote 而不是 fetch：纯查询，不写本地 refs，失败也不留半截状态。
#>
function Get-RemoteHeads([string]$RemoteUrl) {
  if (-not $RemoteUrl) { return -1 }
  $line = '"' + $git + '" ls-remote --heads "' + $RemoteUrl + '" 2>&1'
  $out = (@(& "$env:ComSpec" /c $line) -join "`n")
  if ($LASTEXITCODE -ne 0) { return -1 }
  return @($out -split "`n" | Where-Object { $_ -match 'refs/heads/' }).Count
}

function Get-OversizedHistory([long]$Limit) {
  # 全量扫 HEAD 的树，返回超过 Limit 的 blob。5 万文件的仓库约 20s，只在首次/被拒/手动 -ScanHistory 时跑。
  # ls-tree 的路径同样会因 quotepath 被八进制转义，走 Read-GitLines 拿真实路径（-l 不会破坏 tab 分隔）
  $res = @()
  $out = @((Read-GitLines 'ls-tree -r -l HEAD').Lines)
  foreach ($line in $out) {
    if ($line -match '^\d+\s+blob\s+[0-9a-f]+\s+(\d+)\t(.+)$') {
      $sz = [long]$Matches[1]
      if ($sz -ge $Limit) { $res += [pscustomobject]@{ Rel = [string]$Matches[2]; Bytes = $sz } }
    }
  }
  # 注意：不能写 `return ,$res` —— 空结果会被包成「含 1 个空元素」的数组，
  # 调用方 @(...) 之后 Count 变成 1，于是空仓库会误报「历史里有 1 个超限文件（0.0 MB）」。
  return $res
}

function Get-RemoteFileCount([string]$RemoteUrl, [int]$Heads = -2) {
  # 「云端有没有可拉的内容」不能看分支数：远端 main 还在、树被删空了，照样是个空仓库。
  # 真判据是分支树里的文件数。做法：临时 bare 仓库浅取一次再 ls-tree，探完删掉，不碰用户仓库。
  # 返回 -1 = 判不了（连不上/认证失败/没配地址）。
  if (-not $RemoteUrl) { return -1 }
  $h = if ($Heads -eq -2) { Get-RemoteHeads $RemoteUrl } else { $Heads }
  if ($h -lt 0) { return -1 }
  if ($h -eq 0) { return 0 }
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('dcs-probe-' + [Guid]::NewGuid().ToString('N').Substring(0, 10))
  try {
    & "$env:ComSpec" /c ('"' + $git + '" init --bare --quiet "' + $tmp + '" 2>&1') | Out-Null
    if ($LASTEXITCODE -ne 0) { return -1 }
    # 优先只取树对象（partial clone）；远端不认就退回普通浅取
    $line = '"' + $git + '" -C "' + $tmp + '" fetch --depth 1 --no-tags --filter=blob:none "' + $RemoteUrl + '" HEAD 2>&1'
    & "$env:ComSpec" /c $line | Out-Null
    if ($LASTEXITCODE -ne 0) {
      $line = '"' + $git + '" -C "' + $tmp + '" fetch --depth 1 --no-tags "' + $RemoteUrl + '" HEAD 2>&1'
      & "$env:ComSpec" /c $line | Out-Null
      if ($LASTEXITCODE -ne 0) { return -1 }
    }
    $treeLine = '"' + $git + '" -C "' + $tmp + '" ls-tree -r --name-only FETCH_HEAD 2>nul'
    $out = (@(& "$env:ComSpec" /c $treeLine) -join "`n")
    return @($out -split "`n" | Where-Object { $_ -and ([string]$_).Trim() }).Count
  } finally {
    if (Test-Path -LiteralPath $tmp) { try { Remove-Item -LiteralPath $tmp -Recurse -Force } catch { } }
  }
}

<#
  初始化推送：本机空目录 + 云端空仓库，把本机配置当作仓库的初始内容推上去。
  骨架要一起带进仓库 —— 历史仓库本来就有 apply.ps1 / capture.ps1 / dsh-sync-common.ps1 这几份副本，
  少拷了它们，远端就变成「只有 settings 没有执行体」的半截仓库，另一台 pull 下来跑不起来。
  profile\host-contract.json 用本机客户端版本生成（apply 靠它校验两端版本，缺了只会跳过校验）。
#>
function Initialize-RepoSkeleton {
  if (-not (Test-Path -LiteralPath $RepoRoot)) { New-Item -ItemType Directory -Path $RepoRoot -Force | Out-Null }
  $copied = 0
  # 与 ensureRepoRunner 共用同一份执行体清单：包含 extra-rules.mjs 等全部 .mjs 依赖模块与 tools/ 工具，
  # 保证全新空仓库由 Windows 首次初始化推送时，拉取端运行仓库内 sync-engine.mjs 不缺模块。
  foreach ($n in (Get-SyncRepoRunnerFiles)) {
    $src = Join-Path $PSScriptRoot $n
    if (Test-Path -LiteralPath $src) {
      $dst = Join-Path $RepoRoot $n
      $dstDir = Split-Path -Parent $dst
      if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
      Copy-Item -LiteralPath $src -Destination $dst -Force
      $copied++
    }
  }
  if ($copied -gt 0) { Ok "已写入仓库骨架：$copied 个执行体模块（含 .mjs 依赖模块与 tools）" }

  $contractPath = Join-Path $RepoRoot 'profile\host-contract.json'
  if (-not (Test-Path -LiteralPath $contractPath)) {
    # 版本必须取「客户端 app 版本」——Get-HostAppVersion 会读 resources\app\package.json，
    # 读不到再从 app.asar 里解 dsh/package.json。
    # 旧写法自己找一套回退：先 resources\app\package.json，再 <AppRoot>\version。
    # 但这台安装根本没有 resources\app\package.json，<AppRoot>\version 是 **Electron** 版本（实测 44.7.0），
    # 于是「首次推送」把契约写成 Electron 版本，另一台按 app 版本比对永远不一致，pull 被永久拒绝。
    $ver = Get-HostAppVersion $AppRoot
    if ($ver) {
      $dir = Join-Path $RepoRoot 'profile'
      if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
      # 写现代形状（带 electronVersion）：apply.ps1 / contract.mjs 把「缺 electronVersion 的契约」判为老格式并忽略，
      # 只写 appVersion 会让两端都以为「仓库没有契约」。
      $text = ("{`n  `"appVersion`": `"$ver`",`n  `"electronVersion`": `"$(Get-HostElectronVersion $AppRoot)`"`n}`n" -replace "`r`n", "`n")
      Write-FileAtomic $contractPath $text (New-Object Text.UTF8Encoding($false, $false))
      Ok "已写入版本契约：$ver"
    } else {
      Warn "读不到本机客户端版本，跳过 profile\host-contract.json（另一台 pull 时会跳过版本校验）"
    }
  }
}

function Initialize-EmptyRepo([string]$RemoteUrl) {
  if (-not $RemoteUrl) {
    Die ("本机仓库还是空的（$RepoRoot），也没读到云端仓库地址：" +
      "请先在面板「云端仓库」里填好地址并保存，再重跑本脚本。")
  }
  if (-not (Test-Path -LiteralPath $RepoRoot)) { New-Item -ItemType Directory -Path $RepoRoot -Force | Out-Null }
  Say ""
  Say "== 初始化仓库（首次推送） =="
  Say "  目录：$RepoRoot"
  Say "  云端：$RemoteUrl（空仓库）"
  if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot '.git'))) {
    $initLine = '"' + $git + '" -C "' + $RepoRoot + '" init --initial-branch=main 2>&1'
    & "$env:ComSpec" /c $initLine | Out-Null
    if ($LASTEXITCODE -ne 0) {
      & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" init 2>&1') | Out-Null
      if ($LASTEXITCODE -ne 0) { Die "git init 失败：$RepoRoot" }
    }
  }
  $originUrl = (@(& "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" remote get-url origin 2>nul')) -join '').Trim()
  if ($originUrl) {
    & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" remote set-url origin "' + $RemoteUrl + '" 2>&1') | Out-Null
  } else {
    & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" remote add origin "' + $RemoteUrl + '" 2>&1') | Out-Null
  }
  if ($LASTEXITCODE -ne 0) { Die "给仓库加 origin 失败：$RemoteUrl" }

  Initialize-RepoSkeleton
  Ok "已初始化空仓库并指向 origin"
}

function Initialize-RepoIfNeeded {
  $gitDir = Join-Path $RepoRoot '.git'
  if ((Test-Path -LiteralPath $gitDir) -and (Test-Path -LiteralPath (Join-Path $RepoRoot 'sync.ps1'))) { return }
  $remote = Get-SettingsRemoteUrl
  if (-not (Test-Path -LiteralPath $RepoRoot)) { New-Item -ItemType Directory -Path $RepoRoot -Force | Out-Null }
  if (-not (Test-Path -LiteralPath $gitDir)) {
    if (-not $remote) { Die ("本机还没有仓库（$RepoRoot），也没读到云端仓库地址：" +
      "请先在插件面板「云端仓库」里填好地址并保存，再重跑本脚本。") }
    Say ""
    Say "== 首次初始化仓库 =="
    Say "  目录：$RepoRoot"
    Say "  云端：$remote"
    # 注意：本脚本 ErrorActionPreference=Stop，git 往 stderr 写的正常提示会被包成终止错误，
    # 所以每一步都交给 cmd 转发，只看退出码（和 Get-GitText 同一套做法）。
    $initLine = '"' + $git + '" -C "' + $RepoRoot + '" init --initial-branch=main 2>&1'
    & "$env:ComSpec" /c $initLine | Out-Null
    if ($LASTEXITCODE -ne 0) {
      & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" init 2>&1') | Out-Null
      if ($LASTEXITCODE -ne 0) { Die "git init 失败：$RepoRoot" }
    }
    $originUrl = (@(& "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" remote get-url origin 2>nul')) -join '').Trim()
    if ($originUrl) {
      & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" remote set-url origin "' + $remote + '" 2>&1') | Out-Null
    } else {
      & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" remote add origin "' + $remote + '" 2>&1') | Out-Null
    }
    if ($LASTEXITCODE -ne 0) { Die "给仓库加 origin 失败：$remote" }
    Ok "已初始化空仓库并指向 origin"
  }
  Say ""
  Say "== 从云端拉取仓库内容 =="
  & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" fetch origin 2>&1') | Write-Host
  if ($LASTEXITCODE -ne 0) { Die ("git fetch 失败：连不上远端或认证有问题（" + (Get-RemoteAuthHint $remote) + "，再重跑）。") }
  $branchName = 'main'
  $heads = (@(& "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" ls-remote --heads origin 2>nul')) -join "`n")
  if ($heads -notmatch 'refs/heads/main') {
    $first = ($heads -split "`n" | Where-Object { $_ -match 'refs/heads/' } | Select-Object -First 1)
    if ($first -and $first -match 'refs/heads/(.+)$') { $branchName = $Matches[1].Trim() }
  }
  & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" checkout -B ' + $branchName + ' origin/' + $branchName + ' 2>&1') | Write-Host
  if ($LASTEXITCODE -ne 0) { Die "从 origin/$branchName 检出失败（原因见上面的 git 输出）。" }
  Ok "仓库已就位：$RepoRoot（分支 $branchName）"
}

# ---------- push ----------
if ($Action -eq 'push') {
  if ($UseWebdav) {
    $repoReady = (Test-Path -LiteralPath (Join-Path $RepoRoot 'apply.ps1')) -and (Test-Path -LiteralPath (Join-Path $RepoRoot 'profile\package.json'))
    if (-not $repoReady) {
      if (Test-Path -LiteralPath $RepoRoot) {
        $stray = @(Get-ChildItem -LiteralPath $RepoRoot -Force |
          Where-Object { -not $_.Name.StartsWith('.') -and $_.Name -notmatch '^同步-[\s\S]*\.(cmd|sh)$' })
        if ($stray.Count -gt 0) {
          $isSyncRepo = (Test-Path -LiteralPath (Join-Path $RepoRoot 'dsh-sync-common.ps1')) -or
                        (Test-Path -LiteralPath (Join-Path $RepoRoot 'sync.ps1')) -or
                        (Test-Path -LiteralPath (Join-Path $RepoRoot 'capture.ps1'))
          if (-not $isSyncRepo) {
            Warn ("这个目录不是空的（{0} 项：{1}），也不像 dsh-config 仓库：{2}" -f `
              $stray.Count, (($stray | Select-Object -First 3 | ForEach-Object { $_.Name }) -join '、'), $RepoRoot)
            Die "已停止（未抓取、未上传）。请在面板「本机仓库」里重新设路径。"
          }
        }
      }
      $wp = Invoke-WebdavAction 'probe'
      if (-not $wp.ok) {
        Warn ("连不上 WebDAV（{0}）：{1}" -f $SyncSettings.webdavUrl, $wp.error)
        Die "已停止（未抓取、未上传）。请先在 WebDAV 卡里确认地址/凭据能连通，再重跑。"
      }
      if ([int]$wp.files -gt 0) {
        Warn ("云端 WebDAV 已经有内容（{0} 项）：本机还是空的，应该先拉取，而不是推送" -f [int]$wp.files)
        Die "已停止（未抓取、未上传）。请先执行「立即拉取」。"
      }
      Say ""
      Say "== 初始化仓库（WebDAV 首次推送） =="
      Say "  目录：$RepoRoot"
      Say ("  云端：{0} / {1}" -f $SyncSettings.webdavUrl, $(if ($SyncSettings.webdavDir) { $SyncSettings.webdavDir } else { 'dsh-config-sync' }))
      Initialize-RepoSkeleton
    }
    if ((Test-DshRunning) -and (-not $Force)) {
      Warn "检测到 DeepSeek Harness 在运行：capture 可能抓到写了一半的配置"
      Warn "建议完全退出（含托盘）后重跑；确认要继续可加 -Force"
      Die "已停止（未抓取、未上传）。"
    }
    $captureArgs = @{ RepoRoot = $RepoRoot; DshHome = $DshHome; ProfileName = $ProfileName; AppRoot = $AppRoot; WorkspaceHome = $WorkspaceHome; NoResetNotices = $true }
    if ($WorkspaceOnly) { $captureArgs['WorkspaceOnly'] = $true }
    if ($SkipWorkspace) { $captureArgs['SkipWorkspace'] = $true }
    if ($DeepVerify) { $captureArgs['DeepVerify'] = $true }
    & (Join-Path $PSScriptRoot 'capture.ps1') @captureArgs
    # 3 = 另一个同步动作正在进行（capture 的互斥）：整条链要原样往上传，不能压成 1，
    # 否则 post-exit 会当失败、pull 分支还会触发自动回滚。
    if ($LASTEXITCODE -eq 3) { Warn "另一个同步动作正在进行，本次推送跳过。"; exit 3 }
    if ($LASTEXITCODE -ne 0) { Die "capture.ps1 未正常结束，已停止（未上传）。" }
    # 上传前防泄漏门禁：清掉任何误落入仓库的本机私有凭据文件或含 GitHub 令牌的文件
    $runtimeSelf = @(Get-SyncRepoRunnerFiles)
    Get-ChildItem -LiteralPath $RepoRoot -Recurse -File -Force -ErrorAction SilentlyContinue | ForEach-Object {
      $rel = $_.FullName.Substring($RepoRoot.Length).TrimStart('\', '/')
      $relPosix = ([string]$rel).Replace('\', '/')
      if (-not $rel -or $rel -like '.git\*' -or $rel -like '.git/*' -or ($runtimeSelf -contains $relPosix)) { return }
      if (Test-BlockedProfilePath $rel) {
        # 浏览器剖面 / 凭据库：与凭据不是一回事，措辞必须分开（否则用户会去查令牌）
        $bkHit = Save-BlockedRepoFile $_.FullName $rel 'profile'
        Warn ("安全拦截：发现浏览器剖面 / 凭据库文件（含登录态），已从仓库剔除（绝不上传）：$rel" + $(if ($bkHit) { "（镜像副本已留底到 $bkHit）" } else { '' }))
      } elseif (Test-SyncExtraSecret $_.FullName $DshHome) {
        $bkHit = Save-BlockedRepoFile $_.FullName $rel 'secret'
        Warn ("安全拦截：发现含令牌或本机私有凭据的文件，已从仓库剔除（绝不上传）：$rel" + $(if ($bkHit) { "（镜像副本已留底到 $bkHit）" } else { '' }))
      }
    }
    Say ""
    Say "== 上传到 WebDAV =="
    $delQueue = Join-Path $DshHome 'config-sync-delete-cloud.json'
    if (Test-Path -LiteralPath $delQueue) {
      # delete-paths 只清掉已删成功的前缀并把失败项写回队列（不再无条件清空，避免 403/500 永久丢待删记录）
      Invoke-WebdavAction 'delete-paths'
    }
    # upload 内先上传全部文件，随后由 processMigrationCleanup 回读验证目标 sha256 一致后再清理旧平台分区
    Invoke-WebdavAction 'upload'
    Ok "已通过 WebDAV 推送到云端"
    Write-SyncState 'push'
    return
  }

  # 推送的三种起点，判据统一成「本机有没有历史 + 云端有没有内容」：
  #   有仓库有历史            → 正常推送（老逻辑照旧）
  #   本机没内容、云端有内容   → 只能先拉取（硬推会把本机状态写进一份已经在用的历史）
  #   本机没内容、云端也空     → 初始化推送：本机配置就是仓库的初始内容（新需求）
  $hasGit = Test-Path -LiteralPath (Join-Path $RepoRoot '.git')
  # 远端地址：仓库里已有 origin 就以它为准（用户/历史可能已经 remote set-url 过），没有才回落设置文件
  $remoteUrlForPush = ''
  if ($hasGit) {
    $remoteUrlForPush = (@(& "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" remote get-url origin 2>nul')) -join '').Trim()
  }
  if (-not $remoteUrlForPush) { $remoteUrlForPush = Get-SettingsRemoteUrl }
  $hasCommit = $false
  $remoteHadEmptyBranch = $false
  if ($hasGit) {
    $probe = @(& "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" rev-parse --verify HEAD 2>nul'))
    $hasCommit = (($probe -join '').Trim().Length -gt 0)
  }
  if (-not $hasCommit) {
    # 目录里已经有别的东西（非空、也不是本插件生成的 同步-*.cmd）→ 多半填错路径，别往里写
    if (Test-Path -LiteralPath $RepoRoot) {
      $stray = @(Get-ChildItem -LiteralPath $RepoRoot -Force |
        Where-Object { -not $_.Name.StartsWith('.') -and $_.Name -notmatch '^同步-[\s\S]*\.cmd$' })
      if ($stray.Count -gt 0) {
        # 例外：配置仓库本身就带本插件的脚本（clone 下来的仓库里一直有 sync.ps1 / capture.ps1 /
        # dsh-sync-common.ps1）。初始化推送更常见——capture 刚把 16 项配置写进来，目录当然非空。
        # 真填错路径（桌面、下载目录）不会有这些脚本，所以拿它们当「这是同步仓库」的凭据。
        $isSyncRepo = (Test-Path -LiteralPath (Join-Path $RepoRoot 'dsh-sync-common.ps1')) -or
                      (Test-Path -LiteralPath (Join-Path $RepoRoot 'sync.ps1')) -or
                      (Test-Path -LiteralPath (Join-Path $RepoRoot 'capture.ps1'))
        if (-not $isSyncRepo) {
          Warn ("这个目录不是空的（{0} 项：{1}），也不像 dsh-config 仓库：{2}" -f `
            $stray.Count, (($stray | Select-Object -First 3 | ForEach-Object { $_.Name }) -join '、'), $RepoRoot)
          Die "已停止（未抓取、未提交、未推送）。请在面板「本机仓库」里重新设路径。"
        }
      }
    }
    $headsForPush = Get-RemoteHeads $remoteUrlForPush
    $remoteFiles = Get-RemoteFileCount $remoteUrlForPush $headsForPush
    if ($remoteFiles -lt 0) {
      Warn "连不上云端、或还没配云端地址（$remoteUrlForPush）：初始化推送要先确认云端是空仓库"
      Die "已停止（未抓取、未提交、未推送）。请先确认「云端仓库」里的地址能访问，再重跑。"
    }
    if ($remoteFiles -gt 0) {
      Warn "云端仓库已经有内容（$remoteFiles 个文件）：本机还是空的，应该先拉取，而不是推送"
      Warn "硬推会把本机状态写进一份正在使用的历史里；新机器请点「立即拉取」"
      Die "已停止（未抓取、未提交、未推送）。"
    }
    # 远端已经有分支、但树里一个文件都没有（历史被删空过）：这次推送要覆盖那个空分支。
    # 树是空的，没有任何数据可丢，所以用 --force-with-lease（仍带远端 ref 校验，比 --force 安全）。
    if ($headsForPush -gt 0) {
      $remoteHadEmptyBranch = $true
      Say ""
      Say ("  云端已有 $headsForPush 个分支，但里面没有任何文件（历史被删空）——本次推送会覆盖这个空分支，不丢数据")
    }
    Initialize-EmptyRepo $remoteUrlForPush
  } else {
    # 有历史但缺仓库骨架：说明这目录本来不是 dsh-config 仓库（老仓库被删过脚本），照老规矩拒推
    if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'apply.ps1'))) {
      Warn "仓库目录缺 apply.ps1（$RepoRoot）：推送只用于把本机改动提交进一个已有的仓库。"
      Die "已停止（未抓取、未提交、未推送）。"
    }
    Initialize-RepoIfNeeded
  }
  if ((Test-DshRunning) -and (-not $Force)) {
    Warn "检测到 DeepSeek Harness 在运行：capture 可能抓到写了一半的配置"
    Warn "建议完全退出（含托盘）后重跑；确认要继续可加 -Force"
    Die "已停止（未抓取、未提交）。"
  }
  $captureArgs = @{ RepoRoot = $RepoRoot; DshHome = $DshHome; ProfileName = $ProfileName; AppRoot = $AppRoot; WorkspaceHome = $WorkspaceHome; NoResetNotices = $true }
  if ($WorkspaceOnly) { $captureArgs['WorkspaceOnly'] = $true }
  if ($SkipWorkspace) { $captureArgs['SkipWorkspace'] = $true }
  if ($DeepVerify) { $captureArgs['DeepVerify'] = $true }
  & (Join-Path $PSScriptRoot 'capture.ps1') @captureArgs
  if ($LASTEXITCODE -eq 3) { Warn "另一个同步动作正在进行，本次推送跳过。"; exit 3 }
  if ($LASTEXITCODE -ne 0) { Die "capture.ps1 未正常结束，已停止（未提交）。" }
  $delQueue = Join-Path $DshHome 'config-sync-delete-cloud.json'
  if (Test-Path -LiteralPath $delQueue) { try { Remove-Item -LiteralPath $delQueue -Force } catch { } }

  Say ""
  Say "== 提交 =="
  Initialize-CommitIdentity
  # 清理旧版误写进 .git/info/exclude 的执行体排除项（如 /extra-rules.mjs），让模块恢复可提交上传
  try { Remove-GitExcludeEntries (Get-SyncRepoRunnerFiles) } catch { }
  & $git -C $RepoRoot add -A
  # 走 Read-GitLines：中文目录名若被 quotepath 转义成 "…\347\240\264…"，连引号一起拿进
  # Test-Path -LiteralPath 就是「路径中具有非法字符」，整次同步会在这里挂掉
  $pending = @((Read-GitLines 'diff --cached --name-only').Lines)

  # ---------- 令牌 / 私密凭据防泄漏门禁（提交前） ----------
  if ($pending.Count -gt 0) {
    $runtimeSelf = @(Get-SyncRepoRunnerFiles)
    $secretHits = @()
    foreach ($rel in $pending) {
      if ($runtimeSelf -contains ([string]$rel).Replace('\', '/')) { continue }
      try {
        $full = Join-Path $RepoRoot $rel
        if (-not (Test-Path -LiteralPath $full)) { continue }
        if (Test-SyncExtraSecret $full $DshHome) { $secretHits += [string]$rel }
      } catch { }
    }
    if ($secretHits.Count -gt 0) {
      foreach ($relPath in $secretHits) {
        # reset 也可能因为索引被占用（.git\index.lock）往 stderr 写错；EAP=Stop 下会打断整次推送，
        # 留下一批「全部已 staged」的半提交态。这里只告警，不终止。
        try { & $git -C $RepoRoot reset -q -- $relPath 2>$null } catch { Warn ("从索引撤回失败（下次提交前会再撤一次）：" + $relPath) }
        try { Add-GitExcludeEntry $relPath } catch { }
        Warn ("安全拦截：检测到本机私有凭据或 GitHub 令牌，已阻止提交并排除：$relPath")
      }
      $pending = @((Read-GitLines 'diff --cached --name-only').Lines)
    }
  }

  # ---------- 浏览器剖面 / 凭据库门禁（提交前，0.6.14） ----------
  # 与 WebDAV 门禁共用同一份段名名单。为什么必须在这里挡：`git add -A` 会把仓库目录里
  # 一切新文件收进索引，而**历史里的东西删不干净** —— 一旦 login data / cookies 进了提交，
  # 后面就算删文件也只是再加一个删除提交，远端 clone 依旧拿得到。
  if ($pending.Count -gt 0) {
    $profileHits = @()
    foreach ($rel in $pending) {
      try { if (Test-BlockedProfilePath ([string]$rel)) { $profileHits += [string]$rel } } catch { }
    }
    if ($profileHits.Count -gt 0) {
      foreach ($relPath in $profileHits) {
        try { & $git -C $RepoRoot reset -q -- $relPath 2>$null } catch { Warn ("从索引撤回失败（下次提交前会再撤一次）：" + $relPath) }
        try { Add-GitExcludeEntry $relPath } catch { }
        Warn ("安全拦截：浏览器剖面 / 凭据库文件（含登录态），已阻止提交并排除：$relPath")
      }
      Warn '这些文件仍留在磁盘；它们不该离开本机。要同步某个插件的小配置，把它挪出这些目录名即可。'
      $pending = @((Read-GitLines 'diff --cached --name-only').Lines)
    }
  }

  # ---------- 单文件上限预检（提交前） ----------
  # capture 已在源头挡掉 workspace 里 >100MB 的资料，但仓库目录里仍可能有别处来的大文件
  # （手工放的、旧版本留下的、其它插件写的），`git add -A` 会照样收进索引，然后 push 被
  # 服务端 pre-receive 拒掉 —— 而旧版把这种拒收统称成「网络/认证」，把排查带偏。
  # 这里在提交前把超限文件从索引撤回（文件留在磁盘不动），其余内容照常提交、照常推送。
  $pushHardLimit = 95MB   # 100MB 是 Gitee/GitHub/GitLab 的判定线，留 5MB 余量，别卡边界
  $pushWarnLimit = 50MB
  if ($pending.Count -gt 0) {
    $tooLarge = @()
    foreach ($rel in $pending) {
      # 单个名字异常（含引号、盘符、控制字符）不该拖垮整次同步：stat 不了就跳过这条
      try {
        $full = Join-Path $RepoRoot $rel
        if (-not (Test-Path -LiteralPath $full)) { continue }   # 删除项没有体积
        $len = [long](Get-Item -LiteralPath $full -Force).Length
      } catch { continue }
      if ($len -ge $pushHardLimit) { $tooLarge += [pscustomobject]@{ Rel = [string]$rel; Bytes = $len } }
      elseif ($len -ge $pushWarnLimit) {
        Warn ('文件偏大（{0:N1} MB，接近 100 MB 上限）：{1}' -f ($len / 1MB), $rel)
      }
    }
    if ($tooLarge.Count -gt 0) {
      foreach ($o in $tooLarge) {
        $relPath = [string]$o.Rel
        try { & $git -C $RepoRoot reset -q -- $relPath 2>$null } catch { Warn ("从索引撤回失败（下次提交前会再撤一次）：" + $relPath) }
        try { Add-GitExcludeEntry $relPath } catch { }
        Warn ('超过单文件上限（{0:N1} MB ≥ {1:N0} MB），已从本次提交剔除：{2}' -f ($o.Bytes / 1MB), ($pushHardLimit / 1MB), $relPath)
        Add-SyncNotice -Kind 'too-large' -Path $relPath -Bytes $o.Bytes -Reason ('{0:N1} MB ≥ 单文件上限 {1:N0} MB，未提交也未推送' -f ($o.Bytes / 1MB), ($pushHardLimit / 1MB))
      }
      Warn '这些文件仍留在磁盘，只是不进仓库；已写进 .git\info\exclude，下次 add 不会再收进来。'
      $pending = @((Read-GitLines 'diff --cached --name-only').Lines)
    }
  }

  if ($pending.Count -eq 0) {
    Ok "仓库与仓库文件一致，没有需要提交的改动"
  } else {
    if (-not $Message) {
      $Message = ("sync: capture {0} @ {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm'), $env:COMPUTERNAME)
    } elseif ($Message -notmatch '\d{1,2}:\d{2}') {
      # 面板/命令行给的是人写的说明：执行这一刻自动附上时间，免得写死在脚本里变成旧时间。
      $Message = ("{0} @ {1}" -f $Message.Trim(), (Get-Date -Format 'yyyy-MM-dd HH:mm'))
    }
    # 提交失败要把 git 的原话放出来（身份/钩子/索引锁都可能），别只报一句「commit 失败」。
    # 本脚本是 ErrorActionPreference=Stop，git 写 stderr 会被包成终止错误，所以临时放开。
    $eap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $commitOut = @(& $git -C $RepoRoot commit -m $Message 2>&1)
    $commitCode = $LASTEXITCODE
    $ErrorActionPreference = $eap
    $commitOut | ForEach-Object { if ($_ -and ([string]$_).Trim()) { Say ("  " + ([string]$_).Trim()) } }
    if ($commitCode -ne 0) {
      Die ("git commit 失败（退出码 {0}），原因见上面几行；改动已留在本地工作区，修好后重跑本脚本或手动 " +
           "git -C `"{1}`" commit。常见原因：没配 git user.name/user.email、有 .git/index.lock、pre-commit 钩子报错。" -f $commitCode, $RepoRoot)
    }
    Ok "已提交 $($pending.Count) 个文件：$Message"
  }

  Say ""
  Say "== 推送 =="
  # git push 的进度和 gitee 的 "remote: Powered by GITEE.COM" 横幅都走 stderr，
  # PowerShell 5.1 直接重定向会把这些行包成 NativeCommandError，明明成功却报失败。
  # 交给 cmd 转发，只看退出码，输出照原样显示。
  # 新机器的分支可能还没有 upstream（origin 是插件后补的），这时 push 要带 -u。
  $bs = Get-BranchUpstream
  $branch = $bs.Branch
  $upstream = $bs.Upstream

  # ---------- 历史里已有的超限文件：只报告，不改写历史 ----------
  # 远端拒收看的是「这次要推上去的所有对象」，而不只是工作区。索引预检只能挡住本次新增的，
  # 早先某个提交已经把大文件写进历史时，怎么 add / reset 都没用 —— 必须先让用户知道这条死路。
  #
  # 扫描成本：`ls-tree -r -l HEAD` 在 5 万文件的仓库里实测 20~23s，而它查的历史几乎不变
  #（新增文件已经由上面的 pending 预检覆盖）。所以默认按提交缓存：同一段历史里只全量扫一次，
  #  换机器/清缓存/加 -ScanHistory/推送被远端拒绝时才重扫。
  $histTooLarge = @()
  $historyFullyScanned = $false
  $histScanFile = Join-Path $DshHome 'sync-history-scan.json'
  $headNow = (Get-GitText 'rev-parse HEAD').Text

  $needHistoryScan = $true
  if (-not $ScanHistory -and $histScanFile -and (Test-Path -LiteralPath $histScanFile)) {
    try {
      $rec = Get-Content -LiteralPath $histScanFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($rec -and $rec.commit) {
        $recCommit = [string]$rec.commit
        if ($recCommit -eq $headNow) { $needHistoryScan = $false }
        else {
          # 记录的是祖先提交：那段历史早就扫过，本次新增的文件由 pending 预检负责
          $anc = (Get-GitText ('merge-base --is-ancestor ' + $recCommit + ' HEAD'))
          if ($anc.Code -eq 0) { $needHistoryScan = $false }
        }
      }
    } catch { }
  }

  if ($needHistoryScan) {
    $histTooLarge = @(Get-OversizedHistory $pushHardLimit)
    $historyFullyScanned = $true
    try {
      $rec = [ordered]@{ commit = $headNow; oversized = $histTooLarge.Count; at = (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss') }
      [IO.File]::WriteAllText($histScanFile, (($rec | ConvertTo-Json -Depth 3) + "`n"), (New-Object Text.UTF8Encoding($false)))
    } catch { }
  }
  if ($histTooLarge.Count -gt 0) {
    Warn ('历史提交里有 {0} 个超限文件：远端会拒收整次推送（不是网络问题）' -f $histTooLarge.Count)
    foreach ($o in @($histTooLarge | Select-Object -First 5)) {
      Warn ('  - {0}（{1:N1} MB）' -f $o.Rel, ($o.Bytes / 1MB))
    }
    if ($histTooLarge.Count -gt 5) { Warn ('  …还有 {0} 个' -f ($histTooLarge.Count - 5)) }
    foreach ($o in $histTooLarge) {
      Add-SyncNotice -Kind 'history' -Path $o.Rel -Bytes $o.Bytes -Reason ('历史提交里已有（{0:N1} MB），远端会拒收整次推送' -f ($o.Bytes / 1MB))
    }
    Warn '处理办法：①面板「初始化推送」到一份新的空仓库（配置同步不需要旧历史，最省事）；'
    Warn '          ②git filter-repo 把大文件从历史里摘掉再推（改写历史，需 force）。'
  }

  # 覆盖「有分支但空树」的远端：本地是全新历史，和远端没有共同祖先，不加 force 会被 non-fast-forward 拒。
  $forceFlag = if ($remoteHadEmptyBranch) { ' --force-with-lease' } else { '' }
  if ($upstream) {
    $pushLine = '"' + $git + '" -C "' + $RepoRoot + '" push' + $forceFlag + ' 2>&1'
  } else {
    Say "  当前分支 $branch 还没有 upstream，推送时一并建立 origin/$branch"
    $pushLine = '"' + $git + '" -C "' + $RepoRoot + '" push' + $forceFlag + ' -u origin "' + $branch + '" 2>&1'
  }
  # 输出要捕获再打印：旧版直接 Write-Host 之后只看退出码，远端那句
  # 「File xxx is 123MB; this exceeds ... limit」被淹没，失败结论却写成「网络/认证」。
  $eapPush = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $pushOut = (& "$env:ComSpec" /c $pushLine 2>&1 | Out-String)
  $pushCode = $LASTEXITCODE
  $ErrorActionPreference = $eapPush
  foreach ($l in ($pushOut -split "`r?`n")) {
    if ($l -and $l.Trim()) { Say ('  ' + $l.TrimEnd()) }
  }
  if ($pushCode -ne 0) {
    if (-not $historyFullyScanned) {
      # 推送被拒：这时才值得花一次全量扫描，把「是不是历史里的大文件在挡」说清楚
      $histTooLarge = @(Get-OversizedHistory $pushHardLimit)
      $historyFullyScanned = $true
      try {
        $rec = [ordered]@{ commit = $headNow; oversized = $histTooLarge.Count; at = (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss') }
        [IO.File]::WriteAllText($histScanFile, (($rec | ConvertTo-Json -Depth 3) + "`n"), (New-Object Text.UTF8Encoding($false)))
      } catch { }
    }
    $remoteOversized = @()
    foreach ($l in ($pushOut -split "`r?`n")) {
      if ($l -match 'File\s+(.+?)\s+is\s+([\d.]+)\s*MB.*exceeds.*limit') {
        $remoteOversized += [pscustomobject]@{ Rel = [string]$Matches[1]; Mb = [double]$Matches[2] }
      }
    }
    foreach ($o in $remoteOversized) {
      Add-SyncNotice -Kind 'too-large' -Path $o.Rel -Bytes ([long]($o.Mb * 1MB)) -Reason ('远端拒收：{0} MB 超过单文件上限' -f $o.Mb)
    }
    $quotaHit = [bool]($pushOut -match 'exceeds .*quota|repository size|total repository size|仓库容量|容量上限')
    $networkHit = [bool]($pushOut -match 'Could not read from remote|Permission denied|publickey|Host key verification|Could not resolve host|timed out|Connection refused|Operation timed out')
    $rejectedHit = [bool]($pushOut -match '\[remote rejected\]|pre-receive hook declined')

    if ($remoteOversized.Count -gt 0 -or $histTooLarge.Count -gt 0) {
      # 有具体文件名（远端报的）或历史预检命中：这是「文件超限」，不是网络
      $names = if ($remoteOversized.Count -gt 0) { $remoteOversized } else { $histTooLarge }
      $list = @($names | Select-Object -First 5 | ForEach-Object {
          $mb = if ($_.Bytes) { $_.Bytes / 1MB } else { $_.Mb }
          '  - ' + $_.Rel + '（' + ('{0:N1}' -f $mb) + ' MB）'
        })
      $msg = ("git push 被远端拒绝：{0} 个文件超过单文件上限（不是网络/SSH 问题）。" -f $names.Count) +
             "`n" + ($list -join "`n") +
             "`n      处理：①面板「初始化推送」到一份新的空仓库（配置同步不需要旧历史，最省事）；" +
             "②git filter-repo 把这些文件从历史摘掉再推（改写历史，需 force）。" +
             "`n      这些文件本身不进仓库，本地原件不动。"
      Die $msg
    }
    if ($quotaHit) {
      Die ("git push 被远端拒绝：仓库总量超限（Gitee 免费仓库 1GB）。当前仓库里有过多大文件或历史提交。" +
           "`n      处理：面板「初始化推送」到新仓库，或按上面的历史清理办法瘦身。")
    }
    if ($rejectedHit) {
      Die ("git push 被远端拒绝（remote rejected / pre-receive hook declined），原因见上面 remote: 那几行。" +
           "`n      改动已提交在本地，处理完远端限制后重跑 git -C `"$RepoRoot`" push 即可。")
    }
    if ($networkHit) {
      Die "git push 失败（网络/认证）。改动已提交在本地，修好网络后重跑：git -C `"$RepoRoot`" push；若是 GIT_SSH_COMMAND 问题，先确认它第一个词是 ssh.exe 本体"
    }
    Die ("git push 失败（原因见上面 remote: 那几行，既不是文件超限也不是已知的网络/认证特征）。" +
         "改动已提交在本地，修好后再重跑。")
  }
  Ok "已推送：$(& $git -C $RepoRoot log -1 --oneline)"
  Write-SyncState 'push'
  Say "另一台机器执行：pwsh -File sync.ps1 pull"
  return
}

# ---------- pull ----------
# 动手前先问一句：别的同步动作在跑就整段跳过（退出码 3），别把仓库先改了再说。
if (Test-SyncRunBusy $DshHome) {
  Warn "另一个同步动作正在进行（同一个 DSH 目录），本次拉取没有执行。等它结束后再试一次。"
  exit 3
}
if ($UseWebdav) {
  if ((Test-DshRunning) -and (-not $Force)) {
    Die "DeepSeek Harness 仍在运行。请完全退出（含托盘）后重跑，或加 -Force 强制继续。"
  }
  if (-not (Test-Path -LiteralPath $RepoRoot)) { New-Item -ItemType Directory -Path $RepoRoot -Force | Out-Null }
  Say ""
  Say "== 从 WebDAV 拉取 =="
  $wp = Invoke-WebdavAction 'probe'
  if (-not $wp.ok) {
    Die ("连不上 WebDAV（{0}）：{1}" -f $SyncSettings.webdavUrl, $wp.error)
  }
  if (-not $wp.exists -or [int]$wp.files -le 0) {
    Die "云端 WebDAV 目录里还没有内容，请先在一台机器执行「推送」。"
  }
  Invoke-WebdavAction 'download'
  Say ""
  $applyArgs = @{ RepoRoot = $RepoRoot; DshHome = $DshHome; ProfileName = $ProfileName; AppRoot = $AppRoot; WorkspaceHome = $WorkspaceHome; NoResetNotices = $true }
  if ($WorkspaceOnly) { $applyArgs['WorkspaceOnly'] = $true }
  if ($SkipWorkspace) { $applyArgs['SkipWorkspace'] = $true }
  if ($SkipInstall) { $applyArgs['SkipInstall'] = $true }
  if ($AllowVersionDrift) { $applyArgs['AllowVersionDrift'] = $true }
  if ($Force) { $applyArgs['Force'] = $true }
  & (Join-Path $PSScriptRoot 'apply.ps1') @applyArgs
  if ($LASTEXITCODE -eq 0) { Write-SyncState 'pull' }
  exit $LASTEXITCODE
}

Initialize-RepoIfNeeded
if ((Test-DshRunning) -and (-not $Force)) {
  Die "DeepSeek Harness 仍在运行。请完全退出（含托盘）后重跑，或加 -Force 强制继续。"
}
Say ""
Say "== 拉取 =="

# ---- 冲突协调：先把上一轮用户的选择落地，再决定这次能不能直接快进 ----
$branchNow = (Get-GitText 'rev-parse --abbrev-ref HEAD').Text
$remoteRef = 'origin/' + $branchNow
$headBeforePull = (Get-GitText 'rev-parse HEAD').Text
$report = Read-ConflictFile
$fetchedThisRun = $false
if ($report) {
  $rc = Resolve-ConflictChoices $report
  Say ("  上一轮选择：用云端 {0} 项，用本机 {1} 项，合并 {2} 项，未选 {3} 项" -f $rc.Cloud, $rc.Local, [int]$rc.Merge, $rc.Pending)
  if ($rc.Pending -gt 0) {
    Write-ConflictFile $report
    Die ("还有 {0} 项冲突没选或合并结果不可用：打开面板「同步冲突」逐项选「用本机 / 用云端」（AGENTS.md 可点「合并预览」），再点「立即拉取」。`n        清单：{1}" -f $rc.Pending, (Get-ConflictPath))
  }
} else {
  # 没有清单：先 fetch（让 origin/<branch> 是最新的），再算「谁挡路」。
  # 有冲突就生成清单并停下等用户选，绝不 reset 回滚 —— 回滚会把已经快进上去的提交又打回去，越拉越死。
  $fetchOut = (& "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" fetch origin --prune 2>&1') 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) {
    Say $fetchOut.TrimEnd()
    Die ("git fetch 失败：连不上远端或认证有问题（" + (Get-RemoteAuthHint (Get-GitText 'remote get-url origin').Text) + "，再重跑）。")
  }
  $fetchedThisRun = $true
  $anc = (Get-GitText ('merge-base --is-ancestor HEAD ' + $remoteRef))
  if ($anc.Code -eq 0) {
    $conflictCount = New-ConflictReport $remoteRef $headBeforePull
    if ($conflictCount -gt 0) {
      $rp = Read-ConflictFile
      Say ""
      Say ("  [!] 有 {0} 个本机文件会被云端版本覆盖，已备份本机副本并生成冲突清单" -f $conflictCount)
      Say ("      清单：{0}" -f (Get-ConflictPath))
      Say ("      备份：{0}" -f $rp.backupDir)
      Say "      打开面板「同步冲突」逐项选「用本机 / 用云端」（AGENTS.md 还可点「合并预览」），再点「立即拉取」"
      exit 6
    }
  }
}

# 上面已经 fetch 过（origin/<branch> 就是本机最新）；这里不再跑 `git pull` —— 它内部还会再 fetch 一次，
# 等于每次拉取多付一次网络往返（SSH 握手约 1s）。直接 merge --ff-only，语义完全相同：只认快进，
# 有本地改动/冲突照样失败，绝不替你合并。
$bs = Get-BranchUpstream
$branch = $bs.Branch
$upstream = $bs.Upstream
if (-not $fetchedThisRun) {
  # 上一轮带着冲突清单进来（那条路径跳过了前面那次 fetch）：这里补一次，保证 merge 用的是最新 refs
  Say "  先同步云端 refs（上一次是带着冲突清单进来的，还没 fetch）"
  $fetchOut = (& "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" fetch origin --prune 2>&1') 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) {
    Say $fetchOut.TrimEnd()
    Die ("git fetch 失败：连不上远端或认证有问题（" + (Get-RemoteAuthHint (Get-GitText 'remote get-url origin').Text) + "，再重跑）。")
  }
  $fetchedThisRun = $true
}
if (-not $upstream) { Say "  当前分支 $branch 还没有 upstream，按 origin/$branch 拉取并补上跟踪关系" }
$pullLine = '"' + $git + '" -C "' + $RepoRoot + '" merge --ff-only origin/' + $branch + ' 2>&1'
# 失败原因要分类再报：把「连不上远端/SSH 命令非法」说成「本地有改动」会把排查带偏
# （真实案例：GIT_SSH_COMMAND 少了 ssh.exe 本体，git 只说 Could not read from remote repository）。
$pullOut = (& "$env:ComSpec" /c $pullLine 2>&1 | Out-String)
Write-Host $pullOut.TrimEnd()
if ($LASTEXITCODE -ne 0) {
  if ($pullOut -match 'Could not read from remote|Permission denied|invalid option|Host key verification|publickey|Bad owner or permissions') {
    Die ("拉取失败：连不上远端 / SSH 认证或命令有问题（不是本地改动）。先自检：" +
         "①GIT_SSH_COMMAND 第一个词必须是 ssh.exe 本体，可先 set GIT_SSH_COMMAND 什么都不设改用 .ssh\config；" +
         "②" + (Get-RemoteAuthHint (Get-GitText 'remote get-url origin').Text) + "；③再跑 git -C `"$RepoRoot`" ls-remote --heads origin 看退出码。")
  } elseif ($pullOut -match 'CONFLICT|not possible to fast-forward|Not possible to fast-forward|Your local changes|overwritten by merge|would be overwritten') {
    Die ("拉取失败：本地有未提交改动或与远端冲突（merge --ff-only 拒绝非快进）。先处理（git -C `"$RepoRoot`" status / stash / 解决冲突）再重跑；" +
         "本脚本不会替你合并。")
  } else {
    Die "拉取失败（原因见上面的 git 输出）。先把那几行原文看完再决定，别按「本地有改动」的思路瞎猜。"
  }
}
if (-not $upstream) {
  & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" branch --set-upstream-to origin/' + $branch + ' 2>&1') | Out-Null
  if ($LASTEXITCODE -eq 0) { Ok "已把 $branch 的 upstream 设为 origin/$branch" }
}

# 拉取成功：把「用本机」的条目写回工作区（成为本地改动，下次 push 带上），然后清掉清单
$reportAfter = Read-ConflictFile
if ($reportAfter) {
  $back = Restore-LocalKept $reportAfter
  if ($back -gt 0) { Ok ("已把 {0} 个「用本机」的文件写回工作区（下次推送会带上）" -f $back) }
  $mback = Restore-MergedKept $reportAfter
  if ($mback -gt 0) { Ok ("已把 {0} 个「合并」结果写回工作区（下次正常推送同步，未自动推送）" -f $mback) }
  Remove-Item -LiteralPath (Get-ConflictPath) -Force -ErrorAction SilentlyContinue
  Ok ("冲突清单已清除：{0}" -f (Get-ConflictPath))
}

Say ""
$applyArgs = @{ RepoRoot = $RepoRoot; DshHome = $DshHome; ProfileName = $ProfileName; AppRoot = $AppRoot; WorkspaceHome = $WorkspaceHome; NoResetNotices = $true }
if ($WorkspaceOnly) { $applyArgs['WorkspaceOnly'] = $true }
if ($SkipWorkspace) { $applyArgs['SkipWorkspace'] = $true }
if ($SkipInstall) { $applyArgs['SkipInstall'] = $true }
if ($AllowVersionDrift) { $applyArgs['AllowVersionDrift'] = $true }
if ($Force) { $applyArgs['Force'] = $true }
& (Join-Path $PSScriptRoot 'apply.ps1') @applyArgs
# apply 成功才算这次拉取生效：记下同步时间，面板据此把「本机待推送」清零
if ($LASTEXITCODE -eq 0) { Write-SyncState 'pull' }
exit $LASTEXITCODE
