// 会话记录（conversations 组）的跨平台实现。
//
// 为什么要有这个文件
//   0.6.49 之前这一组只有 Windows 的 capture.ps1 / apply.ps1 会做，macOS / Linux 上
//   勾了「会话记录」也只是勾着好看（面板现在会标明不支持）。这里把它搬进 Node 引擎，
//   与 PowerShell 版**同一套目录命名与同一份 session-index.json**，两边能互相同步。
//
// 关键约定（与 capture.ps1 / apply.ps1 逐条对齐，改这里必须同步改那边）
//   1. 本机目录名 = 工作区绝对路径的编码（`--Users-huanyu-projects--`），换机必变；
//      仓库里已登记工作区一律用稳定名 `--ws-<workspaceId>--`（ID 跨机不变），
//      im 用 `--im--`，对不上工作区的按原名穿透（passthrough）。
//   2. `conversations/session-index.json` 记「仓库目录名 ↔ workspaceId」，apply 靠它反推
//      本机目录名；认不出的 ID 不写入活动的会话目录。
//   3. 投影缓存只作为存量快照抓取，不铺到别的宿主；由宿主自行重建。
//   4. 默认工作区（`*-default-workspace--`）永远不参与同步。
//   5. 会话日志用自带的护栏对账。冲突、未知格式或对账失败时保留两边，绝不退回整文件覆盖。

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { decide, reconcileSessionLog } from './tools/session-log-guard.mjs'

const BS = sep
/** 会话数据块：本机源 → 仓库目标（仓库内一律用 / 分隔）。 */
export const CONVERSATION_BLOCKS = [
  { src: ['sessions'], dst: 'sessions', remap: true },
  { src: ['attachments'], dst: 'attachments', remap: false },
  // Projection cache is derived from the authoritative session event log.
  // Keep capturing it for old-repo interop, but never apply a peer's stale cache.
  { src: ['storages', 'session_projcache', 'sessions'], dst: 'session_projcache', remap: false, apply: false },
  { src: ['storages', 'vision_router_session_policy', 'policies'], dst: 'vision_router_session_policy', remap: false },
]

/** 与 DSH JSONL 持久层的项目键一致：按 UTF-16 编码，合并分隔符，限制组件长度。 */
export function sessionDirName(path) {
  const raw = String(path || '')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

/** 旧版同步器用 Unicode code point；捕获时也识别这种目录，但还原使用宿主的目录键。 */
function legacySessionDirName(path) {
  let out = '--'
  for (const ch of String(path || '').replace(/^[\\/]+/, '')) {
    const c = ch.codePointAt(0)
    if (c === 58) continue
    if (c === 92 || c === 47) { out += '-'; continue }
    if (c < 128) out += ch
    else out += '~' + c.toString(16).toUpperCase().padStart(4, '0')
  }
  return out + '--'
}

/** 仓库里的稳定目录名（与 capture.ps1 的 Get-RepoSessionDirName 一致）。 */
export function repoSessionDirName(kind, id, localDir) {
  if (kind === 'ws' && id) {
    const safe = String(id).replace(/[^A-Za-z0-9_.-]/g, '_')
    if (safe) return `--ws-${safe}--`
  }
  if (kind === 'im') return '--im--'
  return localDir
}

export function isDefaultWorkspaceDir(name) {
  return Boolean(name) && /-default-workspace--$/.test(String(name))
}

/** 会话日志文件（要过 seq 护栏的那类），与 dsh-sync-common.ps1 的 Test-SessionLogFile 一致。 */
export function isSessionLogFile(relOrName) {
  const leaf = String(relOrName || '').split(/[\\/]/).pop() || ''
  return /^session(\.[A-Za-z0-9]+)*\.jsonl(\.zstd)?$/i.test(leaf)
}

/** SQLite persistence and journal artifacts are not portable session logs. */
function isSessionDatabaseFile(relOrName) {
  const leaf = String(relOrName || '').split(/[\\/]/).pop() || ''
  return /(^|[\\/])\.segments(?:$|[\\/])/i.test(String(relOrName || ''))
    || /\.(?:sqlite|sqlite3|db|db3)(?:-(?:wal|shm|journal))?$/i.test(leaf)
}

// 备份只能在仓库外。已存在的符号链接也要计入，避免本地备份被当作同步内容上传。
function resolvedLocation(file) {
  const path = resolve(file)
  try { return realpathSync(path) } catch (e) {
    if (e.code !== 'ENOENT' || dirname(path) === path) throw e
    return join(resolvedLocation(dirname(path)), basename(path))
  }
}

function localLogBackupDir(dir, repoRoot) {
  const rel = relative(resolvedLocation(repoRoot), resolvedLocation(dir))
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? dir : ''
}

function sameContent(a, b) {
  try {
    const sa = statSync(a), sb = statSync(b)
    if (sa.size !== sb.size) return false
    const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
    return hash(a) === hash(b)
  } catch { return false }
}

/** 目录下的一级子目录名（不存在就空数组）。 */
function listDirNames(root) {
  try { return readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) } catch { return [] }
}

function listFiles(root) {
  const out = []
  const walk = (dir) => {
    let names = []
    try { names = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of names) {
      const abs = join(dir, e.name)
      if (e.isDirectory() && !e.name.startsWith('.sync-session-')) walk(abs)
      else if (e.isFile()) out.push(abs)
    }
  }
  if (existsSync(root)) walk(root)
  return out
}

/** 读本机工作区登记表：目录名编码 ↔ workspaceId ↔ 本机路径。 */
export function readWorkspaceMap(dshHome) {
  const encToId = new Map()
  const pathById = new Map()
  try {
    const reg = JSON.parse(readFileSync(join(dshHome, 'storages', 'workspace.json'), 'utf8'))
    const ws = reg && reg.tables && reg.tables.workspaces
    if (ws && typeof ws === 'object') {
      for (const [id, val] of Object.entries(ws)) {
        const p = val && typeof val.path === 'string' ? val.path : ''
        if (!p) continue
        encToId.set(sessionDirName(p), id)
        const oldName = legacySessionDirName(p)
        if (!encToId.has(oldName)) encToId.set(oldName, id)
        pathById.set(id, p)
      }
    }
  } catch { /* 没有登记表：全部按原名穿透 */ }
  return { encToId, pathById }
}

/**
 * 找 im 会话目录的本机名。
 * 短路径（ADMINI~1）时和 DSH 自己写的长名对不上 —— 先精确命中，否则在所有 `*-im--` 里
 * 挑文件最多的那个（当次机器一定在用的那个）。
 */
function findImDirName(sessionsRoot, dshHome) {
  const want = sessionDirName(join(dshHome, 'im'))
  let names = []
  try { names = readdirSync(sessionsRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) } catch { return '' }
  if (names.includes(want)) return want
  const cands = names.filter((n) => /-im--$/.test(n))
  if (!cands.length) return ''
  let best = cands[0], bestCount = -1
  for (const n of cands) {
    const count = listFiles(join(sessionsRoot, n)).length
    if (count > bestCount) { bestCount = count; best = n }
  }
  return best
}

/** 建「仓库目录名 → 本机目录名」映射所需的信息（capture 与 apply 共用）。 */
function planDirs({ dshHome, encToId, pathById, scope, useRepoDirs }) {
  const sessionsRoot = join(dshHome, 'sessions')
  const imLocal = join(dshHome, 'im')
  const imDirName = findImDirName(sessionsRoot, dshHome)
  const entries = []
  const localToRepo = new Map()
  const skipLocal = new Set()
  // 被跳过工作区的会话 ID（projcache / vision_router 是按 sessionId 命名的，不是工作区目录名）
  const skipSids = new Set()
  const notes = []

  let names = []
  try { names = readdirSync(sessionsRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() } catch { names = [] }

  const repoDirs = new Set()

  for (const name of names) {
    if (isDefaultWorkspaceDir(name)) { notes.push(`默认工作区不参与同步，跳过：${name}`); continue }
    const wsId = encToId.get(name) || ''
    if (wsId && !workspaceEnabled(scope, wsId)) {
      skipLocal.add(name)
      for (const sub of listDirNames(join(sessionsRoot, name))) skipSids.add(sub)
      notes.push(`跳过（未勾选同步）该工作区的会话：${name}`)
      continue
    }
    if (wsId) {
      const repoDir = repoSessionDirName('ws', wsId, name)
      localToRepo.set(name, repoDir)
      if (!repoDirs.has(repoDir)) entries.push({ dir: repoDir, workspaceId: wsId })
      repoDirs.add(repoDir)
    } else if (imDirName && name === imDirName) {
      const repoDir = repoSessionDirName('im', '', name)
      localToRepo.set(name, repoDir)
      entries.push({ dir: repoDir, special: 'im' })
    } else {
      entries.push({ dir: name, passthrough: true })
      notes.push(`会话目录无法对应到已登记工作区，按原名保留：${name}`)
    }
  }
  // 反方向：仓库目录名 → 本机目录名（apply 用）
  const repoToLocal = new Map()
  for (const [localDir, repoDir] of localToRepo) repoToLocal.set(repoDir, localDir)
  return { entries, localToRepo, repoToLocal, skipLocal, skipSids, notes, imLocal, imDirName, pathById, sessionsRoot, useRepoDirs }
}

/**
 * 某个工作区是否勾选（scope.groups.conversations 的形状见 config-sync-scope.json：
 * `{enabled?:false, excluded?:[工作区ID...]}`）。
 */
function workspaceEnabled(scope, wsId) {
  if (!scope) return true
  if (scope.enabled === false) return false
  const excluded = Array.isArray(scope.excluded) ? scope.excluded : []
  return !excluded.includes(String(wsId))
}

function writeIndexIfChanged(convDir, entries) {
  const text = JSON.stringify({ unit: { name: 'dsh-session-sync', version: 1 }, entries }, null, 2) + '\n'
  const p = join(convDir, 'session-index.json')
  let before = ''
  try { before = readFileSync(p, 'utf8').replace(/\r\n/g, '\n') } catch { /* 没有就写 */ }
  if (before === text) return false
  mkdirSync(convDir, { recursive: true })
  writeFileSync(p, text, 'utf8')
  return true
}

/**
 * 抓取会话记录到仓库。
 * @returns {{ok:boolean, files:number, bytes:number, changed:string[], errors:string[], notes:string[]}}
 */
export function captureConversations({ repoRoot, dshHome, scope = null, log = console.log } = {}) {
  const convDir = join(repoRoot, 'conversations')
  const changed = []
  const errors = []
  const notes = []
  let files = 0
  let bytes = 0
  if (scope?.enabled === false) return { ok: true, files, bytes, changed, errors, notes }

  const { encToId, pathById } = readWorkspaceMap(dshHome)
  const plan = planDirs({ dshHome, encToId, pathById, scope, useRepoDirs: true })
  notes.push(...plan.notes)
  const excludedIds = Array.isArray(scope?.excluded) ? scope.excluded : []
  const excludedRepoDirs = new Set(excludedIds.map((id) => repoSessionDirName('ws', id, '')))
  for (const dir of plan.skipLocal) excludedRepoDirs.add(dir)

  mkdirSync(convDir, { recursive: true })
  // 某台旧宿主少了新代际或另一台机器的日志，缺席并不表示删除。
  // 保留这些目录的原索引，保证以后拉取仍能反查工作区。
  const entries = new Map(plan.entries.map((entry) => [entry.dir, entry]))
  for (const entry of readConversationIndex(convDir)) {
    if (entries.has(entry.dir) || excludedRepoDirs.has(entry.dir) || isDefaultWorkspaceDir(entry.dir)
      || (entry.workspaceId && !workspaceEnabled(scope, String(entry.workspaceId)))) continue
    if (existsSync(join(convDir, 'sessions', entry.dir))) entries.set(entry.dir, entry)
  }
  if (writeIndexIfChanged(convDir, [...entries.values()])) changed.push('conversations/session-index.json')

  for (const block of CONVERSATION_BLOCKS) {
    const srcRoot = join(dshHome, ...block.src)
    if (!existsSync(srcRoot)) continue
    const dstRoot = join(convDir, block.dst)
    mkdirSync(dstRoot, { recursive: true })
    /** 仓库里应该存在的相对路径（/ 分隔）→ 本机源文件 */
    const wanted = new Map()
    for (const abs of listFiles(srcRoot)) {
      const relLocal = relative(srcRoot, abs).split(BS).join('/')
      // 运行期锁文件不进仓库：`session.lock` 是 0 字节的内核文件锁目标（POSIX flock / Windows 独占句柄），
      // 不是 pid 文件；铺到另一台机器上没有意义，直接跳过。
      if (/(^|\/)session\.lock$/.test(relLocal)) continue
      // 附件块里的 .db 可能是用户真实附件；只有会话/缓存/策略块里的 SQLite 才是运行态，跨机必跳过。
      if (block.dst !== 'attachments' && isSessionDatabaseFile(relLocal)) continue
      const parts = relLocal.split('/')
      if (parts.length > 1 && isDefaultWorkspaceDir(parts[0])) continue
      if (block.remap && parts.length > 1 && plan.skipLocal.has(parts[0])) continue
      if (!block.remap && (block.dst === 'session_projcache' || block.dst === 'vision_router_session_policy') && parts.length > 1) {
        const sid = parts[0].replace(/\.[^.]+$/, '')
        if (plan.skipSids.has(sid)) continue
      }
      if (block.remap && plan.localToRepo.has(parts[0])) parts[0] = plan.localToRepo.get(parts[0])
      const rel = parts.join('/')
      const sources = wanted.get(rel) || []
      sources.push(abs)
      wanted.set(rel, sources)
    }

    // 写：内容一致就不动（避免每次 capture 都把整棵会话树刷一遍）
    for (const [rel, sources] of wanted) {
      const dst = join(dstRoot, rel.split('/').join(BS))
      if (sources.length > 1 && sources.some((source) => !sameContent(source, sources[0]))) {
        errors.push(`conversations/${block.dst}/${rel}: 同一工作区旧目录与新目录有不同内容，仓库与本机原件均保留`)
        continue
      }
      const abs = sources[0]
      if (existsSync(dst) && sameContent(abs, dst)) continue
      try {
        if (block.remap && isSessionLogFile(rel)) {
          const backupDir = localLogBackupDir(join(dshHome, 'backups', 'session-sync-capture', dirname(rel)), repoRoot)
          const verdict = reconcileSessionLog(abs, dst, { backupDir })
          if (!verdict.ok) { errors.push(`conversations/${block.dst}/${rel}: ${verdict.detail}`); continue }
          if (!verdict.wrote) continue
        } else {
          mkdirSync(dirname(dst), { recursive: true })
          copyFileSync(abs, dst)
        }
        files += 1
        bytes += statSync(dst).size
        changed.push(`conversations/${block.dst}/${rel}`)
      } catch (e) {
        errors.push(`conversations/${block.dst}/${rel}: ${(e && e.message) || e}`)
      }
    }
    // 会话日志不是整目录镜像；只有明确排除的工作区仍按原规则从镜像剔除。
    for (const abs of listFiles(dstRoot)) {
      const rel = relative(dstRoot, abs).split(BS).join('/')
      if (wanted.has(rel)) continue
      if (block.dst !== 'attachments' && isSessionDatabaseFile(rel)) continue
      if (block.remap && isSessionLogFile(rel) && !excludedRepoDirs.has(rel.split('/')[0])
        && !isDefaultWorkspaceDir(rel.split('/')[0])) continue
      try {
        rmSync(abs, { force: true })
        files += 1
        changed.push(`conversations/${block.dst}/${rel}（删除）`)
      } catch (e) {
        errors.push(`删除 conversations/${block.dst}/${rel} 失败：${(e && e.message) || e}`)
      }
    }
  }

  return { ok: errors.length === 0, files, bytes, changed, errors, notes }
}

function readConversationIndex(convDir) {
  try {
    const doc = JSON.parse(readFileSync(join(convDir, 'session-index.json'), 'utf8').replace(/^\uFEFF/, ''))
    return Array.isArray(doc?.entries) ? doc.entries.filter((e) => e && typeof e.dir === 'string'
      && e.dir && e.dir !== '.' && e.dir !== '..' && !/[\\/:\0]/.test(e.dir)) : []
  } catch { return [] }
}

/**
 * 把仓库里的会话记录铺回本机。
 *
 * 会话日志走 seq 护栏：本机与仓库都有且不同时，先问护栏「谁更全 / 要不要并集」，
 * 它说不能写（坏档）就跳过这一个文件并记进 errors，其余继续。
 */
export function applyConversations({ repoRoot, dshHome, scope = null, backupRoot = '', dryRun = false } = {}) {
  const convDir = join(repoRoot, 'conversations')
  const result = { ok: true, copied: 0, skipped: 0, conflicts: [], errors: [], notes: [] }
  if (scope?.enabled === false) return result
  if (!existsSync(convDir)) { result.notes.push(`仓库里没有 ${convDir}，跳过会话还原`); return result }

  const { encToId, pathById } = readWorkspaceMap(dshHome)
  const plan = planDirs({ dshHome, encToId, pathById, scope, useRepoDirs: false })
  const repoToLocal = new Map(plan.repoToLocal)
  const skipRepoDirs = new Set()
  for (const [localDir] of plan.localToRepo) {
    if (plan.skipLocal.has(localDir)) skipRepoDirs.add(plan.localToRepo.get(localDir))
  }

  // session-index.json：仓库目录名 → 本机目录名与 cwd。
  const fromIndex = new Map()
  const unknownDirs = new Set()
  for (const e of readConversationIndex(convDir)) {
    const repoDir = e.dir
    if (e.workspaceId && !workspaceEnabled(scope, String(e.workspaceId))) { skipRepoDirs.add(repoDir); result.notes.push(`跳过（未勾选同步）该工作区的会话：${repoDir}`); continue }
    const cwd = e.special === 'im' ? plan.imLocal : e.workspaceId ? plan.pathById.get(String(e.workspaceId)) : ''
    if (cwd && isAbsolute(cwd)) fromIndex.set(repoDir, { dir: sessionDirName(cwd), cwd })
    else if (e.workspaceId) unknownDirs.add(repoDir)
  }
  const mapFirst = (rel) => {
    const parts = rel.split('/')
    if (parts.length < 2) return { rel, cwd: '' }
    const repoDir = parts[0]
    if (skipRepoDirs.has(repoDir)) return null
    const indexed = fromIndex.get(repoDir)
    const localDir = indexed?.dir || repoToLocal.get(repoDir) || repoDir
    if (!indexed && localDir === repoDir && (unknownDirs.has(repoDir) || /^--ws-.*--$/.test(repoDir))) {
      result.notes.push(`${rel}: 工作区在本机未登记，会话保留在仓库`)
      return null
    }
    if (isDefaultWorkspaceDir(localDir)) return null
    parts[0] = localDir
    const cwd = indexed?.cwd || plan.pathById.get(encToId.get(localDir)) || (localDir === plan.imDirName ? plan.imLocal : '')
    return { rel: parts.join('/'), cwd: cwd && isAbsolute(cwd) ? cwd : '' }
  }

  for (const block of CONVERSATION_BLOCKS) {
    const srcRoot = join(convDir, block.dst)
    if (!existsSync(srcRoot)) continue
    if (block.apply === false) {
      result.notes.push('跳过外部会话投影缓存，由本机宿主重建')
      continue
    }
    for (const abs of listFiles(srcRoot)) {
      const relRepo = relative(srcRoot, abs).split(BS).join('/')
      // 仓库里可能还留着老版本抓进去的 session.lock：铺回去会变成陈旧锁，直接跳过
      if (/(^|\/)session\.lock$/.test(relRepo)) continue
      if (block.dst !== 'attachments' && isSessionDatabaseFile(relRepo)) { result.skipped += 1; continue }
      let rel = relRepo
      let cwd = ''
      if (block.remap) {
        const mapped = mapFirst(relRepo)
        if (mapped === null) { result.skipped += 1; continue }
        rel = mapped.rel
        cwd = mapped.cwd
      }
      const dst = join(dshHome, ...block.src, ...rel.split('/').join(BS).split(BS))
      try {
        if (block.remap && isSessionLogFile(rel)) {
          const base = backupRoot || join(dshHome, 'backups', 'session-sync-apply')
          const backupDir = dryRun ? '' : localLogBackupDir(join(base, 'session-log-guard', dirname(rel)), repoRoot)
          const verdict = reconcileSessionLog(abs, dst, { backupDir, dryRun, targetCwd: cwd })
          if (!verdict.ok) {
            result.errors.push(`conversations/${block.dst}/${relRepo}: ${verdict.detail}`)
            result.conflicts.push(`conversations/${block.dst}/${relRepo}`)
            result.skipped += 1
          } else if (verdict.wrote || verdict.wouldWrite) {
            result.copied += 1
            if (verdict.backup) result.conflicts.push(`conversations/${block.dst}/${relRepo}`)
          } else result.skipped += 1
          continue
        }
        if (existsSync(dst) && sameContent(abs, dst)) { result.skipped += 1; continue }
        if (dryRun) { result.copied += 1; continue }
        mkdirSync(dirname(dst), { recursive: true })
        // 覆盖前留底（和其它组的 apply 一样：不静默丢本机内容）
        if (backupRoot && existsSync(dst)) {
          const dir = localLogBackupDir(backupRoot, repoRoot)
          if (!dir) throw new Error('不能把会话数据备份写入同步仓库')
          const bk = join(dir, block.dst, relRepo.split('/').join(BS))
          mkdirSync(dirname(bk), { recursive: true })
          copyFileSync(dst, bk)
          result.conflicts.push(`conversations/${block.dst}/${relRepo}`)
        }
        copyFileSync(abs, dst)
        result.copied += 1
      } catch (e) {
        result.errors.push(`conversations/${block.dst}/${relRepo}: ${(e && e.message) || e}`)
      }
    }
  }
  result.ok = result.errors.length === 0
  return result
}

/**
 * 本机「待推送」要扫的会话相关根（供 index.js 的 localPending 用）。
 * 只列四块数据里真实存在的目录，避免把不存在的路径也算进扫描。
 */
export function conversationPendingRoots(dshHome) {
  const out = []
  for (const block of CONVERSATION_BLOCKS) out.push({ path: join(dshHome, ...block.src), group: 'conversations' })
  return out.filter((r) => existsSync(r.path))
}

/**
 * 找护栏脚本（tools/session-log-guard.mjs）。
 * 顺序与 PowerShell 侧一致：插件自带 → 仓库里的 tools/ → 仓库根（老仓库把脚本平铺）。
 */
export function resolveGuardScript(candidates) {
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  return ''
}

/**
 * 保留历史调用名。Node 只用同目录模块，不执行来自拉取仓库的脚本。
 */
export function decideViaGuardCli(_script, srcFile, dstFile) {
  return decide(srcFile, dstFile)
}
