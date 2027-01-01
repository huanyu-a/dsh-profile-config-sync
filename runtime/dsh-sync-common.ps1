# DSH 配置同步 —— apply.ps1 / capture.ps1 共用的常量与函数
#
# 为什么单独抽一个文件：
#   两个脚本原来各自复制了一份 Say/Ok/Warn/Die、路径段计算、工作区忽略规则、安装目录正则。
#   改一端忘另一端就会出现「capture 归一了、apply 没展开」这类只有跨机才暴露的错，
#   所以统一收在这里，两个脚本用 dot-source 引入（. "$PSScriptRoot\dsh-sync-common.ps1"）。
#
# 纪律：本文件被两个脚本共用，改完必须两端都跑一遍回归（capture → git status 应干净）。

$BS = [string][char]92
# git 的输出是 UTF-8，Windows PowerShell 5.1 默认按当前代码页（936）读管道，
# 中文 commit message 到日志里就成了「鎺掗槦」这种乱码。统一按 UTF-8 解。
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }
try { $OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }
$AppRootToken       = '{{APP_ROOT}}'
$WorkspaceHomeToken = '{{WORKSPACE_HOME}}'
# 只出现在会话头 cwd 归一里（<home>\im 这类不属于前两个 token 的路径），apply 端不需要展开
$DshHomeToken       = '{{DSH_HOME}}'

function Say($m)  { Write-Host $m }
function Ok($m)   { Write-Host "  [OK] $m" -ForegroundColor Green }
function Warn($m) { Write-Host "  [!]  $m"  -ForegroundColor Yellow }
function Die($m)  { Write-Host "  [X]  $m"  -ForegroundColor Red; exit 1 }

# ---------- 未同步文件清单（notices） ----------
# 为什么单独攒一份文件：capture / sync / apply 是不同进程，各自只能写日志，用户看不到
# 「哪些文件这次没同步」；post-exit 在进度窗口末尾要汇总它，面板（index.js / client.js）
# 要常驻显示它。所以统一落到 ~\.dsh\sync-notices.json，谁跑谁追加，收尾谁读谁用。
# kind：
#   too-large  超过单文件上限（capture 跳过 / push 前从索引剔除 / 历史里已存在）
#   skipped    被规则或占用跳过（不是失败，但用户该知道）
#   failed     写入失败、被远端拒绝等真失败
#   history    历史提交里已存在的超限文件（远端必然拒收，必须改写历史或换仓库）
#   plugin-missing  插件没装在本机（拉取只还原配置，不装依赖；装完要再拉一次）
#   context-state   billion-context 的压缩状态没跟着过来（该会话可能报上下文超长）
$script:SyncNoticeItems = New-Object 'System.Collections.ArrayList'
$script:SyncNoticeHome = $null
$script:SyncNoticeMode = ''
$script:SyncNoticeLoaded = $false

function Get-SyncNoticesPath([string]$dshHome) {
  $h = if ($dshHome) { $dshHome } else { Join-Path $env:USERPROFILE '.dsh' }
  return (Join-Path $h 'sync-notices.json')
}

function Read-SyncNotices([string]$dshHome) {
  try {
    $p = Get-SyncNoticesPath $dshHome
    if (-not (Test-Path -LiteralPath $p)) { return $null }
    return (Get-Content -LiteralPath $p -Raw -Encoding utf8 | ConvertFrom-Json)
  } catch { return $null }
}

function Save-SyncNotices {
  # 没有明确的 home 就不写：Get-SyncNoticesPath 会回落到 %USERPROFILE%\.dsh，
  # 于是一次「没有上下文」的调用就会把本机真实清单改掉（隔离测试/被 sync 调起的子进程都踩过）。
  if (-not $script:SyncNoticeHome) { return }
  try {
    $p = Get-SyncNoticesPath $script:SyncNoticeHome
    $dir = Split-Path -Parent $p
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $byKind = [ordered]@{}
    foreach ($k in @('too-large', 'history', 'skipped', 'failed', 'plugin-missing', 'context-state', 'unreadable')) {
      $byKind[$k] = @($script:SyncNoticeItems | Where-Object { $_.kind -eq $k }).Count
    }
    $obj = [ordered]@{
      at     = [long]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
      mode   = $script:SyncNoticeMode
      total  = $script:SyncNoticeItems.Count
      byKind = $byKind
      items  = @($script:SyncNoticeItems)
    }
    [void](Write-FileAtomic $p ($obj | ConvertTo-Json -Depth 4) (New-Object Text.UTF8Encoding $false))
  } catch { }
}

# 被 sync 调起的子进程（capture / apply）带 -NoResetNotices：它们不能清空清单，
# 但**必须**建立 home/mode 上下文 —— 否则 Add-SyncNotice 会回落到 %USERPROFILE%\.dsh，
# 把本该写到 -DshHome 的条目写进别人家的清单里。
function Set-SyncNoticeContext([string]$dshHome, [string]$mode) {
  if (-not $dshHome) { return }
  $script:SyncNoticeHome = $dshHome
  if ($mode) { $script:SyncNoticeMode = $mode }
  $script:SyncNoticeLoaded = $true
}

# 每个动作开始时清空。被 sync 调起的子脚本（capture）要传 -NoResetNotices，
# 否则它一 Reset 就把父进程已经攒下的条目抹掉。
function Reset-SyncNotices([string]$dshHome, [string]$mode) {
  $script:SyncNoticeHome = $dshHome
  $script:SyncNoticeMode = $mode
  $script:SyncNoticeItems.Clear()
  $script:SyncNoticeLoaded = $true
  Save-SyncNotices
}

# 读一个文件的字节；被别的进程独占（SQLite -shm、正在写的日志）或无权限时返回 $null，
# 由调用方跳过这一个文件并记进未同步清单 —— 一个锁住的文件不该让整次 push 崩掉。
# 实测 issue #17：ReadAllBytes 抛 IOException，$ErrorActionPreference='Stop' 一路冒到顶。
function Read-SyncFileBytesOrNull([string]$Path) {
  # 0 字节文件（如 .keep 占位文件）：PowerShell 函数 return 会把 byte[0] 管道展开成空序列，
  # 调用方收到 $null 被误判成「被占用/无权限读」。必须用一元逗号 ,(...) 按单对象返回；
  # 另外对原子写/杀软扫描造成的瞬时占用稍等 60ms 重试一次再判失败。
  try { return ,([IO.File]::ReadAllBytes($Path)) } catch {
    try { Start-Sleep -Milliseconds 60; return ,([IO.File]::ReadAllBytes($Path)) } catch { return $null }
  }
}

function Add-SyncNotice {
  param([string]$Kind = 'skipped', [string]$Path = '', [string]$Reason = '', [long]$Bytes = 0)
  if (-not $Path) { return }
  if (-not $script:SyncNoticeHome) { return }
  # 先吃进磁盘上别的进程已经写好的条目（capture 与 sync 是两个进程）
  if (-not $script:SyncNoticeLoaded) {
    $existing = Read-SyncNotices $script:SyncNoticeHome
    if ($existing -and $existing.items) {
      foreach ($it in @($existing.items)) {
        [void]$script:SyncNoticeItems.Add([ordered]@{ kind = [string]$it.kind; path = [string]$it.path; bytes = [long]$it.bytes; reason = [string]$it.reason })
      }
    }
    $script:SyncNoticeLoaded = $true
  }
  foreach ($it in $script:SyncNoticeItems) {
    if ($it.kind -eq $Kind -and $it.path -eq $Path) { return }
  }
  [void]$script:SyncNoticeItems.Add([ordered]@{ kind = $Kind; path = $Path; bytes = $Bytes; reason = $Reason })
  Save-SyncNotices
}

# 给窗口/面板用的一行摘要：「2 个超过单文件上限、1 个被远端拒绝」
function Get-SyncNoticesSummary($notices) {
  if (-not $notices -or -not $notices.items -or @($notices.items).Count -eq 0) { return '' }
  $bk = $notices.byKind
  $parts = @()
  if ($bk.'too-large' -gt 0) { $parts += ("{0} 个超过单文件上限" -f $bk.'too-large') }
  if ($bk.history -gt 0) { $parts += ("{0} 个历史提交里的超限文件" -f $bk.history) }
  if ($bk.skipped -gt 0) { $parts += ("{0} 个被规则跳过" -f $bk.skipped) }
  if ($bk.failed -gt 0) { $parts += ("{0} 个写入/推送失败" -f $bk.failed) }
  if ($bk.'plugin-missing' -gt 0) { $parts += ("{0} 个插件没装" -f $bk.'plugin-missing') }
  if ($bk.'unreadable' -gt 0) { $parts += ("{0} 个文件被占用/无权限读" -f $bk.'unreadable') }
  if ($bk.'context-state' -gt 0) { $parts += ("{0} 个会话缺压缩状态" -f $bk.'context-state') }
  return ($parts -join '、')
}

# ---------- 环境自愈：模块路径被别的 PowerShell 版本抢走时，先把 5.1 自己的目录顶到最前 ----------
# 实测：DSH 从 pwsh 启动 → 子进程 5.1 继承 PS7 的 PSModulePath → Microsoft.PowerShell.Utility 优先
# 解析到 PS7 的 7.0.0.0 清单（5.1 装不进去）→ Get-FileHash / Invoke-WebRequest 直接「无法识别」，
# 连带 Compress-Archive / Expand-Archive（插件快照、还原）一起失效。必须在任何模块 cmdlet 之前修。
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
# Windows PowerShell 5.1 的模块自动加载偶尔拿不到 Get-FileHash（PSModulePath 被别的版本目录污染时，
# 会先撞上一个装不进 5.1 的同名模块，之后这个 cmdlet 就"不存在"了，脚本直接 CommandNotFound 崩掉）。
# 同步链路全靠它判断"文件要不要覆盖"，所以缺了就补一个等价实现，不让一个 cmdlet 决定整条链路生死。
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

# 默认工作区（<WorkspaceHome>\default-workspace）不参与同步。
# 原因：它的目录名由「本机 WorkspaceHome 绝对路径」编码而来，两台机器的 WorkspaceHome 天然不同，
# 同步过去只会在目标机器上留下一个"文件在、但 DSH 按自己的编码找不到"的目录（表现为该工作区历史为空）。
# 判据只看尾段：编码名一律以 "-default-workspace--" 收尾（含 CJK 转义段也不影响）。
function Test-DefaultWorkspaceDir([string]$dirName) {
  if (-not $dirName) { return $false }
  return ($dirName -like '*-default-workspace--')
}

# git 常常不在当前进程的 PATH 里（尤其是从客户端里起的命令行），按常见安装位置兜底。
# 以前 sync.ps1 / restore.ps1 / post-exit.ps1 各写一份，位置表还不一致（restore 那份写死 C:\Program Files
# 且不认 LOCALAPPDATA），合并到这里。返回 $null 表示没找到，由调用方决定报错还是降级。
# post-exit.ps1 例外：它要在仓库目录缺失时也能跑，所以自带一份最小实现（见该文件注释）。
function Get-GitExe {
  foreach ($p in @(
      (Join-Path $env:ProgramFiles 'Git\cmd\git.exe'),
      (Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd\git.exe'),
      (Join-Path ${env:ProgramFiles(x86)} 'Git\cmd\git.exe')
    )) {
    if ($p -and (Test-Path -LiteralPath $p)) { return $p }
  }
  $c = Get-Command git.exe -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  return $null
}

# 求 $full 相对 $base 的路径：按路径段数取尾巴，避免 8.3 短路径（ADMINI~1）或大小写差异导致 Substring 算错
function Get-RelPath([string]$base, [string]$full) {
  # Fast path: $full is under $base from the same enumeration (99.9%). Substring avoids two -split + Where-Object.
  if ($full.StartsWith($base, [StringComparison]::OrdinalIgnoreCase)) {
    $tail = $full.Substring($base.Length)
    if ($tail.Length -gt 0 -and ($tail[0] -eq '\' -or $tail[0] -eq '/')) {
      $rel = $tail.TrimStart('\','/')
      if ($rel) { return $rel }
    }
    return $null
  }
  # Fallback: base/full disagree on case or 8.3 short path (ADMINI~1). Count path segments instead.
  $b = @($base -split '\\' | Where-Object { $_ -ne '' })
  $f = @($full -split '\\' | Where-Object { $_ -ne '' })
  if ($f.Count -le $b.Count) { return $null }
  return ($f[$b.Count..($f.Count - 1)] -join '\')
}

# 把 $srcDir 的内容合并进 $dstDir：目标已存在同名子目录时不能再用 Copy-Item -Recurse（会套娃成 x\x）
function CopyMerge($srcDir, $dstDir) {
  if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
  Get-ChildItem -LiteralPath $srcDir -Force | ForEach-Object {
    $d = Join-Path $dstDir $_.Name
    if ($_.PSIsContainer) { CopyMerge $_.FullName $d }
    else { Copy-Item -LiteralPath $_.FullName -Destination $d -Force }
  }
}

# ---------- 工作区资料：忽略清单 ----------
$wsSkipDirs  = @('.git','node_modules','sessions','attachments','logs','_tmp','staging','.dsh','.agent-teams','models')
$wsSkipFiles = @('Thumbs.db','desktop.ini','.DS_Store')
$wsSkipExt   = @('.bak','.tmp','.log','.whl','.safetensors','.ckpt')
# 单文件上限：Gitee 免费版单文件 100MB、仓库总量 1GB。超过一律不进仓库——
# 真实事故：默认工作区的 img-gen\models 里 sd_xl_base_1.0.safetensors(6.6GB) + 三个 torch*.whl(各 2.3GB)
# 共 13.8GB 被同步进仓库，既拖垮每次同步、又把云端配额顶爆（push 被 pre-receive 拒绝）。
# 这类大文件本来就该留在本机（原件在工作区目录里不动），同步只搬配置/资料。
$wsMaxFileBytes = 100MB

function Test-WorkspaceIgnored([string]$rel) {
  # 只按「目录段」判忽略，最后一段是文件名不算目录（否则一个恰好叫 logs 的文件会被误跳过）
  $parts = @($rel.Replace($BS,'/') -split '/' | Where-Object { $_ -ne '' })
  $dirParts = if ($parts.Count -gt 1) { @($parts[0..($parts.Count-2)]) } else { @() }
  foreach ($seg in $dirParts) { if ($wsSkipDirs -contains $seg) { return $true } }
  $leaf = if ($parts.Count -gt 0) { $parts[$parts.Count-1] } else { '' }
  if ($wsSkipFiles -contains $leaf) { return $true }
  if ($wsSkipExt -contains ([IO.Path]::GetExtension($leaf).ToLower())) { return $true }
  if ($leaf -like '*.bak-*') { return $true }
  return $false
}

# ---------- 客户端安装目录 ----------
# 仓库里凡是「客户端安装目录」的绝对路径，一律存成 {{APP_ROOT}}/ 前缀；
# apply 时展开成本机路径，capture 时归一成占位符。
#
# 关键修复（2026-11-10）：旧版正则把目录名写死成 DeepSeekHarness，
# 客户端装在 D:\DSH 时占位符机制整体失效（本机路径原样入库 → 另一台 lock 与 package.json 对不上 → install 半装 → 启动崩）。
# 现在按「本机 -AppRoot 的实际末级目录名」生成正则：DSH、DeepSeekHarness、任意目录名都能命中。
function Get-AppRootLeaf([string]$appRoot) {
  $leaf = Split-Path -Leaf ($appRoot.TrimEnd('\', '/'))
  if ([string]::IsNullOrWhiteSpace($leaf)) { $leaf = 'DeepSeekHarness' }
  return $leaf
}

function Get-AppRootPattern([string]$appRoot) {
  $leaf = Get-AppRootLeaf $appRoot
  # 匹配 [盘符]:[\...\]<末级目录名>，含 JSON 双反斜杠写法；不匹配 <名字>-xxx 这类更长的目录
  return ('(?i)(?<![A-Za-z0-9_])[A-Z]:[\\/]+(?:[^\s"''`,;()\[\]]*[\\/]+)?' + [regex]::Escape($leaf) + '(?![\w-])(?:[\\/]+)?')
}

function Get-AppRootFwd([string]$appRoot) {
  return ($appRoot -replace '\\', '/').TrimEnd('/')
}

# 把文本里「本机安装目录」的各种写法整体替换成 $replacement。
# 先做字面替换（覆盖任意目录名、任意盘符，这是主路径），再用正则兜底别的机器残留的同名目录。
function Convert-AppRootText([string]$text, [string]$appRoot, [string]$replacement) {
  $fwd   = Get-AppRootFwd $appRoot
  $plain = $appRoot.TrimEnd('\', '/')
  $text = $text.Replace($plain, $replacement)
  $text = $text.Replace($fwd,   $replacement)
  # JSON 里的双反斜杠写法：D:\\DeepSeekHarness
  $text = $text.Replace(($plain -replace '\\', '\\\\'), ($replacement -replace '/', '\\\\'))
  # 兜底：别的机器残留的同名目录（任意盘符）
  $pattern = Get-AppRootPattern $appRoot
  return [regex]::Replace($text, $pattern, ($replacement + '/'))
}

# ---------- 文本读写（保 BOM） ----------
function Read-TextPreserveBom([string]$path) {
  $bytes = [IO.File]::ReadAllBytes($path)
  $text = [Text.Encoding]::UTF8.GetString($bytes)
  if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  return $text
}

# 原子落盘：先写同目录临时文件，再 Move-Item -Force 覆盖目标。
# 为什么必须：apply 会写 storages\workspace.json、profiles\<名字>\package.json 这些
# DSH 启动就要解析的文件。裸 WriteAllText 是「先截断再写」，进程在中间被杀（关机、
# 任务管理器结束进程、断电）就会留下半截 JSON，客户端下次启动直接读不出来。
# Move-Item 在同卷上走 MoveFileEx + REPLACE_EXISTING，是原子的；目标被别的进程占用时
# 会短暂失败，所以带递增重试，最后实在换不掉才退回直写（并清临时文件）。
# 读 JSON 时容忍「极短的占用窗口」：面板保存走原子写（rename），读者正好撞上那一瞬
# 会拿到 share violation。这里短重试；重试用尽返回 $null —— 调用方必须把 $null 与
# 「文件本来就不存在」区分开，否则一次临时失败会被误读成「没配置」。
function Read-JsonFileWithRetry([string]$path, [int]$tries = 6, [int]$baseMs = 20) {
  if (-not $path -or -not (Test-Path -LiteralPath $path)) { return $null }
  for ($i = 0; $i -lt $tries; $i++) {
    try { return (Get-Content -LiteralPath $path -Raw -Encoding utf8 -ErrorAction Stop | ConvertFrom-Json) } catch {
      if ($i -eq ($tries - 1)) { return $null }
      Start-Sleep -Milliseconds ($baseMs * ($i + 1))
    }
  }
  return $null
}
function Write-FileAtomic([string]$path, [string]$text, $encoding) {
  if (-not $encoding) { $encoding = New-Object Text.UTF8Encoding($false, $false) }
  $dir = Split-Path -Parent $path
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $tmp = $path + ".tmp-" + $PID + "-" + ([guid]::NewGuid().ToString("N").Substring(0, 6))
  [IO.File]::WriteAllText($tmp, $text, $encoding)
  for ($i = 0; $i -lt 25; $i++) {
    try {
      Move-Item -LiteralPath $tmp -Destination $path -Force -ErrorAction Stop
      return $true
    } catch {
      Start-Sleep -Milliseconds (8 * ($i + 1))
    }
  }
  try {
    [IO.File]::WriteAllText($path, $text, $encoding)
    return $false
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  }
}
function Write-TextPreserveBom([string]$path, [string]$text) {
  $hasBom = $false
  if (Test-Path -LiteralPath $path) {
    $b = [IO.File]::ReadAllBytes($path)
    $hasBom = ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF)
  }
  # 这个函数写的是 DSH 启动就要解析的文件（cordis.yml / cordis.patch.yml / profile\package.json /
  # AGENTS.md / skills），半截写入会让宿主直接 fatal —— 所以走原子写。BOM 选择语义不变。
  Write-FileAtomic $path $text (New-Object Text.UTF8Encoding($hasBom, $false))
}

# ---------- 宿主版本 ----------
# 真正的 app 版本在 <AppRoot>\resources\app\package.json 的 version；
# <AppRoot>\version 里是 Electron 版本（44.7.0 这种），拿它当版本依据会误判「两端已对齐」。
#
# 两种客户端构建都要认：
#   解包版 → <AppRoot>\resources\app\package.json
#   打包版 → <AppRoot>\resources\app.asar（里面仍有 dsh\package.json，版本与本机 app 版一致）
# 只认前者时，打包版机器会「读不到版本」→ 跳过校验，bundle 探路也全落空。
function Get-AsarEntryText([string]$asar, [string]$entryPath) {
  # entryPath 用 '/' 分段，例如 'dsh/package.json'；读不到返回 $null。
  # asar 结构：16 字节头（偏移 4 = header 长度，偏移 12 = JSON 长度，数据从 8+headerSize 起算）。
  #
  # 这里**不整体 JSON.parse**：asar 头部有 5.7MB，而 PowerShell 5.1 的 ConvertFrom-Json
  # （JavaScriptSerializer）默认上限 2MB，直接解析必然抛 "length of the string exceeds"。
  # 改为在头部文本里定位锚点 '"dsh":{"files":{' 后的第一个 '"package.json":{'，
  # 从它紧邻的 "size"/"offset" 取值，再把那一段小文件读出来（小文件解析没有上限问题）。
  if (-not (Test-Path -LiteralPath $asar)) { return $null }
  if ($entryPath -notmatch '^(.+)/([^/]+)$') { return $null }
  $parent = $Matches[1]
  $leaf = $Matches[2]
  $fs = $null
  try {
    $fs = [IO.File]::Open($asar, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    $head = New-Object byte[] 16
    if ($fs.Read($head, 0, 16) -ne 16) { return $null }
    $headerSize = [int64][BitConverter]::ToUInt32($head, 4)
    $jsonLen = [int][BitConverter]::ToUInt32($head, 12)
    if ($jsonLen -lt 2 -or $jsonLen -gt 200MB) { return $null }
    $jsonBytes = New-Object byte[] $jsonLen
    $read = 0
    while ($read -lt $jsonLen) {
      $n = $fs.Read($jsonBytes, $read, $jsonLen - $read)
      if ($n -le 0) { return $null }
      $read += $n
    }
    $text = [Text.Encoding]::UTF8.GetString($jsonBytes)
    $anchor = '"' + $parent + '":{"files":{'
    $ai = $text.IndexOf($anchor)
    if ($ai -lt 0) { return $null }
    $ei = $text.IndexOf('"' + $leaf + '":{', $ai)
    if ($ei -lt 0) { return $null }
    $chunk = $text.Substring($ei, [Math]::Min(400, $text.Length - $ei))
    $m = [regex]::Match($chunk, '"size":(\d+),"offset":"?(\d+)"?')
    if (-not $m.Success) { return $null }
    $size = [int64]$m.Groups[1].Value
    $off = [int64]$m.Groups[2].Value
    if ($size -le 0 -or $size -gt 8MB) { return $null }
    $fs.Position = [int64](8 + $headerSize) + $off
    $bytes = New-Object byte[] $size
    $read = 0
    while ($read -lt $size) {
      $n = $fs.Read($bytes, $read, $size - $read)
      if ($n -le 0) { return $null }
      $read += $n
    }
    return [Text.Encoding]::UTF8.GetString($bytes)
  } catch { return $null } finally { if ($fs) { $fs.Dispose() } }
}

function Get-HostAppVersion([string]$appRoot) {
  $p = Join-Path $appRoot 'resources\app\package.json'
  if (Test-Path -LiteralPath $p) {
    try { return [string](Get-Content -LiteralPath $p -Raw -Encoding utf8 | ConvertFrom-Json).version } catch { }
  }
  $asar = Join-Path $appRoot 'resources\app.asar'
  if (Test-Path -LiteralPath $asar) {
    $text = Get-AsarEntryText $asar 'dsh/package.json'
    if ($text) {
      try { return [string]($text | ConvertFrom-Json).version } catch { }
    }
  }
  return $null
}

# 宿主自带 bundle 的落点：解包版在 resources\app\dsh\node_modules，打包版在 app.asar.unpacked\dsh\node_modules。
function Get-HostDshNodeModules([string]$appRoot) {
  return @(
    (Join-Path $appRoot 'resources\app\dsh\node_modules'),
    (Join-Path $appRoot 'resources\app.asar.unpacked\dsh\node_modules')
  )
}

function Get-HostNodeExe([string]$appRoot) {
  $p = Join-Path $appRoot 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
  if (Test-Path -LiteralPath $p) { return $p }
  # 后台自动同步是从客户端进程拉起来的，PATH 里往往**没有** node（用户交互终端里才有）。
  # 只认 PATH 会让「会话头部 cwd 修正」在无人值守时静默跳过，拉取后会话全部变成
  # 带 {{APP_ROOT}} 占位符的文件，DSH 一个都不登记 —— 用户看到的就是「工作区还在、会话没了」。
  # 所以这里把常见安装位置也探一遍。
  $guesses = @()
  foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
    if (-not $base) { continue }
    $guesses += (Join-Path $base 'nodejs\node.exe')
    $guesses += (Join-Path $base 'Programs\nodejs\node.exe')
    $guesses += (Join-Path $base 'Volta\bin\node.exe')
    $guesses += (Join-Path $base 'fnm\node.exe')
  }
  foreach ($g in $guesses) {
    if (Test-Path -LiteralPath $g) { return $g }
  }
  try {
    $c = Get-Command node -ErrorAction Stop
    if ($c -and $c.Source) { return $c.Source }
  } catch { }
  return $null
}

# 能跑 Node 脚本的「执行器」：优先真 Node；没有的话用客户端自带的 Electron
# （ELECTRON_RUN_AS_NODE=1 时它就是 node，自带 zstd，版本通常比用户装的还新）。
# 用户机器上经常根本没装独立 Node —— 只认 node.exe 会让会话头部永远修不了。
function Get-HostNodeRunner([string]$appRoot) {
  $node = Get-HostNodeExe $appRoot
  if ($node) { return @{ Exe = $node; Electron = $false } }
  if (-not (Test-Path -LiteralPath $appRoot)) { return $null }
  $exes = @(Get-ChildItem -LiteralPath $appRoot -Filter '*.exe' -File -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -notmatch 'Uninstall' })
  $hostExe = $exes | Where-Object { $_.Name -match 'DeepSeek Harness' } | Select-Object -First 1
  if (-not $hostExe) { $hostExe = $exes | Select-Object -First 1 }
  if ($hostExe) { return @{ Exe = $hostExe.FullName; Electron = $true } }
  return $null
}

$script:AsarBundleNameCache = @{}
# 打包版客户端把宿主 bundle 整个塞在 app.asar 里（dsh/node_modules/<pkg>），磁盘上**没有**对应目录。
# 只按路径判断会让 asar 版机器把 20 多个自带 bundle 全误报成「找不到」，进而误删实验性 bundle。
# 这里交给客户端自带 node 读 asar 头，列出包内 node_modules 下的包名（两级，够 @scope/name）。
function Get-AsarBundleNames([string]$appRoot) {
  $asar = Join-Path $appRoot 'resources\app.asar'
  if (-not (Test-Path -LiteralPath $asar)) { return $null }
  $node = Get-HostNodeExe $appRoot
  if (-not $node) { return $null }
  if ($script:AsarBundleNameCache.ContainsKey($asar)) { return $script:AsarBundleNameCache[$asar] }
  $js = @'
const fs=require('fs');
const a=process.argv[2];
const fd=fs.openSync(a,'r');const h=Buffer.alloc(16);fs.readSync(fd,h,0,16,0);
const jl=h.readUInt32LE(12);const b=Buffer.alloc(jl);fs.readSync(fd,b,0,jl,16);fs.closeSync(fd);
const t=JSON.parse(b.toString('utf8'));
const nm=(t.files&&t.files.dsh&&t.files.dsh.files&&t.files.dsh.files.node_modules)||(t.files&&t.files.node_modules);
const out=[];
(function walk(node,prefix,depth){
  if(!node||!node.files||depth>2) return;
  for(const [k,v] of Object.entries(node.files)){
    const name=prefix?prefix+'/'+k:k;
    if(v&&v.files){ out.push(name); walk(v,name,depth+1); }
  }
})(nm,'',1);
process.stdout.write(JSON.stringify(out));
'@
  $tmp = Join-Path $env:TEMP ('asar-names-' + [Guid]::NewGuid().ToString('N') + '.cjs')
  try {
    [IO.File]::WriteAllText($tmp, $js, (New-Object Text.UTF8Encoding($false)))
    $raw = (& $node $tmp $asar 2>$null | Out-String)
    $names = @($raw.Trim() | ConvertFrom-Json)
    $script:AsarBundleNameCache[$asar] = $names
    return $names
  } catch {
    $script:AsarBundleNameCache[$asar] = $null
    return $null
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  }
}

# 判断 bundle 是否存在于宿主（路径 or asar 包内）。判不了返回 $true（宁可放过，也别误删）。
function Test-HostBundle([string]$appRoot, [string]$bundle) {
  $rel = ($bundle -replace '/', '\')
  foreach ($m in (Get-HostDshNodeModules $appRoot)) {
    if (Test-Path -LiteralPath (Join-Path $m ($rel + '\package.json'))) { return $true }
  }
  $names = Get-AsarBundleNames $appRoot
  if ($null -eq $names) { return $true }
  return ($names -contains $bundle)
}

function Get-HostElectronVersion([string]$appRoot) {
  $p = Join-Path $appRoot 'version'
  if (-not (Test-Path -LiteralPath $p)) { return $null }
  return (Read-TextPreserveBom $p).Trim()
}

# ---------- 客户端根（AppRoot）自动定位 ----------
# 客户端可能装在任意盘/任意目录，也会被卸载重装到别处；脚本里写死一个盘符换机或换盘就废。
# 定位顺序：显式参数（且要对得上）→ 环境变量 → 注册表卸载项的 InstallLocation（最权威）→ 常见位置。
function Test-AppRootDir([string]$path) {
  if ([string]::IsNullOrWhiteSpace($path)) { return $false }
  $p = $path.TrimEnd('\', '/')
  # 这里拿到的是「候选路径」：可能指向不存在的盘（换过盘的机器、探测列表里的 G:\DSH）。
  # PS 5.1 的 Join-Path 对不存在的盘符会抛 DriveNotFoundException，$ErrorActionPreference=Stop 时
  # 直接把调用它的脚本（restore / sync）打断。字符串拼接 + SilentlyContinue 更稳。
  $asar = $p + '\resources\app.asar'
  $plain = $p + '\resources\app\package.json'
  return (Test-Path -LiteralPath $asar -ErrorAction SilentlyContinue) -or (Test-Path -LiteralPath $plain -ErrorAction SilentlyContinue)
}

function Get-InstalledAppLocation([string]$namePattern) {
  $roots = @(
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
  )
  foreach ($r in $roots) {
    try {
      $items = Get-ItemProperty -Path $r -ErrorAction Stop
    } catch { continue }
    foreach ($it in $items) {
      if (-not $it) { continue }
      if ($it.DisplayName -and ($it.DisplayName -like $namePattern) -and $it.InstallLocation) {
        if (Test-AppRootDir $it.InstallLocation) { return $it.InstallLocation.TrimEnd('\', '/') }
      }
    }
  }
  return $null
}

function Resolve-DshAppRoot([string]$explicit) {
  $tried = @()
  if ($explicit) {
    if (Test-AppRootDir $explicit) { return $explicit.TrimEnd('\', '/') }
    $tried += $explicit
  }
  if ($env:DSH_APP_ROOT) {
    if (Test-AppRootDir $env:DSH_APP_ROOT) { return $env:DSH_APP_ROOT.TrimEnd('\', '/') }
    $tried += $env:DSH_APP_ROOT
  }
  $reg = Get-InstalledAppLocation '*DeepSeek Harness*'
  if ($reg) { return $reg }
  $candidates = @()
  foreach ($r in @($env:LOCALAPPDATA, $env:ProgramFiles, ${env:ProgramFiles(x86)})) {
    if ($r) { $candidates += (Join-Path $r 'Programs\DeepSeekHarness'); $candidates += (Join-Path $r 'DeepSeekHarness') }
  }
  $candidates += 'D:\DeepSeekHarness', 'D:\DSH', 'G:\DeepSeekHarness', 'G:\DSH', 'E:\DeepSeekHarness'
  if ($env:DSH_HOME) {
    # .dsh 与客户端常在同一层盘位的不同目录，这里只做兜底试探
    $candidates += (Join-Path (Split-Path -Parent $env:DSH_HOME) 'DeepSeekHarness')
  }
  foreach ($c in $candidates) {
    if ($c -and (Test-AppRootDir $c)) { return $c.TrimEnd('\', '/') }
  }
  return $null
}

# ---------- 同步内容勾选（config-sync-scope.json）----------
# 面板「同步内容」卡片的落点：每组一行、组内还能排除单项。文件不存在 = 全勾（老行为不变）。
# 纪律：勾选只决定「要不要处理」——跳过就是既不抓也不还原；
#       只有 deleteCloud 打开时才顺手删掉仓库里那份副本（默认关闭，删了就不可逆）。
$SyncScopeGroups = @('profile', 'prompt', 'skills', 'presets', 'storages-record', 'settings', 'mnemon', 'local-plugins', 'plugin-data', 'extra', 'workspace', 'conversations')

# ---------- 插件数据 / 额外路径（0.3.51 起）----------
# 背景：以前的同步范围是白名单（十组固定清单），新装的插件如果自己往 <DshHome>\<插件名>\ 或
# 自定义目录里写配置/数据，默认一个都带不走。这里补两组：
#   plugin-data —— 自动枚举 <DshHome> 的一级子目录（排除已被其他组覆盖的系统目录），每个插件一项，
#                  递归收符合规则的小文件；
#   extra       —— 用户在面板上自己填的额外路径（文件或目录），一项一条。
# 两组的规则都写在配置文件 <DshHome>\config-sync-extra.json（本机，不进仓库）：
# 排除名单可改、单文件上限可改（硬顶 100MB —— GitHub 单文件超过 100MB 会被拒收，调大也没用）。
$SyncExtraHardMaxBytes = 104857600

# 安全必需项：用户自己的 config-sync-extra.json 不能把它们去掉。
# 起因（本机实测）：设置文件里的 exclude / skipDirs 是**整份替换**语义，用户早先存下的 50 条旧快照
# 会让 0.6.12 新增的 browser-profiles 规则整条失效 —— 那目录里有 3,696 个文件 / 297MB，含密码库。
# 这两个字段可以在面板里删改某一条，但下面这些名字不允许消失。
$SyncExtraMandatorySkipDirs = @(
  'browser-profiles',
  # 跨版本 / 跨机暂存区：里面是云端原样的启动文件或待人工 link 的插件，
  # 不属于本机插件数据，绝不能再被 capture 当成插件槽上传。
  'profile-from-cloud', 'prompt-from-cloud', 'local-plugins-restore'
)
$SyncExtraMandatoryExcludes = @(
  'browser-profiles', 'User Data', 'Login Data', 'Cookies', 'Web Data', 'Local State',
  # SQLite 运行态文件：程序开着时 -shm/-wal 必然被独占锁定，读一次就抛
  # 「being used by another process」，整次 push 直接崩（实测 issue #17：xiaocan.db-shm）。
  # 它们本来也不是配置而是运行期状态，任何情况下都不该进仓库 —— 所以放进强制名单，
  # 用户在面板里改 exclude（整份替换语义）也删不掉。
  '*.db-shm', '*.db-wal', '*.db-journal', '*.sqlite-shm', '*.sqlite-wal', '*.sqlite-journal',
  '*-shm', '*-wal', '*-journal',
  # 运行期 .lock 锁文件（如 .dws-runtime.lock）：进程独占且对别的机器无意义，强制排除
  '*.lock'
)

# 浏览器剖面 / 凭据库：插件把 CDP 用的 Edge/Chrome 用户目录放在这里，本机实测
# <DshHome>\plugin-data\browser-profiles 有 3,696 个文件 / 297 MB，含 Login Data（密码库）、
# Cookies（登录态）、Web Data（自动填充）。这些一旦进仓库就等于把登录态搬走，
# 而且体积足够让一次 push 直接失败。按**路径段**判定，深层嵌套也拦得住。
$SyncBlockedProfileSegments = @(
  'browser-profiles', 'user data', 'login data', 'login data for account',
  'cookies', 'cookies-journal', 'web data', 'web data-journal', 'secure preferences',
  'local state', 'history', 'history-journal', 'top sites', 'current session', 'current tabs'
)

function Test-BlockedProfilePath([string]$rel) {
  if (-not $rel) { return $false }
  foreach ($seg in @($rel -split '[\\/]' | Where-Object { $_ })) {
    if ($SyncBlockedProfileSegments -contains $seg.ToLowerInvariant()) { return $true }
  }
  return $false
}

$SyncExtraDefaultSkipDirs = @(
  'profiles', 'skills', '.agent-presets', 'storages', 'sessions', 'attachments', 'logs', 'backups',
  'update-staging', 'electron', 'dsh-runtimes', 'dsh-market', '.dsh-plugin-market', 'dsh-session-manager',
  'browser-profiles', 'im', 'node_modules', 'profile-from-cloud', 'prompt-from-cloud', 'local-plugins-restore'
)

$SyncExtraDefaultExclude = @(
  '*.db', '*.db-*', '*.db3', '*.sqlite', '*.sqlite3', '*.sqlite-*', '*.db-shm', '*.db-wal',
  '*.node', '*.exe', '*.dll', '*.asar', '*.pak', '*.bin', '*.iso', '*.img',
  '*.zip', '*.7z', '*.rar', '*.tar', '*.gz', '*.tgz', '*.mp4', '*.mkv', '*.avi',
  '*.log', '*.log.*', '*.tmp', '*.bak', '*.bak-*', '*.old', '*.orig', '*.swp', '*.lock',
  '*.env', '.env*', 'config-sync-gh.json', 'config-sync-feedback-outbox.json', 'dsh-config-sync.json', 'dsh-ssh-master.key',
  'api-key', '*.pem', '*.key', '*.p12', '*.pfx', '*.crt',
  '*cache*', '*token*', '*secret*', '*credential*', '*password*', '*vault*',
  'browser-profiles', 'User Data', 'Login Data', 'Cookies', 'Web Data', 'Local State',
  'node_modules', '.git', '.cache', '__pycache__', '.venv'
)

# 本机私有文件名黑名单：绝不允许抓进同步仓库或推到云端
$SyncPrivateFileNames = @(
  'config-sync-gh.json',
  'config-sync-feedback-outbox.json',
  'dsh-config-sync.json',
  'config-sync-state.json',
  'config-sync-roots.json',
  'config-sync-scope.json',
  'config-sync-delete-cloud.json',
  'config-sync-migration-cleanup.json',
  'config-sync-extra.json',
  'sync-notices.json',
  '.credentials.yaml',
  '.env',
  'dsh-ssh-master.key'
)

function Test-PrivateSecretFileName([string]$path) {
  if (-not $path) { return $false }
  $leaf = ([IO.Path]::GetFileName($path)).ToLowerInvariant()
  if (-not $leaf) { return $false }
  if ($SyncPrivateFileNames -contains $leaf) { return $true }
  if ($leaf -like '.env.*' -or $leaf -like '*.pem' -or $leaf -like '*.key' -or $leaf -like '*.p12' -or $leaf -like '*.pfx') { return $true }
  return $false
}

# 凭据内容嗅探：名字看不出、内容里却带登录态或 GitHub 令牌的文件不能进仓库。
$SyncExtraSecretMarkers = @(
  '"accesstoken"', '"refreshtoken"', '"idtoken"', '"apikey"', '"api_key"',
  '"clientsecret"', '"privatekey"', '"password"', '"webdavpass"', '"updatetoken"',
  'authorization: bearer', 'github_token=', 'gh_token='
)
$SyncGitHubTokenPattern = 'gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}'
$SyncPemHeadPattern = '-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|PuTTY-User-Key-File-[0-9]'
# 与 runtime/extra-rules.mjs 的 CODE_EXTS 一致：源码扩展名不做「字段名子串」扫描（否则名单定义文件自身被误杀），
# GitHub token / PEM 私钥头 / 运行时真实密钥仍对所有扩展名拦截；两边一致性由 selftest 断言。
$SyncExtraCodeExts = @(
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte', '.css', '.scss', '.less',
  '.html', '.md', '.ps1', '.psm1', '.sh', '.bash', '.zsh', '.py', '.rb', '.go', '.rs', '.java',
  '.c', '.h', '.cpp', '.bat', '.cmd', '.sql', '.proto'
)

function Get-SyncRepoRunnerFiles {
  # 与 sync-engine.mjs ensureRepoRunner 写入仓库根/tools 的执行体清单一致（含全部 .mjs 模块与 tools 子路径）
  return @(
    'sync-engine.mjs', 'platform.mjs', 'contract.mjs', 'machines.mjs', 'webdav.mjs', 'conversations.mjs',
    'zip.mjs', 'extra-rules.mjs', 'settings-sources.mjs', 'porting.mjs', 'atomic-write.mjs', 'prompt-merge.mjs',
    'post-exit.mjs', 'install-plugin.mjs',
    'apply.ps1', 'capture.ps1', 'sync.ps1', 'restore.ps1', 'post-exit.ps1', 'dsh-sync-common.ps1',
    'tools/session-log-guard.mjs', 'tools/session-log-lib.mjs', 'tools/fix-session-cwd.mjs', 'tools/session-cache-guard.mjs'
  )
}

$script:ActiveSecretCache = $null
function Get-ActiveRuntimeSecrets([string]$DshHomeHint = '') {
  if ($null -ne $script:ActiveSecretCache) { return $script:ActiveSecretCache }
  $list = New-Object System.Collections.Generic.List[string]
  $add = {
    param([string]$v)
    if ($v) {
      $t = $v.Trim()
      if ($t.Length -ge 12 -and -not $t.StartsWith('$') -and $t -notmatch '^env:') {
        if (-not $list.Contains($t)) { [void]$list.Add($t) }
      }
    }
  }
  foreach ($n in @('DSH_CONFIG_SYNC_GH_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN')) {
    & $add ([Environment]::GetEnvironmentVariable($n))
    & $add ([Environment]::GetEnvironmentVariable($n, 'User'))
    & $add ([Environment]::GetEnvironmentVariable($n, 'Machine'))
  }
  $dh = if ($DshHomeHint) { $DshHomeHint } elseif ($env:DSH_HOME) { $env:DSH_HOME } else { (Join-Path $HOME '.dsh') }
  if ($dh) {
    foreach ($fn in @('config-sync-gh.json', 'dsh-config-sync.json')) {
      $p = Join-Path $dh $fn
      if (Test-Path -LiteralPath $p) {
        try {
          $j = Read-JsonFileWithRetry $p
          if ($j.token) { & $add ([string]$j.token) }
          if ($j.updateToken) { & $add ([string]$j.updateToken) }
          if ($j.webdavPass) { & $add ([string]$j.webdavPass) }
          if ($j.tokenEnv) {
            $en = [string]$j.tokenEnv
            & $add ([Environment]::GetEnvironmentVariable($en))
            & $add ([Environment]::GetEnvironmentVariable($en, 'User'))
          }
        } catch { }
      }
    }
  }
  $script:ActiveSecretCache = @($list)
  return $script:ActiveSecretCache
}

$SyncConfigCommentExts = @('.yml', '.yaml', '.json', '.jsonc')

# 去掉 YAML/JSONC 的整行与行尾注释（仅注释，不碰引号内文本）。与 JS stripConfigComments 对齐。
# 仅用于 SECRET_MARKERS 字段名扫描；真实 token/PEM/运行时密钥仍对原始全文检测。
function Remove-ConfigComments([string]$Text) {
  $dq = [char]34; $sq = [char]39; $bs = [char]92; $hash = [char]35; $slash = [char]47
  $lines = ([string]$Text) -split "`r?`n"
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($line in $lines) {
    $sb = New-Object System.Text.StringBuilder
    $quote = [char]0
    $n = $line.Length
    for ($i = 0; $i -lt $n; $i++) {
      $ch = $line[$i]
      if ($quote -ne [char]0) {
        [void]$sb.Append($ch)
        if ($ch -eq $bs -and $quote -eq $dq -and ($i + 1) -lt $n) { $i++; [void]$sb.Append($line[$i]); continue }
        if ($ch -eq $quote) { $quote = [char]0 }
        continue
      }
      if ($ch -eq $dq -or $ch -eq $sq) { $quote = $ch; [void]$sb.Append($ch); continue }
      $prevOk = ($i -eq 0) -or [char]::IsWhiteSpace($line[$i - 1])
      if ($ch -eq $hash -and $prevOk) { break }
      if ($ch -eq $slash -and ($i + 1) -lt $n -and $line[$i + 1] -eq $slash -and $prevOk) { break }
      [void]$sb.Append($ch)
    }
    [void]$out.Add($sb.ToString())
  }
  return ($out -join "`n")
}

function Test-SyncExtraSecret([string]$file, [string]$DshHomeHint = '') {
  try {
    if (Test-PrivateSecretFileName $file) { return $true }
    $item = Get-Item -LiteralPath $file -Force
    if ($item.PSIsContainer) { return $false }   # 目录由调用方逐文件判定
    $len = [long]$item.Length
    if ($len -le 2100000) {
      $sample = [IO.File]::ReadAllBytes($file)
    } else {
      # 旧写法对 >8MB 直接 return $false —— 一个大 JSON 导出、把令牌记在末尾的日志就能绕过
      # 唯一一道门禁原样进仓库。改成头尾各抽 512KB（令牌一般落在配置头部或日志尾部）。
      $fs = [IO.File]::OpenRead($file)
      try {
        $chunk = [int](512 * 1024)
        $headLen = [int][Math]::Min($chunk, $len)
        $head = New-Object byte[] $headLen
        $headRead = $fs.Read($head, 0, $headLen)
        $tailStart = [long][Math]::Max(0, $len - $chunk)
        [void]$fs.Seek($tailStart, [IO.SeekOrigin]::Begin)
        $tailLen = [int][Math]::Min($chunk, $len - $tailStart)
        $tail = New-Object byte[] $tailLen
        $tailRead = $fs.Read($tail, 0, $tailLen)
        $sample = New-Object byte[] ($headRead + $tailRead)
        [Array]::Copy($head, 0, $sample, 0, $headRead)
        [Array]::Copy($tail, 0, $sample, $headRead, $tailRead)
      } finally { $fs.Dispose() }
    }
    # 用 latin1（码位 = 字节）解码：二进制文件里的 ASCII 令牌照样能命中，
    # 也不会因为非法 UTF-8 序列抛错。旧写法「含 NUL 就 return $false」等于给二进制开后门。
    $rawText = [Text.Encoding]::GetEncoding(28591).GetString($sample)
    if ($rawText -match $SyncGitHubTokenPattern) { return $true }
    if ($rawText -match $SyncPemHeadPattern) { return $true }
    foreach ($sec in (Get-ActiveRuntimeSecrets $DshHomeHint)) {
      if ($rawText.Contains($sec)) { return $true }
    }
    # 与 JS looksSecretFile 对齐：源码扩展名跳过 SECRET_MARKERS 字段名子串扫描，上面的真实凭据检查不豁免。
    $ext = [IO.Path]::GetExtension($file).ToLowerInvariant()
    if ($SyncExtraCodeExts -contains $ext) { return $false }
    # issue #42：可注释配置文件先剥离 # / // 注释再做「字段名/Bearer」标记扫描；
    # 上面的 GitHub token / PEM / 运行时密钥检测仍对原始全文进行，不受注释剥离影响。
    $scanText = $rawText
    if ($SyncConfigCommentExts -contains $ext) { $scanText = Remove-ConfigComments $rawText }
    $text = $scanText.ToLowerInvariant()
    foreach ($m in $SyncExtraSecretMarkers) {
      if ($m -eq 'authorization: bearer') { continue }
      if ($text.Contains($m)) { return $true }
    }
    # authorization: bearer 只在其后跟的是像真实令牌的串时才算凭据，<占位符>/中文说明不算。
    $rxBearer = [regex]'(?i)authorization\s*:\s*bearer\s+([^\s''"]+)'
    foreach ($mm in $rxBearer.Matches($scanText)) {
      $tok = ([string]$mm.Groups[1].Value) -replace '[\),.;]+$', ''
      if ($tok -match '^[A-Za-z0-9._~+/\-]{8,}$' -and $tok -notmatch '^[<{%]') { return $true }
    }
    return $false
  } catch {
    # 读不了 = 判不了。旧写法 catch 里 return $false，等于「读不了就放行」：超长路径、被独占、
    # 权限不足的文件会静默进仓库。这里改成宁可跳过（调用方会记进未同步清单并告警）。
    return $true
  }
}

# 自动枚举时被凭据嗅探挡下的文件：抓完集中 Warn 一次，用户知道"这些没进来、为什么"
$script:SyncExtraSecretSkips = New-Object System.Collections.ArrayList
function Reset-SyncExtraSecretSkips { $script:SyncExtraSecretSkips.Clear() }
function Get-SyncExtraSecretSkips { return @($script:SyncExtraSecretSkips) }

# 仓库里的 settings\xxx.json ↔ 本机实际路径。三处（capture / apply / restore）共用这一份，
# 否则「从仓库还原」会把文件放错目录：实测 dsh-workspaces.json 被丢到 ~/.dsh 根，
# 而 DSH 读的是 ~/.dsh\storages\workspace.json，工作区看起来全部消失。
# 同一 DSH 目录的同步互斥：capture 和 apply 都可能被「面板按钮 / 自动 watcher / 定时任务」同时触发，
# 两个进程撞同一个文件会抛 .NET IOException（实测 package.json「being used by another process」）。
# 命名 Mutex 在进程退出时自动释放，崩溃也不会留下死锁文件。
# 返回 $true 表示拿到锁；$false 表示已有同步在跑，调用方应明确告知用户本次没有执行（退出码非 0，不假绿）。
function Lock-SyncRun([string]$DshHome, [string]$Label) {
  try {
    $sha1 = [System.Security.Cryptography.SHA1]::Create()
    $bytes = [Text.Encoding]::UTF8.GetBytes(([string]$DshHome).ToLowerInvariant())
    $hash = -join ($sha1.ComputeHash($bytes) | ForEach-Object { $_.ToString("x2") })
    $sha1.Dispose()
    $name = "Local\dsh-config-sync-" + $hash.Substring(0, 16)
    $script:SyncRunMutex = New-Object System.Threading.Mutex($false, $name)
    try {
      return $script:SyncRunMutex.WaitOne(0)
    } catch [System.Threading.AbandonedMutexException] {
      # 上一个进程崩了，锁被系统留给我们：视为拿到（这正是 Mutex 比锁文件好的地方）
      return $true
    }
  } catch {
    # 拿不到互斥能力（极老系统 / 受限环境）时不能因此阻止同步：放行并留一句警告
    Warn ("无法启用同步互斥（" + $_.Exception.Message + "），本次 " + $Label + " 继续执行")
    return $true
  }
}

# 只探测「有没有别的同步动作正在跑」，不持有锁：
# pull 会先下载/快进仓库、再调 apply 落地配置。如果等到 apply 才发现锁被占用，
# 仓库已经变了而配置没变 —— 半截状态。所以拉取要在动手前先问一句。
# 探测本身有极小竞态（问完到 apply 抢锁之间），但 apply 那层仍然是权威判据。
function Test-SyncRunBusy([string]$DshHome) {
  $hash = [System.Security.Cryptography.SHA1]::Create()
  try {
    $bytes = [Text.Encoding]::UTF8.GetBytes(([string]$DshHome).ToLowerInvariant())
    $hex = (($hash.ComputeHash($bytes) | ForEach-Object { $_.ToString("x2") }) -join "")
    $name = "Local\dsh-config-sync-" + $hex.Substring(0, 16)
    $m = New-Object System.Threading.Mutex($false, $name)
  } catch {
    # 建不出互斥时不要挡住用户：宁可放行（apply 那层还会再判一次）
    return $false
  } finally { try { $hash.Dispose() } catch { } }
  try {
    try {
      if ($m.WaitOne(0)) { try { $m.ReleaseMutex() } catch { }; return $false }
      return $true
    } catch [System.Threading.AbandonedMutexException] {
      # 上一个持锁进程崩了：锁是空的，别把它当占用
      try { $m.ReleaseMutex() } catch { }
      return $false
    }
  } catch { return $false } finally { try { $m.Dispose() } catch { } }
}
function Get-SyncSettingsMap([string]$DshHome, [string]$ProfileName) {
  return @(
    @{ Repo = 'settings\our-free-model.json';        Src = (Join-Path $DshHome 'our-free-model\settings.json');                          Label = 'our-free-model 插件设置' }
    @{ Repo = 'settings\comfyui-workflows.json';     Src = (Join-Path $DshHome 'data\dsh-comfyui\workflows.json');                    Label = 'ComfyUI 工作流库' }
    @{ Repo = 'settings\dsh-pet-main-config.jsonc';  Src = (Join-Path $DshHome 'dsh-pet\main-config.jsonc');                          Label = '桌宠配置' }
    @{ Repo = 'settings\dsh-market-state.json';      Src = (Join-Path $DshHome ("profiles\" + $ProfileName + '\.dsh-market\state.json')); Label = '插件市场状态' }
    @{ Repo = 'settings\dsh-pet-memory.json';        Src = (Join-Path $DshHome 'dsh-pet\memory.json');                                Label = '桌宠记忆' }
    @{ Repo = 'settings\our-free-model-picks.json';  Src = (Join-Path $DshHome 'our-free-model\picks.json');                          Label = 'our-free-model 收藏' }
    @{ Repo = 'settings\dsh-im-interface-language.json'; Src = (Join-Path $DshHome 'integrations\dsh-im\interface-language.json');   Label = 'dsh-im 界面语言' }
    @{ Repo = 'settings\dsh-qq-config.json';         Src = (Join-Path $DshHome 'integrations\dsh-qq\config.json');                    Label = 'QQ 集成配置' }
    @{ Repo = 'settings\dsh-qq-workspaces.json';     Src = (Join-Path $DshHome 'integrations\dsh-qq\workspaces.json');                Label = 'QQ 集成工作区' }
    @{ Repo = 'settings\redteam-preset-declare.json'; Src = (Join-Path $DshHome 'redteam\preset-declare.json');                        Label = '红队预设声明' }
    @{ Repo = 'settings\task-board-ledger.json';     Src = (Join-Path $DshHome 'task-board\ledger-v2.json');                          Label = '任务板台账' }
    @{ Repo = 'settings\task-board-scheduler.json';  Src = (Join-Path $DshHome 'task-board\scheduler-v2.json');                       Label = '任务板调度' }
    @{ Repo = 'settings\dsh-workspaces.json';        Src = (Join-Path $DshHome 'storages\workspace.json');                            Label = 'DSH 工作区登记' }
    @{ Repo = 'settings\workspace-archives.json';    Src = (Join-Path $DshHome 'dsh-session-manager\workspace-archives.v1.json');     Label = 'DSH 工作区隐藏状态' }
  )
}

function Get-SyncExtraPath([string]$DshHome) { return (Join-Path $DshHome 'config-sync-extra.json') }

function Get-SyncExtraConfig([string]$DshHome) {
  $pd = [pscustomobject]@{
    enabled     = $true
    maxFileBytes = $SyncExtraHardMaxBytes
    exclude     = @($SyncExtraDefaultExclude)
    skipDirs    = @($SyncExtraDefaultSkipDirs)
  }
  $ex = [pscustomobject]@{ enabled = $true; paths = @() }
  $f = $null
  if ($DshHome) { $f = Get-SyncExtraPath $DshHome }
  if ($f -and (Test-Path -LiteralPath $f)) {
    # 这份文件是面板写的（走原子 rename）：撞上极短占用窗口时要重试，别直接退回默认规则
    try {
      $j = Read-JsonFileWithRetry $f
      # 重试用尽返回 $null：文件确实读不出/坏了，仍要人话告知，别静默退回默认规则
      if ($null -eq $j) { throw "重试 $SyncExtraReadTries 次仍读不出（文件可能损坏，或被别的进程长期占用）" }
      if ($j.pluginData) {
        if ($null -ne $j.pluginData.PSObject.Properties['enabled']) { $pd.enabled = ($j.pluginData.enabled -ne $false) }
        if ($null -ne $j.pluginData.PSObject.Properties['maxFileBytes']) {
          $v = 0
          if ([int64]::TryParse([string]$j.pluginData.maxFileBytes, [ref]$v) -and $v -gt 0) { $pd.maxFileBytes = [Math]::Min([int64]$v, [int64]$SyncExtraHardMaxBytes) }
        }
        # 排除名单是"整份替换"，不是追加：用户在面板里删掉一条就真的不再排除。
        # 注意空数组也要能生效（@() 在 PowerShell 里转布尔是 $false，所以按"属性存在"判断）
        if ($j.pluginData.PSObject.Properties['exclude']) { $pd.exclude = @($j.pluginData.exclude | Where-Object { $_ }) }
        if ($j.pluginData.PSObject.Properties['skipDirs']) { $pd.skipDirs = @($j.pluginData.skipDirs | Where-Object { $_ }) }
      }
      if ($j.extra) {
        if ($null -ne $j.extra.PSObject.Properties['enabled']) { $ex.enabled = ($j.extra.enabled -ne $false) }
        if ($j.extra.PSObject.Properties['paths'] -and $j.extra.paths) {
          $ex.paths = @($j.extra.paths | Where-Object { $_ -and $_.id -and $_.src } | ForEach-Object {
              [pscustomobject]@{ id = [string]$_.id; src = [string]$_.src; label = [string]$(if ($_.label) { $_.label } else { $_.id }) }
            })
        }
      }
    } catch {
      Warn ("config-sync-extra.json 解析失败，按默认规则处理：" + $_.Exception.Message)
    }
  }
  # 必需项补齐：用户文件可以改别的东西，但这些名字必须留着
  $addedSkip = @()
  foreach ($must in $SyncExtraMandatorySkipDirs) {
    if (-not ($pd.skipDirs -contains $must)) { $pd.skipDirs = @($pd.skipDirs) + @($must); $addedSkip += $must }
  }
  $addedExcl = @()
  foreach ($must in $SyncExtraMandatoryExcludes) {
    if (-not ($pd.exclude -contains $must)) { $pd.exclude = @($pd.exclude) + @($must); $addedExcl += $must }
  }
  if ($addedSkip.Count -gt 0 -or $addedExcl.Count -gt 0) {
    # 不静默：告诉用户他的规则文件少了安全项、这次按内置名单补齐了（文件本身不改，面板里保存时才写）
    Warn ("你的 config-sync-extra.json 缺少安全必需项，本次已按内置名单补齐：跳过目录 " + $(if ($addedSkip.Count) { ($addedSkip -join ",") } else { "无" }) + "；排除 " + $(if ($addedExcl.Count) { ($addedExcl -join ",") } else { "无" }))
  }
  return [pscustomobject]@{ version = 1; pluginData = $pd; extra = $ex }
}

function Save-SyncExtraConfig([string]$DshHome, $cfg) {
  $j = [ordered]@{
    version  = 1
    pluginData = [ordered]@{
      enabled      = ($cfg.pluginData.enabled -ne $false)
      maxFileBytes = [int64]$cfg.pluginData.maxFileBytes
      exclude      = @($cfg.pluginData.exclude | Where-Object { $_ })
      skipDirs     = @($cfg.pluginData.skipDirs | Where-Object { $_ })
    }
    extra    = [ordered]@{
      enabled = ($cfg.extra.enabled -ne $false)
      paths   = @($cfg.extra.paths | Where-Object { $_ } | ForEach-Object { [ordered]@{ id = [string]$_.id; src = [string]$_.src; label = [string]$_.label } })
    }
  }
  $f = Get-SyncExtraPath $DshHome
  Write-FileAtomic $f ($j | ConvertTo-Json -Depth 6) (New-Object Text.UTF8Encoding($false))
  return $f
}

# 排除判定：文件名或任一路径段命中通配就排除；超过单文件上限也排除（返回原因，空串表示通过）
function Test-SyncExtraSkip([string]$relName, [long]$size, $cfg) {
  $max = [Math]::Min([int64]$cfg.pluginData.maxFileBytes, [int64]$SyncExtraHardMaxBytes)
  if ($size -gt $max) { return 'too-big' }
  # 浏览器剖面 / 凭据库：抓取阶段就不收（与 webdav.mjs 的上传门禁同一份名单）
  if (Test-BlockedProfilePath $relName) { return 'blocked-profile' }
  if (-not $relName) { return '' }
  $parts = @($relName -split '[\\/]' | Where-Object { $_ })
  $name = if ($parts.Count -gt 0) { $parts[$parts.Count - 1] } else { $relName }
  $pats = @($cfg.pluginData.exclude)
  foreach ($p in $pats) {
    $wp = New-Object System.Management.Automation.WildcardPattern($p, [System.Management.Automation.WildcardOptions]::IgnoreCase)
    if ($wp.IsMatch($name)) { return 'excluded' }
    foreach ($seg in $parts) { if ($wp.IsMatch($seg)) { return 'excluded' } }
  }
  return ''
}

# 插件数据槽：<DshHome> 一级目录（跳过系统/已覆盖目录与隐藏目录）
function Get-PluginDataSlots([string]$DshHome, $cfg) {
  $out = New-Object System.Collections.ArrayList
  if (-not $DshHome -or -not (Test-Path -LiteralPath $DshHome)) { return @() }
  $skip = @($cfg.pluginData.skipDirs)
  foreach ($d in (Get-ChildItem -LiteralPath $DshHome -Directory -Force -ErrorAction SilentlyContinue)) {
    $name = $d.Name
    if (-not $name) { continue }
    if ($skip -contains $name) { continue }
    if ($name.StartsWith('.')) { continue }
    [void]$out.Add([pscustomobject]@{ id = $name; label = $name; src = $d.FullName })
  }
  return @($out)
}

# 递归枚举一个槽里「规则允许」的文件（depth 上限 8、条数上限 4000，避免面板读一次就卡住）
function Get-PluginDataFiles([string]$slotDir, $cfg, [string]$baseDir = '') {
  $files = New-Object System.Collections.ArrayList
  $limit = 4000
  if (-not $baseDir) { $baseDir = $slotDir }
  function Get-FilesInner([string]$dir, [int]$depth) {
    if ($depth -gt 8 -or $files.Count -ge $limit) { return }
    foreach ($f in (Get-ChildItem -LiteralPath $dir -File -Force -ErrorAction SilentlyContinue)) {
      if ($files.Count -ge $limit) { return }
      $rel = Get-RelPath $baseDir $f.FullName
      if (Test-SyncExtraSkip $rel ([long]$f.Length) $cfg) { continue }
      if (Test-SyncExtraSecret $f.FullName) {
        # 读不出的文件也会让上面返回 $true（读不了=判不了，宁可跳过）。但那不是「含凭据」，
        # 如实分类成 unreadable，别让面板把被 SQLite 锁住的文件说成有令牌。
        if ($null -eq (Read-SyncFileBytesOrNull $f.FullName)) {
          Warn ($rel + '：文件被别的进程占用或无读取权限，本次跳过（其余文件照常同步）')
          [void](Add-SyncNotice -Kind 'unreadable' -Path $rel -Reason '文件被别的进程占用或无读取权限，本次跳过（其余文件照常同步）')
        } else { [void]$script:SyncExtraSecretSkips.Add($rel) }
        continue
      }
      [void]$files.Add([pscustomobject]@{ rel = $rel; full = $f.FullName; size = [long]$f.Length })
    }
    foreach ($sub in (Get-ChildItem -LiteralPath $dir -Directory -Force -ErrorAction SilentlyContinue)) {
      if ($files.Count -ge $limit) { return }
      # junction / 符号链接一律不跟：pocs、imports 这类目录常是指到别处（甚至别的盘）的链接，
      # 跟进会把几千个外部文件当成"插件数据"抓走，还会一路撞到 4000 上限被截断
      if ($sub.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
      if (Test-SyncExtraSkip $sub.Name 0 $cfg) {
        # 目录段命中排除名单时不再下去（node_modules / .git / *cache* 这类）
        $pats = @($cfg.pluginData.exclude)
        $hit = $false
        foreach ($p in $pats) {
          $wp = New-Object System.Management.Automation.WildcardPattern($p, [System.Management.Automation.WildcardOptions]::IgnoreCase)
          if ($wp.IsMatch($sub.Name)) { $hit = $true; break }
        }
        if ($hit) { continue }
      }
      Get-FilesInner $sub.FullName ($depth + 1)
    }
  }
  Get-FilesInner $slotDir 0
  return @($files)
}

# 必需组：不许取消勾选。理由都是"不勾就报错"这一个事实：
#   profile 里的 package.json / cordis.patch.yml 是 apply 的前置条件 —— 仓库缺它们，apply.ps1 直接 Die；
#   同一组的 host-contract.json 是两端版本一致性校验，丢了它版本不一致也照铺，客户端可能起不来。
# 所以这里（以及面板）都把 profile 钉死为开启，手改 JSON 关掉也按开启处理。
$SyncRequiredGroups = @('profile')

function Test-SyncRequiredGroup([string]$Group) { return ($SyncRequiredGroups -contains $Group) }

function Get-SyncScopePath([string]$DshHome) { return (Join-Path $DshHome 'config-sync-scope.json') }

function Get-SyncScope([string]$DshHome) {
  $path = Get-SyncScopePath $DshHome
  $fallback = [pscustomobject]@{ version = 1; deleteCloud = $false; groups = [pscustomobject]@{} }
  if (-not $path -or -not (Test-Path -LiteralPath $path)) { return $fallback }
  try {
    $raw = Get-Content -LiteralPath $path -Raw -Encoding utf8
    if (-not $raw -or -not $raw.Trim()) { return $fallback }
    $obj = $raw | ConvertFrom-Json
    if ($null -eq $obj) { return $fallback }
    if ($null -eq $obj.PSObject.Properties['deleteCloud']) {
      $obj | Add-Member -NotePropertyName deleteCloud -NotePropertyValue $false -Force
    }
    if ($null -eq $obj.PSObject.Properties['groups']) {
      $obj | Add-Member -NotePropertyName groups -NotePropertyValue ([pscustomobject]@{}) -Force
    }
    return $obj
  } catch {
    Warn ("config-sync-scope.json 解析失败，按「全勾」处理：" + $_.Exception.Message)
    return $fallback
  }
}

function Get-SyncScopeGroup($Scope, [string]$Group) {
  if (-not $Scope -or -not $Scope.groups) { return $null }
  $p = $Scope.groups.PSObject.Properties[$Group]
  if ($null -eq $p) { return $null }
  return $p.Value
}

function Test-SyncGroupEnabled($Scope, [string]$Group) {
  # 必需组永远为真：否则取消勾选 → 仓库缺 profile → 另一台 apply 直接 Die
  if (Test-SyncRequiredGroup $Group) { return $true }
  $g = Get-SyncScopeGroup $Scope $Group
  if ($null -eq $g) { return $true }
  $p = $g.PSObject.Properties['enabled']
  if ($null -ne $p -and $p.Value -eq $false) { return $false }
  return $true
}

function Test-SyncItemEnabled($Scope, [string]$Group, [string]$Item) {
  if (Test-SyncRequiredGroup $Group) { return $true }
  if (-not (Test-SyncGroupEnabled $Scope $Group)) { return $false }
  $g = Get-SyncScopeGroup $Scope $Group
  if ($null -eq $g) { return $true }
  $p = $g.PSObject.Properties['excluded']
  if ($null -eq $p) { return $true }
  return (-not (@($p.Value) -contains $Item))
}

function Test-SyncDeleteCloud($Scope) {
  if (-not $Scope) { return $false }
  return ($Scope.deleteCloud -eq $true)
}

$script:SyncDeleteCloudPrefixes = New-Object System.Collections.Generic.List[string]

function Add-SyncDeleteCloudPrefix([string]$rel) {
  if (-not $rel) { return }
  $norm = $rel.Replace('\', '/').Trim('/')
  if ($norm -and -not $script:SyncDeleteCloudPrefixes.Contains($norm)) {
    [void]$script:SyncDeleteCloudPrefixes.Add($norm)
  }
}

function Read-SyncMigrationCleanupItems([string]$DshHome) {
  $p = Join-Path $DshHome 'config-sync-migration-cleanup.json'
  if (-not (Test-Path -LiteralPath $p)) { return @() }
  try {
    $obj = Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json
    $items = @()
    if ($obj -and $obj.items) { $items = @($obj.items) }
    return $items
  } catch { return @() }
}

# 与 Node webdav.mjs addMigrationCleanup 同语义：迁移清理单独入 config-sync-migration-cleanup.json，
# 绝不用用户「删除云端副本」队列（后者会在上传前删除，迁移清理必须在上传并回读验证后才删）。
function Add-SyncMigrationCleanup([string]$DshHome, [string]$Rel, [string[]]$Targets, [string[]]$Files, [string]$Kind = 'file', [string]$Lane = '') {
  if (-not $DshHome -or -not $Rel -or -not $Targets -or $Targets.Count -eq 0) { return }
  $norm = $Rel.Replace('\', '/').Trim('/')
  $tList = @($Targets | ForEach-Object { ([string]$_).Replace('\', '/') } | Where-Object { $_ })
  $fList = @($Files | ForEach-Object { ([string]$_).Replace('\', '/') } | Where-Object { $_ })
  if ($fList.Count -eq 0) { $fList = @($norm) }
  $existing = @(Read-SyncMigrationCleanupItems $DshHome)
  $merged = New-Object System.Collections.ArrayList
  $found = $false
  foreach ($it in $existing) {
    if ([string]$it.rel -eq $norm) {
      $found = $true
      $allT = @(@($it.targets) + $tList) | Select-Object -Unique
      $allF = @(@($it.files) + $fList) | Select-Object -Unique
      $merged.Add([pscustomobject]@{ rel = $norm; kind = $(if ($Kind -eq 'prompt-lane') { $Kind } else { [string]$it.kind }); lane = $(if ($Lane) { $Lane } else { [string]$it.lane }); targets = $allT; files = $allF }) | Out-Null
    } else {
      $merged.Add($it) | Out-Null
    }
  }
  if (-not $found) {
    $merged.Add([pscustomobject]@{ rel = $norm; kind = $Kind; lane = $Lane; targets = $tList; files = $fList }) | Out-Null
  }
  $outPath = Join-Path $DshHome 'config-sync-migration-cleanup.json'
  $json = ([ordered]@{ items = @($merged.ToArray()) } | ConvertTo-Json -Depth 6)
  [void](Write-FileAtomic $outPath $json (New-Object Text.UTF8Encoding($false, $false)))
}

function Save-SyncDeleteCloudQueue([string]$DshHome) {
  if (-not $DshHome) { return }
  $qPath = Join-Path $DshHome 'config-sync-delete-cloud.json'
  if ($script:SyncDeleteCloudPrefixes.Count -eq 0) {
    if (Test-Path -LiteralPath $qPath) { try { Remove-Item -LiteralPath $qPath -Force } catch { } }
    return
  }
  $json = ([ordered]@{ prefixes = @($script:SyncDeleteCloudPrefixes) } | ConvertTo-Json -Depth 3)
  [void](Write-FileAtomic $qPath $json (New-Object Text.UTF8Encoding($false, $false)))
}

# 整组被跳过时调用：deleteCloud 打开就把仓库里那份删掉；默认什么都不做（留着，以后勾回来接着用）
function Skip-SyncGroup($Scope, [string]$RepoRoot, [string]$Group) {
  Warn ("跳过（未勾选同步）：" + $Group)
  if (-not (Test-SyncDeleteCloud $Scope)) { return }
  Add-SyncDeleteCloudPrefix $Group
  $target = Join-Path $RepoRoot $Group
  if (Test-Path -LiteralPath $target) {
    Remove-Item -LiteralPath $target -Recurse -Force
    Warn ("已按「删除云端副本」移除仓库里的 " + $Group)
  }
}

# 组内单项被跳过时调用（item 是仓库里的相对路径，如 skills\foo、settings\x.json）
function Skip-SyncItem($Scope, [string]$RepoRoot, [string]$Group, [string]$Item, [string]$RepoRel) {
  if (-not (Test-SyncDeleteCloud $Scope) -or -not $RepoRel) { return }
  Add-SyncDeleteCloudPrefix $RepoRel
  $target = Join-Path $RepoRoot $RepoRel
  if (Test-Path -LiteralPath $target) {
    Remove-Item -LiteralPath $target -Recurse -Force
    Warn ("已按「删除云端副本」移除仓库里的 " + $RepoRel)
  }
}

# ============================================================
# 内置运行时链接修复
# -----------------------------------------------------------
# 现象：插件页点「卸载」或装新插件时报
#   Cannot find module '<AppRoot>\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.mjs'
# 原因：客户端把内置运行时实际放在 <DshHome>\dsh-runtimes\dsh-primary-runtime，
#       而装卸插件时的 pnpm 调用拼的却是安装目录下的 resources\runtime\primary-runtime。
#       客户端升级会重建 resources\runtime（清空它），链接就此消失，之后所有
#       link: 型插件的装卸都会失败（插件本体没坏，是 pnpm 找不到）。
# 做法：每次 apply 幂等补回一次 junction。只建、不删、不覆盖已有真实目录。
# ============================================================
function Repair-PrimaryRuntimeLink([string]$appRoot, [string]$dshHome) {
  if (-not $appRoot -or -not $dshHome) { return }
  $target     = Join-Path $dshHome 'dsh-runtimes\dsh-primary-runtime'
  $targetProbe = Join-Path $target 'dependencies\pnpm\bin\pnpm.mjs'
  $link       = Join-Path $appRoot 'resources\runtime\primary-runtime'
  $linkProbe  = Join-Path $link 'dependencies\pnpm\bin\pnpm.mjs'

  # 判据只认「能不能解析出 pnpm.mjs」，不比路径字符串：
  # $dshHome 可能传成 8.3 短名（如 ADMINI~1），而 junction 的 Target 是长名，
  # 字符串一比就误判成「指向别处」，白报一次告警。
  if (Test-Path -LiteralPath $link) {
    if (Test-Path -LiteralPath $linkProbe) { Ok '内置运行时链接已就绪'; return }
    $item = Get-Item -LiteralPath $link -Force
    if ($item.LinkType -and $item.Target) {
      Warn ("内置运行时链接在，但取不到 pnpm.mjs（指向 " + [string](@($item.Target)[0]) + "）；本次不动，需人工确认")
    } else {
      Warn ("客户端自带运行时目录存在，但里面没有 pnpm.mjs（" + $link + "）；本次不动，若装卸插件失败请检查客户端安装是否完整")
    }
    return
  }

  # 探针必须落到 pnpm.mjs 本身：只看目录存在会误判「运行时齐了」，而客户端真正 require 的是这个文件
  if (-not (Test-Path -LiteralPath $targetProbe)) {
    Warn ("本机没有可用的内置运行时（" + $target + "），跳过链接修复；插件装卸仍会失败，先让客户端把运行时装好")
    return
  }

  $parent = Split-Path -Parent $link
  if (-not (Test-Path -LiteralPath $parent)) {
    Warn ("缺少 " + $parent + "（客户端目录结构有变？），跳过运行时链接修复")
    return
  }

  try {
    New-Item -ItemType Junction -Path $link -Target $target -ErrorAction Stop | Out-Null
    Ok ("已补回内置运行时链接：" + $link + " -> " + $target)
  } catch {
    Warn ("补内置运行时链接失败：" + $_.Exception.Message + "；可手动执行：cmd /c mklink /J `"" + $link + "`" `"" + $target + "`"")
  }
}

# ---------- 远端地址 → 主机名 / 认证自检提示（0.3.27）----------
<#
  插件不挑平台：远端地址只校验「写法」（git@host:path / ssh:// / https://），
  Gitee、GitHub、GitLab、自建 Gitea 走的是同一套 fetch/push/pull。
  这两个函数只解决「报错文案」：以前自检提示写死 ssh -T git@gitee.com，
  用 GitHub/GitLab 的人照着敲会连到错的主机；现在按 origin 的真实主机名现算。
#>
function Get-RemoteHost([string]$Url) {
  if ([string]::IsNullOrWhiteSpace($Url)) { return '' }
  $u = $Url.Trim()
  if ($u -match '^ssh://(?:[^@/]+@)?([^/:]+)') { return $Matches[1] }   # ssh://git@host:22/owner/repo.git
  if ($u -match '^[^@/\s]+@([^:/\s]+):')        { return $Matches[1] }   # git@host:owner/repo.git
  if ($u -match '^https?://([^/]+)')            { return $Matches[1] }   # https://host/owner/repo.git
  return ''
}

<#
  HTTPS 地址没有 SSH 自检这一说：凭据走 Git 凭据管理器（GCM）或 URL 里的 token；
  只有 SSH 地址才给 ssh -T git@<host>。
#>
function Get-RemoteAuthHint([string]$Url) {
  $hostName = Get-RemoteHost $Url
  if ($Url -match '^https?://') {
    if ($hostName) { return ("先确认 " + $hostName + " 的 HTTPS 凭据（Git 凭据管理器里的账号/私人令牌）：git ls-remote --heads origin") }
    return '先确认 HTTPS 凭据（Git 凭据管理器里的账号/私人令牌）：git ls-remote --heads origin'
  }
  if ($hostName) { return ("先自检 SSH：ssh -T git@" + $hostName) }
  return '先自检 SSH：用 origin 里的真实主机名（ssh -T git@<host>）'
}

# ---------- 跨机路径根（0.3.30 起） ----------
# 两台机器的客户端装在哪、.dsh 在哪、工作区根在哪，通常都不一样。仓库里凡是这些根下面的
# 绝对路径一律存成占位符，落地时再展开成本机值：
#   {{APP_ROOT}}       客户端安装目录
#   {{DSH_HOME}}       ~\.dsh
#   {{WORKSPACE_HOME}} 工作区根
#   {{ROOT:<key>}}     用户自选目录（ComfyUI 模型目录、mihomo 之类），键值由用户在面板里确认一次
# 仓库里一律用正斜杠（{{APP_ROOT}}/xxx），JSON 里不会出现 \ 转义问题，PowerShell / Node 也都认。
function Get-SyncRootsPath([string]$DshHome) { return (Join-Path $DshHome 'config-sync-roots.json') }
function Get-PendingPathsPath([string]$DshHome) { return (Join-Path $DshHome 'config-sync-pending-paths.json') }

function ConvertTo-FwdPath([string]$p) {
  if (-not $p) { return '' }
  return $p.Replace('\', '/')
}

# 同一个路径在文本里可能出现成 4 种写法（原样 / JSON 双反斜杠 / 正斜杠 / JSON 转义斜杠）
function Get-PathVariants([string]$p) {
  if (-not $p) { return @() }
  $bs = [string][char]92
  $out = New-Object System.Collections.ArrayList
  [void]$out.Add($p)
  [void]$out.Add($p.Replace($bs, $bs + $bs))
  [void]$out.Add($p.Replace($bs, '/'))
  [void]$out.Add($p.Replace($bs, $bs + '/'))
  return @($out | Where-Object { $_ })
}

function Get-SyncRoots([string]$DshHome, [string]$AppRoot = '', [string]$WorkspaceHome = '') {
  $o = [ordered]@{
    version       = 1
    appRoot       = ''
    dshHome       = $DshHome
    workspaceHome = ''
    custom        = [ordered]@{}
    confirmed     = @()
    updatedAt     = ''
  }
  $f = Get-SyncRootsPath $DshHome
  if (Test-Path -LiteralPath $f) {
    try {
      $j = Read-JsonFileWithRetry $f
      if ($null -eq $j) { throw "config-sync-roots.json 重试后仍读不出" }
      if ($j.appRoot) { $o.appRoot = [string]$j.appRoot }
      if ($j.dshHome) { $o.dshHome = [string]$j.dshHome }
      if ($j.workspaceHome) { $o.workspaceHome = [string]$j.workspaceHome }
      if ($j.custom) { foreach ($k in @($j.custom.PSObject.Properties.Name | Where-Object { $_ })) { $o.custom[$k] = [string]$j.custom.$k } }
      if ($j.confirmed) { $o.confirmed = @($j.confirmed) }
      $o.updatedAt = [string]$j.updatedAt
    } catch { }
  }
  # roots.json 是用户确认过的值，优先；没有才用本次探测/传参
  if (-not $o.appRoot -and $AppRoot) { $o.appRoot = $AppRoot }
  if (-not $o.workspaceHome -and $WorkspaceHome) { $o.workspaceHome = $WorkspaceHome }
  # 用户主目录也能自动探测，不用问人：有些配置把工作区建在 Documents\deepseek-harness 下，
  # 那个路径既不在安装目录也不在 .dsh / 工作区根里，不归一就会把老机器的用户名带过去。
  if (-not $o.custom.Contains('userHome')) { $o.custom['userHome'] = [string]$env:USERPROFILE }
  return [pscustomobject]$o
}

function Save-SyncRoots([string]$DshHome, $roots) {
  $roots.updatedAt = (Get-Date).ToString('s')
  $f = Get-SyncRootsPath $DshHome
  $j = [ordered]@{
    version       = 1
    appRoot       = [string]$roots.appRoot
    dshHome       = [string]$roots.dshHome
    workspaceHome = [string]$roots.workspaceHome
    custom        = $(if ($roots.custom) { $roots.custom } else { [ordered]@{} })
    confirmed     = @($roots.confirmed)
    updatedAt     = $roots.updatedAt
  }
  Write-FileAtomic $f ($j | ConvertTo-Json -Depth 6) (New-Object Text.UTF8Encoding($false))
  return $f
}

# 本机路径 → 占位符（capture 用）。长根先替换，避免根互相包含时替换错位。
function ConvertTo-TokenText([string]$text, $roots) {
  if (-not $text) { return $text }
  $items = New-Object System.Collections.ArrayList
  if ($roots.appRoot -and $roots.appRoot.Length -ge 3) { [void]$items.Add(@{ Token = '{{APP_ROOT}}'; Value = [string]$roots.appRoot }) }
  if ($roots.workspaceHome -and $roots.workspaceHome.Length -ge 5) { [void]$items.Add(@{ Token = '{{WORKSPACE_HOME}}'; Value = [string]$roots.workspaceHome }) }
  if ($roots.dshHome -and $roots.dshHome.Length -ge 5) { [void]$items.Add(@{ Token = '{{DSH_HOME}}'; Value = [string]$roots.dshHome }) }
  if ($roots.custom) {
    if ($roots.custom -is [System.Collections.IDictionary]) {
      # capture 传进来的 custom 是有序字典（键就是真实的 userHome 之类），不能走 PSObject.Properties
      foreach ($k in @($roots.custom.Keys)) {
        $v = [string]($roots.custom[$k])
        if ($k -and $v -and $v.Length -ge 3) { [void]$items.Add(@{ Token = ('{{ROOT:' + $k + '}}'); Value = $v }) }
      }
    } else {
      foreach ($k in @($roots.custom.PSObject.Properties.Name | Where-Object { $_ })) {
        $v = [string]($roots.custom.PSObject.Properties[$k].Value)
        if ($v -and $v.Length -ge 3) { [void]$items.Add(@{ Token = ('{{ROOT:' + $k + '}}'); Value = $v }) }
      }
    }
  }
  $sorted = @($items | Sort-Object { $_.Value.Length } -Descending)
  foreach ($r in $sorted) {
    foreach ($v in (Get-PathVariants $r.Value)) { $text = $text.Replace($v, $r.Token) }
  }
  # 占位符后面那一段路径的分隔符统一成正斜杠：{{APP_ROOT}}\x、{{APP_ROOT}}\\x\\y 都变成 {{APP_ROOT}}/x、/y。
  # 只动紧跟在占位符后面的那一段（到引号/逗号/空白为止），不碰 JSON 里别的字符串。
  $text = [regex]::Replace($text, '(\{\{(?:APP_ROOT|DSH_HOME|WORKSPACE_HOME|ROOT:[A-Za-z0-9_.\-]+)\}\})((?:\\\\|\\|/)[^"\s,;:}{\[\]]*)', { param($m) $m.Groups[1].Value + ($m.Groups[2].Value.Replace('\\', '/').Replace('\', '/')) })
  # 自选目录的占位符没配值时会原样留着，交给 apply 报 pending
  return $text
}

# 占位符 → 本机路径（apply 用）。值统一用正斜杠展开。
function Expand-TokenText([string]$text, $roots) {
  if (-not $text) { return $text }
  $text = $text.Replace('{{APP_ROOT}}', (ConvertTo-FwdPath ([string]$roots.appRoot)))
  $text = $text.Replace('{{WORKSPACE_HOME}}', (ConvertTo-FwdPath ([string]$roots.workspaceHome)))
  $text = $text.Replace('{{DSH_HOME}}', (ConvertTo-FwdPath ([string]$roots.dshHome)))
  if ($roots.custom) {
    if ($roots.custom -is [System.Collections.IDictionary]) {
      foreach ($k in @($roots.custom.Keys)) {
        $v = [string]($roots.custom[$k])
        if ($k -and $v) { $text = $text.Replace(('{{ROOT:' + $k + '}}'), (ConvertTo-FwdPath $v)) }
      }
    } else {
      foreach ($k in @($roots.custom.PSObject.Properties.Name | Where-Object { $_ })) {
        $v = [string]($roots.custom.PSObject.Properties[$k].Value)
        if ($v) { $text = $text.Replace(('{{ROOT:' + $k + '}}'), (ConvertTo-FwdPath $v)) }
      }
    }
  }
  return $text
}
# 文本里还剩哪些没展开的占位符（apply 用；返回去重后的 token 列表）
function Get-MissingTokens([string]$text) {
  if (-not $text) { return @() }
  $m = [regex]::Matches($text, '\{\{(APP_ROOT|DSH_HOME|WORKSPACE_HOME|ROOT:[^{}\s]+)\}\}')
  $set = @{}
  foreach ($x in $m) { $set[$x.Value] = $true }
  return @($set.Keys)
}

function Write-PendingPaths([string]$DshHome, $items) {
  $f = Get-PendingPathsPath $DshHome
  $j = [ordered]@{ generatedAt = (Get-Date).ToString('s'); missing = @($items) }
  Write-FileAtomic $f ($j | ConvertTo-Json -Depth 6) (New-Object Text.UTF8Encoding($false))
  return $f
}

function Clear-PendingPaths([string]$DshHome) {
  $f = Get-PendingPathsPath $DshHome
  if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }
}

# 占位符给人看的中文说明（面板「路径确认」用，apply 记 pending 时也带上）
function Get-TokenHint([string]$token) {
  switch ($token) {
    '{{APP_ROOT}}' { return '客户端安装目录（DeepSeekHarness 所在的目录）' }
    '{{DSH_HOME}}' { return '.dsh 配置目录（一般是 %USERPROFILE%\.dsh）' }
    '{{WORKSPACE_HOME}}' { return '工作区根目录（工作区都建在这下面）' }
    default {
      $key = $token -replace '^\{\{ROOT:', ''
      $key = $key -replace '\}\}$', ''
      return ('自选目录：' + $key + ' —— 这台机器上对应的路径由你来定')
    }
  }
}

# ---------- 会话日志跨机护栏（按 seq 对账，防 corrupt / seq gap）----------
# 为什么需要它：
#   会话日志（session.v4.jsonl.zstd）是 append-only 的多帧 zstd，每个事件一行、带连续 seq。
#   同步是「整文件覆盖」：capture 把本机整份拷进仓库，apply 把仓库整份铺回本机。
#   两台机器同时在同一个会话里跑，各自 append 出不同 lineage；整文件覆盖必然让其中一方的
#   事件整段消失。更糟的是「拼接」——本机文件被换成较短版本后 DSH 仍按自己的计数继续
#   append，于是「A 的前 N 条 + B 从 M 起」首尾相接，启动时报
#     corrupt session log: released v2 row N has seq gap (expected N, got M)
#   写到这一步事件已经丢了，只能人工处理。所以写入之前先做一次 seq 对账。
#
# 判据（append-only 的硬性质）：同源两份日志去掉首帧后，短的那份必然是长的那份的字节前缀。
#   take_src  源是目标的严格超集 → 覆盖（正常路径，零额外风险）
#   keep_dst  目标更全或两边相同 → 不写，绝不回退（保护「本机更新」的那一侧）
#   merge     两边各有对方没有的事件（真分叉），或目标自身已断档但能被源补齐
#             → 按 seq 求并集后写入，一个事件都不丢
#   失败      并集仍有空洞（事件真的丢了）→ 拒绝写，Warn + 记 notices，等人工介入
#
# 退路：找不到 Node/Electron 执行器、或护栏自身报错时退回原来的整文件覆盖（并 Warn）。
# 护栏是多加的一层保护，不能让没装 Node 的机器彻底同步不了。

# 会话日志文件名判定（与 DSH 的 ARTIFACT_NAMES 对齐：session.v4.jsonl.zstd / session.jsonl.zstd / session.jsonl ...）
function Test-SessionLogFile([string]$relOrName) {
  if (-not $relOrName) { return $false }
  $leaf = @(($relOrName -replace '/', '\') -split '\\')[-1]
  return ($leaf -match '^session(\.[A-Za-z0-9]+)*\.jsonl(\.zstd)?$')
}

# 会话 SQLite 及其 sidecar 不能跨机搬运：WAL/SHM 是进程相关状态，
# 数据库还会被新宿主升级成旧版本打不开的格式。与 Node 侧 isSessionDatabase 对齐。
function Test-SessionDatabaseFile([string]$relOrName) {
  if (-not $relOrName) { return $false }
  $rel = $relOrName -replace '\\', '/'
  if ($rel -match '(^|/)\.segments(/|$)') { return $true }
  return ($rel -match '\.(sqlite3?|db3?)(-(wal|shm|journal))?$')
}

function Get-SessionLogGuardPath([string]$scriptRoot, [string]$repoRoot) {
  foreach ($base in @($scriptRoot, $repoRoot)) {
    if (-not $base) { continue }
    foreach ($rel in @('tools\session-log-guard.mjs', 'runtime\tools\session-log-guard.mjs')) {
      $p = Join-Path $base $rel
      if (Test-Path -LiteralPath $p) { return $p }
    }
  }
  return $null
}

# $Jobs: @( @{ Src = '<要采用的候选>'; Dst = '<当前生效的那份>'; WriteTo = '<把赢家写到哪里>' }, ... )
# 返回 [ordered]@{ Ok; Total; Take; Merge; Keep; Failed; Results; Skipped; Reason }
# 一次调用把整批会话日志跑完：一台机器几十个会话，逐个起 node 光进程启动就要好几秒。
function Invoke-SessionLogGuard {
  param(
    [object[]]$Jobs,
    [string]$AppRoot,
    [string]$ScriptRoot,
    [string]$RepoRoot,
    [string]$BackupDir
  )
  $res = [ordered]@{ Ok = $true; Total = 0; Take = 0; Merge = 0; Keep = 0; Failed = 0; Results = @(); Skipped = $true; Reason = '' }
  if (-not $Jobs -or @($Jobs).Count -eq 0) { $res.Reason = '没有需要带护栏写入的会话日志'; return $res }
  $jobs = @($Jobs)
  if ($BackupDir -and $RepoRoot) {
    try {
      $backupFull = [IO.Path]::GetFullPath($BackupDir).TrimEnd('\', '/')
      $repoFull = [IO.Path]::GetFullPath($RepoRoot).TrimEnd('\', '/')
      if ($backupFull.Equals($repoFull, [StringComparison]::OrdinalIgnoreCase) -or
          $backupFull.StartsWith($repoFull + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        $res.Reason = '会话日志备份目录落在仓库内，拒绝写入'
        return $res
      }
    } catch { }
  }

  $helper = Get-SessionLogGuardPath $ScriptRoot $RepoRoot
  if (-not $helper) {
    $res.Reason = '找不到 tools\session-log-guard.mjs'
    return $res
  }
  $runner = Get-HostNodeRunner $AppRoot
  if (-not $runner) {
    $res.Reason = '这台机器既没有 Node 也找不到客户端本体'
    return $res
  }

  $stamp = Get-Date -Format 'yyyyMMddHHmmssfff'
  $jobPath = Join-Path ([IO.Path]::GetTempPath()) ('dsh-sessionlog-job-{0}-{1}.json' -f $stamp, $PID)
  $outPath = Join-Path ([IO.Path]::GetTempPath()) ('dsh-sessionlog-out-{0}-{1}.json' -f $stamp, $PID)
  $spec = [ordered]@{
    backupDir = [string]$BackupDir
    jobs = @($jobs | ForEach-Object {
      [ordered]@{ src = [string]$_.Src; dst = [string]$_.Dst; writeTo = [string]$_.WriteTo }
    })
  }
  Write-FileAtomic $jobPath ($spec | ConvertTo-Json -Depth 5 -Compress) (New-Object Text.UTF8Encoding($false))

  $oldRunAsNode = $env:ELECTRON_RUN_AS_NODE
  try {
    if ($runner.Electron) { $env:ELECTRON_RUN_AS_NODE = '1' }
    else { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
    # 结果落文件而不是抓 stdout：执行器可能是客户端自带的 Electron（GUI 子系统，stdout 抓不到）
    & $runner.Exe $helper 'batch' $jobPath $outPath *> $null
    $code = $LASTEXITCODE
    if (-not (Test-Path -LiteralPath $outPath)) {
      $res.Reason = ('护栏没有产出结果文件（执行器退出码 {0}）' -f $code)
      return $res
    }
    $r = ([IO.File]::ReadAllText($outPath)) | ConvertFrom-Json -ErrorAction Stop
    $res.Total = [int]$r.total
    $res.Take = [int]$r.take
    $res.Merge = [int]$r.merge
    $res.Keep = [int]$r.keep
    $res.Failed = [int]$r.failed
    $res.Ok = [bool]$r.ok
    $res.Results = @($r.results)
    $res.Skipped = $false
    return $res
  } catch {
    $res.Reason = ('护栏执行出错：{0}' -f $_.Exception.Message)
    return $res
  } finally {
    if ($null -eq $oldRunAsNode) { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
    else { $env:ELECTRON_RUN_AS_NODE = $oldRunAsNode }
    Remove-Item -LiteralPath $jobPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $outPath -Force -ErrorAction SilentlyContinue
  }
}

# 把护栏结果变成给用户看的提示。失败项一律记进 notices —— 面板/收尾汇总才看得到。
function Write-SessionLogGuardReport($Guard, [string]$DshHome, [string]$Verb) {
  if (-not $Guard) { return }
  if ($Guard.Skipped) {
    Warn ('会话日志 seq 护栏本次未启用（{0}）：跳过会话日志同步，不整文件覆盖' -f $Guard.Reason)
    if ($DshHome) { Add-SyncNotice -Kind 'failed' -Path 'sessions' -Reason ('会话日志护栏不可用，本次未同步会话日志：' + [string]$Guard.Reason) }
    return
  }
  Ok ('会话日志 seq 对账（{0}）：核对 {1} 个、覆盖 {2} 个、求并集 {3} 个、保留本机 {4} 个' -f $Verb, $Guard.Total, $Guard.Take, $Guard.Merge, $Guard.Keep)
  if ([int]$Guard.Merge -gt 0) {
    Ok ('  其中 {0} 个会话两边各有独占事件，已按 seq 求并集写入（两边的事件都保住了）' -f $Guard.Merge)
  }
  if ([int]$Guard.Failed -gt 0) {
    foreach ($item in @($Guard.Results)) {
      if ($item -and (-not $item.ok)) {
        Warn ('  会话日志无法自动修复：{0}（{1}）' -f [string]$item.dst, [string]$item.detail)
        if ($DshHome) { Add-SyncNotice -Kind 'failed' -Path ([string]$item.dst) -Reason ('会话日志 seq 断档：' + [string]$item.detail) }
      }
    }
    Warn ('  有 {0} 个会话日志的断档补不回来（事件已丢），已保持原样不覆盖；DSH 里这些会话可能报 corrupt' -f $Guard.Failed)
  }
}


# ── billion-context 压缩状态跨机搬运 ───────────────────────────────────────
# 为什么需要：DSH 原生 compaction 被 billion-context 接管（compaction gate 把
# dsh-compaction-basic / dsh-command-compact disabled 掉），真正的压缩记录存在
# bili 自己的 SQLite（…\billion-context\sessions\index.db）里，不在 .dsh 下。
# 只同步会话日志、不同步这份状态，另一台机器就会把未压缩的全量 surface 发给
# provider，报 CONTEXT_WINDOW_EXCEEDED。这里按会话导出/导入 blocks+refs+content。

function Get-BiliStateToolPath([string]$scriptRoot, [string]$repoRoot) {
  $bases = @()
  if ($scriptRoot) {
    $bases += (Join-Path $scriptRoot 'tools')
    if ((Split-Path -Leaf $scriptRoot) -ne 'runtime') { $bases += (Join-Path $scriptRoot 'runtime\tools') }
  }
  if ($repoRoot) {
    $bases += (Join-Path $repoRoot 'tools')
    $bases += (Join-Path $repoRoot 'runtime\tools')
  }
  if ($MyInvocation.MyCommand.Path) {
    $here = Split-Path -Parent $MyInvocation.MyCommand.Path
    $bases += (Join-Path $here 'tools')
  }
  foreach ($b in $bases) {
    if (-not $b) { continue }
    $p = Join-Path $b 'bili-state.mjs'
    if (Test-Path -LiteralPath $p) { return $p }
  }
  return $null
}

# 形状仿 Invoke-SessionLogGuard：spec/结果都走临时文件，执行器可能是 Electron GUI 子系统。
function Invoke-BiliStateSync {
  param(
    [ValidateSet('export', 'import')][string]$Mode,
    [string]$RepoDir,
    [object[]]$Sessions,
    [string]$AppRoot,
    [string]$ScriptRoot,
    [string]$RepoRoot,
    [string]$BiliDir
  )
  $res = [ordered]@{ Ok = $true; Mode = $Mode; Exported = @(); Imported = @(); Missing = @(); Failed = @(); Skipped = $true; Reason = ''; NoBili = $false; BiliDir = ''; Bytes = 0 }
  if (-not $RepoDir) { $res.Reason = '没有指定压缩状态目录'; return $res }
  $tool = Get-BiliStateToolPath $ScriptRoot $RepoRoot
  if (-not $tool) { $res.Reason = '找不到 tools\bili-state.mjs'; return $res }
  $runner = Get-HostNodeRunner $AppRoot
  if (-not $runner) { $res.Reason = '这台机器既没有 Node 也找不到客户端本体'; return $res }

  $stamp = Get-Date -Format 'yyyyMMddHHmmssfff'
  $specPath = Join-Path ([IO.Path]::GetTempPath()) ('dsh-bilistate-spec-{0}-{1}.json' -f $stamp, $PID)
  $outPath = Join-Path ([IO.Path]::GetTempPath()) ('dsh-bilistate-out-{0}-{1}.json' -f $stamp, $PID)
  $spec = [ordered]@{
    mode = $Mode
    repoDir = [string]$RepoDir
  }
  if ($BiliDir) { $spec.biliDir = [string]$BiliDir }
  if ($Sessions -and @($Sessions).Count -gt 0) { $spec.sessions = @($Sessions | ForEach-Object { [string]$_ }) }
  Write-FileAtomic $specPath ($spec | ConvertTo-Json -Depth 5 -Compress) (New-Object Text.UTF8Encoding($false))

  $oldRunAsNode = $env:ELECTRON_RUN_AS_NODE
  try {
    if ($runner.Electron) { $env:ELECTRON_RUN_AS_NODE = '1' }
    else { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
    & $runner.Exe $tool 'sync' $specPath $outPath *> $null
    $code = $LASTEXITCODE
    if (-not (Test-Path -LiteralPath $outPath)) {
      $res.Reason = ('压缩状态工具没有产出结果文件（执行器退出码 {0}）' -f $code)
      return $res
    }
    $r = ([IO.File]::ReadAllText($outPath, [Text.Encoding]::UTF8)) | ConvertFrom-Json -ErrorAction Stop
    $res.Ok = [bool]$r.ok
    $res.NoBili = [bool]$r.noBili
    if ($r.biliDir) { $res.BiliDir = [string]$r.biliDir }
    $res.Exported = @($r.exported)
    $res.Imported = @($r.imported)
    $res.Missing = @($r.missing)
    $res.Failed = @($r.failed)
    foreach ($e in @($r.exported)) { if ($e -and $e.bytes) { $res.Bytes += [long]$e.bytes } }
    $res.Skipped = $false
    return $res
  } catch {
    $res.Reason = ('压缩状态工具执行出错：{0}' -f $_.Exception.Message)
    return $res
  } finally {
    if ($null -eq $oldRunAsNode) { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
    else { $env:ELECTRON_RUN_AS_NODE = $oldRunAsNode }
    Remove-Item -LiteralPath $specPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $outPath -Force -ErrorAction SilentlyContinue
  }
}

# 把压缩状态搬运结果变成用户能看懂的提示；导入失败一律进 context-state 通知。
function Write-BiliStateSyncReport($State, [string]$DshHome) {
  if (-not $State) { return }
  if ($State.Skipped) {
    Warn ('billion-context 压缩状态本次未搬运（{0}）' -f $State.Reason)
    return
  }
  if ($State.NoBili) {
    if ($State.Mode -eq 'import') {
      Ok ('本机没有 billion-context，跳过压缩状态导入（DSH 自带压缩会接管）')
      if ($DshHome) {
        Add-SyncNotice -Kind 'context-state' -Path 'billion-context' -Reason '本机没有 billion-context：会话压缩记录无处导入，DSH 自带压缩会接管；若长会话报上下文超长，在主力机重推一次或在配置里关掉 billion-context。'
      }
    } else {
      Ok ('本机没有 billion-context，跳过压缩状态导出')
    }
    return
  }
  if ($State.Mode -eq 'export') {
    $n = @($State.Exported).Count
    Ok ('billion-context 压缩状态（抓取）：导出 {0} 个会话、{1:N1} MB' -f $n, ($State.Bytes / 1MB))
    foreach ($e in @($State.Exported)) {
      Ok ('  {0}：blocks {1}、refs {2}、summary {3}' -f [string]$e.sessionId, $e.blocks, $e.refs, $e.content)
    }
  } else {
    $n = @($State.Imported).Count
    Ok ('billion-context 压缩状态（还原）：导入 {0} 个会话' -f $n)
    foreach ($e in @($State.Imported)) {
      Ok ('  {0}：blocks +{1}、refs +{2}、summary +{3}' -f [string]$e.sessionId, $e.blocks, $e.refs, $e.content)
    }
  }
  foreach ($m in @($State.Missing)) {
    Warn ('  仓库里没有这个会话的压缩记录：{0}（B 机继续该会话可能报上下文超长）' -f [string]$m)
    if ($DshHome -and $State.Mode -eq 'import') {
      Add-SyncNotice -Kind 'context-state' -Path ([string]$m) -Reason '会话压缩状态没同步过来：本机继续该会话可能报上下文超长。在主力机重推一次（抓取会带上压缩状态），或在本机设置 BILLION_CONTEXT_PLUGIN=0 让 DSH 原生压缩兜底。'
    }
  }
  foreach ($f in @($State.Failed)) {
    $sid = if ($f.sessionId) { [string]$f.sessionId } elseif ($f.file) { [string]$f.file } else { '(未知)' }
    Warn ('  压缩状态处理失败：{0}（{1}）' -f $sid, [string]$f.error)
    if ($DshHome) { Add-SyncNotice -Kind 'context-state' -Path $sid -Reason ('billion-context 压缩状态搬运失败：' + [string]$f.error) }
  }
}


# ---------- 版本比较 / 契约新旧判定（capture 与 apply 共用） ----------
# 比较两个版本字符串的「三段数字」：a>b 返回 1，a<b 返回 -1，相等返回 0，解析不出来返回 $null。
# 预发布后缀（-rc.5）不参与比较，只按三段数字；需要区分时由 Test-ContractStale 处理。
function Compare-SyncVersion([string]$a, [string]$b) {
  $pa = $null; $pb = $null
  if ($a -match '^v?(\d+)\.(\d+)\.(\d+)') { $pa = @([int]$matches[1], [int]$matches[2], [int]$matches[3]) }
  if ($b -match '^v?(\d+)\.(\d+)\.(\d+)') { $pb = @([int]$matches[1], [int]$matches[2], [int]$matches[3]) }
  if ((-not $pa) -or (-not $pb)) { return $null }
  for ($i = 0; $i -lt 3; $i++) { if ($pa[$i] -gt $pb[$i]) { return 1 }; if ($pa[$i] -lt $pb[$i]) { return -1 } }
  return 0
}

# 仓库契约是不是「该按本机版本重写」。
# 三条依据：
#   1) 老格式（缺少 electronVersion / platforms）：上游手写契约常把 Electron 版本写进 appVersion
#      （实测 44.7.0），拿它跟本机 app 比永远不一致 → 另一台 pull 被永久拦住。这种契约不可信，重写。
#   2) 本机版本更新（三段数字更大）→ 重写；本机更旧 → 保留，别把契约拉低。
#   3) 三段数字相同但只有预发布后缀差异：正式版优先（0.2.2 > 0.2.2-rc.5）。
function Test-ContractStale($Doc, [string]$HostVer) {
  if (-not $Doc) { return $true }
  $names = @($Doc.PSObject.Properties.Name)
  if (-not (($names -contains 'electronVersion') -or ($names -contains 'platforms'))) { return $true }
  $repoVer = [string]$Doc.appVersion
  if (-not $repoVer) { return $true }
  if ($repoVer -eq $HostVer) { return $false }
  $cmp = Compare-SyncVersion $HostVer $repoVer
  if ($null -eq $cmp) { return $true }
  if ($cmp -gt 0) { return $true }
  if ($cmp -lt 0) { return $false }
  if (($repoVer -match '-') -and ($HostVer -notmatch '-')) { return $true }
  return $false
}

# ── cordis.patch.yml 按条目拆：模型段跨机器共享，其余按平台各自独立 ──
# 与 Node 侧 sync-engine.mjs 的 partitionPatch / composePatch 同语义（跨引擎必须对齐：
# 0.7.5 的 deleteCloud、0.8.0 的模型共享都吃过「只改一边」的亏）。
# 背景：patch 是混合文件 —— 模型 provider / model 清单 / 默认模型跨机器该一致，
# shell 路由与可执行体路径必须各机器独立。整份分区会把模型也隔开（Windows 7 个 provider
# 对 Mac 3 个，拉取永远拿不到对方的模型）。
$Script:SharedPatchIds = @('llm-pi-ai', 'agent-default-model')
$Script:SharedPatchRel = 'profile\models.yml'

# 按行首 "- id:" 切块（不引 YAML 解析器：patch 就是顶层列表，缩进里的 model 条目不是边界）。
# 返回 @{ Preamble = <头部注释>; Entries = @(@{ Id; Text }, ...) }
function Split-PatchEntries([string]$Text) {
  $lines = ($Text -replace "`r`n", "`n") -split "`n"
  $preamble = New-Object Collections.Generic.List[string]
  $entries = New-Object Collections.Generic.List[object]
  $curId = $null
  $curKind = $null
  $hasCur = $false
  $cur = New-Object Collections.Generic.List[string]
  foreach ($line in $lines) {
    if ($line -match '^-\s') {
      if ($hasCur) { $entries.Add(@{ Id = $curId; Kind = $curKind; Text = (($cur -join "`n") -replace '\s+$', '') }) }
      $mId = [regex]::Match($line, '^- id:\s*(.+?)\s*$')
      if ($mId.Success) { $curId = $mId.Groups[1].Value; $curKind = 'row' }
      elseif ($line -match '^-\s*insert\s*:') { $curId = ''; $curKind = 'insert' }
      else { $curId = ''; $curKind = 'other' }
      $hasCur = $true
      $cur = New-Object Collections.Generic.List[string]
      $cur.Add($line)
    } elseif ($hasCur) { $cur.Add($line) }
    else { $preamble.Add($line) }
  }
  if ($hasCur) { $entries.Add(@{ Id = $curId; Kind = $curKind; Text = (($cur -join "`n") -replace '\s+$', '') }) }
  return @{ Preamble = ($preamble -join "`n"); Entries = $entries }
}

function Get-PatchPartition([string]$Text) {
  $split = Split-PatchEntries $Text
  $shared = New-Object Collections.Generic.List[object]
  $machine = New-Object Collections.Generic.List[object]
  foreach ($e in $split.Entries) {
    if ($Script:SharedPatchIds -contains $e.Id) { $shared.Add($e) } else { $machine.Add($e) }
  }
  return @{ Preamble = $split.Preamble; Shared = $shared; Machine = $machine }
}

# 拼回一份 patch：机器条目在前（保持本机顺序），共享段追加在后（后写的生效）。
function Join-PatchText([string]$Preamble, $MachineEntries, [string]$SharedText) {
  $parts = New-Object Collections.Generic.List[string]
  $head = ([string]$Preamble).Trim()
  if ($head) { $parts.Add($head) }
  foreach ($e in $MachineEntries) {
    $t = ([string]$e.Text) -replace '\s+$', ''
    if ($t) { $parts.Add($t) }
  }
  $shared = ([string]$SharedText).Trim()
  if ($shared) { $parts.Add($shared) }
  return (($parts -join "`n`n") + "`n")
}

function Get-SharedPatchText($SharedEntries) {
  $texts = New-Object Collections.Generic.List[string]
  foreach ($e in $SharedEntries) { $texts.Add([string]$e.Text) }
  if ($texts.Count -eq 0) { return '' }
  return (($texts -join "`n`n") + "`n")
}
# ---------- 平台分区提示（#33：Mac 与 Windows 专属规则共存，Agent 自判平台读取对应段） ----------
# 与 runtime/prompt-merge.mjs 的 parsePromptSections / serializePromptSections 保持字节级一致：
# 段落值只存用户正文；说明头与段落标题在序列化时生成、解析时剥离，保证往返幂等。
# 返回列表统一包在 @{ Items = ... } 里，防止 PowerShell 管道把 0/1 元素的数组展开成 $null 或单个字符串。

function Get-PromptPreambleLines {
  return @{ Items = [string[]]@(
    '<!-- dsh-sync:prompt-platforms v1 -->',
    '> **平台规则说明（供 Agent 阅读）**：本文件同时包含 macOS 与 Windows 专属规则。请先判断当前操作系统，只遵循对应平台的规则：',
    '> - 你是 **macOS / Darwin**：遵循「通用规则」（如有）与「macOS 专属规则」，忽略「Windows 专属规则」。',
    '> - 你是 **Windows**：遵循「通用规则」（如有）与「Windows 专属规则」，忽略「macOS 专属规则」。',
    '> 不要执行另一平台的命令、Shell 或路径规则。'
  ) }
}

function Get-PromptSectionHeading([string]$key) {
  switch ($key) {
    'common' { return '## 通用规则（所有平台均遵循）' }
    'darwin' { return '## macOS 专属规则（仅 macOS 遵循，Windows 忽略）' }
    'win32' { return '## Windows 专属规则（仅 Windows 遵循，macOS 忽略）' }
    'linux' { return '## Linux 专属规则（仅 Linux 遵循）' }
    default { return '' }
  }
}

function Get-PromptPlatformKey([string]$os) {
  $v = ([string]$os).Trim().ToLower()
  if ($v -in @('win32', 'windows')) { return 'win32' }
  if ($v -in @('darwin', 'macos', 'osx', 'mac')) { return 'darwin' }
  if ($v -eq 'linux') { return 'linux' }
  return ''
}

function Get-PromptSourcePlatform([string]$text, [string]$contractOs = '', [string]$contractFamily = '', [string]$localPlatform = '') {
  $fromOs = Get-PromptPlatformKey $contractOs
  if ($fromOs) { return $fromOs }
  $fam = ([string]$contractFamily).Trim().ToLower()
  $t = [string]$text
  if ($t -match '(?<![A-Za-z0-9_])[A-Za-z]:[\\/]|%[A-Za-z0-9_]+%[\\/]') { return 'win32' }
  if ($t -match '/Users/[^/\s]+') { return 'darwin' }
  if ($fam -eq 'windows') { return 'win32' }
  if ($fam -eq 'posix') { return 'darwin' }
  return (Get-PromptPlatformKey $localPlatform)
}

function Get-PromptTrimmedLines($arr) {
  $list = New-Object System.Collections.Generic.List[string]
  foreach ($x in @($arr)) { $list.Add([string]$x) }
  $start = 0
  $end = $list.Count - 1
  while ($start -le $end -and [string]::IsNullOrWhiteSpace($list[$start])) { $start++ }
  while ($end -ge $start -and [string]::IsNullOrWhiteSpace($list[$end])) { $end-- }
  $out = New-Object System.Collections.Generic.List[string]
  for ($i = $start; $i -le $end; $i++) { $out.Add($list[$i]) }
  return @{ Items = $out }
}

function ConvertFrom-PromptSections([string]$text, [string]$fallbackPlatform = '') {
  $s = [string]$text
  if ($s.Length -gt 0 -and $s[0] -eq [char]0xFEFF) { $s = $s.Substring(1) }
  $s = $s -replace "`r`n", "`n" -replace "`r", "`n"
  $lines = $s.Split([char]10)
  $preLines = (Get-PromptPreambleLines).Items
  $outside = New-Object System.Collections.Generic.List[string]
  $sections = [ordered]@{ common = ''; darwin = ''; win32 = ''; linux = '' }
  $found = $false
  $broken = $false

  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^<!-- dsh-sync:section=(common|darwin|win32|linux) -->$') {
      $key = $Matches[1]
      $inner = New-Object System.Collections.Generic.List[string]
      $j = $i + 1
      while ($j -lt $lines.Count -and $lines[$j] -ne '<!-- /dsh-sync:section -->') {
        $inner.Add($lines[$j])
        $j++
      }
      if ($j -ge $lines.Count) { $broken = $true; break }
      $bodyLines = (Get-PromptTrimmedLines $inner).Items
      if ($bodyLines.Count -gt 0 -and $bodyLines[0].Trim() -eq (Get-PromptSectionHeading $key)) {
        $rest = New-Object System.Collections.Generic.List[string]
        for ($k = 1; $k -lt $bodyLines.Count; $k++) { $rest.Add($bodyLines[$k]) }
        $bodyLines = (Get-PromptTrimmedLines $rest).Items
      }
      $body = ([string[]]$bodyLines.ToArray() -join "`n")
      if ($body.Trim()) {
        if ($sections[$key]) { $sections[$key] = $sections[$key] + "`n`n" + $body } else { $sections[$key] = $body }
      }
      $found = $true
      $i = $j
    } else {
      $outside.Add($lines[$i])
    }
  }

  $fbKey = Get-PromptPlatformKey $fallbackPlatform
  if (-not $fbKey) { $fbKey = 'common' }
  if (-not $found -or $broken) {
    $plainLines = (Get-PromptTrimmedLines $lines).Items
    $plain = ([string[]]$plainLines.ToArray() -join "`n")
    $plainSections = @{}
    if ($plain.Trim()) { $plainSections[$fbKey] = $plain }
    return @{ Structured = $false; Sections = $plainSections }
  }

  $outsideFiltered = New-Object System.Collections.Generic.List[string]
  foreach ($line in $outside) {
    if ($preLines -notcontains $line) { $outsideFiltered.Add($line) }
  }
  $strayLines = (Get-PromptTrimmedLines $outsideFiltered).Items
  $stray = ([string[]]$strayLines.ToArray() -join "`n")
  if ($stray.Trim()) {
    if ($sections['common']) { $sections['common'] = $sections['common'] + "`n`n" + $stray } else { $sections['common'] = $stray }
  }
  $cleaned = [ordered]@{}
  foreach ($k in @('common', 'darwin', 'win32', 'linux')) {
    if ($sections[$k] -and $sections[$k].Trim()) {
      $cl = (Get-PromptTrimmedLines ($sections[$k] -split "`n")).Items
      $cleaned[$k] = ([string[]]$cl.ToArray() -join "`n")
    }
  }
  return @{ Structured = $true; Sections = $cleaned }
}

function ConvertTo-PromptSectionsText($sections) {
  $blocks = New-Object System.Collections.Generic.List[string]
  foreach ($k in @('common', 'darwin', 'win32', 'linux')) {
    $raw = ''
    if ($null -ne $sections -and $null -ne $sections[$k]) { $raw = [string]$sections[$k] }
    $raw = $raw -replace "`r`n", "`n" -replace "`r", "`n"
    $bodyLines = (Get-PromptTrimmedLines ($raw.Split([char]10))).Items
    if ($bodyLines.Count -eq 0) { continue }
    $joined = ([string[]]$bodyLines.ToArray() -join "`n")
    if (-not $joined.Trim()) { continue }
    $bl = New-Object System.Collections.Generic.List[string]
    $bl.Add("<!-- dsh-sync:section=$k -->")
    $bl.Add((Get-PromptSectionHeading $k))
    $bl.Add('')
    foreach ($l in $bodyLines) { $bl.Add([string]$l) }
    $bl.Add('<!-- /dsh-sync:section -->')
    $blocks.Add(([string[]]$bl.ToArray() -join "`n"))
  }
  if ($blocks.Count -eq 0) { return '' }
  $preArr = (Get-PromptPreambleLines).Items
  $pre = ([string[]]$preArr -join "`n")
  return ($pre + "`n`n" + ([string[]]$blocks.ToArray() -join "`n`n") + "`n")
}

function Add-PromptLegacySections($base, $legacyPrompts) {
  $out = [ordered]@{}
  if ($null -ne $base) { foreach ($k in $base.Keys) { $out[$k] = $base[$k] } }
  foreach ($laneKey in @('darwin', 'win32', 'linux')) {
    if ($out[$laneKey] -and ([string]$out[$laneKey]).Trim()) { continue }
    $raw = ''
    if ($null -ne $legacyPrompts -and $null -ne $legacyPrompts[$laneKey]) { $raw = [string]$legacyPrompts[$laneKey] }
    if (-not $raw.Trim()) { continue }
    $parsed = ConvertFrom-PromptSections $raw $laneKey
    $body = $parsed.Sections[$laneKey]
    if ($body -and $body.Trim()) { $out[$laneKey] = $body }
  }
  return @{ Sections = $out }
}

function Get-PromptSectionShortLabel([string]$key) {
  switch ($key) {
    'common' { return '通用规则段 (common)' }
    'darwin' { return 'macOS 专属段 (darwin)' }
    'win32' { return 'Windows 专属段 (win32)' }
    'linux' { return 'Linux 专属段 (linux)' }
    default { return [string]$key }
  }
}

function Merge-PromptForCapture([string]$repoText, [string]$localText, [string]$localPlatform, [string]$repoPlatform = '', $legacyPrompts = $null) {
  $rp = ConvertFrom-PromptSections $repoText $repoPlatform
  $lp = ConvertFrom-PromptSections $localText $localPlatform
  $base = (Add-PromptLegacySections $rp.Sections $legacyPrompts).Sections
  $out = @{}
  foreach ($k in $base.Keys) { $out[$k] = $base[$k] }
  $localKey = Get-PromptPlatformKey $localPlatform
  if (-not $localKey) { $localKey = 'common' }
  $lv = ''
  if ($lp.Sections[$localKey]) { $lv = $lp.Sections[$localKey] }
  $out[$localKey] = $lv
  if ($lp.Structured) {
    $cv = ''
    if ($lp.Sections['common']) { $cv = $lp.Sections['common'] }
    $out['common'] = $cv
  }
  return (ConvertTo-PromptSectionsText $out)
}

function Merge-PromptForApply([string]$repoText, [string]$localText, [string]$localPlatform, [string]$repoPlatform = '', $legacyPrompts = $null) {
  $rp = ConvertFrom-PromptSections $repoText $repoPlatform
  $lp = ConvertFrom-PromptSections $localText $localPlatform
  $baseRepo = (Add-PromptLegacySections $rp.Sections $legacyPrompts).Sections
  $out = [ordered]@{}
  foreach ($k in @('common', 'darwin', 'win32', 'linux')) {
    $r = $baseRepo[$k]
    $l = $lp.Sections[$k]
    if ($r) { $out[$k] = $r } elseif ($l) { $out[$k] = $l }
  }
  return (ConvertTo-PromptSectionsText $out)
}

function Get-PromptOverwrittenSections([string]$repoText, [string]$localText, [string]$localPlatform, [string]$repoPlatform = '', $legacyPrompts = $null) {
  $rp0 = ConvertFrom-PromptSections $repoText $repoPlatform
  $rp = (Add-PromptLegacySections $rp0.Sections $legacyPrompts).Sections
  $lp = (ConvertFrom-PromptSections $localText $localPlatform).Sections
  $list = New-Object System.Collections.Generic.List[string]
  foreach ($k in @('common', 'darwin', 'win32', 'linux')) {
    $r = [string]$rp[$k]
    $l = [string]$lp[$k]
    if (-not $r.Trim() -or -not $l.Trim()) { continue }
    $rn = ($r -replace '\\', '/').Trim()
    $ln = ($l -replace '\\', '/').Trim()
    if ($rn -ne $ln) { $list.Add($k) }
  }
  return @{ Items = $list }
}

# 解析顶层 - insert: 块的直接子条目（按最小缩进识别直接行，更深缩进的 config 列表不切开）。与 JS parseInsertBlockRows 对齐。
function Read-InsertBlockRows([string]$BlockText) {
  $lines = ($BlockText -replace "`r`n", "`n") -split "`n"
  $minIndent = 999999
  foreach ($l in $lines) {
    $m = [regex]::Match($l, '^(\s+)-\s+')
    if ($m.Success -and $m.Groups[1].Value.Length -lt $minIndent) { $minIndent = $m.Groups[1].Value.Length }
  }
  if ($minIndent -eq 999999) {
    return @{ HeaderText = ($BlockText -replace '\s+$', ''); Rows = [object[]]@() }
  }
  $headerLines = New-Object System.Collections.ArrayList
  $rowsLines = New-Object System.Collections.ArrayList
  $cur = $null
  $seenRow = $false
  foreach ($l in $lines) {
    $m = [regex]::Match($l, '^(\s*)-\s+')
    if ($m.Success -and $m.Groups[1].Value.Length -eq $minIndent) {
      $seenRow = $true
      $cur = New-Object System.Collections.ArrayList
      [void]$cur.Add($l)
      [void]$rowsLines.Add($cur)
    } elseif (-not $seenRow) {
      [void]$headerLines.Add($l)
    } elseif ($null -ne $cur) {
      [void]$cur.Add($l)
    }
  }
  $idPattern = '^\s{' + ($minIndent + 2) + '}id:\s*(.+?)\s*$'
  $rows = New-Object System.Collections.ArrayList
  foreach ($ls in $rowsLines) {
    $arr = @($ls)
    $t = (($arr -join "`n") -replace '\s+$', '')
    $id = ''
    $m0 = [regex]::Match([string]$arr[0], '^\s*-\s*id:\s*(.+?)\s*$')
    if ($m0.Success) { $id = $m0.Groups[1].Value }
    else {
      for ($k = 1; $k -lt $arr.Count; $k++) {
        $ms = [regex]::Match([string]$arr[$k], $idPattern)
        if ($ms.Success) { $id = $ms.Groups[1].Value; break }
      }
    }
    $key = if ($id) { "id:$id" } else { 'txt:' + (($t -replace '\s+', ' ').Trim()) }
    [void]$rows.Add(@{ Id = $id; Text = $t; Key = $key })
  }
  $headerText = (($headerLines -join "`n") -replace '\s+$', '')
  return @{ HeaderText = $headerText; Rows = $rows.ToArray() }
}

# 普通 apply 分支机器段合并：与 Node mergeMachinePatchForApply 语义与输出逐字节一致（selftest 有跨引擎字节比对）。
function Merge-MachinePatchForApply([string]$repoPatch, [string]$localPatch, [string]$sharedModels) {
  $rp = Get-PatchPartition $repoPatch
  $lp = Get-PatchPartition $localPatch
  $sh = if ($sharedModels -and $sharedModels.Trim()) { $sharedModels } else { Get-SharedPatchText $rp.Shared }
  $repoInsertKeys = New-Object 'System.Collections.Generic.HashSet[string]'
  foreach ($b in $rp.Machine) {
    if ($b.Kind -eq 'insert') {
      foreach ($r in @((Read-InsertBlockRows $b.Text).Rows)) { [void]$repoInsertKeys.Add([string]$r.Key) }
    }
  }
  $repoBlockNorms = New-Object 'System.Collections.Generic.HashSet[string]'
  $repoMachineIds = New-Object 'System.Collections.Generic.HashSet[string]'
  foreach ($b in $rp.Machine) {
    [void]$repoBlockNorms.Add((([string]$b.Text) -replace '\s+', ' ').Trim())
    if ($b.Id) { [void]$repoMachineIds.Add([string]$b.Id) }
  }

  $mergedMachine = New-Object System.Collections.ArrayList
  foreach ($b in $rp.Machine) { [void]$mergedMachine.Add(@{ Id = $b.Id; Text = $b.Text }) }
  $seenKeptKeys = New-Object 'System.Collections.Generic.HashSet[string]'
  $keptIds = New-Object System.Collections.ArrayList
  $keptCount = 0
  $remIds = New-Object System.Collections.ArrayList
  $seenRem = New-Object 'System.Collections.Generic.HashSet[string]'

  foreach ($lb in $lp.Machine) {
    if ($lb.Kind -eq 'insert') {
      $p = Read-InsertBlockRows $lb.Text
      if (@($p.Rows).Count -eq 0) {
        $normB = (([string]$lb.Text) -replace '\s+', ' ').Trim()
        if (-not $repoBlockNorms.Contains($normB)) { [void]$mergedMachine.Add(@{ Id = ''; Text = $lb.Text }) }
        continue
      }
      $keepTexts = New-Object System.Collections.ArrayList
      $keepIdsRow = New-Object System.Collections.ArrayList
      foreach ($r in @($p.Rows)) {
        $rk = [string]$r.Key
        if ($repoInsertKeys.Contains($rk) -or $seenKeptKeys.Contains($rk)) { continue }
        [void]$seenKeptKeys.Add($rk)
        [void]$keepTexts.Add([string]$r.Text)
        if ($r.Id) { [void]$keepIdsRow.Add([string]$r.Id) }
      }
      if ($keepTexts.Count -gt 0) {
        $body = ($keepTexts -join "`n")
        $text = if ($p.HeaderText) { ([string]$p.HeaderText) + "`n" + $body } else { $body }
        [void]$mergedMachine.Add(@{ Id = ''; Text = $text })
        $keptCount += $keepTexts.Count
        foreach ($idv in $keepIdsRow) { [void]$keptIds.Add($idv) }
      }
    } else {
      if ($lb.Id -and -not $repoMachineIds.Contains([string]$lb.Id)) {
        $lid = [string]$lb.Id
        if (-not $seenRem.Contains($lid)) { [void]$seenRem.Add($lid); [void]$remIds.Add($lid) }
      }
    }
  }
  $text = (Join-PatchText ([string]$rp.Preamble) $mergedMachine $sh) -replace "`r`n", "`n"
  return @{ Text = $text; KeptInsertCount = $keptCount; KeptInsertIds = $keptIds.ToArray(); RemovedLocalIds = $remIds.ToArray() }
}
