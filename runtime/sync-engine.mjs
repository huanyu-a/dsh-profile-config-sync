// 跨平台同步引擎 —— 用 Node 实现「抓取 / 铺开 / 比对」，取代 6 个 PowerShell 脚本。
//
// 为什么重写成 Node 而不是继续用 PowerShell：
//   - DSH 客户端**必带 Node**（resources/runtime/.../node），插件宿主本身就是 Node；
//   - PowerShell 在 macOS/Linux 上要用户额外装 pwsh，且脚本里 %SystemRoot%、
//     注册表、盘符、Compress-Archive 全是 Windows 独有；
//   - 会话 zstd 多帧改写（fix-session-cwd.mjs）本来就是 Node，直接复用。
//
// 边界（诚实说明）：
//   - 本引擎覆盖 capture / apply / status 三个动作的**核心**：
//     目录结构、占位符归一、文件比对、备份快照、路径展开。
//   - Windows 专属动作（junction 修复、孤儿链接清理、pnpm 安装）不在本引擎里：
//     它们在 PowerShell 版里保留，Node 版在非 Windows 上是空操作。
//   - 两版并存：Windows 存量用户继续用 .ps1，新平台用 .mjs，同一套仓库格式。

import { spawnSync } from 'node:child_process'
import {
  closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, lstatSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, hostname, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  IS_WIN, SEP, appRootCandidates, appRootLayout, clientExecutable, dshHome as resolveDshHome,
  defaultWorkspaceHome, findGit, findSsh, hostNodeExe, isAppRoot, isDir, isFile, platformFamily,
  readAppVersion as platformAppVersion, readElectronVersion as platformElectronVersion,
} from './platform.mjs'
import { buildContract, checkContract, contractText, profileSnapshot } from './contract.mjs'
import { listMachines, localMachineInfo, writeMachineInfo } from './machines.mjs'
import {
  downloadRepo, isSecureUrl, normalizeWebdav, testConnection, uploadRepo, webdavActive, purgeForbiddenFromCloud, purgeStaleLocksFromCloud, purgeConflictBackupsFromCloud, archiveLocalConflictBackups, deletePrefixes,
  addMigrationCleanup, processMigrationCleanup, writeCloudDeletePrefixes,
  PRIVATE_KEY_BODY_RE, SSH_KEY_NAME_RE,
} from './webdav.mjs'
import { applyConversations, captureConversations, conversationPendingRoots, resolveGuardScript } from './conversations.mjs'
import { extraSkipReason, listPluginDataSlots, looksSecretFile, readExtraConfig } from './extra-rules.mjs'
import { SETTINGS_SOURCES, settingsSourcePath, zeroVolatileFields } from './settings-sources.mjs'
import { zipBuild, zipExtract } from './zip.mjs'
import { portPackageJson, portWorkspaceRegistry, portAgentsMd, translatePortableText, translateWinPath, readPortConfig, portContext, hasWindowsPathMarkers, isValidDepName } from './porting.mjs'
import { mergePromptForCapture, mergePromptForApply, getPromptOverwrittenSections, promptSectionShortLabel, inferPromptSourcePlatform } from './prompt-merge.mjs'

/** 占位符：仓库里存这些，落地时展开成本机路径。 */
export const TOKENS = {
  APP_ROOT: '{{APP_ROOT}}',
  DSH_HOME: '{{DSH_HOME}}',
  WORKSPACE_HOME: '{{WORKSPACE_HOME}}',
  ROOT: (key) => `{{ROOT:${key}}}`,
}

/** 文本文件按内容比对时，先去掉行尾差异（避免 CRLF/LF 制造假变更）。 */
const TEXT_EXTS = new Set(['.json', '.jsonc', '.md', '.yml', '.yaml', '.txt', '.js', '.mjs', '.cjs', '.ts', '.css', '.html', '.xml', '.toml', '.ini', '.cfg', '.conf', '.sh', '.ps1'])

/** 二进制扩展名：一律字节保真，绝不做文本替换。 */
const BINARY_EXTS = new Set([
  '.tgz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bmp', '.webp',
  '.exe', '.dll', '.wasm', '.pdf', '.dat', '.woff', '.woff2', '.ttf', '.otf',
  '.zstd', '.db', '.sqlite', '.node', '.bin',
])

/** 目录遍历时跳过：这些要么已分组同步，要么是缓存/运行时。 */
const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.cache', '__pycache__', '.venv', 'backups',
  'update-staging', 'electron', 'dsh-runtimes', 'logs',
])

export function isBinaryName(name) {
  return BINARY_EXTS.has(extname(name).toLowerCase())
}

export function isTextName(name) {
  return TEXT_EXTS.has(extname(name).toLowerCase())
}

/**
 * 递归列目录。返回相对 base 的路径（用 / 分隔，跨平台一致）。
 *
 * 与其它工具的区别：这里**主动跳过** SKIP_DIRS，因为同步语义上
 * 这些目录要么有专门分组，要么不该进仓库。
 */
export function walk(base, opts = {}) {
  const out = []
  const maxDepth = Number(opts.maxDepth) || 32
  const visit = (dir, depth) => {
    if (depth > maxDepth) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue
        if (opts.skipDir && opts.skipDir(e.name)) continue
        visit(full, depth + 1)
      } else if (e.isFile()) {
        // Windows 上 junction 的 Dirent.isDirectory() 是 false（实测），
        // 所以链接要单独判：链接一律不当普通文件收。
        if (e.isSymbolicLink && e.isSymbolicLink()) continue
        out.push({ full, rel: toRepoPath(relative(base, full)) })
      }
    }
  }
  visit(base, 0)
  return out
}

/** 把本机路径转成仓库里的写法：一律正斜杠（避开 JSON 转义与跨平台分隔符）。 */
export function toRepoPath(p) {
  return String(p).split(sep).join('/').replace(/\/+/g, '/')
}

/** 仓库写法 → 本机路径。 */
export function fromRepoPath(p) {
  return String(p).split('/').join(sep)
}

/** 同步内容勾选：与 PowerShell 侧 dsh-sync-common.ps1 的 Get-SyncScope 同语义。
 *
 * 必需组（profile）永远算开启：关掉它会让另一台 apply 直接报错，不是「少同步一点」。
 * 文件缺失 / 解析失败一律按「全勾」处理（与 PS 的 fallback 一致），不能让坏 JSON 变成「什么都不同步」。
 */
export const SYNC_REQUIRED_GROUPS = ['profile']

/**
 * 本机根集合：与 PowerShell 侧 Get-SyncRoots 同语义。
 *
 * <DshHome>/config-sync-roots.json 是用户确认过的值，优先；没有才用探测/传参值。
 * custom 里补一个 userHome —— 有些配置把工作区建在 ~/Documents/deepseek-harness 下，
 * 那个路径既不在安装目录也不在 .dsh / 工作区根里，不归一就会把老机器的用户名带过去。
 */
export function readSyncRoots(dshHome, detected = {}) {
  const out = {
    appRoot: String(detected.appRoot || ''),
    dshHome: String(detected.dshHome || dshHome || ''),
    workspaceHome: String(detected.workspaceHome || ''),
    custom: {},
  }
  if (!dshHome) {
    try { out.custom.userHome = homedir() } catch { /* 取不到就不加 */ }
    return out
  }
  const file = join(dshHome, 'config-sync-roots.json')
  let saved = null
  try { saved = JSON.parse(readFileSync(file, 'utf8')) } catch { saved = null }
  if (saved && typeof saved === 'object') {
    if (typeof saved.appRoot === 'string' && saved.appRoot) out.appRoot = saved.appRoot
    if (typeof saved.dshHome === 'string' && saved.dshHome) out.dshHome = saved.dshHome
    if (typeof saved.workspaceHome === 'string' && saved.workspaceHome) out.workspaceHome = saved.workspaceHome
    if (saved.custom && typeof saved.custom === 'object') {
      for (const [k, v] of Object.entries(saved.custom)) {
        if (k && typeof v === 'string' && v) out.custom[k] = v
      }
    }
  }
  if (!out.custom.userHome) {
    try { out.custom.userHome = homedir() } catch { /* 取不到就不加 */ }
  }
  return out
}

export function readSyncScope(dshHome) {
  const fallback = { deleteCloud: false, groups: {} }
  if (!dshHome) return fallback
  const file = join(dshHome, 'config-sync-scope.json')
  let raw = ''
  try { raw = readFileSync(file, 'utf8') } catch { return fallback }
  if (!raw || !raw.trim()) return fallback
  try {
    const obj = JSON.parse(raw)
    if (!obj || typeof obj !== 'object') return fallback
    return {
      deleteCloud: obj.deleteCloud === true,
      groups: obj.groups && typeof obj.groups === 'object' ? obj.groups : {},
    }
  } catch { return fallback }
}

function scopeGroupEnabled(scope, group) {
  if (SYNC_REQUIRED_GROUPS.includes(group)) return true
  const g = scope && scope.groups ? scope.groups[group] : null
  if (!g || typeof g !== 'object') return true
  return g.enabled !== false
}

function scopeItemEnabled(scope, group, item) {
  if (SYNC_REQUIRED_GROUPS.includes(group)) return true
  if (!scopeGroupEnabled(scope, group)) return false
  const g = scope && scope.groups ? scope.groups[group] : null
  if (!g || typeof g !== 'object') return true
  if (!Array.isArray(g.excluded)) return true
  return !g.excluded.includes(item)
}

/** 「删除云端副本」队列：与 PowerShell 侧同一个文件名、同一个形状，两台互通。 */
const DELETE_CLOUD_QUEUE = 'config-sync-delete-cloud.json'

/** 读队列（`{prefixes:[...]}`）。损坏/不存在都当空，不让它挡住推送。 */
export function readCloudDeleteQueue(dshHome) {
  const empty = { prefixes: [] }
  if (!dshHome) return empty
  try {
    const obj = JSON.parse(readFileSync(join(dshHome, DELETE_CLOUD_QUEUE), 'utf8'))
    const list = Array.isArray(obj && obj.prefixes) ? obj.prefixes : []
    return { prefixes: [...new Set(list.map((x) => String(x || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter(Boolean))] }
  } catch { return empty }
}

/** 入队一条前缀（文件或目录都可以；目录会删掉它下面全部）。 */
function queueCloudDelete(dshHome, rel) {
  const norm = String(rel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!norm || !dshHome) return
  const q = readCloudDeleteQueue(dshHome)
  if (q.prefixes.includes(norm)) return
  q.prefixes.push(norm)
  try {
    mkdirSync(dshHome, { recursive: true })
    writeFileSync(join(dshHome, DELETE_CLOUD_QUEUE), JSON.stringify({ prefixes: q.prefixes }, null, 2) + '\n', 'utf8')
  } catch { /* 队列写不进去只影响云端清理，不挡推送 */ }
}

/** 清空队列（推送把前缀消费完，或用户重置时）。 */
export function clearCloudDeleteQueue(dshHome) {
  if (!dshHome) return
  try { rmSync(join(dshHome, DELETE_CLOUD_QUEUE), { force: true }) } catch { /* 删不掉下次重来 */ }
}

/**
 * 整组被跳过时：deleteCloud 打开就删掉仓库里那份，**并把组名入队**。
 *
 * 早先这里只 clearDir 本地镜像、不入队 —— 而 Node 侧又没有消费队列的地方，
 * 于是同一个 `deleteCloud: true` 在 PowerShell 侧真删云端、在 Node 侧云端一个字节不动
 * （实测：Mac 上开了 deleteCloud，云端那份 18KB 的工作区快照照样活着）。
 * 现在与 PS 的 Skip-SyncGroup 对齐：镜像清 + 入队，推送前由 deletePrefixes 消费。
 */
function skipScopedGroup(scope, repoRoot, group, skipped, dshHome) {
  skipped.push(`${group}: 未勾选同步`)
  if (!scope || scope.deleteCloud !== true) return
  const rel = fromRepoPath(group)
  queueCloudDelete(dshHome, rel)
  const target = join(repoRoot, rel)
  try {
    if (existsSync(target)) { clearDir(target); skipped.push(`${group}: 已按「删除云端副本」移除（镜像 + 云端队列）`) }
  } catch { /* 删不掉不影响其余 */ }
}

/**
 * 单项被排除时：与 PS 的 Skip-SyncItem 同语义 —— 删镜像那一份 + 入队。
 *
 * 早先 `gatedItem('settings', id)` 命中后只 push 一句 skipped 就 continue：
 * 镜像里的旧副本原样留着，而 uploadRepo 传的是整个镜像目录 —— 于是被排除的文件
 * 照样会被推上去（Mac 上那份 21 个工作区的快照就是这么一直留在仓库里的）。
 */
function skipScopedItem(scope, repoRoot, rel, skipped, dshHome) {
  const norm = String(rel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  skipped.push(`${norm}: 未勾选`)
  if (!scope || scope.deleteCloud !== true || !norm) return
  queueCloudDelete(dshHome, norm)
  try {
    const target = join(repoRoot, norm)
    if (existsSync(target)) { rmSync(target, { recursive: true, force: true }); skipped.push(`${norm}: 已按「删除云端副本」移除（镜像 + 云端队列）`) }
  } catch { /* 删不掉不影响其余 */ }
}

/** 本机路径列表 → 归一化的根集合（capture 用）。 */
export function collectRoots({ appRoot, dshHome, workspaceHome }) {
  return {
    appRoot: appRoot ? resolve(appRoot) : '',
    dshHome: dshHome ? resolve(dshHome) : '',
    workspaceHome: workspaceHome ? resolve(workspaceHome) : '',
    custom: {},
  }
}

/** 文本里同样的路径可能有 4 种写法（原样 / JSON 双反斜杠 / 正斜杠 / JSON 转义斜杠）。 */
function pathVariants(p) {
  if (!p) return []
  const bs = String.fromCharCode(92)
  return [...new Set([
    p,
    p.split(bs).join(bs + bs),
    p.split(bs).join('/'),
    p.split(bs).join(bs + '/'),
  ])].filter(Boolean)
}

/**
 * 本机路径 → 占位符（capture 写仓库前调用）。
 *
 * 关键：按根长度**降序**替换。工作区根常在各客户端安装目录之下，
 * 先换长的才不会把短根替换进已经展开的文本里造成错位。
 */
export function toTokenText(text, roots) {
  if (!text) return text
  roots = roots || {}
  const items = []
  if (roots.appRoot && roots.appRoot.length >= 3) items.push({ token: TOKENS.APP_ROOT, value: roots.appRoot })
  if (roots.workspaceHome && roots.workspaceHome.length >= 5) items.push({ token: TOKENS.WORKSPACE_HOME, value: roots.workspaceHome })
  if (roots.dshHome && roots.dshHome.length >= 5) items.push({ token: TOKENS.DSH_HOME, value: roots.dshHome })
  for (const [k, v] of Object.entries(roots.custom || {})) {
    if (k && v && String(v).length >= 3) items.push({ token: TOKENS.ROOT(k), value: String(v) })
  }
  items.sort((a, b) => b.value.length - a.value.length)
  let out = text
  for (const it of items) {
    for (const v of pathVariants(it.value)) out = out.split(v).join(it.token)
  }
  // 占位符后面的分隔符统一成正斜杠
  out = out.replace(/(\{\{(?:APP_ROOT|DSH_HOME|WORKSPACE_HOME|ROOT:[^{}\s]+)\}\})((?:\\\\|\\|\/)[^"\s,;:}{\[\]]*)/g,
    (_m, token, rest) => token + rest.split(String.fromCharCode(92)).join('/'))
  return out
}

/** 占位符 → 本机路径（apply 落地前调用）。 */
export function expandTokenText(text, roots) {
  if (!text) return text
  roots = roots || {}
  const fwd = (p) => (p ? toRepoPath(p) : '')
  let out = text
    .split(TOKENS.APP_ROOT).join(fwd(roots.appRoot))
    .split(TOKENS.WORKSPACE_HOME).join(fwd(roots.workspaceHome))
    .split(TOKENS.DSH_HOME).join(fwd(roots.dshHome))
  for (const [k, v] of Object.entries(roots.custom || {})) {
    if (k && v) out = out.split(TOKENS.ROOT(k)).join(fwd(String(v)))
  }
  return out
}

/** 文本里还残留哪些没配值的占位符（apply 用它决定「跳过并记 pending」）。 */
export function missingTokens(text) {
  const found = new Set()
  // 名字放宽到「除花括号/空白之外任意字符」：用户的自选根 key 可能是中文（{{ROOT:资料}}），
  // 只认 ASCII 会让这种占位符既不被识别、也不被跳过，最终把字面量写进目标机配置。
  const re = /\{\{(APP_ROOT|DSH_HOME|WORKSPACE_HOME|ROOT:[^{}\s]+)\}\}/g
  let m
  while ((m = re.exec(String(text))) !== null) found.add(m[0])
  return [...found]
}

/** 文件内容哈希。文本按去 CRLF 后的内容算，二进制按原始字节算。 */
export function fileHash(path) {
  const name = basename(path)
  if (isBinaryName(name)) {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  }
  const raw = readFileSync(path, 'utf8')
  return createHash('sha256').update(raw.replace(/\r\n/g, '\n'), 'utf8').digest('hex')
}

/** 目录的「内容指纹」：相对路径 + 每个文件的大小/mtime，用于快速判断有无变化。 */
export function treeFingerprint(dir) {
  const files = walk(dir)
  const parts = files.map((f) => {
    let st
    try { st = statSync(f.full) } catch { st = null }
    return `${f.rel}|${st ? st.size : 0}|${st ? Math.floor(st.mtimeMs) : 0}`
  })
  parts.sort()
  return createHash('sha256').update(parts.join('\n'), 'utf8').digest('hex')
}

/**
 * 递归复制，边拷边把文本文件里的本机根换成占位符。
 * 二进制文件字节保真（不走文本读入）。
 */
/** 浏览器剖面 / 凭据库（与 webdav.mjs 的 BLOCKED_PROFILE_SEGMENTS 保持一致）。 */
const BLOCKED_ENGINE_SEGMENTS = new Set([
  'browser-profiles', 'user data', 'login data', 'login data for account',
  'cookies', 'cookies-journal', 'web data', 'web data-journal', 'secure preferences',
  'local state', 'history', 'history-journal', 'top sites', 'current session', 'current tabs',
])
const PRIVATE_FILE_NAMES = new Set([
  'config-sync-gh.json', 'config-sync-feedback-outbox.json', 'dsh-config-sync.json',
  'config-sync-state.json', 'config-sync-roots.json', 'config-sync-scope.json',
  'config-sync-extra.json', 'sync-notices.json', '.credentials.yaml', '.env', 'dsh-ssh-master.key',
])
const GH_TOKEN_RE = /gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}/
function hasSecretLeak(name, text) {
  const leaf = String(name || '').toLowerCase()
  if (PRIVATE_FILE_NAMES.has(leaf) || leaf.startsWith('.env.') || /\.(pem|key|p12|pfx)$/.test(leaf)) return true
  // 0.6.49：裸名私钥（ssh-keygen 默认产物 id_ed25519 / id_rsa / *.ppk）原来拦不住 ——
  // 既没有 .key 后缀也不在名单里。判据与 webdav.mjs 共用同一份正则，避免两边漂移。
  if (SSH_KEY_NAME_RE.test(leaf)) return true
  if (String(name || '').split('/').some((seg) => BLOCKED_ENGINE_SEGMENTS.has(String(seg).toLowerCase()))) return true
  if (typeof text === 'string' && text) {
    if (GH_TOKEN_RE.test(text)) return true
    // 改名/塞进别处的私钥：认 PEM / PuTTY 私钥头（与 webdav.mjs 共用）
    if (PRIVATE_KEY_BODY_RE.test(text)) return true
    for (const envName of ['DSH_CONFIG_SYNC_GH_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN']) {
      const val = String(process.env[envName] || '').trim()
      if (val.length >= 12 && text.includes(val)) return true
    }
  }
  return false
}

/** 大文件只抽头尾嗅探：令牌一般落在配置头部或日志尾部，读整个 100MB 进内存不值得。 */
const SECRET_SAMPLE_BYTES = 512 * 1024
function readSampleLation(path, size) {
  if (size <= 2 * 1024 * 1024) return readFileSync(path).toString('latin1')
  const fd = openSync(path, 'r')
  try {
    const headLen = Math.min(SECRET_SAMPLE_BYTES, size)
    const head = Buffer.alloc(headLen)
    let read = readSync(fd, head, 0, headLen, 0)
    const tailStart = Math.max(0, size - SECRET_SAMPLE_BYTES)
    const tailLen = Math.min(SECRET_SAMPLE_BYTES, size - tailStart)
    const tail = Buffer.alloc(tailLen)
    const read2 = readSync(fd, tail, 0, tailLen, tailStart)
    return head.subarray(0, read).toString('latin1') + tail.subarray(0, read2).toString('latin1')
  } finally {
    closeSync(fd)
  }
}

/**
 * 是否含令牌/凭据 —— **不看扩展名**。
 * 旧实现只对 TEXT_EXTS 里的扩展名做内容扫描，其余一律当二进制直拷：无扩展名的脚本、
 * .npmrc、netrc、deploy-config 里的 ghp_ 令牌就这样进了仓库，随后被 git 推到远端。
 * 用 latin1 解码（码位 = 字节），二进制文件里的 ASCII 令牌同样能命中。
 */
function fileLooksSecret(path, size) {
  try { return hasSecretLeak('', readSampleLation(path, size)) } catch { return false }
}

export function copyWithTokens(src, dst, roots) {
  const st = statSync(src)
  if (st.isDirectory()) {
    mkdirSync(dst, { recursive: true })
    let files = 0, bytes = 0
    const unreadable = []
    for (const e of readdirSync(src, { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name)) continue
      if (e.isSymbolicLink && e.isSymbolicLink()) continue
      // 计数必须累加：旧实现目录分支返回 {files:0}，skills/presets 这两个唯一的目录源
      // 永远报「0 个文件 / 0 字节，变更 0 项」，而文件其实被整份重写了。
      const r = copyWithTokens(join(src, e.name), join(dst, e.name), roots)
      files += r.files
      bytes += r.bytes
      if (r.unreadable && r.unreadable.length) unreadable.push(...r.unreadable)
    }
    return unreadable.length ? { files, bytes, unreadable } : { files, bytes }
  }
  if (!isFile(src)) return { files: 0, bytes: 0 }
  const name = basename(src)
  if (hasSecretLeak(name, '')) return { files: 0, bytes: 0 }
  if (fileLooksSecret(src, st.size)) return { files: 0, bytes: 0 }
  const binary = isBinaryName(name) || !isTextName(name)
  // 被别的进程独占（SQLite -shm、正在写的日志）或无权限时跳过这一个文件，其余照抓 ——
  // 一个锁住的文件不该让整次 push 崩（实测 issue #17）。与 capture.ps1 的
  // Read-SyncFileBytesOrNull 同语义；unreachable 记进 result 由调用方汇总。
  try { readFileSync(src) } catch {
    return { files: 0, bytes: 0, unreadable: [src] }
  }
  mkdirSync(dirname(dst), { recursive: true })
  if (binary) {
    // 内容一致就别重写：否则每次 capture 都刷一遍 mtime，还谎报「本轮改了 N 个文件」
    try { if (existsSync(dst) && fileHash(src) === fileHash(dst)) return { files: 0, bytes: 0 } } catch { /* 比不了就照写 */ }
    copyFileSync(src, dst)
    return { files: 1, bytes: st.size }
  }
  const text = readFileSync(src, 'utf8')
  const out = toTokenText(text, roots).replace(/\r\n/g, '\n')
  // 文本按「归一化后的内容」比对（占位符化 + LF），相同就不写。0.6.49 之前无条件写：
  // 于是 profile/package.json 这类文件每次 capture 都报「有改动」，面板与提交都被噪声污染。
  try { if (existsSync(dst) && readFileSync(dst, 'utf8') === out) return { files: 0, bytes: 0 } } catch { /* 比不了就照写 */ }
  writeFileSync(dst, out, 'utf8')
  return { files: 1, bytes: Buffer.byteLength(out, 'utf8') }
}

/** 反向：仓库 → 本机，把占位符展开。 */
export function copyWithExpand(src, dst, roots) {
  const st = statSync(src)
  if (st.isDirectory()) {
    mkdirSync(dst, { recursive: true })
    let files = 0, bytes = 0
    const skipped = []
    for (const e of readdirSync(src, { withFileTypes: true })) {
      const r = copyWithExpand(join(src, e.name), join(dst, e.name), roots)
      files += r.files
      bytes += r.bytes
      if (Array.isArray(r.skipped) && r.skipped.length > 0) {
        // 只有目录子项才加前缀：文件子项自己已经把文件名写进 skipped 了，
        // 再拼一次就成了 "sub/a.md/a.md: …"（旧版这个前缀把路径拼重）。
        const dirChild = typeof e.isDirectory === 'function' && e.isDirectory()
        skipped.push(...r.skipped.map((s) => (dirChild ? `${e.name}/${s}` : s)))
      }
    }
    return { files, bytes, skipped }
  }
  if (!isFile(src)) return { files: 0, bytes: 0 }
  mkdirSync(dirname(dst), { recursive: true })
  const name = basename(src)
  if (isBinaryName(name) || !isTextName(name)) {
    copyFileSync(src, dst)
    return { files: 1, bytes: st.size }
  }
  const text = readFileSync(src, 'utf8')
  // 占位符还没配值就跳过：把 {{ROOT:work}} 字面量写进本机配置，插件读到会当成真实路径，
  // 报错比不写更难查（apply.ps1 里同一条不变式）。旧实现只在「单文件」分支做这个检查，
  // skills/ presets/ 这类目录源整棵直写，同一份内容作为文件被跳过、作为目录却被写坏。
  // 先展开、再看还剩哪些占位符（与 apply.ps1 的 Expand-TokenText → Get-MissingTokens 同序）。
  // 反过来判（先看文本里有没有占位符）会把能展开的正常文件也跳过 —— 实测 profile 快照里的
  // {{DSH_HOME}} 明明是能换的，却被当成「待确认路径」整份跳过，还原完 profile 里少文件。
  const out = expandTokenText(text, roots)
  const miss = missingTokens(out)
  if (miss.length > 0) return { files: 0, bytes: 0, skipped: [`${name}: 待确认路径 ${miss.join(', ')}`] }
  writeFileSync(dst, out, 'utf8')
  return { files: 1, bytes: Buffer.byteLength(out, 'utf8') }
}

/** 递归删除目录内容（保留目录本身）。失败静默：清理不该让同步失败。 */
export function clearDir(dir) {
  if (!existsSync(dir)) return
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name)
    try {
      if (e.isDirectory()) rmSync(full, { recursive: true, force: true })
      else rmSync(full, { force: true })
    } catch { /* 占用中的文件留给下一次 */ }
  }
}

/** 两个目录的内容是否一致（按相对路径 + 文本去 CRLF 后的哈希）。 */
export function diffTrees(a, b) {
  const fa = new Map(walk(a).map((f) => [f.rel, f]))
  const fb = new Map(walk(b).map((f) => [f.rel, f]))
  const added = [], removed = [], changed = []
  for (const [rel] of fb) if (!fa.has(rel)) added.push(rel)
  for (const [rel] of fa) if (!fb.has(rel)) removed.push(rel)
  for (const [rel, f] of fa) {
    const g = fb.get(rel)
    if (!g) continue
    let same
    try {
      const sa = statSync(f.full), sb = statSync(g.full)
      same = sa.size === sb.size && fileHash(f.full) === fileHash(g.full)
    } catch { same = false }
    if (!same) changed.push(rel)
  }
  return { added, removed, changed, same: added.length === 0 && removed.length === 0 && changed.length === 0 }
}

/**
 * 本机客户端版本。
 *
 * 三种形态都要认（实测打包版三种都不在预期位置）：
 *   1. 解包版：resources/app/package.json
 *   2. 打包版：Electron 把 app.asar 当目录挂载 → resources/app.asar/dsh/package.json
 *      （**只有 Electron 主进程里才成立**；普通 node 里 statSync 会失败）
 *   3. 打包版兜底：直接按 asar 二进制头读 dsh/package.json
 *      —— 插件宿主虽然跑在 Electron 里，但某些调用路径（子进程、外部 node）
 *      拿不到 asar 挂载，必须有这条不依赖挂载的实现。
 */
export function readAppVersion(appRoot) {
  if (!appRoot) return ''
  // 0.6.49：resources 的位置随平台变（macOS 在 <root>/Contents/Resources），
  // 统一交给 platform.mjs —— 原来这里写死 <root>/resources，macOS 上恒为空，
  // 于是契约里的 appVersion 一直空着、版本校验形同虚设。
  return platformAppVersion(appRoot)
}

/** 直接从 asar 二进制里取 dsh/package.json 的 version（不依赖 asar 挂载）。 */
function readAsarPackageVersion(asarPath) {
  let fd = null
  try {
    if (!existsSync(asarPath)) return ''
    fd = openSync(asarPath, 'r')
    const head = Buffer.alloc(16)
    readSync(fd, head, 0, 16, 0)
    const headerSize = head.readUInt32LE(4)
    const jsonLen = head.readUInt32LE(12)
    if (jsonLen < 2 || jsonLen > 64 * 1024 * 1024) return ''
    const json = Buffer.alloc(jsonLen)
    readSync(fd, json, 0, jsonLen, 16)
    const header = JSON.parse(json.toString('utf8'))
    const entry = header?.files?.dsh?.files?.['package.json']
      || header?.files?.['package.json']
    if (!entry || entry.size == null || entry.offset == null) return ''
    const body = Buffer.alloc(Number(entry.size))
    readSync(fd, body, 0, Number(entry.size), 8 + headerSize + Number(entry.offset))
    const pkg = JSON.parse(body.toString('utf8'))
    return pkg && pkg.version ? String(pkg.version) : ''
  } catch {
    return ''
  } finally {
    if (fd !== null) { try { closeSync(fd) } catch { /* 忽略 */ } }
  }
}

/** Electron 版本（客户端根下的 version 文件；macOS 走 .app 内 Framework 的 Info.plist）。 */
export function readElectronVersion(appRoot) {
  return platformElectronVersion(appRoot)
}

function readJsonSafe(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

function writeJsonSafe(path, doc) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(doc, null, 2).replace(/\r\n/g, '\n') + '\n', 'utf8')
}

/**
 * 缓存的 Node 探测结果。
 *
 * 为什么要缓存：status 每次调用都要跑 walk + 探测，而 `hostNodeExe` /
 * `findGit` 会遍历盘符与 PATH 做 stat。实测 27 个盘符候选 × 2 个函数，
 * 每次调用几秒；面板打开、每 2 分钟复查都会触发，不缓存会拖垮 status。
 * 探测结果在本进程内不会变（客户端不换安装目录），所以缓存是安全的。
 */
let probeCache = null
let probeCacheKey = ''

/** 本地 .dsh 根目录（跨平台）。 */
export function localDshHome() {
  return resolveDshHome()
}

/** 探测本机环境（capture / status 都要用）。带进程内缓存。 */
export function probeLocal({ dshHome, appRoot, workspaceHome } = {}) {
  const home = dshHome || localDshHome()
  const ws = workspaceHome || defaultWorkspaceHome()
  const key = [home, appRoot || '', ws].join('|')
  if (probeCache && probeCacheKey === key) return probeCache
  const root = appRoot || appRootCandidates().find((p) => isAppRoot(p)) || ''
  const git = findGit()
  const node = hostNodeExe(root)
  probeCacheKey = key
  probeCache = {
    dshHome: home,
    appRoot: root,
    workspaceHome: ws,
    dshVersion: readAppVersion(root),
    electronVersion: readElectronVersion(root),
    os: process.platform,
    osFamily: platformFamily(),
    arch: process.arch,
    hostname: (() => { try { return hostname() } catch { return '' } })(),
    clientExe: clientExecutable(root),
    git,
    node,
    hasGit: Boolean(git),
    hasNode: Boolean(node),
  }
  return probeCache
}

/**
 * 抓取（本机 → 仓库）。
 *
 * 只负责「把本机的东西按仓库布局写出来」，不做 git 操作 ——
 * 与 PowerShell 版一致（sync.ps1 负责 git，这里负责内容）。
 *
 * 返回 { ok, changed:[], files, bytes, errors:[] }。
 */
/**
 * 一个「槽」（插件数据槽 / 额外路径目录）的镜像：按规则过滤 → 拷进仓库 → 删掉本机已经不存在的。
 *
 * 规则用的是 runtime/extra-rules.mjs（与面板、与 PowerShell 同一份）：
 * 单文件上限、排除通配、凭据（名字 + 内容）、符号链接不跟。
 */
function mirrorSlotInto({ srcRoot, dstRoot, cfg, roots, label }) {
  const out = { files: 0, bytes: 0, changed: [], errors: [], notes: [] }
  const wanted = new Map()
  for (const f of walk(srcRoot)) {
    let st
    try { st = statSync(f.full) } catch { continue }
    const why = extraSkipReason(f.rel, st.size, cfg)
    if (why === 'too-big') { out.notes.push(`${label}/${f.rel}: 超过单文件上限，未进仓库`); continue }
    if (why) continue
    if (looksSecretFile(f.full, f.rel)) { out.notes.push(`${label}/${f.rel}: 像是凭据文件，已跳过`); continue }
    wanted.set(f.rel, { full: f.full, size: st.size })
  }
  for (const [rel, info] of wanted) {
    const dst = join(dstRoot, ...rel.split('/'))
    try {
      mkdirSync(dirname(dst), { recursive: true })
      // copyWithTokens 自己会按「归一化后的内容」比对，相同就不写并返回 files:0
      const w = copyWithTokens(info.full, dst, roots)
      if (w.files > 0) {
        out.files += w.files
        out.bytes += w.bytes
        out.changed.push(`${label}/${rel}`)
      }
    } catch (e) {
      out.errors.push(`${label}/${rel}: ${(e && e.message) || e}`)
    }
  }
  // 镜像删除：本机已经没有的，仓库里也删（否则换机会把删掉的文件铺回来）
  for (const f of walk(dstRoot)) {
    if (wanted.has(f.rel)) continue
    try {
      rmSync(f.full, { force: true })
      out.changed.push(`${label}/${f.rel}（删除）`)
    } catch (e) {
      out.errors.push(`删除 ${label}/${f.rel} 失败：${(e && e.message) || e}`)
    }
  }
  return out
}


/** 插件数据组（<DshHome> 一级目录，跳过规则里的系统目录与隐藏目录）。 */
function capturePluginData({ repoRoot, dshHome, cfg, scope, roots }) {
  const dstRoot = join(repoRoot, 'plugin-data')
  const result = { files: 0, bytes: 0, changed: [], errors: [], notes: [] }
  if (!cfg || cfg.pluginData.enabled === false) {
    result.notes.push('插件数据：已在 config-sync-extra.json 里关闭（pluginData.enabled=false），跳过')
    return result
  }
  mkdirSync(dstRoot, { recursive: true })
  const slots = []
  for (const slot of listPluginDataSlots(dshHome, cfg)) {
    if (!scopeItemEnabled(scope, 'plugin-data', slot.id)) {
      result.notes.push(`插件数据 ${slot.id}: 未勾选`)
      skipScopedItem(scope, repoRoot, `plugin-data/${slot.id}`, result.notes, dshHome)
      continue
    }
    const r = mirrorSlotInto({ srcRoot: slot.src, dstRoot: join(dstRoot, slot.id), cfg, roots, label: `plugin-data/${slot.id}` })
    result.files += r.files
    result.bytes += r.bytes
    result.changed.push(...r.changed)
    result.errors.push(...r.errors)
    result.notes.push(...r.notes)
    slots.push({ id: slot.id, src: toTokenText(slot.src, roots) })
  }
  // manifest 不写时间戳：写了每次抓取都会产生假改动
  const text = JSON.stringify({ version: 1, slots }, null, 2)
  const mp = join(dstRoot, 'manifest.json')
  let before = ''
  try { before = readFileSync(mp, 'utf8') } catch { /* 没有就写 */ }
  if (before !== text) {
    writeFileSync(mp, text, 'utf8')
    result.changed.push('plugin-data/manifest.json')
  }
  return result
}

/** 额外路径组（用户在面板里自己填的文件 / 目录）。 */
function captureExtraPaths({ repoRoot, dshHome, cfg, scope, roots }) {
  const dstRoot = join(repoRoot, 'extra')
  const result = { files: 0, bytes: 0, changed: [], errors: [], notes: [] }
  if (!cfg || cfg.extra.enabled === false) {
    result.notes.push('额外路径：已在 config-sync-extra.json 里关闭（extra.enabled=false），跳过')
    return result
  }
  const paths = (cfg.extra && cfg.extra.paths) || []
  if (!paths.length) { result.notes.push('额外路径：没有登记任何路径'); return result }
  mkdirSync(dstRoot, { recursive: true })
  for (const p of paths) {
    if (!scopeItemEnabled(scope, 'extra', p.id)) {
      result.notes.push(`额外路径 ${p.id}: 未勾选`)
      skipScopedItem(scope, repoRoot, `extra/${p.id}`, result.notes, dshHome)
      continue
    }
    if (!existsSync(p.src)) { result.notes.push(`额外路径本机不存在，跳过：${p.src}`); continue }
    const isDir = isDir2(p.src)
    const label = `extra/${p.id}`
    if (!toTokenText(p.src, roots).includes('{{')) {
      result.notes.push(`额外路径不在已知根下（换机可能对不上）：${p.src}`)
    }
    if (isDir) {
      const r = mirrorSlotInto({ srcRoot: p.src, dstRoot: join(dstRoot, p.id), cfg, roots, label })
      result.files += r.files
      result.bytes += r.bytes
      result.changed.push(...r.changed)
      result.errors.push(...r.errors)
      result.notes.push(...r.notes)
    } else {
      if (looksSecretFile(p.src, basename(p.src))) { result.notes.push(`额外路径 ${p.id}: 像凭据文件，已跳过`); continue }
      const ext = p.src.includes('.') ? p.src.slice(p.src.lastIndexOf('.')) : ''
      const dst = join(dstRoot, `${p.id}${ext}`)
      try {
        const st = statSync(p.src)
        const same = existsSync(dst) && fileHash(p.src) === fileHash(dst)
        if (!same) {
          mkdirSync(dirname(dst), { recursive: true })
          copyWithTokens(p.src, dst, roots)
          result.files += 1
          result.bytes += st.size
          result.changed.push(`${label}${ext}`)
        }
      } catch (e) {
        result.errors.push(`${label}: ${(e && e.message) || e}`)
      }
    }
  }
  return result
}

function isDir2(p) { try { return statSync(p).isDirectory() } catch { return false } }

/**
 * 云端共享备份：Windows / macOS / Linux 共用**同一份**配置文件，不再按平台分区：
 *
 *   profile/package.json、profile/cordis.patch.yml、profile/models.yml、profile/host-contract.json
 *   prompt/AGENTS.md、settings/dsh-workspaces.json ...
 *
 * 路径/命令等跨系统差异在**拉取时**由 runtime/porting.mjs 翻译成本机形态（Windows 侧 PowerShell
 * 同样读写根目录这份）；模型列表、提示词、补丁等在所有平台之间共用一份、互相覆盖。
 *
 * 兼容旧版按平台分区的仓库：profile/<platform>/、prompt/<platform>/AGENTS.md、
 * settings/<platform>/<laned> 仍可读；与本机共享根布局并存时取最后修改时间更新的一份。
 * 首次 capture 写出共享根布局后会清理旧分区（并把云端旧副本入删除队列）。
 */
const PLATFORM_LANE = process.platform
const LEGACY_LANES = ['darwin', 'linux', 'win32']

/** 旧的平台分区路径：profile/package.json → profile/darwin/package.json */
function legacyLanePathOf(rel, lane) {
  const i = String(rel).indexOf('/')
  if (i < 0) return `${lane}/${rel}`
  return `${rel.slice(0, i)}/${lane}/${rel.slice(i + 1)}`
}

/** 一个共享文件在仓库里的候选位置：共享根 + 兼容旧版的各平台分区。 */
function candidateRepoRels(rel) {
  const out = [rel]
  const i = rel.indexOf('/')
  const group = i < 0 ? rel : rel.slice(0, i)
  const leaf = i < 0 ? '' : rel.slice(i + 1)
  const laned = group === 'profile'
    || rel === 'prompt/AGENTS.md'
    || (group === 'settings' && LANED_SETTINGS.has(leaf))
  if (!laned || !LEGACY_LANES.includes(PLATFORM_LANE)) return out
  // 只兼容本平台旧分区，不跨读别的平台：别的平台旧分区可能指向本机不存在的路径。
  out.push(legacyLanePathOf(rel, PLATFORM_LANE))
  return out
}

/** 多个仓库相对路径中取最后修改时间最新的一个（时间相同偏向靠前的共享根）。 */
function pickNewestRepoFile(repoRoot, rels) {
  let best = null
  for (const rel of rels) {
    const abs = join(repoRoot, fromRepoPath(rel))
    let mtimeMs = 0
    try { mtimeMs = statSync(abs).mtimeMs } catch { continue }
    if (!best || mtimeMs > best.mtimeMs) best = { rel, abs, mtimeMs }
  }
  return best
}

/**
 * 读共享文件：共享根优先，与旧平台分区并存时取更新的一份。
 * 返回 { rel, lane } 或 null。
 */
function pickRepoRel(repoRoot, rel) {
  const best = pickNewestRepoFile(repoRoot, candidateRepoRels(rel))
  return best ? { rel: best.rel, lane: best.rel !== rel } : null
}

/**
 * cordis.patch.yml 是个混合文件：模型 provider / model 清单 / 默认模型是「跨机器该一致」的共享配置，
 * shell 路由与可执行体路径是「必须各机器独立」的机器配置。早先整份按平台分区，把模型也一起隔开了 ——
 * 实测 Windows 有 7 个 provider / 48 个 model，Mac 只有 3 个 / 17 个，拉取永远拿不到对方的模型。
 *
 * 现在按条目拆：下面这两个 id 抽进共享区 profile/models.yml（不分平台），其余留在共享 profile/cordis.patch.yml。
 * 合并语义是「整份覆盖」：共享区那份直接替换本机对应条目，不做并集（用户明确要求互相覆盖）。
 */
const SHARED_PATCH_IDS = new Set(['llm-pi-ai', 'agent-default-model'])
const SHARED_PATCH_REL = 'profile/models.yml'

/**
 * 把 patch 文本按顶层 `- id:` 切成块。不引 YAML 解析器（零依赖约束）：
 * DSH 的 patch 就是一个顶层列表，条目边界固定在行首 `- id:`，按行切足够且不会误伤缩进内容。
 * 返回 { preamble, entries: [{ id, text }] }；preamble 是第一个条目之前的注释头。
 */
export function splitPatchEntries(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n')
  const preamble = []
  const entries = []
  let cur = null
  for (const line of lines) {
    // 顶层列表项（列首 "- "）都是独立 patch 块：既包括 - id: 覆盖项，也包括 - insert: 追加块。
    // 缩进的子行（如 insert 下 4 空格的 - id:、config 下更深缩进的 - id:）绝不作边界。
    if (/^-\s/.test(line)) {
      if (cur) entries.push({ id: cur.id, kind: cur.kind, text: cur.lines.join('\n').replace(/\s+$/, '') })
      const m = /^- id:\s*(.+?)\s*$/.exec(line)
      const id = m ? m[1] : ''
      const kind = id ? 'row' : (/^-\s*insert\s*:/.test(line) ? 'insert' : 'other')
      cur = { id, kind, lines: [line] }
    } else if (cur) cur.lines.push(line)
    else preamble.push(line)
  }
  if (cur) entries.push({ id: cur.id, kind: cur.kind, text: cur.lines.join('\n').replace(/\s+$/, '') })
  return { preamble: preamble.join('\n'), entries }
}

/** 拆出共享条目与机器条目。同 id 多次出现时全部归到同一侧，保持原顺序。 */
export function partitionPatch(text) {
  const { preamble, entries } = splitPatchEntries(text)
  const shared = entries.filter((e) => SHARED_PATCH_IDS.has(e.id))
  const machine = entries.filter((e) => !SHARED_PATCH_IDS.has(e.id))
  return { preamble, shared, machine }
}

/** 拼回一份 patch：机器条目在前（保持本机顺序），共享条目追加在后（后写的生效）。 */
export function composePatch(preamble, machineEntries, sharedText) {
  const head = String(preamble || '').trim()
  const parts = []
  if (head) parts.push(head)
  for (const e of machineEntries) parts.push(String(e.text || '').replace(/\s+$/, ''))
  const shared = String(sharedText || '').trim()
  if (shared) parts.push(shared)
  return parts.join('\n\n') + '\n'
}

/**
 * 解析一个顶层 `- insert:` 块的直接子条目（按最小缩进识别直接行，更深缩进的 config 列表不被切开）。
 */
export function parseInsertBlockRows(blockText) {
  const lines = String(blockText || '').replace(/\r\n/g, '\n').split('\n')
  let minIndent = Infinity
  for (const l of lines) {
    const m = /^(\s+)-\s+/.exec(l)
    if (m) minIndent = Math.min(minIndent, m[1].length)
  }
  if (!Number.isFinite(minIndent)) return { headerText: String(blockText || '').replace(/\s+$/, ''), rows: [] }
  const header = []
  const rowsLines = []
  let cur = null
  let seenRow = false
  for (const l of lines) {
    const m = /^(\s*)-\s+/.exec(l)
    if (m && m[1].length === minIndent) {
      seenRow = true
      cur = [l]
      rowsLines.push(cur)
    } else if (!seenRow) header.push(l)
    else if (cur) cur.push(l)
  }
  const idRe = new RegExp('^ {' + (minIndent + 2) + '}id:\\s*(.+?)\\s*$')
  const rows = []
  for (const ls of rowsLines) {
    const text = ls.join('\n').replace(/\s+$/, '')
    let id = ''
    const m0 = /^\s*-\s*id:\s*(.+?)\s*$/.exec(ls[0] || '')
    if (m0) id = m0[1]
    else {
      for (const sub of ls.slice(1)) {
        const ms = idRe.exec(sub)
        if (ms) { id = ms[1]; break }
      }
    }
    const key = id ? `id:${id}` : `txt:${text.replace(/\s+/g, ' ').trim()}`
    rows.push({ id, text, key })
  }
  return { headerText: header.join('\n').replace(/\s+$/, ''), rows }
}

/**
 * 普通 apply 分支的机器段合并（issue #40）：
 * - 共享模型段照旧整份覆盖本机模型段（不做并集）；
 * - 普通 `- id:` 机器覆盖项仍以仓库为准，但会被替换掉的**本机独有非 insert 条目**以 id 清单返回显式告警；
 * - **纯增量 `- insert:` 块里的本机独有子条目（如 MCP 定义）按子条目 id 默认保留不丢**（去重且幂等）。
 */
export function mergeMachinePatchForApply({ repoPatch = '', localPatch = '', sharedModels = '' } = {}) {
  const rp = partitionPatch(repoPatch)
  const lp = partitionPatch(localPatch)
  const sharedText = String(sharedModels || '').trim() ? String(sharedModels) : rp.shared.map((e) => e.text).join('\n\n')
  const repoInsertKeys = new Set()
  for (const b of rp.machine) {
    if (b.kind === 'insert') for (const r of parseInsertBlockRows(b.text).rows) repoInsertKeys.add(r.key)
  }
  const repoBlockNorms = new Set(rp.machine.map((b) => String(b.text || '').replace(/\s+/g, ' ').trim()))
  const repoMachineIds = new Set(rp.machine.filter((b) => b.id).map((b) => b.id))

  const mergedMachine = rp.machine.map((b) => ({ id: b.id, kind: b.kind, text: b.text }))
  const seenKeptKeys = new Set()
  const keptInsertIds = []
  let keptInsertCount = 0
  const removedLocalIds = []
  const seenRemovedIds = new Set()

  for (const lb of lp.machine) {
    if (lb.kind === 'insert') {
      const p = parseInsertBlockRows(lb.text)
      if (p.rows.length === 0) {
        if (!repoBlockNorms.has(String(lb.text || '').replace(/\s+/g, ' ').trim())) {
          mergedMachine.push({ id: '', kind: 'insert', text: lb.text })
        }
        continue
      }
      const keepRows = []
      for (const r of p.rows) {
        if (repoInsertKeys.has(r.key) || seenKeptKeys.has(r.key)) continue
        seenKeptKeys.add(r.key)
        keepRows.push(r)
      }
      if (keepRows.length) {
        const body = keepRows.map((r) => r.text).join('\n')
        const text = (p.headerText ? p.headerText + '\n' : '') + body
        mergedMachine.push({ id: '', kind: 'insert', text })
        keptInsertCount += keepRows.length
        for (const r of keepRows) if (r.id) keptInsertIds.push(r.id)
      }
    } else if (lb.id && !repoMachineIds.has(lb.id)) {
      if (!seenRemovedIds.has(lb.id)) {
        seenRemovedIds.add(lb.id)
        removedLocalIds.push(lb.id)
      }
    }
  }
  const text = composePatch(rp.preamble || lp.preamble, mergedMachine, sharedText).replace(/\r\n/g, '\n')
  return { text, keptInsertCount, keptInsertIds, removedLocalIds }
}

/**
 * 跨平台拉取时合并 cordis.patch.yml：
 * - 以本机现有条目为底（保留本机独有的条目、无法移植的条目保留本机版本）；
 * - 另一套系统那份能通过路径翻译、且本机确实有对应内置/已安装插件的条目覆盖进来；
 * - 翻译时路径缺失（D:\\xxx 找不到对应物）、外部插件本机没装、没有 name 且本机也没这个 id 的条目一律跳过并说明；
 * - 共享模型条目用云端最新的 profile/models.yml（已翻译）追加在最后。
 */
export function mergeForeignPatch({ localPatch = '', foreignPatch = '', sharedModels = '', ctx, depNames = [] } = {}) {
  const localParts = partitionPatch(localPatch)
  const foreignParts = partitionPatch(foreignPatch)
  const depsSet = new Set((depNames || []).map(String))
  const localIds = new Set(localParts.machine.filter((e) => e.id).map((e) => e.id))
  const replaced = new Map()
  const appended = []
  const skippedEntries = []
  const localInsertKeys = new Set()
  for (const lb of localParts.machine) {
    if (lb.kind === 'insert') for (const r of parseInsertBlockRows(lb.text).rows) localInsertKeys.add(r.key)
  }
  for (const e of foreignParts.machine) {
    if (!e.id) {
      if (e.kind !== 'insert') continue
      const fp = parseInsertBlockRows(e.text)
      const addRows = fp.rows.filter((r) => !localInsertKeys.has(r.key))
      for (const r of addRows) localInsertKeys.add(r.key)
      if (addRows.length) {
        const hdr = fp.headerText
        const body = addRows.map((r) => r.text).join('\n')
        appended.push((hdr ? hdr + '\n' : '') + body)
      }
      continue
    }
    const tr = translatePortableText(e.text, ctx)
    const tokenMiss = missingTokens(tr.text)
    if (tr.misses.length || tokenMiss.length) {
      const why = tokenMiss.length ? `含未确认占位符 ${tokenMiss.slice(0, 3).join('、')}` : `${tr.misses.length} 处路径在本机找不到对应物（${tr.misses[0]}）`
      skippedEntries.push(`patch ${e.id}: ${why}，保留本机同 id 条目`)
      continue
    }
    const nameMatch = /^  name:\s*(.+?)\s*$/m.exec(e.text)
    const name = nameMatch ? nameMatch[1].replace(/^['"]|['"]$/g, '') : ''
    const allowed = name
      ? (name.startsWith('@deepseek-ai/') || depsSet.has(name) || localIds.has(e.id))
      : localIds.has(e.id)
    if (!allowed) {
      skippedEntries.push(`patch ${e.id}: 本机没有对应的插件/条目（${name || '无 name'}），跳过`)
      continue
    }
    if (localIds.has(e.id)) replaced.set(e.id, tr.text)
    else appended.push(tr.text)
  }
  const machine = []
  const usedReplaced = new Set()
  for (const e of localParts.machine) {
    if (replaced.has(e.id)) {
      if (usedReplaced.has(e.id)) continue
      usedReplaced.add(e.id)
      machine.push({ id: e.id, text: replaced.get(e.id) })
    } else machine.push(e)
  }
  for (const t of appended) {
    const id = (splitPatchEntries(t).entries[0] || {}).id || ''
    machine.push({ id, text: t })
  }
  const sharedTrim = sharedModels && String(sharedModels).trim() ? String(sharedModels).trim() : ''
  const sharedBad = Boolean(sharedTrim && missingTokens(sharedTrim).length)
  if (sharedBad) skippedEntries.push('models: 共享 models 段含未确认占位符，保留本机模型段')
  const shared = (!sharedBad && sharedTrim) ? sharedTrim : localParts.shared.map((e) => e.text).join('\n\n')
  const text = composePatch(localParts.preamble || foreignParts.preamble, machine, shared)
  return { text, skippedEntries, replaced: [...usedReplaced], appended: appended.length }
}

/** 这些设置文件里写着绝对路径（工作区根），云端同样只存一份，拉取时按本机路径移植。 */
const LANED_SETTINGS = new Set(['dsh-workspaces.json', 'dsh-qq-workspaces.json', 'workspace-archives.json'])

/** 本地源码插件打包时跳过的目录段（与 capture.ps1 的 $skipSegs 一致）。 */
const LOCAL_PLUGIN_SKIP_SEGS = new Set(['.git', 'node_modules', 'releases', '.cache'])

/**
 * 本地源码插件（profile 里 `link:` 指向的那几个目录）→ `local-plugins/<名字>.zip`。
 *
 * 为什么打包而不是拷目录：换台机器的路径肯定不同，`link:` 是绝对路径；
 * 打成 zip 之后对方解出来自己重新 link。Windows 侧用 Expand-Archive 解，所以必须是 zip。
 */
function captureLocalPlugins({ repoRoot, profileDir, dshHome, scope }) {
  const dstRoot = join(repoRoot, 'local-plugins')
  const result = { files: 0, bytes: 0, changed: [], errors: [], notes: [] }
  const pkgPath = join(profileDir, 'package.json')
  let deps = null
  try { deps = JSON.parse(readFileSync(pkgPath, 'utf8')).dependencies } catch { deps = null }
  if (!deps || typeof deps !== 'object') { result.notes.push('本机 profile 没有 package.json.dependencies，跳过本地插件'); return result }
  const links = []
  for (const [name, spec] of Object.entries(deps)) {
    const raw = String(spec || '')
    if (!raw.startsWith('link:')) continue
    const target = raw.slice(5)
    const abs = isAbsolute(target) ? target : join(profileDir, target)
    links.push({ name, abs, dirName: basename(abs) })
  }
  if (!links.length) { result.notes.push('本机没有 link: 形式的本地源码插件'); return result }
  mkdirSync(dstRoot, { recursive: true })
  const kept = new Set()
  for (const link of links) {
    if (!scopeItemEnabled(scope, 'local-plugins', link.dirName)) {
      result.notes.push(`本地插件 ${link.dirName}: 未勾选`)
      skipScopedItem(scope, repoRoot, `local-plugins/${link.dirName}.zip`, result.notes, dshHome)
      continue
    }
    if (!existsSync(link.abs)) { result.notes.push(`link 目标不存在，跳过：${link.abs}`); continue }
    kept.add(`${link.dirName}.zip`)
    const entries = []
    for (const f of walk(link.abs)) {
      const segs = f.rel.split('/')
      if (segs.some((seg) => LOCAL_PLUGIN_SKIP_SEGS.has(seg.toLowerCase()))) continue
      if (looksSecretFile(f.full, f.rel)) { result.notes.push(`本地插件 ${link.dirName} 跳过含凭据的文件：${f.rel}`); continue }
      try { entries.push({ name: `${link.dirName}/${f.rel}`, data: readFileSync(f.full), mtime: statSync(f.full).mtime }) } catch { /* 读不了的跳过 */ }
    }
    if (!entries.some((e) => e.name === `${link.dirName}/package.json`)) {
      result.errors.push(`本地插件 ${link.dirName}: 打包结果里没有 ${link.dirName}/package.json（跳过，避免换机解出坏目录）`)
      continue
    }
    const zip = zipBuild(entries)
    const dst = join(dstRoot, `${link.dirName}.zip`)
    let same = false
    // 比的是「要写下去的字节」：fileHash 对二进制按 sha256 算，这里也必须用 sha256（早先写了 sha1，永远不相等）
    try { same = existsSync(dst) && fileHash(dst) === createHash('sha256').update(zip).digest('hex') } catch { same = false }
    if (!same) {
      writeFileSync(dst, zip)
      result.changed.push(`local-plugins/${link.dirName}.zip`)
      result.files += 1
      result.bytes += zip.length
    }
    // 旧版发过 .tgz，留着会被另一台机器当成另一份插件
    const staleTgz = join(dstRoot, `${link.dirName}.tgz`)
    if (existsSync(staleTgz)) { try { rmSync(staleTgz, { force: true }); result.changed.push(`local-plugins/${link.dirName}.tgz（删除）`) } catch { /* 删不掉不影响 */ } }
  }
  // 镜像：当前 profile 里已经没有的 link 目标，其 zip 也删
  let names = []
  try { names = readdirSync(dstRoot, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name) } catch { names = [] }
  for (const name of names) {
    if (kept.has(name)) continue
    try { rmSync(join(dstRoot, name), { force: true }); result.changed.push(`local-plugins/${name}（删除）`) } catch { /* 忽略 */ }
  }
  return result
}

/** 工作区槽名：标题去掉 Windows 非法字符（与 capture.ps1 的 Get-SlotName 一致）。 */
function workspaceSlotName(title, id) {
  let s = String(title || '').trim() || String(id || '')
  s = s.replace(/[\\/:*?<>|]/g, '_').trim().replace(/\.+$/, '')
  return s || String(id || '')
}

/**
 * 工作区登记表（0.6.49 起 macOS/Linux 也同步）。
 *
 * **只同步登记表，不搬工作区里的文件树** —— 实测这台机器 5 个登记工作区里 `~/projects` 就 1.9 GB，
 * 全搬进 git 仓库等于把 NAS 当网盘用，且推送一次要很久。登记表本身才是跨机要看的东西：
 * 有哪些工作区、各自在哪、挂哪些会话、哪个是默认。
 * 本机 DSH 自己会维护 `storages/workspace.json`，所以 apply 侧**不覆盖**它，只写一份旁路文件供参考。
 */
function captureWorkspaceRegistry({ repoRoot, dshHome, scope, roots }) {
  const result = { files: 0, bytes: 0, changed: [], errors: [], notes: [] }
  let reg = null
  try { reg = JSON.parse(readFileSync(join(dshHome, 'storages', 'workspace.json'), 'utf8')) } catch { reg = null }
  const table = reg && reg.tables && reg.tables.workspaces
  if (!table || typeof table !== 'object') {
    result.notes.push('本机没有工作区登记表（storages/workspace.json），跳过')
    return result
  }
  const list = []
  const usedSlots = new Map()
  for (const [id, w] of Object.entries(table)) {
    if (!w || typeof w !== 'object') continue
    if (!scopeItemEnabled(scope, 'workspace', id)) {
      result.notes.push(`工作区 ${id}: 未勾选`)
      const title0 = typeof w.title === 'string' && w.title ? w.title : id
      skipScopedItem(scope, repoRoot, `workspace/${workspaceSlotName(title0, id)}`, result.notes, dshHome)
      continue
    }
    const title = typeof w.title === 'string' && w.title ? w.title : id
    let slot = workspaceSlotName(title, id)
    if (usedSlots.has(slot)) slot = workspaceSlotName(id, id)
    let n = 1
    while (usedSlots.has(slot)) { slot = `${workspaceSlotName(title, id)}-${n}`; n += 1 }
    usedSlots.set(slot, true)
    const ids = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : [])
    list.push({
      id,
      title,
      slot,
      path: typeof w.path === 'string' ? toTokenText(w.path, roots) : '',
      sessionIds: ids(w.sessionIds),
      archivedSessionIds: ids(w.archivedSessionIds),
      pinnedSessionIds: ids(w.pinnedSessionIds),
      createdAt: typeof w.createdAt === 'string' ? w.createdAt : '',
      updatedAt: typeof w.updatedAt === 'string' ? w.updatedAt : '',
      // 本机这条工作区占多少地方 —— 面板据此提醒「这组只同步登记表，不搬文件」
      localFiles: countFilesQuick(w.path),
    })
  }
  list.sort((a, b) => a.id.localeCompare(b.id))
  const g = reg.global || {}
  const manifest = {
    unit: { name: 'dsh-workspace-sync', version: 1 },
    mode: 'registry-only',
    workspaces: list,
    global: {
      initialized: true,
      defaultWorkspaceId: typeof g.defaultWorkspaceId === 'string' ? g.defaultWorkspaceId : '',
      workspaceIds: list.map((x) => x.id),
      archivedSessionIds: Array.isArray(g.archivedSessionIds) ? g.archivedSessionIds.filter((x) => typeof x === 'string' && x) : [],
      pinnedSessionIds: Array.isArray(g.pinnedSessionIds) ? g.pinnedSessionIds.filter((x) => typeof x === 'string' && x) : [],
    },
  }
  const text = JSON.stringify(manifest, null, 2) + '\n'
  const dst = join(repoRoot, 'workspace', 'workspace-registry.json')
  let before = ''
  try { before = readFileSync(dst, 'utf8') } catch { /* 新文件 */ }
  if (before !== text) {
    mkdirSync(dirname(dst), { recursive: true })
    writeFileSync(dst, text, 'utf8')
    result.changed.push('workspace/workspace-registry.json')
    result.files += 1
    result.bytes += Buffer.byteLength(text, 'utf8')
  }
  result.notes.push(`工作区登记表：${list.length} 个工作区（只同步登记表，不搬工作区文件）`)
  return result
}

/** 数一个目录里有多少文件（深度 3、上限 5000，只用来给面板显示体量，不做同步判断）。 */
function countFilesQuick(dir) {
  if (!dir || !existsSync(dir)) return 0
  let n = 0
  const visit = (d, depth) => {
    if (depth > 3 || n >= 5000) return
    let entries = []
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (n >= 5000) return
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) visit(join(d, e.name), depth + 1) } else if (e.isFile()) n += 1
    }
  }
  visit(dir, 0)
  return n
}

/**
 * 旧版按平台分区 → 单份共享布局的迁移。
 * 只有共享根已经写出对应文件时才删旧分区（profile/<lane>、prompt/<lane>、
 * settings/<lane>/<laned>），并把云端旧路径入删除队列，下次 push 清理；不会先删后写丢数据。
 */
function migrateLegacyLanes(repoRoot, dshHome, changed, skippedByScope, local, profileDir) {
  const removed = []
  const cleanup = (rel, opts = {}) => {
    const abs = join(repoRoot, fromRepoPath(rel))
    if (!existsSync(abs)) return
    try {
      // 记录被迁移的精确文件清单与替换目标：推送只在上传并回读验证这些目标后删除这些精确文件，
      // 并走独立迁移队列（不用 deleteCloud 用户队列，绝不在上传前删云端旧来源）。
      let filesRel = [rel]
      try { filesRel = walk(abs).map((f) => `${rel.replace(/\\/g, '/')}/${String(f.rel).replace(/\\/g, '/')}`) } catch { /* 单文件走默认 [rel] */ }
      const st = statSync(abs)
      if (st.isFile()) filesRel = [rel.replace(/\\/g, '/')]
      rmSync(abs, { recursive: true, force: true })
      addMigrationCleanup(dshHome, {
        rel: rel.replace(/\\/g, '/'),
        kind: opts.kind || (filesRel.length > 1 ? 'dir' : 'file'),
        lane: opts.lane || '',
        targets: opts.targets || [],
        files: filesRel,
      })
      removed.push(rel)
    } catch { /* 删不掉的下次再迁移 */ }
  }
  try {
    // 只清理本平台旧分区：别的平台的新版分区可能是尚未拉取的最新数据，留给那台机器自己迁移。
    const ownLanes = LEGACY_LANES.includes(PLATFORM_LANE) ? [PLATFORM_LANE] : []
    const cleanupLaneDir = (laneRel, localHasFile, buildOpts) => {
      const abs = join(repoRoot, fromRepoPath(laneRel))
      if (!existsSync(abs)) return
      let files = []
      try { files = walk(abs) } catch { return }
      for (const f of files) if (!localHasFile(f.rel)) return
      cleanup(laneRel, buildOpts ? buildOpts(files) : {})
    }
    for (const lane of ownLanes) {
      if (existsSync(join(repoRoot, 'profile', 'package.json'))) {
        cleanupLaneDir(`profile/${lane}`, (rel) => rel === 'host-contract.json'
          ? isFile(join(repoRoot, 'profile', 'host-contract.json'))
          : isFile(join(profileDir, fromRepoPath(rel))),
        (files) => ({
          kind: 'dir',
          targets: [...new Set(files.map((f) => `profile/${String(f.rel).replace(/\\/g, '/')}`))],
        }))
      }
    }
    // 共享根提示就绪（上方 capture 已把各平台旧分区提示并入空缺段）：把镜像里残留的各平台旧 prompt/<lane>/AGENTS.md
    // 单文件清掉并入云端删除队列，避免留在本地镜像里下次 WebDAV upload 又传回云端。只删该文件，不动分区目录里其他文件。
    const sharedPromptFile = join(repoRoot, 'prompt', 'AGENTS.md')
    let sharedPromptReady = false
    try { sharedPromptReady = isFile(sharedPromptFile) && readFileSync(sharedPromptFile, 'utf8').trim().length > 0 } catch { sharedPromptReady = false }
    if (sharedPromptReady) {
      for (const lane of ['darwin', 'win32', 'linux']) {
        const relPromptLane = `prompt/${lane}/AGENTS.md`
        const laneFileAbs = join(repoRoot, fromRepoPath(relPromptLane))
        if (!isFile(laneFileAbs)) continue
        cleanup(relPromptLane, { kind: 'prompt-lane', lane, targets: [`prompt/${relPromptLane.split('/').pop()}`] })
        try {
          const parentDir = dirname(laneFileAbs)
          if (existsSync(parentDir) && readdirSync(parentDir).length === 0) rmSync(parentDir, { recursive: true, force: true })
        } catch { /* 空目录清理失败可忽略 */ }
      }
    }
    for (const lane of ownLanes) {
      for (const id of LANED_SETTINGS) {
        const entry = SETTINGS_SOURCES.find((e) => e.id === id)
        const localSrc = entry ? settingsSourcePath(dshHome, profileDir, entry) : ''
        if (localSrc && isFile(localSrc) && existsSync(join(repoRoot, 'settings', id))) {
          cleanup(`settings/${lane}/${id}`, { kind: 'file', targets: [`settings/${id}`] })
        }
      }
      try {
        const d = join(repoRoot, 'settings', lane)
        if (existsSync(d) && readdirSync(d).length === 0) rmSync(d, { recursive: true, force: true })
      } catch { /* 忽略空目录清理失败 */ }
    }
  } catch { /* 迁移失败不挡本次 capture */ }
  if (removed.length) {
    for (const rel of removed) changed.push(`${rel}（旧平台分区，已迁移到共享备份）`)
    skippedByScope.push(`平台分区迁移：旧版分区已并入共享根布局并移除 ${removed.length} 项（${removed.slice(0, 3).join('、')}${removed.length > 3 ? ' 等' : ''}）；云端旧副本在推送上传并验证后清理`)
  }
}

export function capture({ repoRoot, dshHome, appRoot, workspaceHome, profileName = 'desktop' } = {}) {
  const local = probeLocal({ dshHome, appRoot, workspaceHome })
  // 用「用户确认过的根」（config-sync-roots.json）：自选目录必须变成 {{ROOT:x}}，
  // 否则会把本机绝对路径原样带进仓库，换机后对方文件指向一个不存在的目录。
  const roots = readSyncRoots(local.dshHome, local)
  // 读取写入契约前的旧仓库契约平台：未带分区标记的旧仓库提示按原产出平台归段，而不是误归本机平台。
  let priorRepoContractOs = '', priorRepoContractFamily = ''
  try {
    const c = JSON.parse(readFileSync(join(repoRoot, 'profile', 'host-contract.json'), 'utf8').replace(/^\uFEFF/, ''))
    if (c && typeof c === 'object') {
      priorRepoContractOs = typeof c.os === 'string' ? c.os : ''
      priorRepoContractFamily = typeof c.platformFamily === 'string' ? c.platformFamily : ''
    }
  } catch { /* 缺契约或损坏按未知处理 */ }
  const changed = []
  const errors = []
  let files = 0, bytes = 0

  const copy = (src, dstRel) => {
    try {
      if (!existsSync(src)) return
      const dst = join(repoRoot, fromRepoPath(dstRel))
      const r = isDir(src)
        ? copyWithTokens(src, dst, roots)
        : copyWithTokens(src, dst, roots)
      files += r.files
      bytes += r.bytes
      if (r.files > 0) changed.push(dstRel)
    } catch (e) {
      errors.push(`${dstRel}: ${e && e.message ? e.message : e}`)
    }
  }

  // 0) 同步内容勾选（与 PS 侧同语义）：没勾的组不抓，被排除的单项不抓。
  const scope = readSyncScope(local.dshHome)
  const skippedByScope = []
  const gated = (group) => !scopeGroupEnabled(scope, group)
  const gatedItem = (group, item) => !scopeItemEnabled(scope, group, item)

  // 1) profile：本机 profile 目录（必需组，钉死开启）
  const profileDir = join(local.dshHome, 'profiles', profileName)
  if (isDir(profileDir)) {
    // 云端只有一份共享备份（Windows / macOS / Linux 共用），跨系统路径差异在拉取时移植。
    copy(join(profileDir, 'package.json'), 'profile/package.json')
    // cordis.patch.yml 按条目拆：模型 provider / 默认模型进共享区 profile/models.yml，其余留在共享 profile/cordis.patch.yml。
    {
      const patchSrc = join(profileDir, 'cordis.patch.yml')
      if (existsSync(patchSrc)) {
        try {
          const raw = readFileSync(patchSrc, 'utf8')
          const parts = partitionPatch(raw)
          const machineText = composePatch(parts.preamble, parts.machine, '')
          const sharedText = parts.shared.length ? parts.shared.map((e) => e.text).join('\n\n') + '\n' : ''
          const writeIfChanged = (rel, text) => {
            const dst = join(repoRoot, fromRepoPath(rel))
            let before = ''
            try { before = readFileSync(dst, 'utf8') } catch { /* 新文件 */ }
            if (before === text) return
            mkdirSync(dirname(dst), { recursive: true })
            writeFileSync(dst, text, 'utf8')
            changed.push(rel)
          }
          writeIfChanged('profile/cordis.patch.yml', toTokenText(machineText, roots).replace(/\r\n/g, '\n'))
          if (sharedText) writeIfChanged(SHARED_PATCH_REL, toTokenText(sharedText, roots).replace(/\r\n/g, '\n'))
        } catch (e) {
          errors.push(`profile/cordis.patch.yml: ${(e && e.message) || e}`)
        }
      }
    }
    copy(join(profileDir, 'package-lock.json'), 'profile/package-lock.json')
    copy(join(profileDir, 'pnpm-lock.yaml'), 'profile/pnpm-lock.yaml')
    // 0.6.49 补：`cordis.yml` 是「哪些插件开着」的名单、`pnpm-workspace.yaml` 是 hoisted 布局，
    // 两者丢了换台机器就不是同一套插件。Windows 版一直抓这两个（capture.ps1 的 profile 文件表）。
    copy(join(profileDir, 'cordis.yml'), 'profile/cordis.yml')
    copy(join(profileDir, 'pnpm-workspace.yaml'), 'profile/pnpm-workspace.yaml')
  }

  // 1.2) 插件设置与工作流（14 个插件各自的配置文件；散落在 <DshHome> 树里，不能整目录抓）
  if (gated('settings')) skipScopedGroup(scope, repoRoot, 'settings', skippedByScope, local.dshHome)
  else {
    try {
      let wrote = 0
      for (const entry of SETTINGS_SOURCES) {
        if (gatedItem('settings', entry.id)) {
          // 共享根 + 兼容旧版的平台分区都入队，否则排除了、旧分区那份仍留在云端。
          const rels = LANED_SETTINGS.has(entry.id)
            ? [`settings/${entry.id}`, ...LEGACY_LANES.map((lane) => `settings/${lane}/${entry.id}`)]
            : [`settings/${entry.id}`]
          for (const rel of rels) skipScopedItem(scope, repoRoot, rel, skippedByScope, local.dshHome)
          continue
        }
        const src = settingsSourcePath(local.dshHome, profileDir, entry)
        if (!existsSync(src)) continue
        const setDir = join(repoRoot, 'settings')
        if (looksSecretFile(src, entry.id)) {
          const stale = join(setDir, entry.id)
          if (existsSync(stale)) { try { rmSync(stale, { force: true }); changed.push(`settings/${entry.id}（含凭据，已从仓库移除）`) } catch { /* 删不掉不影响其余 */ } }
          skippedByScope.push(`settings/${entry.id}: 含令牌/凭据，已跳过（仓库里若有旧副本同时移除）`)
          continue
        }
        {
          const text = zeroVolatileFields(readFileSync(src, 'utf8'), entry.id)
          const out = toTokenText(text, roots).replace(/\r\n/g, '\n')
          const dst = join(setDir, entry.id)
          let before = ''
          try { before = readFileSync(dst, 'utf8') } catch { /* 新文件 */ }
          if (before !== out) {
            mkdirSync(dirname(dst), { recursive: true })
            writeFileSync(dst, out, 'utf8')
            changed.push(`settings/${entry.id}`)
            wrote += 1
          }
          files += 1
        }
      }
      if (wrote === 0) skippedByScope.push('settings: 本机没有需要同步的插件设置文件（或全部无变化）')
    } catch (e) {
      errors.push(`settings: ${(e && e.message) || e}`)
    }
  }

  // 1.5) 执行体：把 Node 引擎写进仓库根（Windows 版一直这么干，POSIX 之前漏了）
  try {
    const wrote = ensureRepoRunner(repoRoot)
    for (const name of wrote) changed.push(name)
  } catch (e) {
    errors.push(`runner: ${e && e.message ? e.message : e}`)
  }

  // 2) 契约与共享启动配置放一起（profile/host-contract.json），记录实际产出版本与平台。
  try {
    if (isFile(join(profileDir, 'package.json')) && isFile(join(repoRoot, fromRepoPath('profile/package.json')))) {
      // 读不到版本也要写空值，不能让上一次的版本误为本次启动快照背书。
      const text = contractText(buildContract(local))
      const contractDst = join(repoRoot, fromRepoPath('profile/host-contract.json'))
      let before = ''
      try { before = readFileSync(contractDst, 'utf8') } catch { /* 没有就写 */ }
      if (before !== text) {
        mkdirSync(dirname(contractDst), { recursive: true })
        writeFileSync(contractDst, text, 'utf8')
        changed.push('profile/host-contract.json')
      }
    }
  } catch (e) {
    errors.push(`host-contract: ${e && e.message ? e.message : e}`)
  }

  // 3) 提示词 / 技能 / 预设（逐组、逐项按勾选门控）
  if (gated('prompt')) skipScopedGroup(scope, repoRoot, 'prompt', skippedByScope, local.dshHome)
  else {
    if (gatedItem('prompt', 'AGENTS.md')) {
      for (const rel of ['prompt/AGENTS.md', ...LEGACY_LANES.map((lane) => `prompt/${lane}/AGENTS.md`)]) skipScopedItem(scope, repoRoot, rel, skippedByScope, local.dshHome)
    }
    // 共享 AGENTS.md 按平台分区共存：推送只更新本机平台段（通用段在本机已结构化时同步），保留对方平台段。
    else {
      const srcPrompt = join(local.dshHome, 'AGENTS.md')
      if (isFile(srcPrompt)) {
        try {
          const dstRel = 'prompt/AGENTS.md'
          const dst = join(repoRoot, fromRepoPath(dstRel))
          const rawLocal = readFileSync(srcPrompt, 'utf8')
          if (hasSecretLeak('AGENTS.md', rawLocal)) {
            skippedByScope.push('prompt/AGENTS.md: 含凭据/密钥特征，已跳过抓取（仓库已有副本未动）')
          } else {
            const localToken = toTokenText(rawLocal, roots).replace(/\r\n/g, '\n')
            const repoExisting = isFile(dst) ? readFileSync(dst, 'utf8').replace(/^\uFEFF/, '') : ''
            const localOs = local.os || PLATFORM_LANE
            const repoPlat = inferPromptSourcePlatform(repoExisting, priorRepoContractOs, priorRepoContractFamily, localOs)
            const legacyPrompts = {}
            for (const lane of ['darwin', 'win32', 'linux']) {
              const laneFile = join(repoRoot, 'prompt', lane, 'AGENTS.md')
              if (isFile(laneFile)) {
                try {
                  const t = readFileSync(laneFile, 'utf8').replace(/^\uFEFF/, '')
                  if (t.trim()) legacyPrompts[lane] = t
                } catch { /* 读不到旧分区不挡本次抓取 */ }
              }
            }
            const out = mergePromptForCapture({ repoText: repoExisting, localText: localToken, localPlatform: localOs, repoPlatform: repoPlat, legacyPrompts })
            if (repoExisting !== out) {
              mkdirSync(dirname(dst), { recursive: true })
              writeFileSync(dst, out, 'utf8')
              changed.push(dstRel)
            }
            files += 1
            bytes += Buffer.byteLength(out, 'utf8')
          }
        } catch (e) {
          errors.push(`prompt/AGENTS.md: ${(e && e.message) || e}`)
        }
      } else if (isFile(join(repoRoot, 'prompt', 'AGENTS.md'))) {
        skippedByScope.push('prompt/AGENTS.md: 本机缺少该文件，仓库保留上一份')
      }
    }
    if (gatedItem('prompt', 'prompt-inject.md')) skipScopedItem(scope, repoRoot, 'prompt/prompt-inject.md', skippedByScope, local.dshHome)
    else copy(join(local.dshHome, 'prompt-inject.md'), 'prompt/prompt-inject.md')
  }
  if (gated('skills')) skipScopedGroup(scope, repoRoot, 'skills', skippedByScope, local.dshHome)
  else copy(join(local.dshHome, 'skills'), 'skills')
  if (gated('presets')) skipScopedGroup(scope, repoRoot, 'presets', skippedByScope, local.dshHome)
  else copy(join(local.dshHome, '.agent-presets'), 'presets')

  // 3.5) 会话记录（0.6.49 起 Node 引擎也做，见 runtime/conversations.mjs）：
  //      四块数据字节保真 + 仓库稳定目录名（--ws-<id>--）+ session-index.json；
  //      会话日志走 seq 护栏，避免两台机器各 append 一段后互相覆盖出 seq gap。
  if (gated('conversations')) skipScopedGroup(scope, repoRoot, 'conversations', skippedByScope, local.dshHome)
  else {
    try {
      const conv = captureConversations({
        repoRoot,
        dshHome: local.dshHome,
        scope: scope.groups && typeof scope.groups === 'object' ? scope.groups.conversations : null,
      })
      files += conv.files
      bytes += conv.bytes
      changed.push(...conv.changed)
      errors.push(...conv.errors)
      for (const n of conv.notes) skippedByScope.push(`conversations: ${n}`)
    } catch (e) {
      errors.push(`conversations: ${(e && e.message) || e}`)
    }
  }

  // 3.3) 本地源码插件（profile 里 link: 指向的目录，打包成 zip 随仓库走）
  if (gated('local-plugins')) skipScopedGroup(scope, repoRoot, 'local-plugins', skippedByScope, local.dshHome)
  else {
    try {
      const r = captureLocalPlugins({ repoRoot, profileDir, dshHome: local.dshHome, scope })
      files += r.files
      bytes += r.bytes
      changed.push(...r.changed)
      errors.push(...r.errors)
      for (const n of r.notes) skippedByScope.push(`local-plugins: ${n}`)
    } catch (e) {
      errors.push(`local-plugins: ${(e && e.message) || e}`)
    }
  }

  // 3.4) 技能市场台账（两个小 json；装在 storages/@montersy123/dsh-skill-market/data 下）
  if (gated('storages-record')) skipScopedGroup(scope, repoRoot, 'storages-record', skippedByScope, local.dshHome)
  else {
    const dataDir = join(local.dshHome, 'storages', '@montersy123', 'dsh-skill-market', 'data')
    const pairs = [['installed.json', 'skill-market-installed.json'], ['panel.json', 'skill-market-panel.json']]
    let any = false
    for (const [leaf, repoLeaf] of pairs) {
      if (gatedItem('storages-record', repoLeaf)) { skipScopedItem(scope, repoRoot, `storages-record/${repoLeaf}`, skippedByScope, local.dshHome); continue }
      if (!existsSync(join(dataDir, leaf))) continue
      copy(join(dataDir, leaf), `storages-record/${repoLeaf}`)
      any = true
    }
    if (!any) skippedByScope.push('storages-record: 本机没有技能市场台账（没装这个市场插件）')
  }

  // 3.45) 记忆数据：<AppRoot>/mnemon（记忆插件的数据目录，需要跨机一致）
  if (gated('mnemon')) skipScopedGroup(scope, repoRoot, 'mnemon', skippedByScope, local.dshHome)
  else {
    const mnSrc = join(local.appRoot || '', 'mnemon')
    if (!local.appRoot || !existsSync(mnSrc)) {
      skippedByScope.push(`mnemon: 本机没有 ${mnSrc}（macOS 上记忆数据不在 .app 包内），跳过`)
    } else {
      copy(mnSrc, 'mnemon')
      // 镜像：本机已删的记忆文件仓库里也删（否则两台机器对不上）
      for (const f of walk(join(repoRoot, 'mnemon'))) {
        if (existsSync(join(mnSrc, ...f.rel.split('/')))) continue
        try { rmSync(f.full, { force: true }); changed.push(`mnemon/${f.rel}（删除）`) } catch { /* 删不掉不影响其余 */ }
      }
    }
  }

  // 3.5) 工作区登记表（只登记表，不搬文件树）
  if (gated('workspace')) skipScopedGroup(scope, repoRoot, 'workspace', skippedByScope, local.dshHome)
  else {
    try {
      const r = captureWorkspaceRegistry({ repoRoot, dshHome: local.dshHome, scope, roots })
      files += r.files
      bytes += r.bytes
      changed.push(...r.changed)
      errors.push(...r.errors)
      for (const n of r.notes) skippedByScope.push(`workspace: ${n}`)
    } catch (e) {
      errors.push(`workspace: ${(e && e.message) || e}`)
    }
  }

  // 3.6) 插件数据 / 额外路径（规则与面板、PowerShell 共用 runtime/extra-rules.mjs）
  try {
    const extraCfg = readExtraConfig(local.dshHome)
    if (gated('plugin-data')) skipScopedGroup(scope, repoRoot, 'plugin-data', skippedByScope, local.dshHome)
    else {
      const r = capturePluginData({ repoRoot, dshHome: local.dshHome, cfg: extraCfg, scope, roots })
      files += r.files
      bytes += r.bytes
      changed.push(...r.changed)
      errors.push(...r.errors)
      for (const n of r.notes) skippedByScope.push(`plugin-data: ${n}`)
    }
    if (gated('extra')) skipScopedGroup(scope, repoRoot, 'extra', skippedByScope, local.dshHome)
    else {
      const r = captureExtraPaths({ repoRoot, dshHome: local.dshHome, cfg: extraCfg, scope, roots })
      files += r.files
      bytes += r.bytes
      changed.push(...r.changed)
      errors.push(...r.errors)
      for (const n of r.notes) skippedByScope.push(`extra: ${n}`)
    }
  } catch (e) {
    errors.push(`plugin-data/extra: ${(e && e.message) || e}`)
  }

  // 3.9) 旧平台分区迁移：云端同文件只保留一份共享副本
  migrateLegacyLanes(repoRoot, local.dshHome, changed, skippedByScope, local, profileDir)

  // 4) 本机身份（不是配置，是元数据）：让别的机器知道「这份配置来自哪」
  try {
    writeMachineInfo(repoRoot, localMachineInfo({
      dshVersion: local.dshVersion,
      appRoot: local.appRoot,
      dshHome: local.dshHome,
      workspaceHome: local.workspaceHome,
      lastSyncAt: new Date().toISOString(),
      lastMode: 'capture',
    }))
  } catch { /* 元数据写失败不影响同步 */ }

  return { ok: errors.length === 0, changed: [...new Set(changed)].sort(), files, bytes, errors, local, skipped: skippedByScope }
}

/**
 * 铺开（仓库 → 本机）。
 *
 * 关键顺序：先备份当前状态，再写；写之前检查目标是否被占用。
 *
 * dryRun=true 时**一个字节都不写**（审核修正：旧实现先复制再判 dryRun）。
 * 被覆盖的本机文件留底到 <DshHome>/backups/apply-<时间戳>/，路径结构与原位置一致。
 */
let applyBackupDir = ''

/**
 * 覆盖前留底。只备份「将被覆盖且内容不同」的本机文件；内容相同的不重复拷。
 * src 是目录时逐文件比对。备份失败不阻断同步，但要记进 errors（否则是静默丢底）。
 */
/**
 * 共享目录的「镜像」语义：仓库里没有的，本机就删（删前留底）。
 *
 * 用户要的是「配置互相覆盖」：在 A 机删掉的技能，B 机拉一次就该消失。
 * 只拷贝不删的话，删掉的东西会在另一台机器上永远留着，时间一长两边就分叉了。
 * 只用于 skills / presets 这类以云端为准的配置目录，不动插件数据（那里有运行期文件）。
 */
function mirrorSharedDir({ srcDir, dstDir, dshHome, dryRun, label, backupDir, written, skipped, errors }) {
  if (!isDir(srcDir) || !isDir(dstDir)) return 0
  let srcNames = []
  try { srcNames = readdirSync(srcDir) } catch { return 0 }
  const keep = new Set(srcNames)
  let localNames = []
  try { localNames = readdirSync(dstDir) } catch { return 0 }
  let removed = 0
  for (const name of localNames) {
    if (keep.has(name)) continue
    const abs = join(dstDir, name)
    const rel = relative(dshHome, abs).split(sep).join('/')
    if (dryRun) { written.push(`${label}/${name}（会删除：仓库里没有）`); continue }
    try {
      const target = join(backupDir || join(dshHome, 'backups', 'apply-manual'), rel)
      mkdirSync(dirname(target), { recursive: true })
      if (isDir(abs)) cpSync(abs, target, { recursive: true, force: true })
      else copyFileSync(abs, target)
    } catch (e) {
      errors.push(`${label}/${name}: 删除前留底失败，已跳过删除（${(e && e.message) || e}）`)
      continue
    }
    try {
      rmSync(abs, { recursive: true, force: true })
      removed += 1
      written.push(`${label}/${name}（已删除：仓库里没有）`)
    } catch (e) {
      errors.push(`${label}/${name}: 删除失败 ${(e && e.message) || e}`)
    }
  }
  if (removed) skipped.push(`${label}: 按云端镜像删掉本机多出来的 ${removed} 项（已留底）`)
  return removed
}

/**
 * 覆盖前留底：把**目标文件当前的样子**复制到 `<DshHome>/backups/apply-<时间戳>/`。
 *
 * src 是仓库里的那份（用来比对），dst 是本机要被覆盖的那份（用来复制）。
 * 早先几处调用写成了 backupBeforeWrite(dst, dst)，自己跟自己比永远「内容相同」→ 备份根本没做，
 * 真机上覆盖 profile/package.json 时一点痕迹都没留下。别再写成两个相同参数。
 */
function backupBeforeWrite(src, dst, dshHome, errorsRef) {
  try {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')
    const ensureDir = () => {
      if (applyBackupDir) return applyBackupDir
      applyBackupDir = join(dshHome, 'backups', `apply-${stamp}`)
      mkdirSync(applyBackupDir, { recursive: true })
      return applyBackupDir
    }
    const one = (s, d) => {
      if (!existsSync(d) || !isFile(d)) return
      let same = false
      try { same = fileHash(s) === fileHash(d) } catch { same = false }
      if (same) return
      const rel = relative(dshHome, d)
      const target = join(ensureDir(), rel.startsWith('..') ? join('outside', basename(d)) : rel)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(d, target)
    }
    if (isDir(src)) {
      for (const f of walk(src)) one(f.full, join(dst, fromRepoPath(f.rel)))
    } else {
      one(src, dst)
    }
  } catch (e) {
    if (errorsRef) errorsRef.push(`备份失败（文件仍会被覆盖）：${e && e.message ? e.message : e}`)
  }
}

/** 覆盖前留底（按要写入的新文本比较）：场景是移植合并没有现成 src 文件可对比。 */
function backupContentBeforeWrite(newText, dst, dshHome, errorsRef) {
  try {
    if (!existsSync(dst) || !isFile(dst)) return
    const before = readFileSync(dst, 'utf8')
    if (before === newText) return
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')
    if (!applyBackupDir) {
      applyBackupDir = join(dshHome, 'backups', `apply-${stamp}`)
      mkdirSync(applyBackupDir, { recursive: true })
    }
    const rel = relative(dshHome, dst)
    const target = join(applyBackupDir, rel.startsWith('..') ? join('outside', basename(dst)) : rel)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(dst, target)
  } catch (e) {
    if (errorsRef) errorsRef.push(`备份失败（文件仍会被覆盖）：${e && e.message ? e.message : e}`)
  }
}

/** 客户端自带的 pnpm（与 profile 安装同源）：<dependencies>/pnpm/bin/pnpm.mjs。 */
function bundledPnpm(local) {
  const node = local && local.node ? local.node : ''
  if (!node || !isFile(node)) return null
  const deps = dirname(dirname(dirname(node)))
  const pnpm = join(deps, 'pnpm', 'bin', 'pnpm.mjs')
  return isFile(pnpm) ? { node, pnpm } : null
}

/** 移植合并后新增了依赖时把依赖装上；失败不抛异常，由调用方决定是否回滚 package.json。 */
function installProfileDependencies(local, profileDir) {
  const p = bundledPnpm(local)
  if (!p) return { ok: false, error: '没有找到客户端自带的 pnpm，无法安装新依赖' }
  let r
  try {
    r = spawnSync(p.node, [p.pnpm, 'install'], { cwd: profileDir, encoding: 'utf8', timeout: 240000 })
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
  if (r && r.status === 0) return { ok: true }
  return { ok: false, error: String((r && (r.stderr || r.stdout || (r.error && r.error.message))) || 'pnpm install 失败').trim().slice(-900) }
}

/**
 * 把云端工作区并进本机登记表，返回一份 **DSH 存储层认得**的文档。
 *
 * 为什么必须是共用函数：`storages/workspace.json` 有两个写入口 —— workspace 组的合并路径，
 * 以及 settings 组里 `dsh-workspaces.json` 那份整份快照（settings-sources.mjs 把它映射到同一个文件）。
 * 早先只有前者做了保护，后者在 workspace 组关闭时会裸 pull() 覆盖：既可能写出缺 unit 头的文档
 * （DSH 抛 malformed-medium，工作区与会话全读不出来），也会把本机自建的工作区顶掉。
 *
 * @param {{localReg: object|null, cloudList: Array<object>, cloudGlobal?: object, roots: object,
 *          foreign: boolean, dshHome: string}} args
 * @returns {{doc: object, added: string[], notes: string[]}}
 */
function mergeWorkspaceRegistryDoc({ localReg, cloudList, cloudGlobal = {}, roots, foreign = false, dshHome }) {
  const notes = []
  const localIds0 = new Set(Object.keys((localReg && localReg.tables && localReg.tables.workspaces) || {}))
  const cloudMissing = (Array.isArray(cloudList) ? cloudList : []).filter((w) => w && w.id && !localIds0.has(w.id))
  let wsCtx = null
  if (foreign) {
    const cfg = readPortConfig(dshHome)
    wsCtx = portContext({
      userHome: (roots.custom && roots.custom.userHome) || (typeof roots.userHome === 'string' && roots.userHome) || homedir(),
      roots, localWorkspaces: [],
      portConfig: cfg,
    })
  }
          // 本机没有登记表时**不能**自造一个 { version: 1 } 文档：DSH 的存储层读这个文件时校验
          //   document.unit.name === 'workspace' && typeof document.unit.version === 'number'
          // 缺 unit 段直接抛 StorageError('malformed-medium')，症状是整个工作区列表和会话全读不出来。
          // Windows 版 apply.ps1 一直是补 [ordered]@{ name='workspace'; version=2 }，这里对齐。
          const freshGlobal = { initialized: true, defaultWorkspaceId: '', workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] }
          const base = localReg && typeof localReg === 'object' && !Array.isArray(localReg)
            ? localReg
            : { unit: { name: 'workspace', version: 2 }, global: freshGlobal, tables: { workspaces: {} } }
          if (!base.unit || typeof base.unit !== 'object' || base.unit.name !== 'workspace') {
            base.unit = { name: 'workspace', version: 2 }
          }
          base.tables = base.tables && typeof base.tables === 'object' ? base.tables : {}
          base.tables.workspaces = base.tables.workspaces && typeof base.tables.workspaces === 'object' ? base.tables.workspaces : {}
          base.global = base.global && typeof base.global === 'object' && !Array.isArray(base.global) ? base.global : freshGlobal
          // 合并前本机已有的工作区 ID：同路径撞车时优先保留它（DSH 的 defaultWorkspaceId 指着这个 ID）
          const localIdSet = new Set(Object.keys(base.tables.workspaces))
          const added = []
          for (const w of cloudMissing) {
            let p = expandTokenText(String(w.path || ''), roots)
            if (wsCtx) {
              const t = translateWinPath(String(w.path || ''), wsCtx)
              if (!t) {
                notes.push(`workspace ${w.id}: 云端路径 ${w.path} 在本机找不到对应目录，未写入登记表`)
                continue
              }
              p = t.to
              notes.push(`workspace ${w.id}: ${w.path} → ${p}（${t.how}）`)
            } else {
              const usable = IS_WIN ? /^[A-Za-z]:[\\/]/.test(p) : p.startsWith('/')
              if (!usable) {
                notes.push(`workspace ${w.id}: 云端路径 ${w.path} 在本机不可用，未写入登记表`)
                continue
              }
            }
            base.tables.workspaces[w.id] = {
              title: w.title || w.id,
              path: p,
              sessionIds: Array.isArray(w.sessionIds) ? w.sessionIds : [],
              archivedSessionIds: Array.isArray(w.archivedSessionIds) ? w.archivedSessionIds : [],
              pinnedSessionIds: Array.isArray(w.pinnedSessionIds) ? w.pinnedSessionIds : [],
              createdAt: w.createdAt || '',
              updatedAt: w.updatedAt || '',
            }
            added.push(w.id)
          }
          if (added.length) {
            base.global = base.global && typeof base.global === 'object' ? base.global : {}
            // 同一路径只能登记一个工作区：DSH 启动时校验重复 path，一张表里出现两条即整表打不开。
            // 换机时本机自建的 default-workspace 与云端同名工作区 ID 不同，按 ID 合并必然撞车，
            // 所以按 path 收敛成一条，其余条目的会话并进保留者（与 apply.ps1 同一套规则）。
            const pathKey = (v) => String(v || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
            const byPath = new Map()
            for (const id of Object.keys(base.tables.workspaces)) {
              const p0 = pathKey(base.tables.workspaces[id] && base.tables.workspaces[id].path)
              if (!p0) continue
              if (!byPath.has(p0)) byPath.set(p0, [])
              byPath.get(p0).push(id)
            }
            const dropped = new Set()
            for (const [, group] of byPath) {
              if (group.length < 2) continue
              // 保留哪一个：优先本机原有的 ID（当前机器在用的那个），其次云端给的，最后会话最多的
              const keep = group.find((id) => localIdSet.has(id))
                || group.find((id) => (cloudMissing || []).some((w) => w && w.id === id))
                || group.slice().sort((a, b) => ((base.tables.workspaces[b].sessionIds || []).length - (base.tables.workspaces[a].sessionIds || []).length))[0]
              const merged2 = base.tables.workspaces[keep] || {}
              for (const other of group) {
                if (other === keep) continue
                const victim = base.tables.workspaces[other] || {}
                for (const k of ['sessionIds', 'archivedSessionIds', 'pinnedSessionIds']) {
                  const set = new Set([...(merged2[k] || []), ...(victim[k] || [])])
                  merged2[k] = [...set].filter(Boolean)
                }
                dropped.add(other)
                delete base.tables.workspaces[other]
                notes.push(`workspace ${other}: 与 ${keep} 同一路径（${merged2.path || ''}），已合并进 ${keep}`)
              }
              base.tables.workspaces[keep] = merged2
            }
            // workspaceIds 必须是「实际留在表里的 ID」按本机原顺序 + 新增项（缺这一段 DSH 的
            // 默认工作区/排序就全丢了）；defaultWorkspaceId 一律以本机为准，悬空才退到云端值。
            const keptIds = Object.keys(base.tables.workspaces)
            const prevOrder = Array.isArray(base.global.workspaceIds) ? base.global.workspaceIds : []
            const nextIds = [...new Set([...prevOrder.filter((id) => keptIds.includes(id) && !dropped.has(id)), ...keptIds.filter((id) => !prevOrder.includes(id))])]
            base.global.workspaceIds = nextIds
            base.global.initialized = true
            const localDefault = String(base.global.defaultWorkspaceId || '')
            if (!(localDefault && nextIds.includes(localDefault))) {
              const cloudDefault = String((cloudGlobal && cloudGlobal.defaultWorkspaceId) || '')
              base.global.defaultWorkspaceId = cloudDefault && nextIds.includes(cloudDefault) ? cloudDefault : (nextIds[0] || '')
            }
          }
  return { doc: base, added, notes }
}

export function apply({ repoRoot, dshHome, appRoot, workspaceHome, profileName = 'desktop', dryRun = false } = {}) {
  const local = probeLocal({ dshHome, appRoot, workspaceHome })
  // 用「用户确认过的根」（config-sync-roots.json）：自选目录必须变成 {{ROOT:x}}，
  // 否则会把本机绝对路径原样带进仓库，换机后对方文件指向一个不存在的目录。
  const roots = readSyncRoots(local.dshHome, local)
  const snapshot = profileSnapshot(repoRoot, PLATFORM_LANE)
  // 跨平台判定要在所有组之前算：settings 组里那份「整份工作区登记表」也要据此决定怎么处理。
  const foreign = foreignRepoEvidence(repoRoot, local, snapshot)
  const compatibility = checkContract(snapshot.contract, local)
  // 移植上下文：家目录 / 根占位符 / 本机工作区清单 / 用户映射表（config-sync-port.json）
  let portCtx = null
  const buildPortCtx = () => {
    let reg0 = null
    try { reg0 = JSON.parse(readFileSync(join(local.dshHome, 'storages', 'workspace.json'), 'utf8')) } catch { reg0 = null }
    const ws0 = []
    for (const [id, w] of Object.entries((reg0 && reg0.tables && reg0.tables.workspaces) || {})) {
      if (w && w.path) ws0.push({ id, title: w.title || basename(String(w.path)), path: w.path })
    }
    return portContext({
      userHome: (roots.custom && roots.custom.userHome) || (typeof roots.userHome === 'string' && roots.userHome) || homedir(),
      roots,
      localWorkspaces: ws0,
      portConfig: readPortConfig(local.dshHome),
      expand: (t) => expandTokenText(String(t || ''), roots),
    })
  }
  const getPortCtx = () => {
    if (!portCtx) portCtx = buildPortCtx()
    return portCtx
  }
  if (foreign.foreign) getPortCtx()
  const written = [], skipped = [], errors = [], conflicts = [], warnings = []
  const promptOverwriteItems = []
  let files = 0, bytes = 0
  applyBackupDir = ''
  let bootProfileApplied = false
  let foreignEntriesSkipped = false
  // 同步内容勾选：与 capture 同一套判定，别让「没勾的组」在 apply 侧又被铺回来
  const scope = readSyncScope(local.dshHome)
  const skippedByScope = []

  const pull = (srcRel, dst, exactSource = '') => {
    // 读共享根（迁移期与旧版平台分区并存时取更新的一份）
    const picked = exactSource ? { rel: srcRel } : pickRepoRel(repoRoot, srcRel)
    if (!picked) { skipped.push(`${srcRel}: 仓库里没有`); return }
    srcRel = picked.rel
    const src = exactSource || join(repoRoot, fromRepoPath(srcRel))
    if (!existsSync(src)) { skipped.push(`${srcRel}: 仓库里没有`); return }
    try {
      // dryRun 必须在**任何写盘之前**返回。旧写法先 copyWithExpand 再判 dryRun，
      // 于是"dryRun"会把文件真的覆盖掉（审核实测：dryRun=true 后本机 package.json 已变）。
      if (dryRun) {
        const st = statSync(src)
        if (st.isDirectory()) { for (const f of walk(src)) written.push(`${srcRel}/${f.rel}`) } else written.push(srcRel)
        return
      }
      // 文本里若还有没配值的占位符，宁可跳过也不把字面量写进配置。
      // 目录源（skills / presets）由 copyWithExpand 在内部逐个文件判断，这里只管单文件。
      if (!isDir(src) && isTextName(src) && !isBinaryName(src)) {
        const miss = missingTokens(expandTokenText(readFileSync(src, 'utf8'), roots))
        if (miss.length > 0) { skipped.push(`${srcRel}: 待确认路径 ${miss.join(', ')}`); return }
      }
      // 覆盖前留底：被覆盖的本机文件先拷到 backups/apply-<时间戳>/，与 PowerShell 版语义一致。
      // 不留底 = 用户没推送的本地改动被静默清掉，且无处可寻。
      backupBeforeWrite(src, dst, local.dshHome, errors)
      const r = copyWithExpand(src, dst, roots)
      files += r.files
      bytes += r.bytes
      // 目录里被跳过的文件也要报出来，否则报告只写「已铺开 skills」，实际少了一批文件。
      for (const s of r.skipped || []) skipped.push(`${srcRel}/${s}`)
      written.push(srcRel)
    } catch (e) {
      errors.push(`${srcRel}: ${e && e.message ? e.message : e}`)
    }
  }

  const profileDir = join(local.dshHome, 'profiles', profileName)
  if (!isDir(profileDir)) {
    return { ok: false, errors: [`profile 目录不存在：${profileDir}（本机还没跑过这个 profile？）`], written, skipped, files, bytes, local }
  }

  // 跨平台移植：仓库来自另一套系统时，能翻的翻、翻不出来的丢掉并说明，
  // 绝不把 D:\... / pwsh7.cmd 这类东西原样铺进本机 profile。
  if (foreign.foreign) {
    const stage = join(local.dshHome, 'profile-from-cloud')
    const rawStage = join(stage, 'raw')
    const sourceDir = snapshot.dir || join(repoRoot, 'profile')
    skippedByScope.push(`profile: 仓库来自另一套系统（${foreign.reasons.join('；')}），按本机情况移植`)

    // 原始文件留一份，供人工比对
    for (const leaf of ['package.json', 'cordis.patch.yml', 'cordis.yml', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) {
      const src = join(sourceDir, leaf)
      if (!existsSync(src)) continue
      if (dryRun) continue
      try {
        mkdirSync(rawStage, { recursive: true })
        writeFileSync(join(rawStage, leaf), expandTokenText(readFileSync(src, 'utf8'), roots).replace(/\r\n/g, '\n'), 'utf8')
      } catch (e) {
        errors.push(`profile-from-cloud/raw/${leaf}: ${(e && e.message) || e}`)
      }
    }

    // 移植上下文：家目录 + 根占位符 + 本机工作区清单 + 用户映射表
    let localReg = null
    try { localReg = JSON.parse(readFileSync(join(local.dshHome, 'storages', 'workspace.json'), 'utf8')) } catch { localReg = null }
    const wsList = []
    const wsTable = (localReg && localReg.tables && localReg.tables.workspaces) || {}
    for (const [id, w] of Object.entries(wsTable)) if (w && w.path) wsList.push({ id, title: w.title || basename(String(w.path)), path: w.path })
    const pctx = portCtx || portContext({
      userHome: (roots.custom && roots.custom.userHome) || (typeof roots.userHome === 'string' && roots.userHome) || homedir(),
      roots,
    })

    // ① package.json：按本机优先移植合并并应用；新增依赖通过客户端自带 pnpm 安装（失败回滚 package.json）。
    const livePkgPath = join(profileDir, 'package.json')
    let livePkg = null
    try { livePkg = JSON.parse(readFileSync(livePkgPath, 'utf8')) } catch { livePkg = null }
    let cloudPkg = null
    try { cloudPkg = JSON.parse(readFileSync(join(sourceDir, 'package.json'), 'utf8')) } catch { cloudPkg = null }
    const ported = portPackageJson({ localPkg: livePkg, cloudPkg, ctx: pctx })
    for (const n of ported.notes) skippedByScope.push(`profile/package.json: ${n}`)
    for (const d of ported.dropped) skippedByScope.push(`profile/package.json 丢弃 ${d}`)
    let mergedDepNames = Object.keys((livePkg && livePkg.dependencies) || {})
    if (ported.pkg) {
      const text = JSON.stringify(ported.pkg, null, 2) + '\n'
      mergedDepNames = Object.keys(ported.pkg.dependencies || {})
      let beforePkg = ''
      try { beforePkg = readFileSync(livePkgPath, 'utf8') } catch { beforePkg = '' }
      if (dryRun) {
        skippedByScope.push('profile/package.json: 将按本机移植结果合并（dryRun，不写盘）')
        written.push(`profiles/${profileName}/package.json（移植合并）`)
      } else {
        try {
          mkdirSync(stage, { recursive: true })
          writeFileSync(join(stage, 'package.json'), text, 'utf8')
          if (beforePkg !== text) {
            const depsChanged = JSON.stringify((livePkg && livePkg.dependencies) || {}) !== JSON.stringify(ported.pkg.dependencies || {})
            const addedDeps = Object.keys(ported.pkg.dependencies || {}).filter((n) => !(livePkg && livePkg.dependencies && Object.hasOwn(livePkg.dependencies, n)))
            const lockPath = join(profileDir, 'pnpm-lock.yaml')
            let beforeLock = null
            try { beforeLock = readFileSync(lockPath, 'utf8') } catch { beforeLock = null }
            backupContentBeforeWrite(text, livePkgPath, local.dshHome, errors)
            writeFileSync(livePkgPath, text, 'utf8')
            written.push(`profiles/${profileName}/package.json（移植合并）`)
            if (depsChanged) {
              const inst = installProfileDependencies(local, profileDir)
              if (inst.ok) written.push('profile/package.json 新依赖已由 pnpm install 安装')
              else {
                writeFileSync(livePkgPath, beforePkg, 'utf8')
                // 回滚 lockfile 和本次新装的一级包目录，别让半截安装状态卡住下次启动。
                try {
                  if (beforeLock !== null) writeFileSync(lockPath, beforeLock, 'utf8')
                  else if (existsSync(lockPath)) rmSync(lockPath, { force: true })
                } catch { /* 回滚失败也保留原错误 */ }
                // 安全边界：依赖名先过 npm 白名单，目标路径强制约束在 profile/node_modules 内，且符号链接只删链接本身
                const nmRoot = resolve(profileDir, 'node_modules')
                for (const dep of addedDeps) {
                  if (!isValidDepName(dep)) continue
                  const target = resolve(nmRoot, ...dep.split('/'))
                  if (target === nmRoot || !target.startsWith(nmRoot + sep)) continue
                  try {
                    const st = lstatSync(target)
                    if (st.isSymbolicLink()) rmSync(target, { force: true })
                    else if (st.isDirectory()) rmSync(target, { recursive: true, force: true })
                  } catch { /* 不存在或不可访问则忽略 */ }
                }
                mergedDepNames = Object.keys((livePkg && livePkg.dependencies) || {})
                errors.push(`profile/package.json: 新依赖安装失败，已回滚 package.json 与 pnpm-lock.yaml（${inst.error}）；如仍异常请重新运行 pnpm install`)
                written.push(`profiles/${profileName}/package.json（已回滚）`)
              }
            }
          }
          written.push('profile-from-cloud/package.json（移植方案留底）')
          try { bootProfileApplied = readFileSync(livePkgPath, 'utf8') === text } catch { bootProfileApplied = false }
        } catch (e) {
          errors.push(`profile/package.json: ${(e && e.message) || e}`)
        }
      }
    }

    // ② cordis.patch.yml：能翻译且本机有对应插件的条目合并进来，不可移植条目保留本机版本或跳过并说明；
    //    共享模型条目用云端 profile/models.yml（整段替换）。
    const patchSrc = join(sourceDir, 'cordis.patch.yml')
    const sharedModelsSrc = join(repoRoot, fromRepoPath(SHARED_PATCH_REL))
    const foreignPatchText = existsSync(patchSrc)
      ? expandTokenText(readFileSync(patchSrc, 'utf8'), roots).replace(/\r\n/g, '\n')
      : ''
    let sharedModelsText = ''
    if (existsSync(sharedModelsSrc)) {
      const trModels = translatePortableText(expandTokenText(readFileSync(sharedModelsSrc, 'utf8'), roots), pctx)
      sharedModelsText = trModels.text.replace(/\r\n/g, '\n')
    }
    const livePatchPath = join(profileDir, 'cordis.patch.yml')
    let livePatchText = ''
    try { livePatchText = readFileSync(livePatchPath, 'utf8') } catch { livePatchText = '' }
    if (existsSync(patchSrc)) {
      const translated = translatePortableText(foreignPatchText, pctx)
      if (!dryRun) {
        try {
          mkdirSync(stage, { recursive: true })
          writeFileSync(join(stage, 'cordis.patch.yml'), translated.text.replace(/\r\n/g, '\n'), 'utf8')
          written.push('profile-from-cloud/cordis.patch.yml（路径已翻译）')
        } catch (e) {
          errors.push(`profile-from-cloud/cordis.patch.yml: ${(e && e.message) || e}`)
        }
      }
      const merged = mergeForeignPatch({
        localPatch: livePatchText,
        foreignPatch: foreignPatchText,
        sharedModels: sharedModelsText,
        ctx: pctx,
        depNames: mergedDepNames,
      })
      if (merged.skippedEntries.length) foreignEntriesSkipped = true
      for (const s of merged.skippedEntries) {
        const line = s.startsWith('models:') ? `profile/models.yml: ${s.slice(7).trim()}` : `profile/cordis.patch.yml: ${s}`
        skippedByScope.push(line)
        skipped.push(line)
      }
      if (dryRun) {
        skippedByScope.push(`profile/cordis.patch.yml: 将移植合并（覆盖 ${merged.replaced.length} 项、新增 ${merged.appended} 项，dryRun 不写盘）`)
      } else if (merged.text !== livePatchText) {
        backupContentBeforeWrite(merged.text, livePatchPath, local.dshHome, errors)
        writeFileSync(livePatchPath, merged.text, 'utf8')
        written.push(`profiles/${profileName}/cordis.patch.yml（移植合并：覆盖 ${merged.replaced.length} 项、新增 ${merged.appended} 项）`)
      }
      skippedByScope.push(`profile/cordis.patch.yml: 已按本机路径移植合并（翻译 ${translated.hits.length} 处；保留本机不可移植条目）`)
    }

    // ③ pnpm-workspace.yaml / cordis.yml：本机已有等价文件，只在翻译版里留一份
    for (const leaf of ['pnpm-workspace.yaml', 'cordis.yml']) {
      const src = join(sourceDir, leaf)
      if (!existsSync(src) || dryRun) continue
      try {
        mkdirSync(stage, { recursive: true })
        const t = translatePortableText(expandTokenText(readFileSync(src, 'utf8'), roots), pctx)
        writeFileSync(join(stage, leaf), t.text.replace(/\r\n/g, '\n'), 'utf8')
        written.push(`profile-from-cloud/${leaf}`)
      } catch (e) {
        errors.push(`profile-from-cloud/${leaf}: ${(e && e.message) || e}`)
      }
    }
  } else if (compatibility.preserveProfile || !isFile(join(snapshot.dir, 'package.json'))) {
    if (!isFile(join(snapshot.dir, 'package.json'))) {
      skippedByScope.push('profile: 仓库选中的启动配置来源缺少 package.json（原生分区不完整或文件不齐），保留本机 package/补丁/依赖并暂存仓库文件供审阅，继续其余可移植内容同步（部分应用）')
    } else {
      skippedByScope.push(`profile: 无法确认启动配置与本机宿主匹配（本机 ${local.dshVersion || '?'}，仓库 ${snapshot.contract?.appVersion || '?'}）；保留本机的 bundle、补丁和依赖（模型列表仍按共享 profile/models.yml 更新），继续其余同步`)
    }
    for (const leaf of ['package.json', 'cordis.patch.yml', 'cordis.yml', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) {
      const src = join(snapshot.dir, leaf)
      if (!isFile(src)) continue
      const dest = join(local.dshHome, 'profile-from-cloud', 'raw', leaf)
      if (!dryRun) {
        try { mkdirSync(dirname(dest), { recursive: true }); copyFileSync(src, dest) }
        catch (e) { errors.push(`profile-from-cloud/raw/${leaf}: ${e.message}`); continue }
      }
      written.push(`profile-from-cloud/raw/${leaf}（仅供审阅）`)
    }
    // 同平台版本漂移：启动包 / 依赖 / 机器补丁保留本机，但模型列表是用户明确要求两端同一份的共享配置，照常更新。
    try {
      const sharedPath = join(repoRoot, fromRepoPath(SHARED_PATCH_REL))
      const patchDst = join(profileDir, 'cordis.patch.yml')
      if (existsSync(sharedPath) && existsSync(patchDst)) {
        const sharedRaw = expandTokenText(readFileSync(sharedPath, 'utf8'), roots).replace(/\r\n/g, '\n')
        if (sharedRaw.trim()) {
          const localParts = partitionPatch(readFileSync(patchDst, 'utf8'))
          const merged = composePatch(localParts.preamble, localParts.machine, sharedRaw).replace(/\r\n/g, '\n')
          let before = ''
          try { before = readFileSync(patchDst, 'utf8') } catch { before = '' }
          const missShared = missingTokens(merged)
          if (missShared.length) skipped.push(`profile/models.yml: 待确认路径 ${missShared.join(', ')}（共享模型含未确认路径，未铺本机）`)
          else if (merged !== before) {
            if (dryRun) written.push(`profiles/${profileName}/cordis.patch.yml（仅更新共享模型列表，dryRun）`)
            else {
              backupContentBeforeWrite(merged, patchDst, local.dshHome, errors)
              writeFileSync(patchDst, merged, 'utf8')
              written.push(`profiles/${profileName}/cordis.patch.yml（仅更新共享模型列表）`)
            }
            skippedByScope.push('profile/models.yml: 版本漂移下仍应用共享模型列表（其它启动配置保留本机）')
          }
        }
      }
    } catch (e) {
      errors.push(`profile/models.yml: ${(e && e.message) || e}`)
    }
  } else {
    const pullProfile = (leaf) => pull(toRepoPath(relative(repoRoot, join(snapshot.dir, leaf))), join(profileDir, leaf), join(snapshot.dir, leaf))
    pullProfile('package.json')
    // cordis.patch.yml：机器条目取共享 profile/cordis.patch.yml，模型条目取共享 profile/models.yml（整份覆盖，不做并集）。
    {
      const patchDst = join(profileDir, 'cordis.patch.yml')
      const machineSrc = join(snapshot.dir, 'cordis.patch.yml')
      const sharedPath = join(repoRoot, fromRepoPath(SHARED_PATCH_REL))
      if (isFile(machineSrc) || existsSync(sharedPath)) {
        try {
          let machineRaw = ''
          if (isFile(machineSrc)) machineRaw = readFileSync(machineSrc, 'utf8')
          else { try { machineRaw = readFileSync(patchDst, 'utf8') } catch { machineRaw = '' } }
          const repoExpanded = expandTokenText(machineRaw, roots).replace(/\r\n/g, '\n')
          const parts = partitionPatch(repoExpanded)
          let sharedRaw = ''
          try { sharedRaw = expandTokenText(readFileSync(sharedPath, 'utf8'), roots) } catch { sharedRaw = '' }
          // 共享区没有时保留本机原有的模型条目，别把本机模型清空
          if (!sharedRaw.trim()) sharedRaw = parts.shared.map((e) => e.text).join('\n\n')
          let before = ''
          try { before = readFileSync(patchDst, 'utf8') } catch { /* 新文件 */ }
          const pm = mergeMachinePatchForApply({ repoPatch: repoExpanded, localPatch: before, sharedModels: sharedRaw })
          const merged = pm.text
          const missPatchTokens = missingTokens(merged)
          if (missPatchTokens.length) {
            skipped.push(`profile/cordis.patch.yml: 待确认路径 ${missPatchTokens.join(', ')}（已保留本机补丁，未写入未展开占位符）`)
          } else if (before !== merged) {
            const keepNote = pm.keptInsertCount ? `；保留本机独有 insert 子项 ${pm.keptInsertCount} 项` : ''
            if (dryRun) written.push(`profiles/desktop/cordis.patch.yml（模型段按共享区覆盖${keepNote}）`)
            else {
              backupBeforeWrite(SHARED_PATCH_REL, patchDst, local.dshHome, errors)
              mkdirSync(dirname(patchDst), { recursive: true })
              writeFileSync(patchDst, merged, 'utf8')
              written.push(`profiles/desktop/cordis.patch.yml（模型段按共享区覆盖${keepNote}）`)
            }
          }
          if (!missPatchTokens.length && pm.keptInsertCount > 0) {
            skippedByScope.push(`profile/cordis.patch.yml: 已保留本机独有 insert 子项 ${pm.keptInsertCount} 项（按 id 判重未丢）：${pm.keptInsertIds.slice(0, 12).join('、') || '见本机补丁'}`)
          }
          if (!missPatchTokens.length && pm.removedLocalIds.length) {
            skipped.push(`profile/cordis.patch.yml: 机器段跟云端合并时，本机独有的 ${pm.removedLocalIds.length} 个非 insert 条目被云端替换未保留（覆盖前已备份；如需保留请先推送）：${pm.removedLocalIds.slice(0, 20).join('、')}`)
          }
        } catch (e) {
          errors.push(`profile/cordis.patch.yml: ${(e && e.message) || e}`)
        }
      }
    }
    pullProfile('cordis.yml')
    pullProfile('pnpm-workspace.yaml')
    bootProfileApplied = isFile(join(profileDir, 'package.json'))
  }

  // 本地源码插件：解到 <DshHome>/local-plugins-restore/<名字>/，再由用户决定 link 到 profile
  // （不硬写进客户端包：macOS 上是签名过的 .app，写进去会破坏签名，而且 DSH 也不从那里加载插件）
  if (scopeGroupEnabled(scope, 'local-plugins')) {
    const lpRoot = join(repoRoot, 'local-plugins')
    if (existsSync(lpRoot)) {
      const restoreRoot = join(local.dshHome, 'local-plugins-restore')
      let zips = []
      try { zips = readdirSync(lpRoot, { withFileTypes: true }).filter((e) => e.isFile() && /\.zip$/i.test(e.name)).map((e) => e.name) } catch { zips = [] }
      for (const name of zips) {
        const dirName = name.replace(/\.zip$/i, '')
        if (!scopeItemEnabled(scope, 'local-plugins', dirName)) { skippedByScope.push(`local-plugins/${name}: 未勾选`); continue }
        if (dryRun) { skipped.push(`local-plugins/${name}: 会解到 ${join(restoreRoot, dirName)}`); continue }
        try {
          const r = zipExtract(readFileSync(join(lpRoot, name)), restoreRoot)
          if (r.files > 0) skippedByScope.push(`local-plugins/${name}: 已解到 ${join(restoreRoot, dirName)}（需要在 profile 里重新 link）`)
        } catch (e) {
          errors.push(`local-plugins/${name}: 解包失败 ${(e && e.message) || e}`)
        }
      }
      if (!zips.length) skippedByScope.push('local-plugins: 仓库里没有本地插件归档')
    }
  } else skippedByScope.push('local-plugins: 未勾选同步')

  // 工作区登记表：只写一份旁路文件（不覆盖 DSH 自己的 storages/workspace.json）
  if (scopeGroupEnabled(scope, 'workspace')) {
    const regFile = join(repoRoot, 'workspace', 'workspace-registry.json')
    // dryRun 也要算计划：早先写成 `&& !dryRun`，于是「只看不动」时整组被跳过、还报成
    // 「仓库里没有工作区登记表」——面板的确认框据此显示「不会改工作区」，真跑却会改。
    if (existsSync(regFile)) {
      try {
        const cloud = JSON.parse(readFileSync(regFile, 'utf8'))
        const cloudList = Array.isArray(cloud.workspaces) ? cloud.workspaces : []
        const localIds = new Set()
        try {
          const localReg = JSON.parse(readFileSync(join(local.dshHome, 'storages', 'workspace.json'), 'utf8'))
          for (const id of Object.keys((localReg.tables && localReg.tables.workspaces) || {})) localIds.add(id)
        } catch { /* 本机还没有登记表 */ }
        const missing = cloudList.filter((w) => w && w.id && !localIds.has(w.id))
        // 合并还原：本机已有的工作区一律不动，只补「本机没有的」；
        // 写入前留底（与其它组同一套 apply-<时间戳> 备份）。
        try {
          const regPath = join(local.dshHome, 'storages', 'workspace.json')
          let localReg = null
          try { localReg = JSON.parse(readFileSync(regPath, 'utf8')) } catch { localReg = null }
          const mres = mergeWorkspaceRegistryDoc({ localReg, cloudList, cloudGlobal: cloud.global || {}, roots, foreign: foreign.foreign, dshHome: local.dshHome })
          for (const n of mres.notes) skippedByScope.push(n)
          if (mres.added.length) {
            const merged = JSON.stringify(mres.doc, null, 2) + '\n'
            let before = ''
            try { before = readFileSync(regPath, 'utf8') } catch { before = '' }
            if (before !== merged) {
              if (dryRun) {
                written.push(`storages/workspace.json（计划并入 ${mres.added.length} 个工作区）`)
              } else {
                backupBeforeWrite(join(repoRoot, 'workspace', 'workspace-registry.json'), regPath, local.dshHome, errors)
                mkdirSync(dirname(regPath), { recursive: true })
                writeFileSync(regPath, merged, 'utf8')
                conflicts.push(`storages/workspace.json（补入 ${mres.added.length} 个工作区）`)
              }
            }
          }
        } catch (e) {
          errors.push(`workspace: 合并本机登记表失败：${(e && e.message) || e}`)
        }

        const sidecar = join(local.dshHome, 'workspace-from-cloud.json')
        if (cloudList.length && !dryRun) {
          writeFileSync(sidecar, JSON.stringify({
            note: '云端仓库里的工作区登记表（只读参考；不会覆盖本机 storages/workspace.json）',
            from: 'workspace/workspace-registry.json',
            workspaces: cloudList.map((w) => ({ ...w, path: expandTokenText(String(w.path || ''), roots) })),
          }, null, 2) + '\n', 'utf8')
        }
        skippedByScope.push(`workspace: 云端登记表 ${cloudList.length} 个工作区，本机缺 ${missing.length} 个${dryRun ? '（dryRun：未写盘）' : `（清单写到 ${sidecar}）`}`)
      } catch (e) {
        errors.push(`workspace: 读云端登记表失败：${(e && e.message) || e}`)
      }
    } else skippedByScope.push('workspace: 仓库里没有工作区登记表')
  } else skippedByScope.push('workspace: 未勾选同步')

  // 技能市场台账 / 记忆数据
  if (scopeGroupEnabled(scope, 'storages-record')) {
    const dataDir = join(local.dshHome, 'storages', '@montersy123', 'dsh-skill-market', 'data')
    const pairs = [['installed.json', 'skill-market-installed.json'], ['panel.json', 'skill-market-panel.json']]
    for (const [leaf, repoLeaf] of pairs) {
      if (!scopeItemEnabled(scope, 'storages-record', repoLeaf)) continue
      pull(`storages-record/${repoLeaf}`, join(dataDir, leaf))
    }
  } else skippedByScope.push('storages-record: 未勾选同步')
  if (scopeGroupEnabled(scope, 'mnemon')) {
    const mnDst = join(local.appRoot || '', 'mnemon')
    if (!local.appRoot || (!IS_WIN && !existsSync(mnDst))) {
      // macOS / Linux 上 <AppRoot> 是 .app 包或只读安装目录，往里写会破坏签名/权限：只提示，不动手
      skippedByScope.push('mnemon: 本机记忆数据目录不在客户端包内，未写入（需要时请手动放置）')
    } else {
      pull('mnemon', mnDst)
    }
  } else skippedByScope.push('mnemon: 未勾选同步')

  // 插件设置与工作流：仓库里有的才铺；缺占位符路径的由 pull 记进 skipped，不写半成品
  if (scopeGroupEnabled(scope, 'settings')) {
    for (const entry of SETTINGS_SOURCES) {
      if (!scopeItemEnabled(scope, 'settings', entry.id)) { skippedByScope.push(`settings/${entry.id}: 未勾选`); continue }
      // 工作区登记表有两份来源：settings 里那份是整份快照，workspace 组的合并版更靠谱。
      // ① workspace 组开着时别用快照覆盖（与 apply.ps1 的判断一致）；
      // ② 仓库来自另一套系统时快照里全是 D:\... 路径，铺进去面板会多出一堆打不开的工作区
      //    （实测：真机拉了一次，21 个工作区里 19 个是 Windows 盘符，本机 5 个被顶掉）。
      // 跨平台这条必须先判：云端可能根本没上传 workspace/ 那份登记表，只剩 settings 里这份快照，
      // 走「翻译 + 合并」才能把能对上号的工作区救回来。
      if (entry.id === 'dsh-workspaces.json' && foreign.foreign) {
        // 跨平台：翻译路径后按「本机优先」合并，能对上号的工作区保留、对不上的跳过。
        const src = join(repoRoot, 'settings', entry.id)
        if (!existsSync(src)) { skippedByScope.push(`settings/${entry.id}: 仓库里没有`); continue }
        try {
          const cloudReg = JSON.parse(readFileSync(src, 'utf8'))
          const dstPath = settingsSourcePath(local.dshHome, profileDir, entry)
          let localReg = null
          try { localReg = JSON.parse(readFileSync(dstPath, 'utf8')) } catch { localReg = null }
          const ported = portWorkspaceRegistry({ localReg, cloudReg, ctx: portCtx })
          for (const n of ported.notes) skippedByScope.push(`settings/${entry.id}: ${n}`)
          for (const n of ported.skipped) skippedByScope.push(`settings/${entry.id}: ${n}`)
          const merged = JSON.stringify(ported.registry, null, 2) + '\n'
          let before = ''
          try { before = readFileSync(dstPath, 'utf8') } catch { before = '' }
          // 一条都没并进来就别写：否则会把「空的骨架文件」铺到本机（原本没有这份登记表的情况下）
          if (!ported.notes.length) {
            skippedByScope.push(`settings/${entry.id}: 没有可并到本机的工作区（云端路径在本机都对不上号）`)
            continue
          }
          if (before !== merged && !dryRun) {
            backupBeforeWrite(src, dstPath, local.dshHome, errors)
            mkdirSync(dirname(dstPath), { recursive: true })
            writeFileSync(dstPath, merged, 'utf8')
            written.push(`settings/${entry.id}（移植后合并）`)
          } else if (before !== merged) written.push(`settings/${entry.id}（移植后合并，dryRun）`)
        } catch (e) {
          errors.push(`settings/${entry.id}: 移植失败 ${(e && e.message) || e}`)
        }
        continue
      }
      if (entry.id === 'dsh-workspaces.json') {
        // settings-sources.mjs 把这个 id 映射到 storages/workspace.json —— 与 workspace 组是**同一个文件**。
        // ① workspace 组开着：那边已经按合并方式还原过，这里再铺一次等于用整份快照顶掉合并结果；
        // ② workspace 组关着：**绝不能**裸 pull() 覆盖。整份快照可能缺 unit 头（DSH 存储层抛
        //    malformed-medium，工作区与会话全读不出来），也会把本机自建的工作区连同 defaultWorkspaceId 一起顶掉。
        //    改成走同一套合并函数：只补本机没有的、保留本机 ID 与顺序、同路径收敛成一条。
        if (scopeGroupEnabled(scope, 'workspace')) {
          skippedByScope.push('settings/dsh-workspaces.json: 由 workspace 组按合并方式还原，跳过整份快照')
          continue
        }
        const pickedWs = pickRepoRel(repoRoot, `settings/${entry.id}`)
        if (!pickedWs) { skippedByScope.push(`settings/${entry.id}: 仓库里没有`); continue }
        const wsSrc = join(repoRoot, fromRepoPath(pickedWs.rel))
        const dstPath = settingsSourcePath(local.dshHome, profileDir, entry)
        try {
          const cloudDoc = JSON.parse(readFileSync(wsSrc, 'utf8'))
          const table = (cloudDoc && cloudDoc.tables && cloudDoc.tables.workspaces) || {}
          const cloudList = Object.entries(table).map(([id, w]) => ({ id, ...(w || {}) }))
          let localReg = null
          try { localReg = JSON.parse(readFileSync(dstPath, 'utf8')) } catch { localReg = null }
          const mres = mergeWorkspaceRegistryDoc({ localReg, cloudList, cloudGlobal: cloudDoc.global || {}, roots, foreign: foreign.foreign, dshHome: local.dshHome })
          for (const n of mres.notes) skippedByScope.push(`settings/${entry.id}: ${n}`)
          if (!mres.added.length) {
            skippedByScope.push(`settings/${entry.id}: 本机已有全部工作区，未改动登记表（不整份覆盖）`)
            continue
          }
          const merged = JSON.stringify(mres.doc, null, 2) + '\n'
          let before = ''
          try { before = readFileSync(dstPath, 'utf8') } catch { before = '' }
          if (before !== merged && !dryRun) {
            backupBeforeWrite(wsSrc, dstPath, local.dshHome, errors)
            mkdirSync(dirname(dstPath), { recursive: true })
            writeFileSync(dstPath, merged, 'utf8')
            written.push(`settings/${entry.id}（按 ID 合并，补入 ${mres.added.length} 个工作区）`)
          } else if (before !== merged) written.push(`settings/${entry.id}（按 ID 合并，dryRun）`)
        } catch (e) {
          errors.push(`settings/${entry.id}: ${(e && e.message) || e}`)
        }
        continue
      }
      pull(`settings/${entry.id}`, settingsSourcePath(local.dshHome, profileDir, entry))
    }
  } else skippedByScope.push('settings: 未勾选同步')
  if (!scopeGroupEnabled(scope, 'prompt')) skippedByScope.push('prompt: 未勾选同步')
  else {
    // 全局提示只保留一份共享副本；迁移期与旧平台分区并存时取更新时间最新的一份。
    // 来自另一套系统的内容先按本机路径翻译再应用（Windows 侧 PowerShell 直接读共享根），两边互相拉取。
    const promptCandidates = ['prompt/AGENTS.md', ...(LEGACY_LANES.includes(PLATFORM_LANE) ? [`prompt/${PLATFORM_LANE}/AGENTS.md`] : [])]
    if (scopeItemEnabled(scope, 'prompt', 'AGENTS.md')) {
      // 共享根非空时一律以共享根为准（与 apply.ps1 的 shared 模式一致）：WebDAV 下载按落盘顺序产生 mtime，
      // 旧分区文件 mtime 可能比共享根「新」几秒却内容过时；不能用下载顺序 mtime 跨布局挑主本。
      const sharedPromptAbs = join(repoRoot, fromRepoPath('prompt/AGENTS.md'))
      let sharedPromptNonEmpty = false
      if (isFile(sharedPromptAbs)) {
        try { sharedPromptNonEmpty = readFileSync(sharedPromptAbs, 'utf8').trim().length > 0 } catch { sharedPromptNonEmpty = false }
      }
      const pickedPrompt = sharedPromptNonEmpty
        ? { rel: 'prompt/AGENTS.md', abs: sharedPromptAbs, mtimeMs: 0 }
        : pickNewestRepoFile(repoRoot, promptCandidates.filter((rel) => rel !== 'prompt/AGENTS.md'))
      if (!pickedPrompt) {
        // 共享根与本平台分区都没有提示时，若只有外平台旧分区提示：翻译后暂存到 prompt-from-cloud，
        // 只有本机提示为空时才直接落地；本机已有手写提示绝不静默覆盖（可在面板手动预览合并）。
        const foreignPrompts = LEGACY_LANES.filter((l) => l !== PLATFORM_LANE).map((l) => `prompt/${l}/AGENTS.md`)
        const foreignPick = pickNewestRepoFile(repoRoot, foreignPrompts)
        if (!foreignPick) {
          skipped.push('prompt/AGENTS.md: 仓库里没有')
        } else {
          const live = join(local.dshHome, 'AGENTS.md')
          let liveText = ''
          try { liveText = readFileSync(live, 'utf8') } catch { liveText = '' }
          const rawPrompt = expandTokenText(readFileSync(foreignPick.abs, 'utf8'), roots).replace(/\r\n/g, '\n')
          const ported = portAgentsMd(rawPrompt, getPortCtx())
          const stagePrompt = join(local.dshHome, 'prompt-from-cloud', 'AGENTS.md')
          if (!dryRun) {
            try {
              mkdirSync(dirname(stagePrompt), { recursive: true })
              writeFileSync(stagePrompt, ported.text, 'utf8')
              written.push('prompt-from-cloud/AGENTS.md（外平台提示已翻译暂存）')
            } catch (e) { errors.push(`prompt-from-cloud/AGENTS.md: ${(e && e.message) || e}`) }
          }
          if (!liveText.trim()) {
            const fMiss = missingTokens(ported.text)
            if (fMiss.length) {
              skipped.push(`prompt/AGENTS.md: 待确认路径 ${fMiss.join(', ')}（已保留本机提示，未铺字面量占位符）`)
            } else if (dryRun) written.push('AGENTS.md（本机为空，将落地翻译后的外平台提示，dryRun）')
            else {
              writeFileSync(live, ported.text, 'utf8')
              written.push('AGENTS.md（本机为空，落地翻译后的外平台提示）')
            }
          } else {
            skippedByScope.push(`prompt/AGENTS.md: 仓库只有外平台提示（${foreignPick.rel}），已翻译并暂存到 prompt-from-cloud/AGENTS.md，保留本机提示（两份尚未合并，可在面板「提示词合并」预览合并）`)
          }
        }
      } else {
        const live = join(local.dshHome, 'AGENTS.md')
        let liveText = ''
        try { liveText = readFileSync(live, 'utf8') } catch { liveText = '' }
        const rawPrompt = expandTokenText(readFileSync(pickedPrompt.abs, 'utf8'), roots).replace(/\r\n/g, '\n')
        // 平台分区共存（用户确认的设计）：Mac 与 Windows 专属规则同时保留在提示文件各平台段内，
        // 由 Agent 判断自己当前系统只遵循对应段落；本机非空但仓库尚无的段也保留不丢，不再整份互顶。
        const repoPlat = inferPromptSourcePlatform(rawPrompt, (snapshot.contract && snapshot.contract.os) || '', (snapshot.contract && snapshot.contract.platformFamily) || '', PLATFORM_LANE)
        const legacyPrompts = {}
        const usedLegacyLanes = []
        for (const lane of ['darwin', 'win32', 'linux']) {
          const laneFile = join(repoRoot, 'prompt', lane, 'AGENTS.md')
          if (isFile(laneFile) && laneFile !== pickedPrompt.abs) {
            try {
              const t = expandTokenText(readFileSync(laneFile, 'utf8').replace(/^\uFEFF/, ''), roots)
              if (t.trim()) { legacyPrompts[lane] = t; usedLegacyLanes.push(lane) }
            } catch { /* 旧分区读取失败不挡本次 apply */ }
          }
        }
        const mergeOpts = { repoText: rawPrompt, localText: liveText, localPlatform: PLATFORM_LANE, repoPlatform: repoPlat, legacyPrompts }
        const finalPrompt = mergePromptForApply(mergeOpts)
        const overKeys = getPromptOverwrittenSections(mergeOpts)
        const promptMissing = missingTokens(finalPrompt)
        if (promptMissing.length) {
          skipped.push(`prompt/AGENTS.md: 待确认路径 ${promptMissing.join(', ')}（已保留本机提示）`)
          skippedByScope.push(`prompt/AGENTS.md: 含未确认占位符 ${promptMissing.slice(0, 3).join('、')}，未覆盖本机 AGENTS.md（在面板「本机路径」确认后再拉取）`)
        } else {
          const liveNorm = liveText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
          if (liveNorm === finalPrompt) {
            // 内容一致不写盘（重复 apply 幂等）
          } else if (dryRun) {
            written.push('AGENTS.md（平台分区合并，dryRun）')
          } else {
            backupContentBeforeWrite(finalPrompt, live, local.dshHome, errors)
            writeFileSync(live, finalPrompt, 'utf8')
            written.push(`AGENTS.md（平台分区共存合并，${pickedPrompt.rel}）`)
            if (overKeys.length) {
              const labels = overKeys.map(promptSectionShortLabel).join('、')
              const bkFile = applyBackupDir ? join(applyBackupDir, 'AGENTS.md') : ''
              warnings.push(`本机 AGENTS.md 的 ${labels} 含与云端不同的未同步改动，本次已被云端版本替换（原文件已备份${bkFile ? '到 ' + bkFile : ''}；如需保留请先推送或使用合并工具）`)
              promptOverwriteItems.push({
                repo: 'prompt/AGENTS.md', src: live,
                label: `AGENTS.md（本机未同步段被云端替换：${labels}）`,
                backup: bkFile,
              })
            }
          }
          if (usedLegacyLanes.length) {
            skippedByScope.push(`prompt/AGENTS.md: 已将旧平台分区提示（${usedLegacyLanes.map((l) => `prompt/${l}/AGENTS.md`).join('、')}）的空缺平台段并入共存`)
          }
          skippedByScope.push(`prompt/AGENTS.md: 已按平台分区共存应用（来源 ${pickedPrompt.rel}；macOS/Windows 专属段同时保留，Agent 按当前系统读取对应段）`)
        }
      }
    }
    else skippedByScope.push('prompt/AGENTS.md: 未勾选')
    if (scopeItemEnabled(scope, 'prompt', 'prompt-inject.md')) pull('prompt/prompt-inject.md', join(local.dshHome, 'prompt-inject.md'))
    else skippedByScope.push('prompt/prompt-inject.md: 未勾选')
  }
  if (scopeGroupEnabled(scope, 'skills')) {
    pull('skills', join(local.dshHome, 'skills'))
    mirrorSharedDir({
      srcDir: join(repoRoot, 'skills'), dstDir: join(local.dshHome, 'skills'), dshHome: local.dshHome,
      dryRun, label: 'skills', backupDir: applyBackupDir, written, skipped, errors,
    })
  } else skippedByScope.push('skills: 未勾选同步')
  if (scopeGroupEnabled(scope, 'presets')) {
    pull('presets', join(local.dshHome, '.agent-presets'))
    mirrorSharedDir({
      srcDir: join(repoRoot, 'presets'), dstDir: join(local.dshHome, '.agent-presets'), dshHome: local.dshHome,
      dryRun, label: 'presets', backupDir: applyBackupDir, written, skipped, errors,
    })
  } else skippedByScope.push('presets: 未勾选同步')

  // 会话记录：目录名按本机工作区 ID 重编码，会话日志走 seq 护栏（见 runtime/conversations.mjs）
  if (scopeGroupEnabled(scope, 'conversations')) {
    try {
      const conv = applyConversationsWithGuard({
        repoRoot, dshHome: local.dshHome, backupRoot: applyBackupDir, dryRun,
        scope: scope.groups && typeof scope.groups === 'object' ? scope.groups.conversations : null,
      })
      files += conv.copied
      for (const c of conv.conflicts) conflicts.push(c)
      errors.push(...conv.errors)
      for (const n of conv.notes) skippedByScope.push(`conversations: ${n}`)
    } catch (e) {
      errors.push(`conversations: ${(e && e.message) || e}`)
    }
  } else skippedByScope.push('conversations: 未勾选同步')

  // 插件数据 / 额外路径：按仓库里的 manifest + 本机规则铺回（占位符展开后落到本机路径）
  const extraCfg = readExtraConfig(local.dshHome)
  if (scopeGroupEnabled(scope, 'plugin-data') && extraCfg.pluginData.enabled !== false) {
    const pdRoot = join(repoRoot, 'plugin-data')
    if (existsSync(pdRoot)) {
      let slots = null
      try { slots = JSON.parse(readFileSync(join(pdRoot, 'manifest.json'), 'utf8')).slots } catch { /* 没清单就按目录名猜 */ }
      if (!Array.isArray(slots)) {
        let names = []
        try { names = readdirSync(pdRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) } catch { names = [] }
        slots = names.map((id) => ({ id }))
      }
      for (const slot of slots) {
        if (!slot || !slot.id) continue
        if (!scopeItemEnabled(scope, 'plugin-data', slot.id)) { skippedByScope.push(`plugin-data/${slot.id}: 未勾选`); continue }
        const target = slot.src ? expandTokenText(slot.src, roots) : join(local.dshHome, slot.id)
        if (slot.src && missingTokens(target).length) { skipped.push(`plugin-data/${slot.id}: 待确认路径 ${missingTokens(target).join(', ')}`); continue }
        if (target === local.dshHome || target.length <= local.dshHome.length) { skipped.push(`plugin-data/${slot.id}: 目标路径可疑，跳过`); continue }
        pull(`plugin-data/${slot.id}`, target)
      }
    }
  } else if (scopeGroupEnabled(scope, 'plugin-data')) skippedByScope.push('plugin-data: 已在 extra 规则里关闭')
  else skippedByScope.push('plugin-data: 未勾选同步')

  if (scopeGroupEnabled(scope, 'extra') && extraCfg.extra.enabled !== false) {
    const exRoot = join(repoRoot, 'extra')
    if (existsSync(exRoot)) {
      for (const p of (extraCfg.extra.paths || [])) {
        if (!scopeItemEnabled(scope, 'extra', p.id)) { skippedByScope.push(`extra/${p.id}: 未勾选`); continue }
        const dirEntry = join(exRoot, p.id)
        if (isDir(dirEntry)) { pull(`extra/${p.id}`, p.src); continue }
        let fileEntry = ''
        try {
          const hit = readdirSync(exRoot).find((n) => n.startsWith(`${p.id}.`))
          if (hit) fileEntry = hit
        } catch { /* 没有就跳过 */ }
        if (fileEntry) pull(`extra/${fileEntry}`, p.src)
        else skipped.push(`extra/${p.id}: 仓库里没有`)
      }
    }
  } else if (scopeGroupEnabled(scope, 'extra')) skippedByScope.push('extra: 已在 extra 规则里关闭')
  else skippedByScope.push('extra: 未勾选同步')

  // 与 PowerShell apply.ps1 同名同形的结果摘要：区分「全部应用」与「部分应用」（不把只暂存说成已恢复）
  // R9：把待确认占位符落盘成面板读取的 config-sync-pending-paths.json（无则删旧文件），不再让 /roots missing 恒空
  const pendingMissing = []
  for (const s of skipped) {
    const m = /^(.+): 待确认路径 (.+)$/.exec(String(s || ''))
    if (!m) continue
    const toks = String(m[2]).match(/\{\{(?:APP_ROOT|DSH_HOME|WORKSPACE_HOME|ROOT:[^{}\s]+)\}\}/g) || []
    for (const tok of toks) pendingMissing.push({ token: tok, file: m[1], label: m[1] })
  }
  if (!dryRun) {
    try {
      const pFile = join(local.dshHome, 'config-sync-pending-paths.json')
      if (pendingMissing.length) {
        writeFileSync(pFile, JSON.stringify({ at: new Date().toISOString(), missing: pendingMissing }, null, 2) + '\n', 'utf8')
      } else if (existsSync(pFile)) {
        rmSync(pFile, { force: true })
      }
    } catch { /* 写不进报告不阻断 */ }
  }

  // R9：apply 后在接收机本地扫描根外绝对路径（只落本机 DshHome，不进 git 仓库），闭环面板的跨机路径提示
  if (!dryRun) {
    try {
      const absFile = join(local.dshHome, 'config-sync-absolute-paths.json')
      const localRootVals = [roots.appRoot, roots.dshHome, roots.workspaceHome, ...Object.values(roots.custom || {})]
        .filter(Boolean).map((v) => toRepoPath(String(v)).toLowerCase())
      const items = []
      const scanDir = (dir, scopeName) => {
        if (!isDir(dir)) return
        for (const f of walk(dir)) {
          if (items.length >= 50) break
          if (!/\.(ya?ml|jsonc?)$/i.test(f.rel) || !isTextName(f.full)) continue
          let txt = ''
          try { txt = readFileSync(f.full, 'utf8') } catch { continue }
          txt = txt.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)#.*$/gm, '$1')
          const pushHit = (raw) => {
            if (raw.includes('://')) return
            const norm = raw.replace(/\\/g, '/').toLowerCase()
            for (const lr of localRootVals) if (lr && (norm === lr || norm.startsWith(lr + '/'))) return
            if (items.length < 50 && !items.some((it) => it.file === f.rel && it.path.toLowerCase() === norm)) {
              items.push({ file: `profile-or-settings/${f.rel}`, path: raw.replace(/\\/g, '/'), scope: scopeName })
            }
          }
          const winPathRe = new RegExp('(?<![A-Za-z0-9:])[A-Za-z]:[\\\\/][^\\s"\',;:}\\]]{2,200}', 'g')
          const posixPathRe = new RegExp('(?<![\\w:])/(?:Users|home)/[^/\\s"\',;:}\\]]{1,60}/[^\\s"\',;:}\\]]{1,180}', 'g')
          for (const m of txt.matchAll(winPathRe)) pushHit(m[0].replace(/[.,;)]+$/, ''))
          for (const m of txt.matchAll(posixPathRe)) pushHit(m[0].replace(/[.,;)]+$/, ''))
        }
      }
      scanDir(join(repoRoot, 'profile'), 'config')
      scanDir(join(repoRoot, 'settings'), 'config')
      // 只有当仓库不是本机自己刚推的快照时才把来源标为外机
      const ms = listMachines(repoRoot)
      const myId = (() => { try { return localMachineInfo().id } catch { return '' } })()
      const onlyMe = ms.length > 0 && ms.every((m) => m.id && m.id === myId)
      if (items.length && !onlyMe) {
        writeFileSync(absFile, JSON.stringify({
          at: new Date().toISOString(), machine: `远端仓库来源（${ms[0] && ms[0].os ? ms[0].os : 'other'}）`,
          roots: {}, total: items.length, items,
        }, null, 2) + '\n', 'utf8')
      } else if (existsSync(absFile)) {
        rmSync(absFile, { force: true })
      }
    } catch { /* 报告生成失败不影响同步 */ }
  }

  const partialReasons = []
  if (pendingMissing.length) partialReasons.push(`${pendingMissing.length} 个文件含待确认路径未铺开（已在面板「本机路径」列出）`)
  if (foreignEntriesSkipped) partialReasons.push('部分补丁/模型条目因路径不可移植或未确认占位符保留本机版本')
  if (!bootProfileApplied) partialReasons.push('本机启动配置保留（未覆盖本机 package.json / 机器补丁）')
  if (skippedByScope.some((x) => x.includes('prompt-from-cloud/AGENTS.md') && x.includes('保留本机提示'))) {
    partialReasons.push('外平台提示词已暂存待审阅（未覆盖本机提示）')
  }
  const applyStatus = partialReasons.length ? 'partial' : 'full'
  const applySummary = {
    ok: errors.length === 0,
    status: applyStatus,
    statusText: applyStatus === 'full' ? '全部应用（已勾选组）' : `部分应用：${partialReasons.join('；')}`,
    preserveProfile: !bootProfileApplied,
    profileBootWritten: bootProfileApplied,
    promptStagedOnly: partialReasons.length > 0 && bootProfileApplied,
    backupDir: applyBackupDir,
    at: new Date().toISOString(),
  }
  applySummary.promptOverwritten = promptOverwriteItems.length ? promptOverwriteItems[0].label : ''
  applySummary.promptNote = warnings.join('；')
  if (!dryRun) {
    // 与本机 PowerShell 侧共用同一 schema：{ at, total, items: [{ repo, src, label, backup }] }，面板「被覆盖配置」卡直接可读
    try {
      const ovFile = join(local.dshHome, 'config-sync-overwrite.json')
      let prevItems = []
      try {
        const d = JSON.parse(readFileSync(ovFile, 'utf8'))
        if (d && Array.isArray(d.items)) prevItems = d.items.filter((it) => it && it.repo !== 'prompt/AGENTS.md')
      } catch { prevItems = [] }
      const mergedItems = [...prevItems, ...promptOverwriteItems]
      if (mergedItems.length) {
        writeFileSync(ovFile, JSON.stringify({ at: new Date().toISOString(), total: mergedItems.length, items: mergedItems }, null, 2) + '\n', 'utf8')
      } else if (existsSync(ovFile)) {
        rmSync(ovFile, { force: true })
      }
    } catch { /* 覆盖报告写失败不影响已备份的主流程 */ }
    try { writeFileSync(join(local.dshHome, 'apply-last-result.json'), JSON.stringify(applySummary, null, 2) + '\n', 'utf8') } catch { /* 摘要文件写不进去不影响主结果 */ }
  }

  return { ok: errors.length === 0, written, skipped, errors, conflicts, warnings, files, bytes, local, backupDir: applyBackupDir, skippedByScope, summary: applySummary }
}

/**
 * 只读体检（面板 status 路由用）。
 * 不做任何写操作，可以安全地在客户端运行时调用。
 */
/**
 * 判断「这个仓库是另一套操作系统上传的吗」。
 *
 * 为什么要判：Windows 上推上来的 `profile/package.json` 里有
 * `"@local/xxx": "link:{{ROOT:userHome}}/AppData/Local/xxx"` 这类依赖，`cordis.patch.yml`
 * 里写死了 `D:\c\...` 路径。铺到 macOS 上，pnpm 解不出这个 link 依赖 → profile 起不来，
 * 客户端下次启动直接报错。跨平台同步是 0.6.49 才有的能力，这条护栏必须自己带。
 *
 * 只看证据，不看平台自报（老版本的 host-contract.json 连 os 字段都没有）：
 *   ① 契约里的 platformFamily 与本机不同；
 *   ② `profile/package.json` 里出现盘符 / AppData（Windows 特征）；
 *   ③ `profile/cordis.patch.yml` 里出现 `X:\` 路径。
 */
function foreignRepoEvidence(repoRoot, local, snapshot = profileSnapshot(repoRoot, PLATFORM_LANE)) {
  const reasons = []
  const mine = platformFamily()
  const { contract } = snapshot
  if (contract && contract.platformFamily && String(contract.platformFamily).toLowerCase() !== String(mine).toLowerCase()) {
    reasons.push(`仓库契约记录的平台是 ${contract.platformFamily}，本机是 ${mine}`)
  }
  if (contract && contract.os && local && local.os && String(contract.os).toLowerCase() !== String(local.os).toLowerCase()) {
    reasons.push(`仓库契约记录的系统是 ${contract.os}，本机是 ${local.os}`)
  }
  // 只看**选中的那份快照**（共享根或更新的旧分区）：里面的 Windows 路径特征说明它来自另一套系统。
  const dir = snapshot.dir || join(repoRoot, 'profile')
  if (!IS_WIN && existsSync(join(dir, 'package.json'))) {
    let text = ''
    try { text = readFileSync(join(dir, 'package.json'), 'utf8') } catch { text = '' }
    if (/AppData|(?<![A-Za-z0-9_])[A-Za-z]:[\\/]/.test(text)) reasons.push('profile/package.json 里有 Windows 路径（盘符 / AppData）')
  }
  if (!IS_WIN && existsSync(join(dir, 'cordis.patch.yml'))) {
    let text = ''
    try { text = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8') } catch { text = '' }
    if (/(?<![A-Za-z0-9_])[A-Za-z]:[\\/]|%[A-Za-z0-9_()]+%[\\/]/.test(text)) reasons.push('profile/cordis.patch.yml 里有 Windows 盘符路径')
  }
  return { foreign: reasons.length > 0, reasons }
}

/**
 * 会话还原 + seq 护栏脚本定位。
 * 顺序：插件自带的 tools/ → 插件上一级的 tools/（仓库工作副本就是这种布局）→
 * 仓库里的 tools/ → 仓库根（老仓库把脚本平铺在根上）。Node 引擎直接 import 同目录的护栏模块；
 * 找不到脚本时由 conversations.mjs 的护栏逻辑保守处理，绝不整文件覆盖。
 */
function applyConversationsWithGuard(opts) {
  const here = dirname(fileURLToPath(import.meta.url))
  const guardScript = resolveGuardScript([
    // runtime/tools/ 才是发布包里那份（npm 包不含仓库根的 tools/）；其余是仓库工作副本与老仓库布局
    join(here, 'tools', 'session-log-guard.mjs'),
    join(here, '..', 'tools', 'session-log-guard.mjs'),
    opts.repoRoot ? join(opts.repoRoot, 'tools', 'session-log-guard.mjs') : '',
    opts.repoRoot ? join(opts.repoRoot, 'session-log-guard.mjs') : '',
  ])
  return applyConversations({ ...opts, guardScript })
}

export function status({ repoRoot, dshHome, appRoot, workspaceHome } = {}) {
  const local = probeLocal({ dshHome, appRoot, workspaceHome })
  const contract = repoRoot ? profileSnapshot(repoRoot, PLATFORM_LANE).contract : null
  const machines = repoRoot ? listMachines(repoRoot) : []
  const git = local.git
  const gitState = git && repoRoot ? readGitState(repoRoot, git) : null
  return {
    platform: { os: local.os, osFamily: local.osFamily, arch: local.arch, label: local.os },
    local: {
      dshVersion: local.dshVersion,
      electronVersion: local.electronVersion,
      appRoot: local.appRoot,
      dshHome: local.dshHome,
      workspaceHome: local.workspaceHome,
      clientExe: local.clientExe,
      hasGit: local.hasGit,
      hasNode: local.hasNode,
    },
    contract: contract ? {
      appVersion: contract.appVersion,
      electronVersion: contract.electronVersion,
      platforms: contract.platforms,
      platformFamily: contract.platformFamily,
      os: contract.os,
      arch: contract.arch,
    } : null,
    machines,
    git: gitState,
    warnings: buildWarnings({ local, contract, repoRoot }),
  }
}

/**
 * 跑一条 git 命令（跨平台：macOS / Linux 与 Windows 同一条路径，不依赖 PowerShell）。
 * 之前引擎的 push / pull 完全没有 git 动作 —— 结果是「推送跑了但云端没变化」「拉取跑了但没下载」，
 * 用户在非 Windows 上根本同步不了。这里补上真正的提交与推送。
 */
function gitRun(repoRoot, args, timeoutMs = 300000, envExtra = null) {
  const gitBin = process.env.DSH_SYNC_GIT || 'git'
  const env = envExtra ? { ...process.env, ...envExtra } : undefined
  const r = spawnSync(gitBin, ['-C', repoRoot, ...args], { encoding: 'utf8', timeout: timeoutMs, env })
  return {
    code: r.status == null ? 1 : r.status,
    out: String(r.stdout || '').trim(),
    err: String(r.stderr || '').trim(),
    error: r.error ? String(r.error.message || r.error) : '',
  }
}
/** git 状态（分支 / HEAD / 领先落后 / 工作树脏度）。失败返回 null。 */
function readGitState(repoRoot, git) {
  const run = (args) => {
    const r = spawnSync(git, ['-C', repoRoot, ...args], { encoding: 'utf8', timeout: 15000 })
    return { code: r.status == null ? 1 : r.status, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() }
  }
  try {
    const branch = run(['rev-parse', '--abbrev-ref', 'HEAD'])
    const head = run(['log', '-1', '--oneline'])
    const dirty = run(['status', '--porcelain'])
    const upstream = run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
    let ahead = null, behind = null
    if (upstream.code === 0 && upstream.out) {
      const a = run(['rev-list', '--count', `${upstream.out}..HEAD`])
      const b = run(['rev-list', '--count', `HEAD..${upstream.out}`])
      if (a.code === 0) ahead = Number(a.out) || 0
      if (b.code === 0) behind = Number(b.out) || 0
    }
    return {
      branch: branch.code === 0 ? branch.out : '',
      head: head.code === 0 ? head.out : '',
      dirty: dirty.code === 0 ? dirty.out.split('\n').filter(Boolean).length : 0,
      ahead, behind,
      ok: true,
    }
  } catch {
    return null
  }
}

/** 把体检结果里的「该提醒人的事」收成人类可读的清单。 */
function buildWarnings({ local, contract, repoRoot }) {
  const out = []
  if (!local.hasGit) out.push({ level: 'warn', code: 'no-git', text: '本机找不到 git（推送/拉取都跑不了）' })
  if (!local.hasNode) out.push({ level: 'warn', code: 'no-node', text: '本机找不到 Node 运行时（会话 cwd 修正会被跳过）' })
  if (contract && contract.appVersion && local.dshVersion && contract.appVersion !== local.dshVersion) {
    out.push({
      level: 'warn',
      code: 'version-drift',
      text: `客户端版本不一致：本机 ${local.dshVersion}，仓库契约 ${contract.appVersion}；同平台拉取保留本机启动配置，另一套系统的配置按本机路径移植合并，共享模型列表照常同步`,
    })
  }
  // 跨端：这不是错误，是提示。用户第一次在 macOS 上拉 Windows 推的配置会看到这句。
  if (contract && contract.os && contract.os !== local.os) {
    const from = String(contract.os)
    out.push({
      level: 'info',
      code: 'cross-platform',
      text: `这份配置来自 ${from}（本机 ${local.os}）：拉取会按本机路径展开，首次建议重启一次让插件重装原生模块`,
    })
  }
  return out
}

/**
 * 把 Node 执行体写进仓库根（sync-engine.mjs + 它 import 的几个模块）。
 *
 * 为什么必须有：换机拉取的机器要能在**没有插件**的情况下跑 `node sync-engine.mjs`；
 * 更要紧的是宿主用「仓库根有没有 apply.ps1 / sync-engine.mjs」判断这是不是一个可用仓库。
 * 0.6.49 之前 POSIX 的 capture 只写内容、不写执行体 —— 第一次推送成功后，
 * 仓库立刻变成「像仓库但没执行体」，面板报「这个目录里已经有别的东西」并禁掉后续动作，
 * 用户只能重配一遍。Windows 版一直是连脚本一起写进仓库的，这里补齐同一语义。
 */
export function ensureRepoRunner(repoRoot) {
  const here = dirname(fileURLToPath(import.meta.url))
  // 会话记录组的实现也是随仓库走的（另一台机器没有插件副本时靠仓库这份跑 apply）
  // 这几个是引擎自己 import 的模块，缺一个就 `ERR_MODULE_NOT_FOUND`：
  // 另一台机器没有插件副本时，全靠仓库这份跑 apply（0.6.49 新增的组都依赖它们）。
  const names = [
    'sync-engine.mjs', 'platform.mjs', 'contract.mjs', 'machines.mjs', 'webdav.mjs', 'conversations.mjs',
    'zip.mjs', 'extra-rules.mjs', 'settings-sources.mjs', 'porting.mjs', 'atomic-write.mjs', 'prompt-merge.mjs',
    'post-exit.mjs', 'install-plugin.mjs',
    // Windows PowerShell 执行体骨架也一并入仓：Mac 初始化推送的仓库被 Windows 拉下后，sync.ps1 / apply.ps1 直接可用
    'apply.ps1', 'capture.ps1', 'sync.ps1', 'restore.ps1', 'post-exit.ps1', 'dsh-sync-common.ps1',
  ]
  // 会话日志护栏（apply 还原会话时按 CLI 调它做 seq 比对），仓库里也要有一份，
  // 否则新机器上只会静默降级成「不比对」。
  const tools = ['session-log-guard.mjs', 'session-log-lib.mjs', 'fix-session-cwd.mjs', 'session-cache-guard.mjs']
  const pairs = names.map((n) => [join(here, n), join(repoRoot, n)])
  for (const t of tools) pairs.push([join(here, 'tools', t), join(repoRoot, 'tools', t)])
  const written = []
  for (const [src, dst] of pairs) {
    if (!isFile(src)) continue
    try {
      mkdirSync(dirname(dst), { recursive: true })
      let same = false
      try { same = existsSync(dst) && fileHash(src) === fileHash(dst) } catch { same = false }
      if (!same) { copyFileSync(src, dst); written.push(relative(repoRoot, dst).split(sep).join('/')) }
    } catch { /* 写不进去不阻断同步：仓库里已有旧版执行体也能跑 */ }
  }
  return written
}

/**
 * 新机器首次拉取：把空仓库 / 还没上游的仓库跟 origin 对齐。
 *
 * Windows 版的 sync.ps1 有 Initialize-RepoIfNeeded（init + fetch + checkout）兜这件事；
 * Node 引擎之前**没有**，于是第一次 `pull` 在全新目录上必然停在
 * 「快进合并失败：fatal: no such branch: 'main'」，后面 apply 拿空仓库照跑一遍，
 * 结果「拉取成功、什么都没落地」。macOS 上没有第二条路可退，这个洞必须补。
 *
 * 返回 { ok, bootstrapped, branch, error }
 */
function bootstrapRepo(repoRoot, env = null, remoteUrl = '') {
  const remotes = gitRun(repoRoot, ['remote'], 60000, env)
  if (!remotes.out.split(/\r?\n/).includes('origin')) {
    if (remoteUrl) gitRun(repoRoot, ['remote', 'add', 'origin', String(remoteUrl)], 30000, env)
    else return { ok: false, bootstrapped: false, error: '本机仓库没有 origin：先在面板「云端仓库」里填远端地址并保存，再拉取' }
  }
  // 远端默认分支：ls-remote --symref origin HEAD → "ref: refs/heads/main\tHEAD"
  let branch = ''
  const sym = gitRun(repoRoot, ['ls-remote', '--symref', 'origin', 'HEAD'], 60000, env)
  const m = /ref:\s+refs\/heads\/([^\s]+)\s+HEAD/.exec(sym.out || '')
  if (m) branch = m[1]
  if (!branch) {
    // 没有 HEAD 指向（空仓库）或老 git：退回 init.defaultBranch 或 main
    const guess = gitRun(repoRoot, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], 15000)
    branch = (guess.out || '').replace(/^origin\//, '') || 'main'
  }
  const fetched = gitRun(repoRoot, ['fetch', 'origin', '--prune'], 300000, env)
  if (fetched.code !== 0) {
    return { ok: false, bootstrapped: false, error: `git fetch 失败：${fetched.err || fetched.error}` }
  }
  const hasCommit = gitRun(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'], 15000).code === 0
  const remoteRef = `origin/${branch}`
  let remoteExists = gitRun(repoRoot, ['rev-parse', '--verify', '--quiet', remoteRef], 15000).code === 0
  if (!remoteExists) {
    // 远端默认分支 HEAD 可能指向未出生的分支，但其它分支有提交：按 ls-remote 实际分支选一个拉取
    const headsLs = gitRun(repoRoot, ['ls-remote', '--heads', 'origin'], 60000, env)
    if (headsLs.code === 0 && headsLs.out) {
      const found = headsLs.out.split(/\r?\n/).map((l) => l.match(/refs\/heads\/([^\s]+)$/)).find(Boolean)
      if (found && found[1] !== branch) {
        branch = found[1]
        gitRun(repoRoot, ['fetch', 'origin', '--prune'], 300000, env)
      }
    }
    remoteExists = gitRun(repoRoot, ['rev-parse', '--verify', '--quiet', `origin/${branch}`], 15000).code === 0
  }
  if (!remoteExists) {
    return { ok: true, bootstrapped: false, branch, error: '' }
  }
  if (!hasCommit) {
    // 全新目录：直接按远端分支建本地分支并 checkout
    const targetRef = `origin/${branch}`
    const co = gitRun(repoRoot, ['checkout', '-f', '-B', branch, '--track', targetRef], 120000, env)
    if (co.code !== 0) {
      const co2 = gitRun(repoRoot, ['checkout', '-f', '-b', branch, targetRef], 120000, env)
      if (co2.code !== 0) return { ok: false, bootstrapped: false, error: `git checkout 失败：${co2.err || co2.error || co.err}` }
    }
    return { ok: true, bootstrapped: true, branch, error: '' }
  }
  return { ok: true, bootstrapped: false, branch, error: '' }
}

/** 仓库是否具备同步条件（有 apply.ps1 或 sync-engine 的布局标志）。 */
export function isRepoRoot(dir) {
  if (!dir) return false
  return isFile(join(dir, 'profile', 'package.json')) || isDir(join(dir, 'machines'))
}

/** 便于外部调用者做一次性完整探测。 */
export function probeAll(opts = {}) {
  return probeLocal(opts)
}

/* ============================ 命令行入口 ============================
 * POSIX 脚本（同步-推送.sh / 同步-拉取.sh / 同步-还原.sh）调的就是这里。
 * 参数与 PowerShell 版保持同形，便于两版共用一套仓库与文档：
 *
 *   node sync-engine.mjs push   -RepoRoot <dir> -AppRoot <dir> -DshHome <dir> [-Message "..."]
 *   node sync-engine.mjs pull   -RepoRoot <dir> -AppRoot <dir> -DshHome <dir>
 *   node sync-engine.mjs status -RepoRoot <dir> -DshHome <dir>
 *   node sync-engine.mjs restore -RepoRoot <dir> -DshHome <dir> [-BackupDir <dir>]
 *
 * 直接 `node sync-engine.mjs` 不带子命令时打印用法，便于人工排查。
 */

/** 只认识的参数；打错字时明确提示，而不是静默用默认值跑错目录。 */
function warnUnknownArgs(args, known, usage) {
  const extra = Object.keys(args).filter((k) => !known.includes(k))
  if (!extra.length) return
  console.error(`[!] 未知参数：${extra.map((k) => '-' + k).join(', ')}（已忽略；用法：${usage}）`)
}

/**
 * 确认 repoRoot 自己就是仓库根。
 *
 * git 会从当前目录一路向上找 .git：如果同步仓库被放在另一个仓库的子目录里，
 * 所有 git 操作都会落到**外层仓库**上（实测把用户 home 的 dotfiles 仓库当场撞锁）。
 * 宁可拒绝，也不能替用户改到别的仓库。
 */
function ensureOwnRepo(repoRoot) {
  const norm = (s) => String(s || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  // 0.6.49（macOS 实测）：/var 与 /tmp 都是指向 /private/var、/private/tmp 的符号链接，
  // `git rev-parse --show-toplevel` 报的是**真实路径**，而用户填/系统给的是符号链接写法 ——
  // 只比字面量会把 /tmp/dsh-config 判成「这个目录不是仓库根」，面板的「立即推送」直接失败。
  // 两边都 realpath 一次再比，任何一边解析失败就退回字面量。
  const real = (s) => { try { return realpathSync(String(s || '')) } catch { return String(s || '') } }
  const sameDir = (a, b) => norm(a) === norm(b) || norm(real(a)) === norm(real(b))
  const top = gitRun(repoRoot, ['rev-parse', '--show-toplevel'], 60000)
  if (top.code !== 0) {
    return { ok: false, error: `这个目录还不是 git 仓库：${repoRoot}（先在面板「云端仓库」里初始化，或换成已有仓库）` }
  }
  const got = String(top.out || '').trim().split(/\r?\n/).filter(Boolean).pop() || ''
  if (!got || !sameDir(got, repoRoot)) {
    return {
      ok: false,
      error: `这个目录不是仓库根：git 认到的是 ${got || '(空)'}；请把同步仓库放在独立目录，不要塞在别的仓库里面`,
    }
  }
  return { ok: true, top: got }
}

/** 传给 git 子进程的环境：配置了 sshKey 且未配 core.sshCommand 时带上私钥，绝不改全局 process.env。 */
function syncGitEnv(dshHome, repoRoot = '') {
  const settings = readSyncSettings(dshHome)
  const key = typeof settings.sshKey === 'string' ? settings.sshKey.trim() : ''
  if (!key || !isFile(key)) return null
  const core = gitRun(repoRoot || dshHome, ['config', '--get', 'core.sshCommand'], 15000)
  if (core.code === 0 && core.out.trim()) return null
  const sshExe = findSsh()
  if (!sshExe) return null
  return { GIT_SSH_COMMAND: `"${sshExe}" -i "${key}" -o BatchMode=yes -o StrictHostKeyChecking=accept-new` }
}

const SYNC_RUNNER_TOP_FILES = new Set([
  'apply.ps1', 'capture.ps1', 'sync.ps1', 'restore.ps1', 'post-exit.ps1', 'dsh-sync-common.ps1',
  'sync-engine.mjs', 'contract.mjs', 'conversations.mjs', 'extra-rules.mjs', 'machines.mjs', 'platform.mjs',
  'porting.mjs', 'settings-sources.mjs', 'webdav.mjs', 'zip.mjs', 'post-exit.mjs', 'session-log-guard.mjs',
  'fix-session-cwd.mjs', 'atomic-write.mjs', 'prompt-merge.mjs', 'install-plugin.mjs', 'session-cache-guard.mjs',
])
const SYNC_RUNNER_TOOL_FILES = new Set(['session-log-guard.mjs', 'session-log-lib.mjs', 'fix-session-cwd.mjs', 'session-cache-guard.mjs'])

/**
 * 初始化 git 前的目录安全门禁（R1：递归查已存在内容，不只认顶层目录名）：
 * 本函数在 capture 之前调用，capture 自己会写 profile/prompt 等子目录。因此此刻非 git 目录里只允许：
 * 隐藏项（.gitignore/.git 等）、插件生成的 同步-*.cmd/.sh、已知同步执行体文件、以及只含已知护栏文件的 tools/。
 * 连预放的 settings/ 子目录里藏一个私有 json 都直接拒绝，杜绝把用户个人文件 git add -A 推出去。
 */
function assertSafeInitDirectory(repoRoot, { hasDotGit = false } = {}) {
  try { if (!existsSync(repoRoot)) mkdirSync(repoRoot, { recursive: true }) } catch (e) {
    return { ok: false, error: `建不了仓库目录：${(e && e.message) || e}` }
  }
  let entries = []
  try { entries = readdirSync(repoRoot, { withFileTypes: true }) } catch (e) {
    return { ok: false, error: `读不了仓库目录：${(e && e.message) || e}` }
  }
  // 「上次初始化推送在 capture 后、commit 前失败」留下的半成品识别：
  // ① profile/prompt/settings/machines：即使存在执行体脚本，也只按精确叶子文件名白名单放行；
  // ② skills/extra/... 这类镜像目录：必须在已 git init 目录里、且根目录的 sync-engine.mjs 与当前引擎
  //    逐字节 sha256 相同（确系本插件上次写出的文件），同时目录内所有文件都通过凭据扫描才放行。
  // 普通非同步目录（哪怕塞了一个同名脚本）不含真实执行体时不满足②，一律拒绝。
  let exactEngineRunner = false
  try {
    const selfPath = fileURLToPath(import.meta.url)
    exactEngineRunner = isFile(join(repoRoot, 'sync-engine.mjs'))
      && fileHash(join(repoRoot, 'sync-engine.mjs')) === fileHash(selfPath)
  } catch { exactEngineRunner = false }
  const runnerPresent = exactEngineRunner

  const settingsIds = new Set(SETTINGS_SOURCES.map((e) => e.id))
  const profileLeaves = new Set(['package.json', 'cordis.patch.yml', 'cordis.yml', 'pnpm-lock.yaml', 'package-lock.json', 'pnpm-workspace.yaml', 'host-contract.json', 'models.yml'])
  const promptLeaves = new Set(['AGENTS.md', 'prompt-inject.md'])
  const captureMirrorDirs = new Set(['skills', 'presets', 'workspace', 'conversations', 'plugin-data', 'local-plugins', 'mnemon', 'storages-record', 'extra'])
  const stray = []
  const flatCheck = (dirName, allowedSet) => {
    let subs = []
    try { subs = readdirSync(join(repoRoot, dirName), { withFileTypes: true }) } catch { subs = [{ name: '(不可读)' }] }
    for (const s of subs) {
      if (!s.isFile() || (s.isSymbolicLink && s.isSymbolicLink()) || (allowedSet && !allowedSet.has(s.name))) stray.push(`${dirName}/${s.name}`)
    }
  }
  const mirrorContentOk = (dirName) => {
    let checked = 0
    for (const f of walk(join(repoRoot, dirName))) {
      if (++checked > 5000) return false
      if (f.size > 0 && fileLooksSecret(f.full, f.size)) return false
    }
    return true
  }

  for (const ent of entries) {
    const name = ent.name
    if (name.startsWith('.')) continue
    if (ent.isSymbolicLink && ent.isSymbolicLink()) { stray.push(name); continue }
    if (/^同步-[\s\S]*\.(cmd|sh)$/i.test(name) && ent.isFile()) continue
    if (SYNC_RUNNER_TOP_FILES.has(name) && ent.isFile()) continue
    if (name === 'tools' && ent.isDirectory()) {
      let subs = []
      try { subs = readdirSync(join(repoRoot, 'tools'), { withFileTypes: true }) } catch { subs = [{ name: '(不可读)' }] }
      for (const s of subs) {
        if (!s.isFile() || !SYNC_RUNNER_TOOL_FILES.has(s.name)) stray.push(`tools/${s.name}`)
      }
      continue
    }
    if (runnerPresent && ent.isDirectory()) {
      if (name === 'profile') { flatCheck('profile', profileLeaves); continue }
      if (name === 'prompt') { flatCheck('prompt', promptLeaves); continue }
      if (name === 'settings') { flatCheck('settings', settingsIds); continue }
      if (name === 'machines') {
        let subs = []
        try { subs = readdirSync(join(repoRoot, 'machines'), { withFileTypes: true }) } catch { subs = [{ name: '(不可读)' }] }
        for (const s of subs) {
          if (!s.isFile() || (s.isSymbolicLink && s.isSymbolicLink()) || !/^[a-zA-Z0-9._-]+\.json$/.test(s.name)) stray.push(`machines/${s.name}`)
        }
        continue
      }
      if (hasDotGit && exactEngineRunner && captureMirrorDirs.has(name)) {
        if (mirrorContentOk(name)) continue
        stray.push(`${name}/(含凭据或文件数超限)`)
        continue
      }
    }
    stray.push(name)
  }
  if (stray.length) {
    return {
      ok: false,
      stray,
      error: `目录里含有非同步文件/目录（${stray.slice(0, 5).join('、')}${stray.length > 5 ? ' 等' : ''}）：为防把个人文件误提交推送到远端，拒绝自动初始化。请换空目录，或先把无关文件移走`,
    }
  }
  return { ok: true }
}

function runRemoteLs(remoteUrl, optionsAndPatterns, timeoutMs, envExtra) {
  // 参数顺序必须严格是 `git ls-remote [options] <repository> [refs...]`：
  // 把 remoteUrl 拼在 'HEAD' / 'refs/heads/*' 后面会让 git 把 'HEAD' 当成远端仓库地址而报 exit 128。
  const gitBin = process.env.DSH_SYNC_GIT || 'git'
  const env = envExtra ? { ...process.env, ...envExtra } : process.env
  const opts = optionsAndPatterns.filter((a) => String(a).startsWith('-'))
  const pats = optionsAndPatterns.filter((a) => !String(a).startsWith('-'))
  return spawnSync(gitBin, ['ls-remote', ...opts, remoteUrl, ...pats], { encoding: 'utf8', timeout: timeoutMs, env })
}

/** ls-remote 解析远端分支（含 HEAD 符号引用默认分支），不 fetch 'HEAD'，不受 unborn master/main 影响。 */
function probeRemoteGitBranches(remoteUrl, env) {
  const r = runRemoteLs(remoteUrl, ['ls-remote', '--symref', 'HEAD', 'refs/heads/*'], 45000, env)
  let out = r.stdout || ''
  if (r.status !== 0) {
    const r2 = runRemoteLs(remoteUrl, ['ls-remote', '--heads'], 45000, env)
    if (r2.status !== 0) return { ok: false, error: String(r2.stderr || r2.error || r.stderr || '').trim().slice(-300) || 'ls-remote 失败' }
    out = r2.stdout || ''
  }
  let defaultBranch = ''
  const branches = []
  for (const line of String(out).split(/\r?\n/)) {
    const sym = line.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/)
    if (sym) { defaultBranch = sym[1]; continue }
    const m = line.match(/^([0-9a-f]{40,64})\s+refs\/heads\/(.+)$/)
    if (m) branches.push({ name: m[2], oid: m[1] })
  }
  return { ok: true, defaultBranch, branches }
}

/**
 * 数远端分支树里的文件数（「有分支但树为空」也算空仓库，与宿主 status/prepare 口径一致）。
 * 在临时 bare 目录里按显式 refspec `+refs/heads/<b>:refs/heads/<b>` fetch，避免本机没有 tracking ref 导致后续 lease 报错。
 * 返回 { ok, files, defaultBranch, branches, error }：默认分支有内容优先返回其文件数；默认分支空时看其它分支（最多 4 个）。
 */
function resolveEmptyRemoteDefaultBranch(remoteUrl, env) {
  // 完全空（0 提交）的裸仓库 ls-remote 不输出 unborn HEAD；临时 clone 空仓库可从 HEAD symbolic-ref 精确读到远端预设默认分支
  const gitBin = process.env.DSH_SYNC_GIT || 'git'
  const tmp = mkdtempSync(join(tmpdir(), 'dcs-empty-head-'))
  try {
    const r = spawnSync(gitBin, ['clone', '--quiet', remoteUrl, tmp], { encoding: 'utf8', timeout: 30000, env: env ? { ...process.env, ...env } : process.env })
    if (r.status === 0) {
      const s = spawnSync(gitBin, ['-C', tmp, 'symbolic-ref', 'HEAD'], { encoding: 'utf8', timeout: 10000 })
      const m = /refs\/heads\/([^\s]+)/.exec(s.stdout || '')
      if (m) return m[1]
    }
  } catch { /* 回退 main */ } finally {
    try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 忽略 */ }
  }
  return 'main'
}

function countRemoteBranchFiles(remoteUrl, env) {
  const gitBin = process.env.DSH_SYNC_GIT || 'git'
  const probe = probeRemoteGitBranches(remoteUrl, env)
  if (!probe.ok) return { ok: false, error: probe.error }
  if (!probe.branches.length) return { ok: true, files: 0, defaultBranch: probe.defaultBranch || resolveEmptyRemoteDefaultBranch(remoteUrl, env), branches: [], branchOids: {} }
  const ordered = [...probe.branches].sort((a, b) => {
    const rank = (n) => (n === (probe.defaultBranch || '') ? 0 : n === 'main' ? 1 : 2)
    return rank(a.name) - rank(b.name)
  })
  const branchOids = {}
  for (const b of probe.branches) branchOids[b.name] = b.oid
  const tmp = mkdtempSync(join(tmpdir(), 'dcs-tree-probe-'))
  try {
    const initR = spawnSync(gitBin, ['init', '--bare', '--quiet', tmp], { encoding: 'utf8', timeout: 20000 })
    if (initR.status !== 0) return { ok: false, error: '临时探测仓库初始化失败' }
    let anyFetchOk = false
    for (const b of ordered.slice(0, 4)) {
      const refspec = `+refs/heads/${b.name}:refs/heads/${b.name}`
      const f1 = spawnSync(gitBin, ['-C', tmp, 'fetch', '--depth', '1', '--no-tags', '--filter=blob:none', remoteUrl, refspec], {
        encoding: 'utf8', timeout: 60000, env: env ? { ...process.env, ...env } : process.env,
      })
      let fetched = f1.status === 0
      if (!fetched) {
        const f2 = spawnSync(gitBin, ['-C', tmp, 'fetch', '--depth', '1', '--no-tags', remoteUrl, refspec], {
          encoding: 'utf8', timeout: 60000, env: env ? { ...process.env, ...env } : process.env,
        })
        fetched = f2.status === 0
      }
      if (!fetched) continue
      anyFetchOk = true
      const lt = spawnSync(gitBin, ['-C', tmp, 'ls-tree', '-r', '--name-only', `refs/heads/${b.name}`], { encoding: 'utf8', timeout: 20000 })
      if (lt.status !== 0) continue
      const cnt = String(lt.stdout || '').split('\n').filter((x) => x.trim()).length
      if (cnt > 0 || b.name === ordered[0].name) {
        if (cnt > 0 || ordered.slice(0, 4).length === 1) return { ok: true, files: cnt, defaultBranch: probe.defaultBranch || ordered[0].name, branches: probe.branches.map((x) => x.name), branchOids }
      }
    }
    if (anyFetchOk) {
      // 检查过的前几个分支全是空树 → 远端无有效文件
      return { ok: true, files: 0, defaultBranch: probe.defaultBranch || ordered[0].name, branches: probe.branches.map((x) => x.name), branchOids }
    }
    return { ok: false, error: '远端分支存在但拉取分支树失败（网络/认证/权限）' }
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 忽略 */ }
  }
}

/** 本地 git 排除项：prepare 生成的 同步-*.sh/.cmd 含本机绝对路径，只在本机用，不入库推到远端。 */
function ensureGitInfoExclude(repoRoot) {
  try {
    const p = join(repoRoot, '.git', 'info', 'exclude')
    mkdirSync(dirname(p), { recursive: true })
    let cur = ''
    try { cur = readFileSync(p, 'utf8') } catch { cur = '' }
    const lines = cur.replace(/\r\n/g, '\n').split('\n').filter((l) => l !== '')
    let changed = false
    for (const rule of ['/同步-*.sh', '/同步-*.cmd']) {
      if (!lines.includes(rule)) { lines.push(rule); changed = true }
    }
    if (changed || !cur) writeFileSync(p, lines.join('\n') + '\n', 'utf8')
  } catch { /* exclude 写不进去不阻断 */ }
}

/**
 * 提交前凭据门禁（与 sync.ps1 提交前凭据闸对齐）：扫描暂存区所有待提交文件（含文件名规则与内容规则），
 * 只要有一个文件疑似私钥/令牌，就不提交不推送。防 capture 之外的预置文件被 git add 带进 commit。
 */
function assertNoSecretInStagedFiles(repoRoot, envExtra) {
  const r = gitRun(repoRoot, ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR'], 60000, envExtra)
  if (r.code !== 0) return { ok: false, error: `读取暂存文件清单失败：${r.err || r.error}` }
  const bad = []
  for (const rel of String(r.out || '').split('\0').filter(Boolean)) {
    if (rel.startsWith('/') || rel.split('/').some((seg) => seg === '..')) { bad.push(rel); continue }
    const full = join(repoRoot, ...rel.split('/'))
    try {
      if (!isFile(full)) continue
      const st = statSync(full)
      if (st.size > 100 * 1024 * 1024) { bad.push(`${rel}（超大文件 >100MB）`); continue }
      const sample = readSampleLation(full, st.size)
      if (hasSecretLeak(rel, sample)) bad.push(rel)
    } catch { /* 读不到的由 git 自己处理 */ }
  }
  if (bad.length) {
    return { ok: false, error: `提交前凭据门禁拦截：暂存区含 ${bad.length} 个疑似凭据/密钥/超限文件（${bad.slice(0, 5).join('、')}），已取消提交与推送，远端未改动` }
  }
  return { ok: true }
}

/**
 * 为 CLI push / pull 准备本机 git 仓库（在 capture 与 git init 之前做远端探测与门禁）。
 * 统一按 `rev-parse --verify HEAD` 判「本机是否已有提交」：手工 git init 过但没 commit 的目录同样要走空仓库校验。
 */
function ensureGitRepoForSync(repoRoot, { dshHome, remoteUrl = '', env = null, mode = 'push' } = {}) {
  const settings = readSyncSettings(dshHome)
  const url = String(remoteUrl || settings.remoteUrl || '').trim()
  const hasDotGit = isDir(join(repoRoot, '.git')) || isFile(join(repoRoot, '.git'))
  let hasLocalHead = false
  if (hasDotGit) {
    const own = ensureOwnRepo(repoRoot)
    if (!own.ok) return own
    hasLocalHead = gitRun(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'], 15000, env).code === 0
    if (hasLocalHead) {
      const remotes = gitRun(repoRoot, ['remote'], 60000, env)
      if (!remotes.out.split(/\r?\n/).includes('origin') && url) {
        gitRun(repoRoot, ['remote', 'add', 'origin', url], 30000, env)
      }
      ensureGitInfoExclude(repoRoot)
      return { ok: true, initialized: false, hasLocalHead: true }
    }
  }

  // 本机还没有提交（新目录，或手工 git init 了但无 commit）：必须先过目录安全门禁 + 远端内容探测
  const safe = assertSafeInitDirectory(repoRoot, { hasDotGit })
  if (!safe.ok) return safe
  if (!url) {
    return { ok: false, error: '还没有配置远端 Git 仓库地址（remoteUrl / origin）：请先在「云端仓库」填写远端地址再操作' }
  }

  let leaseInfo = null
  let pushTargetBranch = ''
  if (mode === 'push') {
    // 在 git init 与 capture 之前探测远端树文件数：云端非空或连不上都绝不落 .git / 提交残留
    const cnt = countRemoteBranchFiles(url, env)
    if (!cnt.ok) return { ok: false, error: `初始化推送前探测云端失败（未修改本地仓库）：${cnt.error}` }
    if (cnt.files > 0) {
      return { ok: false, error: `云端仓库已有内容（分支树约 ${cnt.files} 个文件，非空仓库），不能在本机空仓库上直接初始化推送覆盖：请先点「拉取」把云端拉下来` }
    }
    const targetBranch = (cnt.defaultBranch && (!cnt.branches || !cnt.branches.length || cnt.branches.includes(cnt.defaultBranch))) ? cnt.defaultBranch : (cnt.branches && cnt.branches.length ? cnt.branches[0] : (cnt.defaultBranch || 'main'))
    pushTargetBranch = targetBranch
    if (cnt.branches && cnt.branches.length) {
      const oid = cnt.branchOids && cnt.branchOids[targetBranch]
      if (oid) leaseInfo = { branch: targetBranch, oid }
    }
    if (hasDotGit) gitRun(repoRoot, ['remote', 'add', 'origin', url], 30000, env)
  } else if (mode === 'pull') {
    const probe = probeRemoteGitBranches(url, env)
    if (!probe.ok) return { ok: false, error: `拉取前连接远端 Git 仓库失败（未修改本地仓库）：${probe.error}` }
    if (!probe.branches.length) return { ok: false, error: '远端仓库还没有任何分支，没有内容可拉取（请先在一台机器初始化推送）' }
  }

  if (!hasDotGit) {
    const init = gitRun(repoRoot, ['init'], 60000, env)
    if (init.code !== 0) return { ok: false, error: `git init 失败：${init.err || init.error || init.out}` }
  }
  const remotes = gitRun(repoRoot, ['remote'], 60000, env)
  if (!remotes.out.split(/\r?\n/).includes('origin')) {
    const add = gitRun(repoRoot, ['remote', 'add', 'origin', url], 30000, env)
    if (add.code !== 0) return { ok: false, error: `添加 origin 失败：${add.err || add.error}` }
  }
  ensureGitInfoExclude(repoRoot)

  if (mode === 'push') {
    let wantBranch = leaseInfo ? leaseInfo.branch : pushTargetBranch
    if (!wantBranch) {
      const defCfg = gitRun(repoRoot, ['config', '--get', 'init.defaultBranch'], 15000, env)
      wantBranch = (defCfg.code === 0 && defCfg.out.trim()) ? defCfg.out.trim() : 'main'
    }
    gitRun(repoRoot, ['symbolic-ref', 'HEAD', `refs/heads/${wantBranch}`], 15000, env)
    return { ok: true, initialized: true, hasLocalHead: false, branch: wantBranch, lease: leaseInfo }
  }
  return { ok: true, initialized: true, hasLocalHead: false }
}

/** 把 `a=b` / `--a b` / `-a b` 混写的参数解析成对象。 */
function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const tok = String(argv[i])
    if (!tok.startsWith('-')) continue
    const clean = tok.replace(/^-+/, '')
    const eq = clean.indexOf('=')
    if (eq > 0) { out[clean.slice(0, eq)] = clean.slice(eq + 1); continue }
    const next = argv[i + 1]
    if (next !== undefined && !String(next).startsWith('-')) { out[clean] = String(next); i++ }
    else out[clean] = true
  }
  return out
}

function readSyncSettings(dshHome) {
  try {
    const p = join(dshHome, 'dsh-config-sync.json')
    if (!existsSync(p)) return {}
    return JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return {}
  }
}

/** 递归拷贝（不删目标里已有的其它文件），返回写入文件数。 */
function copyTreeCount(from, to) {
  if (!existsSync(from)) return 0
  const st = statSync(from)
  if (!st.isDirectory()) {
    mkdirSync(dirname(to), { recursive: true })
    copyFileSync(from, to)
    return 1
  }
  let n = 0
  mkdirSync(to, { recursive: true })
  for (const e of readdirSync(from, { withFileTypes: true })) {
    n += copyTreeCount(join(from, e.name), join(to, e.name))
  }
  return n
}

/** 插件目录：优先 <appRoot>/dsh-config-sync-*，其次 profile/node_modules 里的安装副本。 */
function findPluginTarget({ appRoot, dshHome, profileName }) {
  const cands = []
  if (appRoot && isDir(appRoot)) {
    try {
      for (const e of readdirSync(appRoot, { withFileTypes: true })) {
        if (e.isDirectory() && /^dsh-config-sync/.test(e.name)) cands.push(join(appRoot, e.name))
      }
    } catch { }
  }
  const nm = join(dshHome, 'profiles', profileName || 'desktop', 'node_modules', 'dsh-profile-config-sync')
  if (isDir(nm)) cands.push(nm)
  // 有多个候选时取最新的那份（最近安装/升级的那个）
  cands.sort((x, y) => {
    try { return statSync(y).mtimeMs - statSync(x).mtimeMs } catch { return 0 }
  })
  return cands[0] || ''
}

/**
 * 还原「插件」或「会话」快照（-SnapshotKind plugin / session）。
 * 与 restore.ps1 的两个分支一一对应：
 *   plugin  → 快照内容写回插件目录（半截备份会多一层 <插件目录名>/，取其内容），当前插件先整份留底
 *   session → 快照里的 --xxx-- 目录写回 <dshHome>/sessions，同名目录先留底
 */
function restoreNonProfile({ kind, snapDir, dshHome, appRoot, profileName, stamp, a }) {
  if (kind === 'plugin') {
    const target = String(a.PluginDir || a.pluginDir || '') || findPluginTarget({ appRoot, dshHome, profileName })
    if (!target) {
      console.error('找不到要回滚的插件目录：请传 -PluginDir（例如 <客户端根>/dsh-config-sync-0.1.0）')
      return 2
    }
    let srcRoot = snapDir
    let kids = readdirSync(srcRoot, { withFileTypes: true })
    if (kids.length === 1 && kids[0].isDirectory() && /^dsh-config-sync/.test(kids[0].name)) {
      srcRoot = join(srcRoot, kids[0].name)
      kids = readdirSync(srcRoot, { withFileTypes: true })
      console.log(`备份里只有一层安装目录，取其内容：${srcRoot}`)
    }
    if (!kids.length) {
      console.error(`这份备份里没有任何文件：${snapDir}`)
      return 2
    }
    let ver = 'unknown'
    try { ver = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).version || ver } catch { }
    const bk = join(dshHome, 'backups', `plugin-${ver}-${stamp}`)
    console.log(`先把当前插件备份到 ${bk}（回滚错了还能再回滚回来）`)
    copyTreeCount(target, bk)
    let n = 0
    for (const it of kids) n += copyTreeCount(join(srcRoot, it.name), join(target, it.name))
    console.log(`已把插件回滚到 ${snapDir} 的内容（写入 ${n} 个顶层条目 → ${target}）`)
    console.log(`回滚前的插件已备份：${bk}`)
    console.log('重启客户端后生效')
    return 0
  }

  // session
  const dirs = readdirSync(snapDir, { withFileTypes: true }).filter((e) => e.isDirectory())
  if (!dirs.length) {
    console.error(`这份备份里没有会话目录（顶层应为 --xxx-- 目录）：${snapDir}`)
    return 2
  }
  const sessions = join(dshHome, 'sessions')
  const bk = join(dshHome, 'backups', `session-${stamp}`)
  mkdirSync(sessions, { recursive: true })
  mkdirSync(bk, { recursive: true })
  let n = 0
  for (const d of dirs) {
    const existing = join(sessions, d.name)
    if (existsSync(existing)) copyTreeCount(existing, join(bk, d.name))
    copyTreeCount(join(snapDir, d.name), existing)
    n += 1
  }
  console.log(`已把 ${n} 个会话目录写回 ${sessions}；同名目录先前的状态已备份到 ${bk}`)
  console.log('重启客户端后可在这台机器的会话列表里看到还原后的会话')
  return 0
}

/** 命令行主流程。返回进程退出码。 */
export async function runCli(argv) {
  const [cmd, ...rest] = argv
  const a = parseArgs(rest)
  // 打错参数（-BackupDirr / -RepRoot）时明确提示：静默忽略等于按默认目录跑，可能写到别处。
  warnUnknownArgs(a, [
    'RepoRoot', 'repoRoot', 'DshHome', 'dshHome', 'AppRoot', 'appRoot', 'WorkspaceHome', 'workspaceHome',
    'ProfileName', 'profileName', 'Message', 'message', 'BackupDir', 'backupDir',
    'SnapshotKind', 'snapshotKind', 'PluginDir', 'pluginDir', 'Force', 'force',
    'AllowVersionDrift', 'allowVersionDrift',
    // 0.6.49：还原/铺开的「只看不动」开关。面板生成的 POSIX 脚本第一步就调 -DryRun，
    // 不认这个参数会打一行「未知参数」警告，还把 -DryRun 当多余参数忽略 —— 计划变真跑。
    'DryRun', 'dryRun',
    'RemoteUrl', 'remoteUrl',
  ], 'node sync-engine.mjs <status|push|pull|restore> -RepoRoot <dir> -DshHome <dir>')
  const repoRoot = a.RepoRoot || a.repoRoot || process.cwd()
  const dshHome = a.DshHome || a.dshHome || localDshHome()
  const appRoot = a.AppRoot || a.appRoot || ''
  const workspaceHome = a.WorkspaceHome || a.workspaceHome || ''
  const profileName = a.ProfileName || a.profileName || 'desktop'
  const syncSettings = readSyncSettings(dshHome)
  const useWebdav = webdavActive(syncSettings)
  const w = normalizeWebdav(syncSettings)

  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log([
      '用法：node sync-engine.mjs <命令> [参数]',
      '',
      '命令：',
      '  status    只读体检（平台 / 版本 / 契约 / git 状态 / 已登记机器）',
      '  push      本机 → 仓库（capture）',
      '  pull      仓库 → 本机（apply）',
      '  restore   从快照还原本机 profile',
      '',
      '参数：',
      '  -RepoRoot <dir>       仓库目录（默认当前目录）',
      '  -DshHome <dir>        DSH 配置根（默认 $DSH_HOME 或 ~/.dsh）',
      '  -AppRoot <dir>        客户端安装根（留空自动探测）',
      '  -WorkspaceHome <dir>  工作区根（留空用默认）',
      '  -ProfileName <name>   profile 名（默认 desktop）',
      '  -Message <text>       提交说明（仅 push）',
      '  -BackupDir <dir>      还原哪份快照（仅 restore）',
      '  -SnapshotKind <kind>  快照类型 profile|plugin|session（仅 restore，默认 profile）',
      '  -PluginDir <dir>      插件快照回滚到哪个目录（仅 restore -SnapshotKind plugin）',
    ].join('\n'))
    return 0
  }

  try {
    if (cmd === 'status') {
      const st = status({ repoRoot, dshHome, appRoot, workspaceHome, profileName })
      console.log(JSON.stringify(st, null, 2))
      return 0
    }
    if (cmd === 'push') {
      if (useWebdav) {
        if (!isSecureUrl(w.url)) {
          console.error('WebDAV 地址不是 https（明文传输密码有风险）；确需使用请设 DSH_SYNC_ALLOW_INSECURE=1')
          return 1
        }
        const repoReady = existsSync(join(repoRoot, 'profile', 'package.json'))
        if (!repoReady) {
          const probe = await testConnection(w)
          if (!probe.ok) { console.error(`WebDAV 探测失败：${probe.error}`); return 1 }
          if (probe.files > 0) { console.error('云端 WebDAV 已有内容，本机还是空的，请先执行拉取'); return 1 }
          mkdirSync(repoRoot, { recursive: true })
        }
      }
      // 非 Windows 的 git 模式必须先确保本机是安全的 git 仓库再 capture：
      // 旧顺序先 capture 后 ensureOwnRepo，失败后目录留下 profile/package.json 被误判成健康仓库。
      const gitEnv = syncGitEnv(dshHome, repoRoot)
      let ready = { ok: true, initialized: false }
      if (!useWebdav) {
        const isAlready = isDir(join(repoRoot, '.git')) || isFile(join(repoRoot, '.git'))
        if (!isAlready) console.log('== 初始化仓库 ==')
        ready = ensureGitRepoForSync(repoRoot, {
          dshHome, remoteUrl: String(a.RemoteUrl || a.remoteUrl || ''), env: gitEnv, mode: 'push',
        })
        if (!ready.ok) { console.error(`[!] ${ready.error}`); return 1 }
      }
      console.log('== 抓取配置（capture）==')
      const r = capture({ repoRoot, dshHome, appRoot, workspaceHome, profileName })
      for (const c of r.changed) console.log(`  + ${c}`)
      for (const e of r.errors) console.error(`  [!] ${e}`)
      console.log(`capture 完成：${r.files} 个文件 / ${r.bytes} 字节，变更 ${r.changed.length} 项`)
      if (!r.ok) return 1
      if (!useWebdav) {
        // git 模式：把 capture 出来的改动提交，再推到 origin。
        // 先确认这个目录就是仓库根：否则 git 会向上找到外层仓库，改到别的仓库上去。
        console.log('== 提交 ==')
        const own = ensureOwnRepo(repoRoot)
        if (!own.ok) { console.error(own.error); return 1 }
        const add = gitRun(repoRoot, ['add', '-A'], 300000, gitEnv)
        if (add.code !== 0) { console.error(`git add 失败：${add.err || add.error}`); return 1 }
        const secretGate = assertNoSecretInStagedFiles(repoRoot, gitEnv)
        if (!secretGate.ok) { console.error(`[!] ${secretGate.error}`); return 1 }
        const dirty = gitRun(repoRoot, ['status', '--porcelain'], 60000, gitEnv)
        if (dirty.code !== 0) { console.error(`git status 失败：${dirty.err || dirty.error}`); return 1 }
        const changed = dirty.out ? dirty.out.split(/\r?\n/).filter(Boolean).length : 0
        if (changed > 0) {
          const msg = String(a.Message || a.message || `sync: capture ${new Date().toISOString().slice(0, 19)} @ ${hostname()}`)
          const commit = gitRun(repoRoot, ['commit', '-m', msg], 60000, gitEnv)
          if (commit.code !== 0) { console.error(`git commit 失败：${commit.err || commit.error}`); return 1 }
          console.log(`已提交 ${changed} 个文件：${msg}`)
        } else {
          console.log('没有变更需要提交')
        }
        const remotes = gitRun(repoRoot, ['remote'], 60000, gitEnv)
        if (!remotes.out.split(/\r?\n/).includes('origin')) {
          console.error('本机仓库没有 origin：先在面板「云端仓库」里填远端地址并保存，再推送')
          return 1
        }
        console.log('== 推送 ==')
        const hasUpstream = gitRun(repoRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], 60000, gitEnv).code === 0
        const branchNow = gitRun(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], 15000, gitEnv).out || 'main'
        let pushArgs = null
        if (hasUpstream) pushArgs = ['push']
        else if (ready.lease && ready.lease.branch === branchNow && ready.lease.oid) {
          // 远端「有分支但树为空」：按远端当前 oid 显式给 lease，不靠本机 tracking ref（避免 stale info 误报）
          pushArgs = ['push', `--force-with-lease=refs/heads/${branchNow}:${ready.lease.oid}`, '-u', 'origin', `HEAD:refs/heads/${branchNow}`]
        } else {
          // 显式 HEAD:refs/heads/<branch>：远端 HEAD 指向未出生的 master 而本地是 main 时也不会推错分支
          pushArgs = ['push', '-u', 'origin', `HEAD:refs/heads/${branchNow}`]
        }
        const pushed = gitRun(repoRoot, pushArgs, 300000, gitEnv)
        if (pushed.code !== 0) {
          const perr = `${pushed.err || ''}\n${pushed.out || ''}`
          if (/non-fast-forward|fetch first|\[rejected\]|stale info/i.test(perr)) {
            console.error(`git push 被拒绝（远端有本机没有的提交或租约已过期）：请先「拉取」合并最新内容后再推送（${pushed.err || pushed.out}）`)
          } else {
            console.error(`git push 失败（网络/认证/权限，详见错误输出）：${pushed.err || pushed.error || pushed.out}`)
          }
          return 1
        }
        console.log(pushed.err || pushed.out || '已推送')
      }
      if (useWebdav) {
        // downloadRepo 留在本地镜像里的 `.conflict-<ts>` 留底不是配置内容：先移到 backups，绝不上传
        const arch = archiveLocalConflictBackups(repoRoot, dshHome)
        if (arch.moved.length) console.log(`本地镜像清理：已把 ${arch.moved.length} 个 .conflict-* 留底副本移到备份目录（不上传）`)
        for (const e of arch.errors) console.error(`  [!] ${e}`)
        // 用户主动选择的「删除云端副本」队列保持在上传前消费（已删本地的排除文件不能被 upload 重新传回），
        // 但只移除删除成功的前缀，失败项写回队列供下次重试。迁移清理不在此处，放到上传并验证之后。
        const delQ = readCloudDeleteQueue(dshHome)
        if (delQ.prefixes.length) {
          const del = await deletePrefixes(w, delQ.prefixes)
          console.log(`云端清理：按「删除云端副本」删除 ${del.deleted.length} 个文件（${delQ.prefixes.length} 条前缀）`)
          for (const e of del.errors) console.error(`  [!] ${e}`)
          writeCloudDeletePrefixes(dshHome, del.remaining || [])
          if ((del.remaining || []).length) console.log(`  [!] 删除云端副本有 ${del.remaining.length} 条前缀未删成功，已保留队列待重试`)
        }
        const up = await uploadRepo(w, repoRoot)
        for (const e of up.errors) console.error(`  [!] ${e}`)
        console.log(`WebDAV 上传：上传 ${up.uploaded.length} · 跳过 ${up.skipped.length} · 错误 ${up.errors.length}`)
        // 顺手清掉老版本推上去的浏览器剖面（Login Data / Cookies 不该待在云端）
        const purge = await purgeForbiddenFromCloud(w)
        const lockPurge = await purgeStaleLocksFromCloud(w)
        if (purge.deleted.length) console.log(`云端清理：删除 ${purge.deleted.length} 个历史文件（浏览器剖面）`)
        for (const e of purge.errors) console.error(`  [!] ${e}`)
        if (lockPurge.deleted.length) console.log(`云端清理：删除 ${lockPurge.deleted.length} 个历史 session.lock（陈旧锁）`)
        for (const e of lockPurge.errors) console.error(`  [!] ${e}`)
        // 旧平台分区迁移清理：只在上传之后执行，且内部逐个回读目标 sha256 验证一致 + 内容等价才删远端旧文件
        if (!up.ok) console.log('迁移清理提示：替换上传有错误，未通过云端目标字节回读验证的旧分区一律保留不删')
        const mig = await processMigrationCleanup(w, dshHome, repoRoot)
        for (const line of mig.lines) console.log(line)
        for (const e of mig.errors) console.error(`  [!] 迁移清理：${e}`)
        for (const p of mig.pendingNotes.slice(0, 5)) console.log(`  [i] ${p}`)
        const cfPurge = await purgeConflictBackupsFromCloud(w)
        if (cfPurge.deleted.length) console.log(`云端清理：删除 ${cfPurge.deleted.length} 个历史 .conflict-* 留底副本（非配置内容）`)
        for (const e of cfPurge.errors) console.error(`  [!] ${e}`)
        return up.ok ? 0 : 1
      }
      return 0
    }
    if (cmd === 'pull') {
      if (useWebdav) {
        if (!isSecureUrl(w.url)) {
          console.error('WebDAV 地址不是 https（明文传输密码有风险）；确需使用请设 DSH_SYNC_ALLOW_INSECURE=1')
          return 1
        }
        const probe = await testConnection(w)
        if (!probe.ok) { console.error(`WebDAV 探测失败：${probe.error}`); return 1 }
        if (!probe.exists || probe.files <= 0) { console.error('云端 WebDAV 目录里还没有内容，请先在一台机器推送'); return 1 }
        mkdirSync(repoRoot, { recursive: true })
        const dn = await downloadRepo(w, repoRoot)
        for (const e of dn.errors) console.error(`  [!] ${e}`)
        console.log(`WebDAV 下载：下载 ${dn.downloaded.length} · 跳过 ${dn.skipped.length} · 冲突 ${dn.conflicts.length} · 错误 ${dn.errors.length}`)
        if (!dn.ok) return 1
      }
      if (!useWebdav) {
        // git 模式：先把云端拿下来。之前完全没有这一步，等于「拉取」只把**本地仓库**铺到本机，
        // 云端有更新永远拉不下来。
        console.log('== 初始化仓库 / 同步云端仓库 ==')
        const gitEnv = syncGitEnv(dshHome, repoRoot)
        // 全新空目录首次拉取：先安全初始化本机 git 并绑 origin，再交给 bootstrapRepo checkout 远端分支
        // （旧代码在这里 ensureOwnRepo 失败直接 return 1，下面已有的 bootstrapRepo 永远走不到）。
        const ready = ensureGitRepoForSync(repoRoot, {
          dshHome, remoteUrl: String(a.RemoteUrl || a.remoteUrl || ''), env: gitEnv, mode: 'pull',
        })
        if (!ready.ok) { console.error(`[!] ${ready.error}`); return 1 }
        const own = ensureOwnRepo(repoRoot)
        if (!own.ok) { console.error(own.error); return 1 }
        const remotes = gitRun(repoRoot, ['remote'], 60000, gitEnv)
        if (!remotes.out.split(/\r?\n/).includes('origin')) {
          console.error('本机仓库没有 origin：先在面板「云端仓库」里填远端地址并保存，再拉取')
          return 1
        }
        const boot = bootstrapRepo(repoRoot, gitEnv, String(a.RemoteUrl || a.remoteUrl || ''))
        if (!boot.ok) {
          console.error(boot.error)
          console.error('离线或认证失败时不会用旧仓库覆盖本机，已停下')
          return 1
        }
        if (boot.bootstrapped) {
          console.log(`已把云端仓库拉到本机（分支 ${boot.branch}）`)
        } else {
          const worktree = gitRun(repoRoot, ['status', '--porcelain'], 60000, gitEnv).out
          if (worktree) {
            console.error('[!] 仓库工作区有未提交改动，跳过自动合并（先在仓库里提交或清理，再拉取）')
          } else {
            // 本机有提交但还没上游（例如换机后手工 init 过）：先绑上游再快进
            const hasUpstream = gitRun(repoRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], 60000, gitEnv).code === 0
            if (!hasUpstream && boot.branch) {
              const local = gitRun(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], 15000, gitEnv).out || boot.branch
              gitRun(repoRoot, ['branch', '--set-upstream-to', `origin/${boot.branch}`, local], 30000, gitEnv)
            }
            const merged = gitRun(repoRoot, ['merge', '--ff-only', '@{upstream}'], 120000, gitEnv)
            if (merged.code !== 0) {
              console.error(`[!] 快进合并失败：${merged.err || merged.error}（继续用当前本地仓库内容）`)
            } else {
              console.log(merged.out || '仓库已是最新')
            }
          }
        }
      }
      // 版本策略在 apply 内统一执行，保证 CLI、面板与直接调用不会出现三个不同结果。
      // -DryRun：只打印「会写哪些项」，一个字节都不落盘。Windows 版的还原脚本
      // 先跑一遍 -DryRun 再确认，POSIX 的还原脚本同样需要这一步（见 index.js buildSh）。
      const dryRun = a.DryRun === true || a.dryRun === true
      const r = apply({ repoRoot, dshHome, appRoot, workspaceHome, profileName, dryRun })
      for (const wItem of r.written) console.log(`  > ${wItem}`)
      for (const s of r.skipped) console.log(`  - 跳过 ${s}`)
      for (const s of r.skippedByScope.filter((s) => /^(profile|prompt)(\/|:)/.test(s))) console.log(`  [!] ${s}`)
      for (const s of r.skipped.filter((s) => /profile|prompt/.test(String(s)))) console.log(`  - 未铺：${s}`)
      for (const e of r.errors) console.error(`  [!] ${e}`)
      if (r.backupDir) console.log(`  被覆盖的本机文件已留底：${r.backupDir}`)
      console.log(`apply 完成：写入 ${r.written.length} 项 / ${r.files} 个文件，跳过 ${r.skipped.length} 项`)
      return r.ok ? 0 : 1
    }
    if (cmd === 'restore') {
      // POSIX 版还原：从仓库里的快照目录拷回 profile / 插件 / 会话。
      // 快照布局与 PowerShell 版一致（backups/config-<时间戳>/profile/...）。
      const snapDir = a.BackupDir || a.backupDir || ''
      // -SnapshotKind：面板生成的还原脚本会带这个参数（profile / plugin / session）。
      // 旧实现完全忽略它 —— 拿插件/会话快照跑 profile 还原，结果要么报「快照里没有 profile/」，
      // 要么（布局碰巧像）把 profile 覆盖成一份插件目录。
      const kind = String(a.SnapshotKind || a.snapshotKind || 'profile').toLowerCase()
      if (!snapDir) {
        console.error('restore 需要 -BackupDir <快照目录>')
        return 2
      }
      // 拼错的快照类型不能静默当 profile：那是「以为在还原插件，实际覆盖了 profile」。
      if (!['profile', 'plugin', 'session'].includes(kind)) {
        console.error(`未知的快照类型：${kind}（可选 profile / plugin / session）`)
        return 2
      }
      if (!existsSync(snapDir)) {
        console.error(`快照目录不存在：${snapDir}`)
        return 2
      }
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')
      if (kind === 'plugin' || kind === 'session') {
        return restoreNonProfile({ kind, snapDir, dshHome, appRoot, profileName, stamp, a })
      }
      const profileDir = join(dshHome, 'profiles', profileName)
      // 快照布局有三种，都要认：
      //   <snap>/profile/…            —— 引擎早先的还原约定
      //   <snap>/profiles/<name>/…    —— 引擎 apply 的备份（按 dshHome 相对路径落盘）
      //   <snap>/package.json + …     —— PowerShell apply 的备份（平铺）
      // 只认第一种会让「在另一台机器上还原」直接失败。
      const layoutCandidates = [join(snapDir, 'profile'), join(snapDir, 'profiles', profileName), snapDir]
      const FLAT_MARKERS = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.yml', 'cordis.patch.yml', 'AGENTS.md', 'prompt-inject.md']
      // 第一种：带 profile 目录的布局；第二种：平铺布局 —— 但必须真的含至少一个 profile 文件。
      // 只按「是个目录」就认，会把空目录/指错的目录也当快照：先建一份无用的还原前备份，
      // 再打印「已从 X 还原（写入 0 个文件）」，最后才报失败。
      const src = layoutCandidates.find((d) => existsSync(join(d, 'package.json')))
        || layoutCandidates.find((d) => d === snapDir && FLAT_MARKERS.some((f) => existsSync(join(d, f))))
      if (!src) {
        console.error(`快照里没有可还原的 profile（没找到 profile/ 或平铺的 package.json 等文件）：${snapDir}`)
        return 2
      }
      // -DryRun：只报计划（会覆盖哪些文件、留底到哪），不读不写 ——
      // 与 PowerShell 版 restore.ps1 -DryRun 同语义，给确认框前面那一步用。
      if (a.DryRun === true || a.dryRun === true) {
        const countIn = (dir) => walk(dir).length
        console.log(`[计划] 快照：${snapDir}（${kind}）`)
        console.log(`[计划] 目标：${profileDir}`)
        console.log(`[计划] 将写入 ${countIn(src)} 个文件；当前 profile 有 ${countIn(profileDir)} 个文件会被先留底`)
        console.log(`[计划] 未做任何改动（-DryRun）`)
        return 0
      }
      const restoreBackupRoot = join(dshHome, 'backups', `restore-before-${stamp}`)
      mkdirSync(profileDir, { recursive: true })
      // 还原同样是"覆盖本机"：先把当前 profile 留底，否则还原错了没有回头路。
      for (const f of walk(profileDir)) {
        const target = join(restoreBackupRoot, fromRepoPath(f.rel))
        mkdirSync(dirname(target), { recursive: true })
        copyFileSync(f.full, target)
      }
      // 根必须用探测值（appRoot 可能为空串）——否则 {{APP_ROOT}} 会被展开成空，写出坏路径
      if (src === snapDir) {
        // 平铺快照：只还原 profile 的那几个文件，另外 AGENTS.md 属于 dshHome 根。
        const profileFiles = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.yml', 'cordis.patch.yml']
        let restored = 0
        for (const f of profileFiles) {
          const s = join(snapDir, f)
          if (!existsSync(s)) continue
          copyFileSync(s, join(profileDir, f)); restored++
        }
        for (const f of ['AGENTS.md', 'prompt-inject.md']) {
          const s = join(snapDir, f)
          if (!existsSync(s)) continue
          copyFileSync(s, join(dshHome, f)); restored++
        }
        console.log(`已从 ${snapDir} 还原 profile → ${profileDir}（平铺快照，写入 ${restored} 个文件）`)
        console.log(`还原前的 profile 已留底：${restoreBackupRoot}`)
        return restored > 0 ? 0 : 2
      }
      const exp = copyWithExpand(src, profileDir, readSyncRoots(dshHome, probeLocal({ dshHome, appRoot, workspaceHome })))
      console.log(`已从 ${snapDir} 还原 profile → ${profileDir}（写入 ${exp.files} 个文件）`)
      for (const s of exp.skipped || []) console.error(`  - 跳过 ${s}`)
      console.log(`还原前的 profile 已留底：${restoreBackupRoot}`)
      return 0
    }
    console.error(`未知命令：${cmd}（用 help 看用法）`)
    return 2
  } catch (e) {
    console.error(`执行失败：${e && e.stack ? e.stack : e}`)
    return 1
  }
}

// 只有被直接执行时才跑 CLI（被 import 时不产生副作用）。
// 判据用 process.argv[1] 与本文件路径比较，兼容符号链接与相对路径调用。
const invokedDirectly = (() => {
  try {
    const self = resolve(process.argv[1] || '')
    return self === resolve(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  runCli(process.argv.slice(2)).then((code) => process.exit(code)).catch((e) => {
    console.error(e)
    process.exit(1)
  })
}
