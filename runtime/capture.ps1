<#
DSH 配置同步 —— 抓取脚本（把当前电脑的 DSH 配置收进仓库）

方向与 apply.ps1 相反：apply 是「仓库 → 本机」，capture 是「本机 → 仓库」。
改完插件/技能/预设后，先在本机跑一次 capture，再把仓库同步到另一台机器跑 apply。

用法
  pwsh -File capture.ps1                                  # 默认抓取（配置 + 全部工作区）
  pwsh -File capture.ps1 -AppRoot D:\DSH                  # 客户端不在 D:\DeepSeekHarness 时必须显式传
  pwsh -File capture.ps1 -PackLocalPlugins                # 同时把本地源码插件重新打包进 local-plugins
  pwsh -File capture.ps1 -NoMirrorSkills                  # 不删除仓库里本机已没有的 Skill（默认会镜像）
  pwsh -File capture.ps1 -WorkspaceOnly                   # 只抓工作区资料与登记表（不碰配置/插件/预设，无需本机装 DSH）
  pwsh -File capture.ps1 -SkipWorkspace                   # 跳过工作区同步（应急；默认全量同步所有工作区）
  pwsh -File capture.ps1 -NoMirrorWorkspace               # 不删除仓库里本机已没有的工作区/文件（默认镜像删除）
  pwsh -File capture.ps1 -WorkspaceHome "D:\其它\根"     # 非客户端目录下工作区根；capture 用它把这类路径归一成 {{WORKSPACE_HOME}}

工作区同步（默认开、全量）
  读 $DshHome\storages\workspace.json，把里面登记的**每一个**工作区都收进仓库的 workspace\<title>\ 分槽，
  同时写一份归一化登记表 workspace\workspace-registry.json：路径用 {{APP_ROOT}} / {{WORKSPACE_HOME}} 占位符，
  会话信息（sessionIds / 时间戳 / 归档与置顶会话）一并保留，ID/title 保留。资料用 Copy-Item 字节保真拷贝，
  绝不做 CRLF→LF 归一或 {{APP_ROOT}} 文本替换；工作区里的会话/日志/缓存目录按忽略清单过滤。
  B 机 apply 时按登记表把资料还原到展开后的路径，并按 ID 合并进本机 workspace.json（保留本机自建工作区）。

对话/会话数据同步（默认开、全量，随工作区一起；-SkipWorkspace 会连会话一起跳过）
  真正的工作区对话并不在工作区目录里，而在 $DshHome\sessions\、attachments\、
  storages\session_projcache\sessions\、storages\vision_router_session_policy\policies\ 四块，
  收进仓库的 conversations\ 下，全部字节保真（会话日志是 zstd 压缩流，绝不做文本替换）。
  sessions\ 的一级目录名原本是「工作区绝对路径」的编码（如 --D-DeepSeekHarness-Gitee~540C~6B65--），
  两台机器互推就会来回改名，所以仓库里改用**稳定名**：--ws-<工作区ID>--（ID 跨机不变）、im 固定 --im--，
  会话头 header 的 cwd 也归一成 {{APP_ROOT}} / {{WORKSPACE_HOME}} / {{DSH_HOME}} 占位符；
  换机器 apply 时按本机路径重新编码目录名并展开 cwd。目录名 ↔ 工作区ID 的对照仍记在
  conversations\session-index.json 里，旧的路径式目录名会在下次抓取时自动淘汰。

建议在 DSH 退出后执行，避免抓到写了一半的配置文件（-WorkspaceOnly 只碰工作区/会话，DSH 开着也能跑）。
#>
param(
  [string]$RepoRoot,
  [string]$DshHome = $(Join-Path $env:USERPROFILE '.dsh'),
  [string]$ProfileName = 'desktop',
  [string]$AppRoot = '',
  [switch]$PackLocalPlugins,
  [switch]$NoMirrorSkills,
  [switch]$WorkspaceOnly,
  [switch]$SkipWorkspace,
  [switch]$NoMirrorWorkspace,
  # 文件比较默认走「大小 + mtime 快筛，只在可疑时算哈希」；怀疑仓库有内容漂移时加这个强制全量算哈希
  [switch]$DeepVerify,
  [string]$WorkspaceHome = $(Join-Path $env:USERPROFILE 'Documents\deepseek-harness'),
  # sync.ps1 调起本脚本时必须传：否则本脚本的 Reset 会抹掉父进程已攒下的未同步清单
  [switch]$NoResetNotices
)

$ErrorActionPreference = 'Stop'
if (-not $RepoRoot) { $RepoRoot = $PSScriptRoot }
. (Join-Path $PSScriptRoot 'dsh-sync-common.ps1')

# 并发保护：同一 DSH 目录同时只允许一个同步动作（面板按钮 + 自动 watcher 很容易撞车）
if (-not (Lock-SyncRun $DshHome '抓取')) {
  Warn "另一个同步动作正在进行（同一个 DSH 目录），本次 抓取 没有执行。等它结束后再试一次。"
  exit 3
}

function Get-NormalizedHash($path) {
  # 文本文件按"去掉 CRLF/LF 差异后的内容"比较，避免换行转换制造假变更；归档文件按原始字节比较
  $ext = [IO.Path]::GetExtension($path).ToLower()
  if ($ext -in @('.tgz', '.zip')) {
    return (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
  }
  $bytes = [IO.File]::ReadAllBytes($path)
  $text = [Text.Encoding]::UTF8.GetString($bytes)
  $norm = $text -replace "`r`n", "`n"
  $sha = [Security.Cryptography.SHA256]::Create()
  return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($norm)))
}

# ---------- 大目录文件比较（性能关键路径） ----------
# 旧写法对每个文件算两次 Get-FileHash（源 + 仓库），5 万个文件实测约 120s。
# 现在：两个 tree 各枚举一次拿 FileInfo（Length/LastWriteTimeUtc 已在枚举时读好，不再 stat），
# 内存里比对；只有「大小不同」或「源比仓库新」才对该文件算哈希确认内容。
# 这与 git 自己的判定策略一致（size+mtime 变了才重算 blob）。
$script:CmpDeep = [bool]$DeepVerify
$script:CmpFileCount = 0
$script:CmpHashCount = 0

function Test-TreeFileChanged($srcInfo, $dstInfo) {
  # $srcInfo / $dstInfo 都是 FileInfo（$dstInfo 为 $null 表示仓库里没有这个文件）
  $script:CmpFileCount++
  if ($null -eq $dstInfo) { return $true }
  if ($srcInfo.Length -ne $dstInfo.Length) { return $true }
  if ($script:CmpDeep -or ($srcInfo.LastWriteTimeUtc -gt $dstInfo.LastWriteTimeUtc)) {
    $script:CmpHashCount++
    return ((Get-NormalizedHash $srcInfo.FullName) -ne (Get-NormalizedHash $dstInfo.FullName))
  }
  return $false
}

function Get-TreeCmpSummary {
  $deep = if ($script:CmpDeep) { '深校验开' } else { '快筛' }
  return ('文件比较（{0}）：比对 {1} 个，深哈希 {2} 个' -f $deep, $script:CmpFileCount, $script:CmpHashCount)
}

if (-not $NoResetNotices) { Reset-SyncNotices $DshHome 'capture' } else { Set-SyncNoticeContext $DshHome 'capture' }

# 客户端可能被卸载重装到别的盘：-AppRoot 先校验，对不上就自动定位（注册表 → 常见位置）。
$resolvedRoot = Resolve-DshAppRoot $AppRoot
if (-not $resolvedRoot) {
  Die ("找不到 DSH 客户端目录（传进来的 -AppRoot 对不上，注册表与常见位置也没有）。" +
       "装好客户端后重跑，或显式传 -AppRoot `<客户端根>`（目录里有 resources\app.asar 或 resources\app\package.json）。")
}
if ($AppRoot -and ($resolvedRoot -ne $AppRoot.TrimEnd('\', '/'))) { Warn "参数里的 -AppRoot（$AppRoot）对不上，已自动改用：$resolvedRoot" }
$AppRoot = $resolvedRoot

# ---------- 工作区资料同步 ----------
# 用户资料必须字节保真：绝不走 NormalizeTree(CRLF→LF) 或 CopyTracked(占位符文本替换)，
# 一律 Copy-Item -LiteralPath 原样拷；.gitattributes 的 workspace/** -text 让 git 也别改字节。
# （$BS / $WorkspaceHomeToken / $wsSkip* / Test-WorkspaceIgnored 都在 dsh-sync-common.ps1 里，两个脚本共用）

function Get-SlotName([string]$title, [string]$id) {
  $s = $title
  if ([string]::IsNullOrWhiteSpace($s)) { $s = $id }
  $s = ($s -replace '[\\/:*?<>|]', '_').Trim().TrimEnd('.')
  if ([string]::IsNullOrWhiteSpace($s)) { $s = $id }
  return $s
}

function ConvertTo-WorkspaceToken([string]$path) {
  # 把本机绝对路径换成占位符前缀：客户端目录下→{{APP_ROOT}}，其余→{{WORKSPACE_HOME}}
  $p = $path.Replace($BS,'/')
  $ar = $AppRoot.Replace($BS,'/').TrimEnd('/')
  if ($p -ieq $ar -or $p.StartsWith($ar + '/', [System.StringComparison]::OrdinalIgnoreCase)) {
    return ($AppRootToken + '/' + $p.Substring($ar.Length).TrimStart('/'))
  }
  $wh = $WorkspaceHome.Replace($BS,'/').TrimEnd('/')
  if ($wh -and ($p -ieq $wh -or $p.StartsWith($wh + '/', [System.StringComparison]::OrdinalIgnoreCase))) {
    return ($WorkspaceHomeToken + '/' + $p.Substring($wh.Length).TrimStart('/'))
  }
  # 兜底：既不在 AppRoot 也不在 WorkspaceHome 之下，就把父目录整体当 {{WORKSPACE_HOME}}，只留末段
  $leaf = @($p.TrimEnd('/') -split '/')[-1]
  Warn ('工作区路径不在 -AppRoot / -WorkspaceHome 之下，按父目录归一：{0} → {1}/{2}' -f $path, $WorkspaceHomeToken, $leaf)
  return ($WorkspaceHomeToken + '/' + $leaf)
}

function Sync-WorkspaceCapture {
  $wsDir = Join-Path $RepoRoot 'workspace'
  if (-not (Test-Path -LiteralPath $wsDir)) { New-Item -ItemType Directory -Path $wsDir -Force | Out-Null }
  $registrySrc = Join-Path $DshHome 'storages/workspace.json'
  if (-not (Test-Path -LiteralPath $registrySrc)) {
    Warn ('本机没有 {0}，跳过工作区枚举（仓库里已有的 workspace/ 保持不动）' -f $registrySrc)
    return
  }
  $reg = Get-Content -LiteralPath $registrySrc -Raw -Encoding UTF8 | ConvertFrom-Json
  $table = $reg.tables.workspaces
  $entries = @()
  if ($table) {
    foreach ($prop in $table.PSObject.Properties) {
      $w = $prop.Value
      $title = if ($w.title) { [string]$w.title } else { $prop.Name }
      $entries += [pscustomobject]@{
        Id                 = $prop.Name
        Title              = $title
        LocalPath          = [string]$w.path
        Slot               = ''
        SessionIds         = @($w.sessionIds         | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' })
        ArchivedSessionIds = @($w.archivedSessionIds | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' })
        PinnedSessionIds   = @($w.pinnedSessionIds   | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' })
        CreatedAt          = [string]$w.createdAt
        UpdatedAt          = [string]$w.updatedAt
      }
    }
  }
  # 按 ID 排序，保证登记表稳定（反复 capture 不产生假 diff）
  $entries = @($entries | Sort-Object Id)
  $used = @{}
  foreach ($e in $entries) {
    $slot = Get-SlotName $e.Title $e.Id
    if ($used.ContainsKey($slot)) { $slot = Get-SlotName $e.Id $e.Id }
    $n = 1
    while ($used.ContainsKey($slot)) { $slot = (Get-SlotName $e.Title $e.Id) + '-' + $n; $n++ }
    $used[$slot] = $true
    $e.Slot = $slot
  }

  # 同步内容勾选：未勾选的工作区不抓资料、也不写进登记表（以后勾回来就继续同步）。
  # deleteCloud 打开时顺手把仓库里那一槽删掉；默认什么都不做，留着随时能勾回来。
  $skipWs = @($entries | Where-Object { -not (Test-SyncItemEnabled $Scope 'workspace' $_.Id) })
  foreach ($s in $skipWs) {
    Warn ('跳过（未勾选同步）工作区：{0}' -f $s.Title)
    if (Test-SyncDeleteCloud $Scope) {
      $t = Join-Path $wsDir $s.Slot
      if (Test-Path -LiteralPath $t) {
        Remove-Item -LiteralPath $t -Recurse -Force
        $changed.Add(('workspace/{0}（不同步，已删除云端副本）' -f $s.Slot)) | Out-Null
      }
    }
  }
  $entries = @($entries | Where-Object { Test-SyncItemEnabled $Scope 'workspace' $_.Id })

  # 归一化登记表：路径用占位符；会话信息与时间戳一并保留（B 机工作台要能看到历史对话）
  $wsList = @()
  foreach ($e in $entries) {
    $wsList += [ordered]@{
      id                 = $e.Id
      title              = $e.Title
      slot               = $e.Slot
      path               = (ConvertTo-WorkspaceToken $e.LocalPath)
      sessionIds         = @($e.SessionIds)
      archivedSessionIds = @($e.ArchivedSessionIds)
      pinnedSessionIds   = @($e.PinnedSessionIds)
      createdAt          = $e.CreatedAt
      updatedAt          = $e.UpdatedAt
    }
  }
  $g = $reg.global
  $gDefault = if ($g) { [string]$g.defaultWorkspaceId } else { '' }
  $allIds = @($entries | ForEach-Object { $_.Id })
  $manifest = [ordered]@{}
  $manifest['unit'] = [ordered]@{ name = 'dsh-workspace-sync'; version = 1 }
  $manifest['workspaces'] = @($wsList)
  # 会话 id 集合里不能留 ""：$null 过管道会被 [string] 化成空串，DSH 那边不是合法会话 id
  $manifest['global'] = [ordered]@{
    initialized        = $true
    defaultWorkspaceId = $gDefault
    workspaceIds       = $allIds
    archivedSessionIds = $(if ($g) { @($g.archivedSessionIds | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' }) } else { @() })
    pinnedSessionIds   = $(if ($g) { @($g.pinnedSessionIds   | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' }) } else { @() })
  }
  $manifestText = (($manifest | ConvertTo-Json -Depth 12) -replace "`r`n", "`n") + "`n"
  $manifestPath = Join-Path $wsDir 'workspace-registry.json'
  $old = $null
  if (Test-Path -LiteralPath $manifestPath) { $old = [IO.File]::ReadAllText($manifestPath) -replace "`r`n", "`n" }
  if ($old -cne $manifestText) {
    [IO.File]::WriteAllText($manifestPath, $manifestText, (New-Object Text.UTF8Encoding($false, $false)))
    $changed.Add('workspace/workspace-registry.json') | Out-Null
  }

  # 逐个同步资料（字节保真）
  $slotSet = @{}
  # 被跳过的工作区，其仓库槽也要占位，避免下面「镜像删除」把它当成“本机已不存在”删掉
  foreach ($s in $skipWs) { $slotSet[$s.Slot] = $true }
  $nAdd = 0; $nDel = 0
  foreach ($e in $entries) {
    $slotSet[$e.Slot] = $true
    $srcRoot = $e.LocalPath
    $dstRoot = Join-Path $wsDir $e.Slot
    if (-not (Test-Path -LiteralPath $srcRoot)) {
      Warn ('工作区「{0}」目录不存在，跳过资料拷贝：{1}' -f $e.Title, $srcRoot)
      continue
    }
    if (-not (Test-Path -LiteralPath $dstRoot)) { New-Item -ItemType Directory -Path $dstRoot -Force | Out-Null }
    $srcFiles = @(Get-ChildItem -LiteralPath $srcRoot -Recurse -File -Force | Where-Object {
      $rel = Get-RelPath $srcRoot $_.FullName
      if (-not $rel) { return $false }
      if (Test-WorkspaceIgnored $rel) { return $false }
      # 超过 100MB 的（模型权重 / whl 安装包等）不进仓库：留在本机，同步只搬配置与资料
      if ($_.Length -gt $wsMaxFileBytes) {
        Warn ('文件过大（{0:N1} MB > 100 MB），不参与同步：{1}' -f ($_.Length / 1MB), $rel)
        Add-SyncNotice -Kind 'too-large' -Path $rel -Bytes ([long]$_.Length) -Reason ('{0:N1} MB > 单文件上限 100 MB，未进仓库' -f ($_.Length / 1MB))
        return $false
      }
      return $true
    })
    $srcRels = @{}
    foreach ($f in $srcFiles) { $srcRels[(Get-RelPath $srcRoot $f.FullName)] = $f }
    # 仓库侧也枚举一次：拿 FileInfo 在内存里比对（旧写法每文件两次 Get-FileHash，5 万文件要 2 分钟）
    $dstRels = @{}
    foreach ($rf in @(Get-ChildItem -LiteralPath $dstRoot -Recurse -File -Force)) {
      $rel = Get-RelPath $dstRoot $rf.FullName
      if ($rel) { $dstRels[$rel] = $rf }
    }
    $madeDirs = @{}
    foreach ($rel in @($srcRels.Keys)) {
      $si = $srcRels[$rel]
      if (-not (Test-TreeFileChanged $si $dstRels[$rel])) { continue }
      $d = Join-Path $dstRoot $rel
      $dd = Split-Path -Parent $d
      if (-not $madeDirs.ContainsKey($dd)) {
        if (-not (Test-Path -LiteralPath $dd)) { New-Item -ItemType Directory -Path $dd -Force | Out-Null }
        $madeDirs[$dd] = $true
      }
      Copy-Item -LiteralPath $si.FullName -Destination $d -Force
      $changed.Add(('workspace/{0}/{1}' -f $e.Slot, $rel.Replace($BS,'/'))) | Out-Null
      $nAdd++
      $dstRels[$rel] = [IO.FileInfo]::new($d)
    }
    if (-not $NoMirrorWorkspace -and $srcFiles.Count -gt 0) {
      foreach ($rel in @($dstRels.Keys)) {
        if (-not $srcRels.ContainsKey($rel)) {
          Remove-Item -LiteralPath $dstRels[$rel].FullName -Force
          $changed.Add(('workspace/{0}/{1}（删除）' -f $e.Slot, $rel.Replace($BS,'/'))) | Out-Null
          $nDel++
        }
      }
    }
  }
  # 镜像删除：仓库里本机已不存在的工作区槽（整目录）；空枚举时保护，避免登记表临时读不到就清空
  if (-not $NoMirrorWorkspace -and $entries.Count -gt 0) {
    foreach ($dir in @(Get-ChildItem -LiteralPath $wsDir -Directory -Force)) {
      if (-not $slotSet.ContainsKey($dir.Name)) {
        Remove-Item -LiteralPath $dir.FullName -Recurse -Force
        $changed.Add(('workspace/{0}（删除整个工作区）' -f $dir.Name)) | Out-Null
        Warn ('仓库中移除本机已不存在的工作区：{0}' -f $dir.Name)
        $nDel++
      }
    }
  }
  Ok ('工作区全量同步：{0} 个工作区，入库/更新 {1} 个文件、删除 {2} 个（字节保真，路径结构不变）' -f $entries.Count, $nAdd, $nDel)
  Say ('  ' + (Get-TreeCmpSummary))
}

# ---------- 对话/会话数据同步：常量与函数 ----------
# 会话日志是 zstd 压缩流、附件是内容寻址 blob、projcache/策略是 JSON，一律字节保真，
# 绝不做文本替换（zstd 流无法替换；projcache 按 sessionId 索引，cwd 只是历史记录，B 机可读）。
# sessions\ 一级目录名 = Get-SessionDirName(工作区绝对路径)；该编码不可逆，所以 capture 用
# 「已知工作区路径 → 编码 → 匹配目录名」建 dir ↔ workspaceId 映射，apply 再按本机路径重编码目录名。
function Get-SessionDirName([string]$path) {
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('--')
  foreach ($ch in $path.ToCharArray()) {
    $c = [int][char]$ch
    if ($c -eq 58) { continue }                                        # ':' 丢弃
    if ($c -eq 92 -or $c -eq 47) { [void]$sb.Append('-'); continue }     # \ / → -
    if ($c -lt 128) { [void]$sb.Append($ch) }
    else { [void]$sb.Append(('~{0:X4}' -f $c)) }                        # 非 ASCII → ~XXXX（连续 CJK 共享 ~ 串联）
  }
  [void]$sb.Append('--')
  return $sb.ToString()
}

<#
  仓库里会话目录用**稳定名**，不用本机路径编码。
  起因：目录名 = 工作区绝对路径编码（--D-DeepSeekHarness-SquadLink--），两台机器各自按自己的路径编码，
  交替 push 时云端目录名来回改名（实测一次 push 11 个 rename），git diff 全变成路径噪音。
  现在：已登记工作区 → --ws-<工作区ID>--（ID 跨机不变），im → --im--，对不上工作区的仍按原名。
  旧仓库里的路径式目录名会被镜像删除自动淘汰（它不是本机现有文件）。
#>
function Get-RepoSessionDirName([string]$kind, [string]$id, [string]$localDir) {
  if ($kind -eq 'ws' -and $id) {
    $safe = ($id -replace '[^A-Za-z0-9_.-]', '_')
    if ($safe) { return ('--ws-{0}--' -f $safe) }
  }
  if ($kind -eq 'im') { return '--im--' }
  return $localDir
}

function Sync-ConversationCapture {
  $convDir = Join-Path $RepoRoot 'conversations'
  if (-not (Test-Path -LiteralPath $convDir)) { New-Item -ItemType Directory -Path $convDir -Force | Out-Null }

  # 1) 建 sessions 一级目录名 → workspaceId / im / passthrough 映射
  $wsEncToId = @{}
  $wsPathById = @{}
  $regSrc = Join-Path $DshHome 'storages/workspace.json'
  if (Test-Path -LiteralPath $regSrc) {
    $reg = Get-Content -LiteralPath $regSrc -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($reg.tables.workspaces) {
      foreach ($prop in $reg.tables.workspaces.PSObject.Properties) {
        $wsEncToId[(Get-SessionDirName ([string]$prop.Value.path))] = $prop.Name
        $wsPathById[[string]$prop.Name] = [string]$prop.Value.path
      }
    }
  }
  $imEnc = Get-SessionDirName (Join-Path $DshHome 'im')
  $sessSrc = Join-Path $DshHome 'sessions'
  # im 目录名 = <home>\im 的编码。短路径（ADMINI~1）时和 DSH 自己写的长名对不上，
  # 所以先精确命中，否则在所有「以 -im-- 收尾」的目录里挑文件最多的那个（当次机器一定在用）。
  $imDirName = ''
  if (Test-Path -LiteralPath $sessSrc) {
    $cands = @(Get-ChildItem -LiteralPath $sessSrc -Directory -Force | Where-Object { $_.Name -eq $imEnc -or $_.Name -like '*-im--' })
    if ($imEnc -and ($cands | Where-Object { $_.Name -eq $imEnc })) { $imDirName = $imEnc }
    elseif ($cands.Count -gt 0) {
      $imDirName = ($cands | Sort-Object { @(Get-ChildItem -LiteralPath $_.FullName -Recurse -File -Force -ErrorAction SilentlyContinue).Count } -Descending | Select-Object -First 1).Name
    }
  }
  $idxEntries = @()
  $dirRemap = @{}      # 本机编码目录名 → 仓库稳定目录名
  $cwdToken = @{}      # 仓库稳定目录名 → 归一后的 cwd 占位符（让仓库内容与机器无关）
  $skipSessDirs = @{}  # 被“同步内容”取消勾选的工作区目录名（其会话不抓、也不入库）
  $skipSessionIds = @{}
  $keepSessionIds = @{}
  if (Test-Path -LiteralPath $sessSrc) {
    foreach ($d in @(Get-ChildItem -LiteralPath $sessSrc -Directory -Force | Sort-Object Name)) {
      if (Test-DefaultWorkspaceDir $d.Name) {
        # 默认工作区不同步（见 dsh-sync-common.ps1 的说明）：不记映射，也不入仓库。
        Ok ('默认工作区不参与同步，跳过：{0}' -f $d.Name)
        continue
      }
      if ($wsEncToId.ContainsKey($d.Name) -and -not (Test-SyncItemEnabled $Scope 'conversations' ([string]$wsEncToId[$d.Name]))) {
        $skipSessDirs[$d.Name] = $true
        foreach ($sd in @(Get-ChildItem -LiteralPath $d.FullName -Directory -Force -ErrorAction SilentlyContinue)) {
          $skipSessionIds[$sd.Name] = $true
        }
        Warn ('跳过（未勾选同步）该工作区的会话：{0}' -f $d.Name)
        if (Test-SyncDeleteCloud $Scope) {
          $repoDir = Get-RepoSessionDirName 'ws' $wsEncToId[$d.Name] $d.Name
          Add-SyncDeleteCloudPrefix ('conversations/sessions/' + $repoDir)
          $t = Join-Path $convDir ('sessions' + [string][char]92 + $repoDir)
          if (Test-Path -LiteralPath $t) {
            Remove-Item -LiteralPath $t -Recurse -Force
            $changed.Add('conversations/sessions/' + $repoDir + '（不同步，已删除云端副本）') | Out-Null
          }
        }
        continue
      }
      foreach ($sd in @(Get-ChildItem -LiteralPath $d.FullName -Directory -Force -ErrorAction SilentlyContinue)) {
        $keepSessionIds[$sd.Name] = $true
      }
      if ($wsEncToId.ContainsKey($d.Name)) {
        $repoDir = Get-RepoSessionDirName 'ws' $wsEncToId[$d.Name] $d.Name
        $dirRemap[$d.Name] = $repoDir
        $idxEntries += [ordered]@{ dir = $repoDir; workspaceId = $wsEncToId[$d.Name] }
      } elseif ($d.Name -eq $imDirName -and $imDirName) {
        $repoDir = Get-RepoSessionDirName 'im' '' $d.Name
        $dirRemap[$d.Name] = $repoDir
        $idxEntries += [ordered]@{ dir = $repoDir; special = 'im' }
      } else {
        $idxEntries += [ordered]@{ dir = $d.Name; passthrough = $true }
        Warn ('会话目录无法对应到已登记工作区，按原名保留（B 机不重编码）：{0}' -f $d.Name)
      }
    }
  }
  # 明确取消勾选的工作区：仓库里用稳定目录名，删除时要同时认本机编码名和映射后的名字。
  $excludedRepoDirs = @{}
  foreach ($k in @($skipSessDirs.Keys)) {
    $excludedRepoDirs[[string]$k] = $true
    if ($dirRemap.ContainsKey($k)) { $excludedRepoDirs[[string]$dirRemap[$k]] = $true }
    elseif ($wsEncToId.ContainsKey($k)) { $excludedRepoDirs[(Get-RepoSessionDirName 'ws' ([string]$wsEncToId[$k]) $k)] = $true }
  }
  # 已登记工作区的 cwd 归一：本机绝对路径 → {{APP_ROOT}}/xxx 这类占位符，apply 时再展开成本机路径。
  # 不归一的话，仓库里这条 cwd 永远是「最后推上来的那台机器」的路径，两台机器互推时每次都改这批文件。
  $imRepoDirName = Get-RepoSessionDirName 'im' '' ''
  $cwdToken[$imRepoDirName] = ($DshHomeToken + '/im')
  foreach ($e in @($idxEntries)) {
    if (-not $e.workspaceId) { continue }
    $localCwd = $null
    foreach ($k in @($wsEncToId.Keys)) { if ($wsEncToId[$k] -eq $e.workspaceId) { $localCwd = $k; break } }
    if (-not $localCwd) { continue }
    $localPath = $null
    if ($wsPathById.ContainsKey([string]$e.workspaceId)) { $localPath = $wsPathById[[string]$e.workspaceId] }
    if ($localPath) { $cwdToken[[string]$e.dir] = (ConvertTo-WorkspaceToken $localPath) }
  }
  $index = [ordered]@{}
  $index['unit'] = [ordered]@{ name = 'dsh-session-sync'; version = 1 }
  $index['entries'] = @($idxEntries)
  $indexText = (($index | ConvertTo-Json -Depth 8) -replace "`r`n", "`n") + "`n"
  $indexPath = Join-Path $convDir 'session-index.json'
  $old = $null
  if (Test-Path -LiteralPath $indexPath) { $old = [IO.File]::ReadAllText($indexPath) -replace "`r`n", "`n" }
  if ($old -cne $indexText) {
    [IO.File]::WriteAllText($indexPath, $indexText, (New-Object Text.UTF8Encoding($false, $false)))
    $changed.Add('conversations/session-index.json') | Out-Null
  }

  foreach ($kid in @($keepSessionIds.Keys)) { if ($skipSessionIds.ContainsKey($kid)) { $skipSessionIds.Remove($kid) } }
  # 2) 四块数据镜像，全部字节保真（SHA256 判差异，Copy-Item 原样拷）
  #    sessions 块的相对路径第一段是本机编码目录名，写进仓库前换成稳定名（见 Get-RepoSessionDirName）
  $blocks = @(
    @{ Src = (Join-Path $DshHome 'sessions');                                         Dst = 'sessions';                                         Remap = $true  },
    @{ Src = (Join-Path $DshHome 'attachments');                                      Dst = 'attachments';                                      Remap = $false },
    @{ Src = (Join-Path $DshHome 'storages\session_projcache\sessions');             Dst = 'session_projcache';                                Remap = $false },
    @{ Src = (Join-Path $DshHome 'storages\vision_router_session_policy\policies');  Dst = 'vision_router_session_policy';                     Remap = $false }
  )
  $nAdd = 0; $nDel = 0
  # 本次真正写入过的会话 id（用来只导出这些会话的 billion-context 压缩状态）
  $touchedSids = [System.Collections.Generic.List[string]]::new()
  foreach ($b in $blocks) {
    $dstRoot = Join-Path $convDir $b.Dst
    if (-not (Test-Path -LiteralPath $b.Src)) { Warn ('本机没有会话数据块，跳过：{0}' -f $b.Src); continue }
    if (-not (Test-Path -LiteralPath $dstRoot)) { New-Item -ItemType Directory -Path $dstRoot -Force | Out-Null }
    $srcRels = @{}
    foreach ($f in @(Get-ChildItem -LiteralPath $b.Src -Recurse -File -Force)) {
      $rel = Get-RelPath $b.Src $f.FullName
      if (-not $rel) { continue }
      $parts = @($rel -split '\\')
      # 默认工作区的文件不入库（第一段就是那个 -default-workspace-- 目录名）。
      if (Test-DefaultWorkspaceDir $parts[0]) { continue }
      # 该工作区的会话被取消勾选：整块不抓（目录名保持本机编码，绝不能原样入库）
      if ($b.Remap -and $skipSessDirs.ContainsKey($parts[0])) { continue }
      if (-not $b.Remap -and ($b.Dst -eq 'session_projcache' -or $b.Dst -eq 'vision_router_session_policy')) {
        $sidPart = [IO.Path]::GetFileNameWithoutExtension($parts[0])
        if ($skipSessionIds.ContainsKey($sidPart)) { continue }
      }
      # 附件块里的 .db 可能是用户真实附件；会话/缓存/策略块里的 SQLite 是运行态，跨机必跳过。
      if ($b.Dst -ne 'attachments' -and (Test-SessionDatabaseFile ($parts -join '/'))) { continue }
      if ($b.Remap -and $dirRemap.ContainsKey($parts[0])) { $parts[0] = $dirRemap[$parts[0]] }
      $rel = ($parts -join '\')
      $srcRels[$rel] = $f
    }
    $dstRels = @{}
    foreach ($rf in @(Get-ChildItem -LiteralPath $dstRoot -Recurse -File -Force)) {
      $rel = Get-RelPath $dstRoot $rf.FullName
      if ($rel) { $dstRels[$rel] = $rf }
    }
    $madeDirs = @{}
    # 会话日志不能整文件覆盖：两台机器可能各自 append 出不同 lineage，直接覆盖会让一方的事件
    # 整段消失，DSH 启动时报 "seq gap"。这里先攒成批量任务，交给 seq 护栏对账后再写。
    $guardJobs = [System.Collections.Generic.List[object]]::new()
    foreach ($rel in @($srcRels.Keys)) {
      $si = $srcRels[$rel]
      if (-not (Test-TreeFileChanged $si $dstRels[$rel])) { continue }
      $d = Join-Path $dstRoot $rel
      $dd = Split-Path -Parent $d
      if (-not $madeDirs.ContainsKey($dd)) {
        if (-not (Test-Path -LiteralPath $dd)) { New-Item -ItemType Directory -Path $dd -Force | Out-Null }
        $madeDirs[$dd] = $true
      }
      if ($b.Dst -eq 'sessions') {
        $rp = @($rel -split '\\')
        if ($rp.Count -ge 2) {
          $sid = [string]$rp[1]
          if ($sid -and -not $touchedSids.Contains($sid)) { $touchedSids.Add($sid) | Out-Null }
        }
      }
      if (Test-SessionLogFile $rel) {
        $guardJobs.Add([ordered]@{ Src = $si.FullName; Dst = $d; WriteTo = $d }) | Out-Null
        $dstRels[$rel] = [IO.FileInfo]::new($d)
        continue
      }
      Copy-Item -LiteralPath $si.FullName -Destination $d -Force
      $changed.Add(('conversations/{0}/{1}' -f $b.Dst, $rel.Replace($BS,'/'))) | Out-Null
      $nAdd++
      $dstRels[$rel] = [IO.FileInfo]::new($d)
    }
    if ($guardJobs.Count -gt 0) {
      # 备份只落本机 DSH_HOME，绝不写进仓库（否则会被下一次 push 传上云端）。
      $guardBackup = Join-Path $DshHome 'backups\session-sync-capture\session-log-guard'
      $g = Invoke-SessionLogGuard -Jobs $guardJobs.ToArray() -AppRoot $AppRoot -ScriptRoot $PSScriptRoot -RepoRoot $RepoRoot -BackupDir $guardBackup
      Write-SessionLogGuardReport $g $DshHome '抓取'
      if ($g.Skipped) {
        # 护栏用不了（没 Node/脚本缺失）：会话日志保持仓库现状，绝不整文件覆盖。
        Warn ('会话日志本次未抓取：{0}' -f $g.Reason)
        Add-SyncNotice -Kind 'failed' -Path 'sessions' -Reason ('会话日志护栏不可用，本次未抓取：' + [string]$g.Reason)
      } else {
        foreach ($r in @($g.Results)) {
          if ($r -and $r.wrote) {
            $rr = Get-RelPath $dstRoot ([string]$r.wrote)
            if ($rr) { $changed.Add(('conversations/{0}/{1}' -f $b.Dst, $rr.Replace($BS,'/'))) | Out-Null }
            $nAdd++
          }
        }
      }
    }
    # 镜像删除：本机已删的会话文件，仓库里也删
    foreach ($rel in @($dstRels.Keys)) {
      if (-not $srcRels.ContainsKey($rel)) {
        # 会话日志不做镜像删除：另一台机器的日志本来就可能不在本机，
        # 只有用户明确取消勾选的工作区才允许从仓库移除。
        if (Test-SessionLogFile $rel) {
          $rp = @($rel -split '\\')
          if ($rp.Count -lt 2 -or -not $excludedRepoDirs.ContainsKey($rp[0])) { continue }
        }
        Remove-Item -LiteralPath $dstRels[$rel].FullName -Force
        $changed.Add(('conversations/{0}/{1}（删除）' -f $b.Dst, $rel.Replace($BS,'/'))) | Out-Null
        $nDel++
      }
    }
  }
  # 4) billion-context 压缩状态：DSH 原生 compaction 被 bili 接管后，真正的压缩记录在 bili 自己的
  #    SQLite 里（不在 .dsh 下）。只带会话日志、不带这份状态，另一台机器会把未压缩的全量 surface
  #    发给 provider 并报 CONTEXT_WINDOW_EXCEEDED。这里按会话导出 blocks/refs/summary。
  if ($touchedSids.Count -gt 0) {
    $biliRepo = Join-Path $convDir 'billion_context'
    $bs = Invoke-BiliStateSync -Mode 'export' -RepoDir $biliRepo -Sessions $touchedSids.ToArray() -AppRoot $AppRoot -ScriptRoot $PSScriptRoot -RepoRoot $RepoRoot
    Write-BiliStateSyncReport $bs $DshHome
  } else {
    Say '  本次没有会话变动，跳过 billion-context 压缩状态导出'
  }
  Ok ('会话数据全量同步：{0} 个目录映射，入库/更新 {1} 个文件、删除 {2} 个（四块数据全部字节保真）' -f $idxEntries.Count, $nAdd, $nDel)
  Say ('  ' + (Get-TreeCmpSummary))

  # 3) 仓库副本的会话头 cwd 归一成占位符（只改首帧、幂等），让两台机器推上来的内容完全一致。
  #    对不上工作区的 passthrough 目录不动（那种目录在 B 机本来也认不出）。
  if ($cwdToken.Count -gt 0) {
    $spec = [ordered]@{ home = $convDir; dirs = $cwdToken } | ConvertTo-Json -Depth 4 -Compress
    # 文件名必须唯一：面板手动推送与退出后自动推送可能同时跑，固定名会互相覆盖 spec，
    # 且 554 行的清理会把对方正要用的文件删掉（会话头就漏归一了）。
    $specPath = Join-Path ([IO.Path]::GetTempPath()) ('dsh-repo-cwd-{0}-{1}.json' -f (Get-Date -Format 'yyyyMMddHHmmssfff'), $PID)
    [IO.File]::WriteAllText($specPath, $spec, (New-Object Text.UTF8Encoding($false)))
    # 辅助脚本优先用「脚本自己旁边」的那份（仓库可能是个刚 clone 下来、还没铺 tools 的副本）
    $helper = Join-Path $PSScriptRoot 'tools\fix-session-cwd.mjs'
    if (-not (Test-Path -LiteralPath $helper)) { $helper = Join-Path $RepoRoot 'tools\fix-session-cwd.mjs' }
    if (Test-Path -LiteralPath $helper) {
      $nodeExe = Join-Path $AppRoot 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
      if (-not (Test-Path -LiteralPath $nodeExe)) { $nodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source }
      if (-not $nodeExe) {
        # & $null 会抛「管道元素中的 & 后面的表达式生成无效的对象」并终止抓取（PS 5.1 实测）。
        Warn ('找不到 node.exe，跳过仓库会话头归一（仓库里会存本机路径）：' + $helper)
      } else {
        # native 命令往 stderr 写东西时，$ErrorActionPreference='Stop' 会把它包成终止错误（PS 5.1 实测：
        # helper 里的 console.error 只要响一次，整次抓取就断在这里）。临时降级，finally 恢复。
        $eapCwd = $ErrorActionPreference
        $cwdCode = -1
        try {
          $ErrorActionPreference = 'Continue'
          & $nodeExe $helper $specPath *>&1 | ForEach-Object { if ($_ -and ([string]$_).Trim()) { Say ('  ' + ([string]$_).Trim()) } }
          $cwdCode = $LASTEXITCODE
        } catch {
          Say ('  会话头归一调用异常：' + $_.Exception.Message)
        } finally {
          $ErrorActionPreference = $eapCwd
        }
        if ($cwdCode -ne 0) { Warn '仓库会话头 cwd 归一时有文件失败（上面有原因），那几个会话可能带着本机路径入库' }
      }
    } else {
      Warn ('找不到 {0}，跳过仓库会话头归一（仓库里会继续存本机路径）' -f $helper)
    }
    Remove-Item -LiteralPath $specPath -Force -ErrorAction SilentlyContinue
    # 归一改过文件，需要重新统计进 changed 列表，交给调用方统一 git add -A 兜住
  }
}

# ---------- 客户端安装目录的路径归一化 ----------
# 捕获时把「客户端安装目录」的绝对路径一律写成 {{APP_ROOT}}/ 前缀，apply 时再展开成本机路径。
# 这是跨机器同步的关键：否则仓库里会同时存在 A 机的 D:\ 和 B 机的 G:\，lockfile 与 package.json 永远对不上。
#
# 关键修复（2026-11-10）：旧版正则把目录名写死成 DeepSeekHarness，客户端装在 D:\DSH 时归一化整体失效，
# 本机绝对路径会被原样写进仓库 → 另一台 apply 后 lock 与 package.json 错位 → 安装半装 → 启动崩。
# 现在先按本机 -AppRoot 的实际路径做字面替换（任意目录名、任意盘符），再用「末级目录名」正则兜底。
$AppRootPattern = Get-AppRootPattern $AppRoot

function Set-AppRootToken([string]$text) {
  return (Convert-AppRootText $text $AppRoot $AppRootToken)
}

Say "== DSH 配置同步 / capture =="

# 同步内容勾选（面板「同步内容」卡写在本机 ~\.dsh\config-sync-scope.json）
$Scope = Get-SyncScope $DshHome

$ProfileDir = Join-Path $DshHome ("profiles\" + $ProfileName)
if (-not $WorkspaceOnly -and -not (Test-Path -LiteralPath $ProfileDir)) { Die "找不到 profile：$ProfileDir" }
foreach ($d in @('profile', 'prompt', 'skills', 'presets', 'local-plugins', 'storages-record', 'settings', 'mnemon', 'plugin-data', 'extra', 'workspace', 'conversations')) {
  $p = Join-Path $RepoRoot $d
  if (-not (Test-Path -LiteralPath $p)) { New-Item -ItemType Directory -Path $p -Force | Out-Null }
}

# 清掉仓库里历史遗留的浏览器剖面 / 凭据库文件。
# 旧版本把 <DshHome>\plugin-data\browser-profiles 整棵抓进过仓库（本机 3,696 个文件 / 297MB，
# 含 Login Data 与 Cookies）。现在抓取规则已经不收，但**仓库里那份还在** —— 下一次
# git add -A 或 WebDAV 上传就会把它送出去。所以每次 capture 顺手清一遍，并如实报条数。
function Remove-BlockedRepoFiles([string]$root) {
  if (-not (Test-Path -LiteralPath $root)) { return 0 }
  $removed = 0
  # 只回收「因为删文件才变空」的目录，且**绝不动**仓库顶层的骨架目录（profile/prompt/skills…）
  # —— 早期版本在这里踩过：把所有空目录都删掉，紧接着写 profile\package.json 就报
  # DirectoryNotFoundException，整次抓取中断。
  $touched = New-Object System.Collections.Generic.HashSet[string]
  $all = @(Get-ChildItem -LiteralPath $root -Recurse -File -Force -ErrorAction SilentlyContinue)
  foreach ($f in $all) {
    $rel = Get-RelPath $root $f.FullName
    if (Test-BlockedProfilePath $rel) {
      $parent = $f.DirectoryName
      try { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction Stop; $removed++; if ($parent) { [void]$touched.Add($parent) } } catch { }
    }
  }
  foreach ($d in @($touched | Sort-Object { $_.Length } -Descending)) {
    $cur = $d
    while ($cur -and $cur.Length -gt $root.Length) {
      if (-not (Test-Path -LiteralPath $cur)) { $cur = [IO.Path]::GetDirectoryName($cur); continue }
      if ([IO.Path]::GetDirectoryName($cur).TrimEnd('\', '/') -eq $root.TrimEnd('\', '/')) { break }
      if (@(Get-ChildItem -LiteralPath $cur -Force -ErrorAction SilentlyContinue).Count -gt 0) { break }
      try { Remove-Item -LiteralPath $cur -Force -ErrorAction Stop } catch { break }
      $cur = [IO.Path]::GetDirectoryName($cur)
    }
  }
  if ($removed -gt 0) {
    Warn ("仓库里有 $removed 个浏览器剖面/凭据库文件（旧版本抓的），已删除；它们不该离开本机。")
  }
  return $removed
}

$changed = New-Object System.Collections.Generic.List[string]
# 抓取前先清理（在 profile/prompt 组之前做，免得刚写进去又被删）
[void](Remove-BlockedRepoFiles $RepoRoot)

# -WorkspaceOnly：只抓工作区 + 会话（B 机没装 DSH 也能先还原资料），抓完直接给提交指引并结束
if ($WorkspaceOnly) {
  if ($SkipWorkspace) { Die "-WorkspaceOnly 与 -SkipWorkspace 不能同时使用" }
  if (Test-SyncGroupEnabled $Scope 'workspace') { Sync-WorkspaceCapture } else { Skip-SyncGroup $Scope $RepoRoot 'workspace' }
  if (Test-SyncGroupEnabled $Scope 'conversations') { Sync-ConversationCapture } else { Skip-SyncGroup $Scope $RepoRoot 'conversations' }
  Say ""
  if ($changed.Count -eq 0) {
    Ok "工作区 / 会话与仓库一致，无需提交"
  } else {
    Say "本次有 $($changed.Count) 处变更："
    $changed | ForEach-Object { Say "  - $_" }
    Say ""
    Say "接着执行："
    Say "  cd `"$RepoRoot`""
    Say "  git add -A ; git commit -m `"workspace + sessions sync`" ; git push"
    Say "另一台机器：git pull ; powershell -ExecutionPolicy Bypass -File .\apply.ps1 -WorkspaceOnly"
  }
  return
}
function CopyNormalized($src, $dst) {
  # 二进制原样拷贝；文本统一写成 LF（与 .gitattributes 的 eol=lf 对齐），并保留原文件的 UTF-8 BOM
  $ext = [IO.Path]::GetExtension($src).ToLower()
  if ($ext -in @('.tgz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.exe', '.dll', '.wasm')) {
    Copy-Item -LiteralPath $src -Destination $dst -Force
    return
  }
  $bytes = [IO.File]::ReadAllBytes($src)
  $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
  $text = [Text.Encoding]::UTF8.GetString($bytes)
  if ($hasBom -and $text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  $text = $text -replace "`r`n", "`n"
  $enc = New-Object Text.UTF8Encoding($hasBom, $false)
  [IO.File]::WriteAllText($dst, $text, $enc)
}
function Get-RepoText([string]$path) {
  # 仓库里文件的现有文本：只去 BOM、统一 LF，不做占位符替换（用来判断是否真的需要重写）
  $bytes = [IO.File]::ReadAllBytes($path)
  $text = [Text.Encoding]::UTF8.GetString($bytes)
  if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  return ($text -replace "`r`n", "`n")
}
function Get-TrackedText([string]$path) {
  # 取「用于写进仓库的规范文本」：去掉 BOM、CRLF→LF、客户端安装目录→{{APP_ROOT}}
  $bytes = [IO.File]::ReadAllBytes($path)
  $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
  $text = [Text.Encoding]::UTF8.GetString($bytes)
  if ($hasBom -and $text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  $text = $text -replace "`r`n", "`n"
  return @{ Text = (Set-AppRootToken $text); Bom = $hasBom }
}
function NormalizeTree($dir) {
  # 目录镜像后调用：把文本文件统一成 LF，并把客户端安装目录换成占位符，避免 git 因换行/盘符判成"有改动"
  if (-not (Test-Path -LiteralPath $dir)) { return }
  Get-ChildItem -LiteralPath $dir -Recurse -File -Force | ForEach-Object {
    $ext = $_.Extension.ToLower()
    if ($ext -in @('.tgz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.exe', '.dll', '.wasm')) { return }
    $rawBytes = Read-SyncFileBytesOrNull $_.FullName
    if ($null -eq $rawBytes) { return }
    $norm = Get-TrackedText $_.FullName
    $raw = [Text.Encoding]::UTF8.GetString($rawBytes)
    if ($raw -ceq $norm.Text) { return }
    [IO.File]::WriteAllText($_.FullName, $norm.Text, (New-Object Text.UTF8Encoding($norm.Bom, $false)))
  }
}
function CopyTracked($src, $dst, $label) {
  # 与 CopyTrackedTokens 同一道兜底：读不出就跳过这一个文件，别中断整次抓取
  if ($null -eq (Read-SyncFileBytesOrNull $src)) {
    $why = '文件被别的进程占用或无读取权限，本次跳过（其余文件照常同步）'
    Warn ($label + '：' + $why)
    Add-SyncNotice -Kind 'unreadable' -Path $label -Reason $why
    return
  }
  $ext = [IO.Path]::GetExtension($src).ToLower()
  if ($ext -in @('.tgz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.exe', '.dll', '.wasm')) {
    $isNew = -not (Test-Path -LiteralPath $dst)
    if (-not $isNew -and (Get-NormalizedHash $src) -eq (Get-NormalizedHash $dst)) {
      Say ("  =  " + $label + "（无变化）")
      return
    }
    CopyNormalized $src $dst
    $changed.Add($label) | Out-Null
    Ok ("更新 " + $label)
    return
  }
  # 文本：和仓库里「原样文本」比较（不能把仓库文本也先做占位符替换，否则盘符残留会被判成"无变化"）
  $mine = Get-TrackedText $src
  if (Test-Path -LiteralPath $dst) {
    if ((Get-RepoText $dst) -ceq $mine.Text) {
      Say ("  =  " + $label + "（无变化）")
      return
    }
  }
  [IO.File]::WriteAllText($dst, $mine.Text, (New-Object Text.UTF8Encoding($mine.Bom, $false)))
  $changed.Add($label) | Out-Null
  Ok ("更新 " + $label)
}

# 文本文件的「令牌化」复制：把本机根路径换成 {{APP_ROOT}} / {{DSH_HOME}} / {{WORKSPACE_HOME}} / {{ROOT:x}} 再入库。
# 为什么单独一个函数：CopyTracked 是原样复制（profile 里的 link 路径另有 Convert-AppRootText 处理），
# 而 prompt/AGENTS.md 里写的往往是「工作区在 D:\...」这类绝对路径 —— 原样入库后，另一台机器拉下来
# 看到的是上一台机器的路径。JS 引擎（macOS/Linux）一直是令牌化的，这里补齐，两边口径一致。
function CopyTrackedTokenized($src, $dst, $label, $roots) {
  $mine = Get-TrackedText $src
  $tokenText = ConvertTo-TokenText $mine.Text $roots
  if (Test-Path -LiteralPath $dst) {
    if ((Get-RepoText $dst) -ceq $tokenText) {
      Say ("  =  " + $label + "（无变化）")
      return
    }
  }
  [IO.File]::WriteAllText($dst, $tokenText, (New-Object Text.UTF8Encoding($mine.Bom, $false)))
  $changed.Add($label) | Out-Null
  Ok ("更新 " + $label)
}

if (Test-SyncGroupEnabled $Scope 'profile') {
# 1) profile 配置
# package.json 里的 link: 指向的是「本机客户端的绝对路径」，入库存成 {{APP_ROOT}}/ 前缀。
# 这样 A 机 apply 后路径变成本机的、B 机再 capture 也不会把仓库改成自己的盘符，
# 更关键的是 pnpm-lock.yaml 与 package.json 的 specifier 始终一致，--frozen-lockfile 不会挂。
$pkgRaw = $null
$pkgSrc = Join-Path $ProfileDir 'package.json'
if (Test-Path -LiteralPath $pkgSrc) { $pkgRaw = Set-AppRootToken ([IO.File]::ReadAllText($pkgSrc)) }
foreach ($dirName in @('dsh-our-free-model-2.8.0', 'dsh-purge-1.1.92')) {
  $pattern = 'link:[^"]*' + [regex]::Escape($dirName)
  $pkgRaw = [regex]::Replace($pkgRaw, $pattern, ('link:' + $AppRootToken + '/' + $dirName), 'IgnoreCase')
}
if ($pkgRaw) {
  # link: 也可能指向 userHome 下的本地插件（实测：@local/dsh-personal → C:/Users/<user>/AppData/Local/dsh-personal）。
  # 只归一 appRoot 会让这条路径原样入库，另一台机器 pnpm install 直接失败。
  $pkgRoots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
  $pkgRaw = ConvertTo-TokenText $pkgRaw $pkgRoots
  $norm = $pkgRaw -replace "`r`n", "`n"
  $dst = Join-Path $RepoRoot 'profile\package.json'
  $existing = $null
  if (Test-Path -LiteralPath $dst) { $existing = [IO.File]::ReadAllText($dst) -replace "`r`n", "`n" }
  if ($null -ne $existing -and $existing -eq $norm) {
    Say "  =  profile\package.json（无变化）"
  } else {
    Write-FileAtomic $dst $norm (New-Object Text.UTF8Encoding($false, $false))
    $changed.Add('profile\package.json') | Out-Null
    Ok "更新 profile\package.json（link 路径已归一为 $AppRootToken）"
  }
}
# cordis.patch.yml 单独处理：模型段进共享区 profile\models.yml（跨机器覆盖），其余留根目录那份。
# Windows 是根分区（PS 不写平台子目录），Mac/Linux 写 profile/<平台>/。两边都读同一个共享区。
$patchSrc = Join-Path $ProfileDir 'cordis.patch.yml'
if (Test-Path -LiteralPath $patchSrc) {
  $patchMine = Get-TrackedText $patchSrc
  $patchRoots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
  $part = Get-PatchPartition $patchMine.Text
  $machineText = Join-PatchText $part.Preamble $part.Machine ''
  $sharedText = Get-SharedPatchText $part.Shared
  $writePart = {
    param($rel, $text, $bom)
    if (-not $text) { return }
    $dst = Join-Path $RepoRoot $rel
    $tokenText = ConvertTo-TokenText $text $patchRoots
    if (Test-Path -LiteralPath $dst) {
      if ((Get-RepoText $dst) -ceq $tokenText) { Say ("  =  " + $rel + "（无变化）"); return }
    }
    $dir = Split-Path -Parent $dst
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    [IO.File]::WriteAllText($dst, $tokenText, (New-Object Text.UTF8Encoding($bom, $false)))
    $changed.Add($rel) | Out-Null
    Ok ("更新 " + $rel)
  }
  & $writePart 'profile\cordis.patch.yml' $machineText $patchMine.Bom
  & $writePart 'profile\models.yml' $sharedText $patchMine.Bom
}
elseif (Test-Path -LiteralPath (Join-Path $RepoRoot 'profile\cordis.patch.yml')) {
  Warn "本机缺少 profile\cordis.patch.yml，仓库里保留的是上一次的副本（该机器 apply 时会把它铺过来）"
}
foreach ($f in @('pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.yml')) {
  $src = Join-Path $ProfileDir $f
  # 这 4 个文件里会有「本机绝对路径」（实测 cordis.patch.yml 里 path: C:\Users\<user>\bin\pwsh7.cmd）。
  # 原样拷会把那台机器的路径搬到另一台，那边没有这个文件 → 工具起不来。
  # 所以入库前把根路径换成占位符（{{APP_ROOT}} / {{DSH_HOME}} / {{WORKSPACE_HOME}} / {{ROOT:*}}），
  # restore / apply 写回本机时再展开。非路径内容逐字节不变。
  if (Test-Path -LiteralPath $src) {
    $rootSet = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
    CopyTrackedTokenized $src (Join-Path $RepoRoot "profile\$f") "profile\$f" $rootSet
  }
  elseif (Test-Path -LiteralPath (Join-Path $RepoRoot "profile\$f")) {
    Warn "本机缺少 profile\$f，仓库里保留的是上一次的副本（该机器 apply 时会把它铺过来）"
  }
}

# 先记录写入契约前的旧仓库契约平台：旧格式无分区标记的仓库提示按原产出系统归段，避免被刚写入的本机契约误导。
$PriorRepoContractOs = ''
$PriorRepoContractFamily = ''
$PriorContractFile = Join-Path $RepoRoot 'profile\host-contract.json'
if (Test-Path -LiteralPath $PriorContractFile) {
  try {
    $pc = Get-Content -LiteralPath $PriorContractFile -Raw -Encoding utf8 | ConvertFrom-Json
    $PriorRepoContractOs = [string]$pc.os
    $PriorRepoContractFamily = [string]$pc.platformFamily
  } catch { }
}

# 1.5) 宿主版本契约：记录「这次写进仓库的启动配置由哪个宿主版本产出」。
# 只写 appVersion + electronVersion，不写机器名/日期（那两样会让每次 capture 都产生假 diff）。
# 必须原样写实际版本（包括降级/预发布）：如果沿用仓库里更高的版本，另一台机器会拿旧配置
# 误当成新版本产出，跨版本时反而不会保护它自己的启动配置。
$hostAppVersion = Get-HostAppVersion $AppRoot
$contractPath = Join-Path $RepoRoot 'profile\host-contract.json'
if (-not (Test-Path -LiteralPath (Join-Path $ProfileDir 'package.json'))) {
  Say "  -  本机没有 profile\package.json：不写 host-contract.json"
} elseif (-not $hostAppVersion) {
  Warn "读不到 app 版本（$AppRoot\resources\app\package.json），跳过 host-contract.json"
} else {
  $hostArch = switch ($env:PROCESSOR_ARCHITECTURE) { 'ARM64' { 'arm64' } 'AMD64' { 'x64' } 'x86' { 'ia32' } default { if ($env:PROCESSOR_ARCHITECTURE) { $env:PROCESSOR_ARCHITECTURE.ToLower() } else { 'unknown' } } }
  $contractText = @"
{
  "appVersion": "$hostAppVersion",
  "electronVersion": "$(Get-HostElectronVersion $AppRoot)",
  "platforms": ["win32"],
  "platformFamily": "windows",
  "os": "win32",
  "arch": "$hostArch"
}
"@
  $contractText = $contractText + "`n"
  $norm = $contractText -replace "`r`n", "`n"
  $now = if (Test-Path -LiteralPath $contractPath) { ([IO.File]::ReadAllText($contractPath) -replace "`r`n", "`n") } else { '' }
  if ($now -ceq $norm) {
    Say "  =  profile\host-contract.json（无变化）"
  } else {
    [IO.File]::WriteAllText($contractPath, $norm, (New-Object Text.UTF8Encoding($false, $false)))
    $changed.Add('profile\host-contract.json') | Out-Null
    Ok "写入 profile\host-contract.json（app = $hostAppVersion）"
  }
}

} else { Skip-SyncGroup $Scope $RepoRoot 'profile' }

# 2) 全局提示
if (Test-SyncGroupEnabled $Scope 'prompt') {
$promptCapRoots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
foreach ($f in @('AGENTS.md', 'prompt-inject.md')) {
  if (-not (Test-SyncItemEnabled $Scope 'prompt' $f)) { Skip-SyncItem $Scope $RepoRoot 'prompt' $f ("prompt\" + $f); continue }
  $src = Join-Path $DshHome $f
  $dstPromptRepo = Join-Path $RepoRoot "prompt\$f"
  # 提示文件里常写绝对路径（工作区在哪个盘）：入库前换成占位符，落地时按本机根展开
  if ($f -eq 'AGENTS.md' -and (Test-Path -LiteralPath $src)) {
    # 平台分区共存：只更新本机 win32 平台段（通用段在本机已结构化时同步），保留仓库里 macOS 等专属段不互相顶掉。
    $mineP = Get-TrackedText $src
    $localToken = ConvertTo-TokenText $mineP.Text $promptCapRoots
    $repoExisting = if (Test-Path -LiteralPath $dstPromptRepo) { Get-RepoText $dstPromptRepo } else { '' }
    $repoPlat = Get-PromptSourcePlatform $repoExisting $PriorRepoContractOs $PriorRepoContractFamily 'win32'
    $legacyPromptsCap = @{}
    foreach ($ln in @('darwin', 'win32', 'linux')) {
      $lnFile = Join-Path $RepoRoot ("prompt\" + $ln + "\AGENTS.md")
      if (Test-Path -LiteralPath $lnFile) {
        try { $lt = Get-RepoText $lnFile; if ($lt.Trim()) { $legacyPromptsCap[$ln] = $lt } } catch { }
      }
    }
    $mergedToken = Merge-PromptForCapture -repoText $repoExisting -localText $localToken -localPlatform 'win32' -repoPlatform $repoPlat -legacyPrompts $legacyPromptsCap
    if ((Test-Path -LiteralPath $dstPromptRepo) -and ((Get-RepoText $dstPromptRepo) -ceq $mergedToken)) {
      Say ("  =  prompt\" + $f + "（无变化）")
    } else {
      $dirP = Split-Path -Parent $dstPromptRepo
      if (-not (Test-Path -LiteralPath $dirP)) { New-Item -ItemType Directory -Path $dirP -Force | Out-Null }
      [IO.File]::WriteAllText($dstPromptRepo, $mergedToken, (New-Object Text.UTF8Encoding($false, $false)))
      $changed.Add("prompt\$f") | Out-Null
      Ok ("更新 prompt\" + $f + "（平台分区共存：已更新 Windows 专属段并保留其他平台段）")
    }
    # 共享根就绪后把本地镜像残留的各平台旧 prompt\<lane>\AGENTS.md 清掉并入云端删除队列，避免下次 WebDAV upload 又传回云端
    if (Test-Path -LiteralPath $dstPromptRepo) {
      foreach ($ln in @('darwin', 'win32', 'linux')) {
        $laneRepoPrompt = Join-Path $RepoRoot ("prompt\" + $ln + "\AGENTS.md")
        if (Test-Path -LiteralPath $laneRepoPrompt) {
          try {
            Remove-Item -LiteralPath $laneRepoPrompt -Force -ErrorAction Stop
            $laneRelPosix = ("prompt/" + $ln + "/" + $f); $sharedRelPosix = ("prompt/" + $f); Add-SyncMigrationCleanup $DshHome $laneRelPosix @($sharedRelPosix) @($laneRelPosix) 'prompt-lane' $ln
            $changed.Add("prompt\" + $ln + "\AGENTS.md（旧平台分区已并入共享根并移除）") | Out-Null
          } catch { }
        }
      }
    }
  }
  elseif (Test-Path -LiteralPath $src) { CopyTrackedTokenized $src $dstPromptRepo "prompt\$f" $promptCapRoots }
  elseif (Test-Path -LiteralPath $dstPromptRepo) {
    Warn "本机缺少 prompt\$f，仓库里保留的是上一次的副本"
  }
}

} else { Skip-SyncGroup $Scope $RepoRoot 'prompt' }

# 目录型内容（skills / presets）逐文件过凭据闸门。
# 旧写法是 Copy-Item -Recurse 整树直拷：`.env`、含 ghp_ 令牌的脚本会原样落进仓库工作区，
# 只剩提交前那道扫描兜底，而那道兜底本身有「>8MB / 含 NUL 直接放行」的旁路。
# 这里先挡一次，被挡下的写进日志让用户知道少了什么。
function Copy-SyncTreeFiltered([string]$SrcDir, [string]$DstDir, [string]$Label) {
  if (Test-Path -LiteralPath $DstDir) { Remove-Item -LiteralPath $DstDir -Recurse -Force }
  New-Item -ItemType Directory -Path $DstDir -Force | Out-Null
  Get-ChildItem -LiteralPath $SrcDir -Recurse -File -Force -ErrorAction SilentlyContinue | ForEach-Object {
    $rel = Get-RelPath $SrcDir $_.FullName
    if (-not $rel) { return }
    if (Test-SyncExtraSecret $_.FullName $DshHome) {
      Warn ($Label + ' 跳过含凭据/私密文件：' + $rel)
      return
    }
    $outFile = Join-Path $DstDir $rel
    $outParent = Split-Path -Parent $outFile
    if ($outParent -and -not (Test-Path -LiteralPath $outParent)) { New-Item -ItemType Directory -Path $outParent -Force | Out-Null }
    Copy-Item -LiteralPath $_.FullName -Destination $outFile -Force
  }
}

# 3) Skills（镜像）
if (Test-SyncGroupEnabled $Scope 'skills') {
$skillsSrc = Join-Path $DshHome 'skills'
$skillsDst = Join-Path $RepoRoot 'skills'
if (Test-Path -LiteralPath $skillsSrc) {
  Get-ChildItem -LiteralPath $skillsSrc -Directory -Force | ForEach-Object {
    if (-not (Test-SyncItemEnabled $Scope 'skills' $_.Name)) { Skip-SyncItem $Scope $RepoRoot 'skills' $_.Name ("skills\" + $_.Name); return }
    $dstDir = Join-Path $skillsDst $_.Name
    if (-not (Test-Path -LiteralPath $dstDir)) { $changed.Add("skills\$($_.Name)") | Out-Null }
    Copy-SyncTreeFiltered $_.FullName $dstDir ('skills\' + $_.Name)
    NormalizeTree $dstDir
  }
  $count = (Get-ChildItem -LiteralPath $skillsSrc -Directory -Force | Measure-Object).Count
  Ok "已抓取 $count 个 Skill"
  if (-not $NoMirrorSkills) {
    Get-ChildItem -LiteralPath $skillsDst -Directory -Force | Where-Object {
      -not (Test-Path -LiteralPath (Join-Path $skillsSrc $_.Name))
    } | ForEach-Object {
      Remove-Item -LiteralPath $_.FullName -Recurse -Force
      $changed.Add("skills\$($_.Name)（删除）") | Out-Null
      Warn "仓库中移除本机已不存在的 Skill：$($_.Name)"
    }
  }
}

} else { Skip-SyncGroup $Scope $RepoRoot 'skills' }

# 4) Agent 预设
if (Test-SyncGroupEnabled $Scope 'presets') {
$presetSrc = Join-Path $DshHome '.agent-presets'
$presetDst = Join-Path $RepoRoot 'presets'
if (Test-Path -LiteralPath $presetSrc) {
  Get-ChildItem -LiteralPath $presetSrc -Directory -Force | ForEach-Object {
    if (-not (Test-SyncItemEnabled $Scope 'presets' $_.Name)) { Skip-SyncItem $Scope $RepoRoot 'presets' $_.Name ("presets\" + $_.Name); return }
    $dstDir = Join-Path $presetDst $_.Name
    Copy-SyncTreeFiltered $_.FullName $dstDir ('presets\' + $_.Name)
    NormalizeTree $dstDir
  }
  Ok "已抓取 Agent 预设：$((Get-ChildItem -LiteralPath $presetSrc -Directory -Force | Select-Object -ExpandProperty Name) -join ', ')"
}

} else { Skip-SyncGroup $Scope $RepoRoot 'presets' }

# 5) 技能市场台账
if (Test-SyncGroupEnabled $Scope 'storages-record') {
$dataDir = Join-Path $DshHome 'storages\@montersy123\dsh-skill-market\data'
foreach ($pair in @(@('installed.json', 'skill-market-installed.json'), @('panel.json', 'skill-market-panel.json'))) {
  if (-not (Test-SyncItemEnabled $Scope 'storages-record' $pair[1])) {
    Skip-SyncItem $Scope $RepoRoot 'storages-record' $pair[1] ("storages-record\" + $pair[1])
    continue
  }
  $src = Join-Path $dataDir $pair[0]
  if (Test-Path -LiteralPath $src) { CopyTracked $src (Join-Path $RepoRoot ("storages-record\" + $pair[1])) ("storages-record\" + $pair[1]) }
}
} else { Skip-SyncGroup $Scope $RepoRoot 'storages-record' }

# 5.5) 插件设置与工作流（跨机需要一致的那些小配置）
# 0.3.30 起：① 覆盖到各插件自己的配置（以前只同步 4 个）；② 写进仓库前把本机根路径换成
# {{APP_ROOT}} / {{DSH_HOME}} / {{WORKSPACE_HOME}} / {{ROOT:<key>}} 占位符，
# 换机器落地时由 apply 展开成本机路径，不会把老机器的盘符带过去。
if (Test-SyncGroupEnabled $Scope 'settings') {
  # 路径根：第一次跑就落一份（供稳定不变），之后沿用用户确认过的值
  $roots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
  # 每次 capture 都把根写回一份：userHome 是自动探测的，写盘后面板才看得到、也才能被用户改掉
  Save-SyncRoots $DshHome $roots | Out-Null
  Ok ('路径根：appRoot=' + $roots.appRoot + '；dshHome=' + $roots.dshHome + '；workspaceHome=' + $roots.workspaceHome + '（已写入 config-sync-roots.json）')

  $settingsMap = Get-SyncSettingsMap $DshHome $ProfileName
  foreach ($m in $settingsMap) {
    if (-not (Test-SyncItemEnabled $Scope 'settings' ($m.Repo -replace '^settings\\', ''))) {
      Skip-SyncItem $Scope $RepoRoot 'settings' $m.Repo $m.Repo
      continue
    }
    if (-not (Test-Path -LiteralPath $m.Src)) {
      Warn ("本机没有 " + $m.Label + " 的源文件，跳过：" + $m.Src)
      continue
    }
    if (Test-SyncExtraSecret $m.Src $DshHome) {
      Warn ("设置文件含令牌或凭据，已跳过不进仓库：" + $m.Repo)
      continue
    }
    $txt = [IO.File]::ReadAllText($m.Src)
    if ($m.Repo -eq 'settings\our-free-model.json') {
      # 这个文件里有插件自己每秒/每轮刷新的运行时字段，原样入库会导致每次 capture 都"有改动"
      foreach ($k in @('catalogSyncedAt', 'reloadedAt', 'reloadCount')) {
        $txt = $txt -replace ('("' + $k + '"\s*:\s*)[0-9]+'), '${1}0'
      }
    }
    # 本机根路径 → 占位符（换机器后由 apply 展开）
    $txt = ConvertTo-TokenText $txt $roots
    $norm = $txt -replace "`r`n", "`n"
    $dstFile = Join-Path $RepoRoot $m.Repo
    $existing = $null
    if (Test-Path -LiteralPath $dstFile) { $existing = [IO.File]::ReadAllText($dstFile) -replace "`r`n", "`n" }
    if ($null -ne $existing -and $existing -eq $norm) {
      Say ("  =  " + $m.Repo + "（无变化）")
    } else {
      $dstDir = Split-Path -Parent $dstFile
      if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
      [IO.File]::WriteAllText($dstFile, $norm, (New-Object Text.UTF8Encoding($false, $false)))
      $changed.Add($m.Repo) | Out-Null
      Ok ("更新 " + $m.Repo)
    }
  }

} else { Skip-SyncGroup $Scope $RepoRoot 'settings' }

# 6) 记忆插件数据目录 mnemon（与记忆插件配套，需要跨机一致）
if (Test-SyncGroupEnabled $Scope 'mnemon') {
$mnemonSrc = Join-Path $AppRoot 'mnemon'
$mnemonDst = Join-Path $RepoRoot 'mnemon'
if (Test-Path -LiteralPath $mnemonSrc) {
  $mnFiles = Get-ChildItem -LiteralPath $mnemonSrc -Recurse -File -Force
  foreach ($f in $mnFiles) {
    $rel = Get-RelPath $mnemonSrc $f.FullName
    if (-not $rel) { Warn "跳过（无法求相对路径）：$($f.FullName)"; continue }
    $dstFile = Join-Path $mnemonDst $rel
    $dstDir = Split-Path -Parent $dstFile
    if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
    CopyTracked $f.FullName $dstFile ("mnemon\" + $rel)
  }
  # 镜像：仓库里本机已不存在的记忆文件要删掉，否则两台机器会对不上
  if (Test-Path -LiteralPath $mnemonDst) {
    Get-ChildItem -LiteralPath $mnemonDst -Recurse -File -Force | ForEach-Object {
      $rel = Get-RelPath $mnemonDst $_.FullName
      if ($rel -and -not (Test-Path -LiteralPath (Join-Path $mnemonSrc $rel))) {
        Remove-Item -LiteralPath $_.FullName -Force
        $changed.Add("mnemon\$rel（删除）") | Out-Null
        Warn "仓库中移除本机已不存在的记忆文件：$rel"
      }
    }
  }
  Ok "已抓取记忆数据（mnemon）：$($mnFiles.Count) 个文件"
} else {
  Warn "本机没有 $mnemonSrc（记忆插件的 -AppRoot 可能不同），跳过记忆数据"
}
} else { Skip-SyncGroup $Scope $RepoRoot 'mnemon' }

# 6) 本地源码插件打包
if (Test-SyncGroupEnabled $Scope 'local-plugins') {
if ($PackLocalPlugins) {
  $pkg = Get-Content -LiteralPath (Join-Path $ProfileDir 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json
  foreach ($prop in $pkg.dependencies.PSObject.Properties) {
    if ($prop.Value -notmatch '^link:') { continue }
    $linkPath = $prop.Value.Substring(5) -replace '/', '\'
    if (-not (Test-Path -LiteralPath $linkPath)) { Warn "link 目标不存在，跳过：$linkPath"; continue }
    $dirName = Split-Path -Leaf $linkPath
    if (-not (Test-SyncItemEnabled $Scope 'local-plugins' $dirName)) {
      Skip-SyncItem $Scope $RepoRoot 'local-plugins' $dirName ("local-plugins\" + $dirName + ".zip")
      continue
    }
    $zipPath = Join-Path $RepoRoot "local-plugins\$dirName.zip"
    $tgzPath = Join-Path $RepoRoot "local-plugins\$dirName.tgz"
    if (Test-Path -LiteralPath $tgzPath) { Remove-Item -LiteralPath $tgzPath -Force }
    if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
    $stageRoot = Join-Path ([IO.Path]::GetTempPath()) ("dsh-lp-" + [guid]::NewGuid().ToString('N'))
    $stagePlugin = Join-Path $stageRoot $dirName
    try {
      New-Item -ItemType Directory -Path $stagePlugin -Force | Out-Null
      $skipSegs = @('.git', 'node_modules', 'releases', '.cache')
      Get-ChildItem -LiteralPath $linkPath -Recurse -File -Force -ErrorAction SilentlyContinue | ForEach-Object {
        $rel = Get-RelPath $linkPath $_.FullName
        if (-not $rel) { return }
        $segs = @($rel -split '[\\/]' | Where-Object { $_ })
        if ($segs | Where-Object { $skipSegs -contains $_.ToLowerInvariant() }) { return }
        if (Test-SyncExtraSecret $_.FullName $DshHome) {
          Warn ("本地插件 $dirName 跳过含凭据/私密文件：$rel")
          return
        }
        $dst = Join-Path $stagePlugin $rel
        $dDir = Split-Path -Parent $dst
        if (-not (Test-Path -LiteralPath $dDir)) { New-Item -ItemType Directory -Path $dDir -Force | Out-Null }
        Copy-Item -LiteralPath $_.FullName -Destination $dst -Force
      }
      Compress-Archive -LiteralPath $stagePlugin -DestinationPath $zipPath -CompressionLevel Optimal -Force
    } finally {
      if (Test-Path -LiteralPath $stageRoot) { Remove-Item -LiteralPath $stageRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
    $changed.Add("local-plugins\$dirName.zip") | Out-Null
    $ver = '?'
    $p = Join-Path $linkPath 'package.json'
    if (Test-Path -LiteralPath $p) { $ver = (Get-Content -LiteralPath $p -Raw -Encoding utf8 | ConvertFrom-Json).version }
    Ok ("已打包 " + $dirName + "（version " + $ver + "，{0:N1} MB）" -f ((Get-Item -LiteralPath $zipPath).Length / 1MB))
    # 打包后强校验：归档内 package.json 必须在 dirName 第一层，其 version 必须与目录名版本号一致；不满足就删掉坏归档，避免同步到本机后解出嵌套旧目录
    try {
      Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
      $z = [IO.Compression.ZipFile]::OpenRead($zipPath)
      $badZip = $false
      try {
        $pe = $z.Entries | Where-Object { $_.FullName -match ('^' + [regex]::Escape($dirName) + '[\\/]package\.json$') } | Select-Object -First 1
        if (-not $pe) {
          Warn ("打包校验失败：归档里缺 " + $dirName + " 顶层 package.json（可能多套了一层旧目录），删除坏归档")
          $badZip = $true
        } else {
          $sr = New-Object IO.StreamReader($pe.Open())
          try { $iv = [string](($sr.ReadToEnd()) | ConvertFrom-Json).version } finally { $sr.Dispose() }
          if ($dirName -match '([0-9]+\.[0-9]+\.[0-9]+)$' -and $iv -ne $Matches[1]) {
            Warn ("打包校验失败：目录名版本(" + $Matches[1] + ") 与归档内 version(" + $iv + ") 不一致，删除坏归档")
            $badZip = $true
          } else {
            Ok ("打包校验通过：" + $dirName + "（version " + $iv + "，顶层目录名一致）")
          }
        }
      } finally { try { $z.Dispose() } catch {} }
      if ($badZip) { Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue }
    } catch { Warn ("无法校验归档结构：" + $_.Exception.Message + "，请人工核对 zip 内顶层目录名") }
  }
}

} else { Skip-SyncGroup $Scope $RepoRoot 'local-plugins' }

# 6.5) 插件数据（0.3.51 起）：<DshHome> 一级目录里各插件自己的配置/数据
#     规则（排除名单、单文件上限）来自 <DshHome>\config-sync-extra.json，可在面板里改。
#     已经被「插件设置与工作流」「记忆数据」覆盖的文件不重复收，避免仓库里出现两份。
function CopyTrackedTokens($src, $dst, $label, $roots) {
  # 文本：占位符化（{{APP_ROOT}} / {{DSH_HOME}} / {{WORKSPACE_HOME}}）+ LF；二进制：字节保真
  $ext = [IO.Path]::GetExtension($src).ToLower()
  $bin = $ext -in @('.tgz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bmp', '.webp', '.exe', '.dll', '.wasm', '.pdf', '.dat', '.woff', '.woff2', '.ttf', '.otf')
  # 读不出（被独占 / 无权限）就跳过这一个文件：一个锁住的 SQLite -shm 不该让整次 push 崩。
  $bytes = Read-SyncFileBytesOrNull $src
  if ($null -eq $bytes) {
    $why = '文件被别的进程占用或无读取权限，本次跳过（其余文件照常同步）'
    Warn ($label + '：' + $why)
    Add-SyncNotice -Kind 'unreadable' -Path $label -Reason $why
    return
  }
  if (-not $bin) {
    if ($bytes.Length -gt 0 -and $bytes -contains 0) { $bin = $true }
  }
  if ($bin) { CopyTracked $src $dst $label; return }
  $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
  $text = [Text.Encoding]::UTF8.GetString($bytes)
  if ($hasBom -and $text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  $text = $text -replace "`r`n", "`n"
  $text = ConvertTo-TokenText $text $roots
  if (Test-Path -LiteralPath $dst) {
    if ((Get-RepoText $dst) -ceq $text) { Say ("  =  " + $label + "（无变化）"); return }
  }
  Write-FileAtomic $dst $text (New-Object Text.UTF8Encoding($hasBom, $false))
    $changed.Add($label) | Out-Null
  Ok ("更新 " + $label)
}

$ExtraCfg = Get-SyncExtraConfig $DshHome

if (-not (Test-SyncGroupEnabled $Scope 'plugin-data') -or $ExtraCfg.pluginData.enabled -eq $false) {
  if (Test-SyncGroupEnabled $Scope 'plugin-data') { Warn '插件数据：已在 config-sync-extra.json 里关闭（pluginData.enabled=false），跳过' }
  else { Skip-SyncGroup $Scope $RepoRoot 'plugin-data' }
} else {
  $pdRoots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
  $pdDst = Join-Path $RepoRoot 'plugin-data'
  if (-not (Test-Path -LiteralPath $pdDst)) { New-Item -ItemType Directory -Path $pdDst -Force | Out-Null }
  Reset-SyncExtraSecretSkips
  $pdSlots = New-Object System.Collections.ArrayList
  foreach ($slot in (Get-PluginDataSlots $DshHome $ExtraCfg)) {
    if (-not (Test-SyncItemEnabled $Scope 'plugin-data' $slot.id)) {
      Skip-SyncItem $Scope $RepoRoot 'plugin-data' $slot.id ('plugin-data\' + $slot.id)
      continue
    }
    $slotDst = Join-Path $pdDst $slot.id
    $files = @(Get-PluginDataFiles $slot.src $ExtraCfg)
    $bytes = 0
    foreach ($f in $files) { $bytes += $f.size }
    if ($files.Count -eq 0) {
      # 本机这个插件目录里没有符合规则的文件（全是大文件/缓存/密钥），仓库里就别留空壳
      if (Test-Path -LiteralPath $slotDst) {
        Remove-Item -LiteralPath $slotDst -Recurse -Force
        $changed.Add('plugin-data\' + $slot.id + '（删除）') | Out-Null
      }
      Say ('  -  ' + $slot.id + '（无可同步文件，跳过）')
      continue
    }
    foreach ($f in $files) {
      $dstFile = Join-Path $slotDst $f.rel
      $dstDir = Split-Path -Parent $dstFile
      if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
      CopyTrackedTokens $f.full $dstFile ('plugin-data\' + $slot.id + '\' + $f.rel) $pdRoots
    }
    # 镜像：本机已不存在的文件从仓库删掉（排除名单改过、插件删了配置都会走到这里）
    if (Test-Path -LiteralPath $slotDst) {
      Get-ChildItem -LiteralPath $slotDst -Recurse -File -Force | ForEach-Object {
        $rel = Get-RelPath $slotDst $_.FullName
        if ($rel -and -not (Test-Path -LiteralPath (Join-Path $slot.src $rel))) {
          Remove-Item -LiteralPath $_.FullName -Force
          $changed.Add('plugin-data\' + $slot.id + '\' + $rel + '（删除）') | Out-Null
          Warn ('仓库中移除本机已不存在的文件：' + $slot.id + '\' + $rel)
        }
      }
    }
    [void]$pdSlots.Add([ordered]@{
      id   = $slot.id
      src  = (ConvertTo-TokenText $slot.src $pdRoots)
      files = $files.Count
      bytes = [int64]$bytes
    })
    Ok ('插件数据 ' + $slot.id + '：' + $files.Count + ' 个文件，' + ('{0:N0}' -f ($bytes / 1KB)) + ' KB')
  }
  # manifest 不写时间戳：写了会让每次抓取都产生"有改动"，白白多一个提交
  $pdManifest = [ordered]@{ version = 1; slots = @($pdSlots) }
  $pdManifestPath = Join-Path $pdDst 'manifest.json'
  $pdManifestText = ($pdManifest | ConvertTo-Json -Depth 6)
  if (Test-Path -LiteralPath $pdManifestPath) {
    if ((Get-RepoText $pdManifestPath) -ceq $pdManifestText) { Say '  =  plugin-data\manifest.json（无变化）' }
    else { [IO.File]::WriteAllText($pdManifestPath, $pdManifestText, (New-Object Text.UTF8Encoding($false))); $changed.Add('plugin-data\manifest.json') | Out-Null; Ok '更新 plugin-data\manifest.json' }
  } else {
    [IO.File]::WriteAllText($pdManifestPath, $pdManifestText, (New-Object Text.UTF8Encoding($false))); $changed.Add('plugin-data\manifest.json') | Out-Null; Ok '新增 plugin-data\manifest.json'
  }
  Ok ('插件数据：本轮 ' + $pdSlots.Count + ' 个槽参与同步')
  $secretSkips = @(Get-SyncExtraSecretSkips)
  if ($secretSkips.Count -gt 0) {
    # 名字看不出、内容里带 accessToken / apiKey / password 的文件：不进仓库，只提示
    $head = ($secretSkips | Select-Object -First 6) -join '、'
    Warn ('插件数据：' + $secretSkips.Count + ' 个文件内容含凭据（accessToken / apiKey / password 等），已跳过不进仓库：' + $head + $(if ($secretSkips.Count -gt 6) { ' …' } else { '' }))
  }
}

# 6.6) 额外路径（0.3.51 起）：用户在面板里自己填的文件/目录
if (-not (Test-SyncGroupEnabled $Scope 'extra') -or $ExtraCfg.extra.enabled -eq $false) {
  if (Test-SyncGroupEnabled $Scope 'extra') { Warn '额外路径：已在 config-sync-extra.json 里关闭（extra.enabled=false），跳过' }
  else { Skip-SyncGroup $Scope $RepoRoot 'extra' }
} elseif (@($ExtraCfg.extra.paths).Count -eq 0) {
  Say '  -  额外路径：没有登记任何路径（面板「额外路径」卡里可以加）'
} else {
  $exRoots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
  $exDst = Join-Path $RepoRoot 'extra'
  if (-not (Test-Path -LiteralPath $exDst)) { New-Item -ItemType Directory -Path $exDst -Force | Out-Null }
  $exItems = New-Object System.Collections.ArrayList
  foreach ($p in @($ExtraCfg.extra.paths)) {
    $srcPath = [string]$p.src
    if (-not (Test-Path -LiteralPath $srcPath)) { Warn ('额外路径本机不存在，跳过：' + $srcPath); continue }
    $srcTok = ConvertTo-TokenText $srcPath $exRoots
    if (-not $srcTok.Contains('{{')) {
      # 不在 .dsh / 客户端目录 / 工作区根之下：换台机器 apply 会按同一个绝对路径铺，路径不存在就只能跳过
      Warn ('额外路径不在已知根下（换机可能对不上）：' + $srcPath)
    }
    if (-not (Test-SyncItemEnabled $Scope 'extra' $p.id)) { Skip-SyncItem $Scope $RepoRoot 'extra' $p.id ('extra\' + $p.id); continue }
    $isDir = (Get-Item -LiteralPath $srcPath -Force).PSIsContainer
    $itemDst = Join-Path $exDst $p.id
    $nFiles = 0; $nBytes = 0
    if ($isDir) {
      if ((Test-Path -LiteralPath $itemDst) -and -not (Get-Item -LiteralPath $itemDst -Force).PSIsContainer) { Remove-Item -LiteralPath $itemDst -Force }
      if (-not (Test-Path -LiteralPath $itemDst)) { New-Item -ItemType Directory -Path $itemDst -Force | Out-Null }
      $files = @(Get-PluginDataFiles $srcPath $ExtraCfg)
      foreach ($f in $files) {
        $dstFile = Join-Path $itemDst $f.rel
        $dstDir = Split-Path -Parent $dstFile
        if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
        CopyTrackedTokens $f.full $dstFile ('extra\' + $p.id + '\' + $f.rel) $exRoots
        $nFiles++; $nBytes += $f.size
      }
      if (Test-Path -LiteralPath $itemDst) {
        Get-ChildItem -LiteralPath $itemDst -Recurse -File -Force | ForEach-Object {
          $rel = Get-RelPath $itemDst $_.FullName
          if ($rel -and -not (Test-Path -LiteralPath (Join-Path $srcPath $rel))) {
            Remove-Item -LiteralPath $_.FullName -Force
            $changed.Add('extra\' + $p.id + '\' + $rel + '（删除）') | Out-Null
          }
        }
      }
      Ok ('额外路径 ' + $p.id + '：目录，' + $nFiles + ' 个文件')
    } else {
      $itemDst = Join-Path $exDst ($p.id + [IO.Path]::GetExtension($srcPath))
      if ((Test-Path -LiteralPath $itemDst) -and (Get-Item -LiteralPath $itemDst -Force).PSIsContainer) { Remove-Item -LiteralPath $itemDst -Recurse -Force }
      if (Test-SyncExtraSecret $srcPath $DshHome) {
        Warn ('额外路径 ' + $p.id + '：文件为本机私有或含令牌/凭据，已强制跳过不进仓库（若仓库此前存在副本请手动清理）')
        if (Test-Path -LiteralPath $itemDst) {
          Remove-Item -LiteralPath $itemDst -Force -ErrorAction SilentlyContinue
          $changed.Add('extra\' + (Split-Path -Leaf $itemDst) + '（拦截删除）') | Out-Null
        }
        continue
      }
      CopyTrackedTokens $srcPath $itemDst ('extra\' + (Split-Path -Leaf $itemDst)) $exRoots
      $nFiles = 1; $nBytes = (Get-Item -LiteralPath $srcPath).Length
      Ok ('额外路径 ' + $p.id + '：单个文件 ' + (Split-Path -Leaf $srcPath))
    }
    [void]$exItems.Add([ordered]@{
      id    = $p.id
      label = $p.label
      src   = (ConvertTo-TokenText $srcPath $exRoots)
      kind  = $(if ($isDir) { 'dir' } else { 'file' })
      files = $nFiles
      bytes = [int64]$nBytes
    })
  }
  $exManifestPath = Join-Path $exDst 'manifest.json'
  $exManifestText = ([ordered]@{ version = 1; items = @($exItems) } | ConvertTo-Json -Depth 6)
  if (Test-Path -LiteralPath $exManifestPath) {
    if ((Get-RepoText $exManifestPath) -cne $exManifestText) {
      [IO.File]::WriteAllText($exManifestPath, $exManifestText, (New-Object Text.UTF8Encoding($false)))
      $changed.Add('extra\manifest.json') | Out-Null; Ok '更新 extra\manifest.json'
    } else { Say '  =  extra\manifest.json（无变化）' }
  } else {
    [IO.File]::WriteAllText($exManifestPath, $exManifestText, (New-Object Text.UTF8Encoding($false)))
    $changed.Add('extra\manifest.json') | Out-Null; Ok '新增 extra\manifest.json'
  }
}


# 7) 工作区 + 会话同步（默认全量；放在最后，前面的配置都抓完再抓资料）
if (-not $SkipWorkspace) {
  if (Test-SyncGroupEnabled $Scope 'workspace') { Sync-WorkspaceCapture }
  else { Skip-SyncGroup $Scope $RepoRoot 'workspace' }
  if (Test-SyncGroupEnabled $Scope 'conversations') { Sync-ConversationCapture }
  else { Skip-SyncGroup $Scope $RepoRoot 'conversations' }
} else {
  Warn "已指定 -SkipWorkspace，跳过全部工作区与会话同步"
}

Say ""
if ($changed.Count -eq 0) {
  Ok "本机配置与仓库一致，无需提交"
} else {
  Say "本次有 $($changed.Count) 处变更："
  $changed | ForEach-Object { Say "  - $_" }
  Say ""
  Say "接着执行（二选一）："
  Say "  powershell -File .\sync.ps1 push     # 抓取 + 提交 + 推送，一条命令"
  Say "  或手动：git add -A ; git commit -m `"sync from <机器名>`" ; git push"
  Say "另一台机器：powershell -File .\sync.ps1 pull"
}

# 7) 根外绝对路径体检（0.3.36 起）
#    仓库里的配置本该只剩占位符；如果还留着「不属于任何已确认根」的绝对路径，
#    换台机器 pull 下来就是一条死路径（比如 F:\workspace）。这里扫一遍记成清单，
#    面板「本机路径」卡会把它列出来 —— 不拦提交，只让人看见。
function Write-OutsideRootReport {
  $rr = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
  $norm = New-Object System.Collections.ArrayList
  foreach ($v in @($rr.appRoot, $rr.dshHome, $rr.workspaceHome)) {
    if ($v) { [void]$norm.Add((([string]$v).Replace('\', '/').TrimEnd('/')).ToLowerInvariant()) }
  }
  if ($rr.custom) {
    if ($rr.custom -is [System.Collections.IDictionary]) {
      foreach ($k in @($rr.custom.Keys)) {
        $v = [string]$rr.custom[$k]
        if ($v) { [void]$norm.Add(($v.Replace('\', '/').TrimEnd('/')).ToLowerInvariant()) }
      }
    } else {
      foreach ($p in @($rr.custom.PSObject.Properties)) {
        $v = [string]$p.Value
        if ($v) { [void]$norm.Add(($v.Replace('\', '/').TrimEnd('/')).ToLowerInvariant()) }
      }
    }
  }
  $seen = @{}
  $items = New-Object System.Collections.ArrayList
  # 分两类统计：
  #   config —— 真正要跟着机器走的配置（settings/profile/skills/presets/prompt/顶层 json）
  #   data   —— 工作区与会话的登记/缓存（workspace-registry、session-index、session_projcache）
  #            这些路径换机器后必须被改成本机对应目录，否则工作区打不开、历史会话回不到正确目录，
  #            所以它们同样要报，只是归到「数据」一组，别和配置混在一起。
  # 会话日志（zstd）和附件（blob）是二进制，不参与文本匹配。
  $confTop = @('settings', 'profile', 'skills', 'presets', 'prompt', 'local-plugins', 'plugin')
  $dataTop = @('workspace', 'conversations')
  $files = @(Get-ChildItem -LiteralPath $RepoRoot -Recurse -File -Force -ErrorAction SilentlyContinue |
    Where-Object {
      $rel0 = $_.FullName.Substring($RepoRoot.Length).TrimStart('\', '/').Replace('\', '/')
      (($confTop -contains ($rel0 -split '/')[0]) -or ($dataTop -contains ($rel0 -split '/')[0]) -or ($rel0 -notmatch '/')) -and
      $rel0 -notmatch 'node_modules' -and
      $_.Length -lt 4194304 -and
      ($_.Extension -eq '.json' -or $_.Extension -eq '.jsonc' -or $_.Extension -eq '.yml' -or $_.Extension -eq '.yaml')
    })
  $nConf = 0
  $nData = 0
  foreach ($f in $files) {
    $txt = ''
    try { $txt = [IO.File]::ReadAllText($f.FullName) } catch { continue }
    $rel = $f.FullName.Substring($RepoRoot.Length).TrimStart('\', '/').Replace('\', '/')
    $scope = if ($dataTop -contains ($rel -split '/')[0]) { 'data' } else { 'config' }
    # 0.7.4：先剥注释再扫。根外路径体检的意义是「换台机器这条路径会死」，
    # 而注释里的历史沿革（「bundle 从 D:\c\dsh-personal 搬到 %LOCALAPPDATA%」「根去掉已弃用的
    # C:/project」）不参与任何运行，报出来只是假警报 —— 实测 cordis.patch.yml 报的 4 处全在注释里，
    # 最后一条还把中文逗号「C:/project，只留」吞进了路径。按扩展名分别处理：
    #   .yml/.yaml → 行内第一个不在引号里的 # 之后整段丢掉
    #   .jsonc     → 先 /* */ 再 // 与 #（PowerShell 侧写的 jsonc 两种都有）
    #   .json      → JSON 没有注释语法，原样扫（真出现 // 就是坏文件，不该在这里兜）
    $ext = $f.Extension.ToLowerInvariant()
    if ($ext -eq '.yml' -or $ext -eq '.yaml') {
      $kept = New-Object System.Text.StringBuilder
      foreach ($line in ($txt -split "`r?`n")) {
        $cut = -1
        $inS = $false
        $q = [char]0
        for ($i = 0; $i -lt $line.Length; $i++) {
          $c = $line[$i]
          if ($inS) { if ($c -eq $q) { $inS = $false } ; continue }
          if ($c -eq '"' -or $c -eq "'") { $inS = $true; $q = $c; continue }
          if ($c -eq '#') { if ($i -eq 0 -or [char]::IsWhiteSpace($line[$i-1])) { $cut = $i; break } }
        }
        $piece = if ($cut -ge 0) { $line.Substring(0, $cut) } else { $line }
        [void]$kept.AppendLine($piece)
      }
      $txt = $kept.ToString()
    } elseif ($ext -eq '.jsonc') {
      $txt = [regex]::Replace($txt, '/\*[\s\S]*?\*/', ' ')
      $txt = [regex]::Replace($txt, '(?m)^\s*//.*$', ' ')
      $txt = [regex]::Replace($txt, '\s//[^"' + "'" + ']*$', ' ')
      $txt = [regex]::Replace($txt, '(?m)^\s*#.*$', ' ')
    }
    foreach ($m in [regex]::Matches($txt, '[A-Za-z]:[\\/][^"\s,;:}{\[\]]+')) {
      $raw = $m.Value
      $p = $raw.Replace('\', '/')
      if ($p -match '://') { continue }   # s://1v3.apiipu.com 这种是正则把协议头当成了盘符
      $pn = $p.ToLowerInvariant()
      $inside = $false
      foreach ($r in $norm) { if ($r -and ($pn -eq $r -or $pn.StartsWith($r + '/') -or $pn.StartsWith($r + '\'))) { $inside = $true; break } }
      if ($inside) { continue }
      $key = $rel + '|' + $pn
      if ($seen.ContainsKey($key)) { continue }
      if ($scope -eq 'config' -and $nConf -ge 50) { continue }
      if ($scope -eq 'data' -and $nData -ge 30) { continue }
      $seen[$key] = $true
      [void]$items.Add([pscustomobject][ordered]@{ file = $rel; path = $p; scope = $scope })
      if ($scope -eq 'config') { $nConf++ } else { $nData++ }
    }
  }
  $reportPath = Join-Path $DshHome 'config-sync-absolute-paths.json'
  if ($items.Count -eq 0) {
    if (Test-Path -LiteralPath $reportPath) { try { Remove-Item -LiteralPath $reportPath -Force } catch { } }
    return
  }
  # 记下「这份配置是哪台机器写的、写它时各根是什么值」：面板靠它判断这份清单该不该在本机显示，
  # 也靠对方的根值把远端的绝对路径映射成本机路径（推荐地址就是这么算出来的）。
  $machine = ''
  try { $machine = [string]$env:COMPUTERNAME } catch { }
  $customOut = [ordered]@{}
  if ($rr.custom) {
    if ($rr.custom -is [System.Collections.IDictionary]) {
      foreach ($k in @($rr.custom.Keys)) { $customOut[[string]$k] = [string]$rr.custom[$k] }
    } else {
      foreach ($pp in @($rr.custom.PSObject.Properties)) { $customOut[[string]$pp.Name] = [string]$pp.Value }
    }
  }
  $obj = [ordered]@{
    at = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
    machine = $machine
    roots = [ordered]@{
      appRoot = [string]$rr.appRoot
      dshHome = [string]$rr.dshHome
      workspaceHome = [string]$rr.workspaceHome
      custom = $customOut
    }
    total = $items.Count
    totalConfig = $nConf
    totalData = $nData
    items = @($items)
  }
  [IO.File]::WriteAllText($reportPath, ($obj | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding($false)))
  Warn ("有 " + $items.Count + " 处绝对路径不在任何已确认根下（配置 " + $nConf + " 处、工作区与会话 " + $nData + " 处）：换机器拉取时面板会逐条给出推荐目录。")
  Warn ("  清单：" + $reportPath + "（面板「本机路径」卡会列出来）")
  foreach ($it in @($items | Select-Object -First 5)) { Warn ("  - " + $it.file + " → " + $it.path) }
  if ($items.Count -gt 5) { Warn ("  …还有 " + ($items.Count - 5) + " 处") }
}

Write-OutsideRootReport
Save-SyncDeleteCloudQueue $DshHome

exit 0
