// 宿主版本契约（profile/host-contract.json）的读写与跨端校验。
//
// 这份文件回答一个问题：**仓库里这份配置是给哪个客户端写的？**
//
// 上游只写 appVersion + electronVersion，判定「版本相同就能铺」。
// 跨端后不够：Windows 的 profile 里可能写着 Windows 专属的本地插件、
// macOS 上 `link:` 目标根本不存在。所以契约需要多记三样：
//
//   appVersion        客户端版本（原有，保留）
//   electronVersion   Electron 版本（原有，保留）
//   platforms         该配置被哪些平台验证过（新增，数组）
//   platformFamily    产出这份契约的平台族（windows / posix）
//   os / arch         产出机器的操作系统 / 架构
//
// 契约记录这份启动配置的来源，不是安装插件的版本上限。跨版本/未知版本时仍可拉取：
// 同平台保留目标机的启动配置；另一套系统的配置先按 runtime/porting.mjs 的规则移植合并。
// 单按包名过滤实验包并不能保证旧补丁或依赖在新宿主可用。

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 契约文件在仓库里的位置（相对仓库根）。 */
export const CONTRACT_REL = 'profile/host-contract.json'

/** 契约文件路径。 */
export function contractPath(repoRoot) {
  return join(repoRoot, 'profile', 'host-contract.json')
}

/**
 * 读契约。不存在或坏掉返回 null（调用方据此跳过校验，而不是拒绝同步）。
 *
 * 云端只有一份共享契约 `profile/host-contract.json`；旧版 `profile/<平台>/host-contract.json`
 * 只在迁移期兼容读取（由 profileSnapshot 选出与启动配置同源的那份，再传 platform 读）。
 */
export function readContract(repoRoot, platform = '', { fallbackToRoot = true } = {}) {
  try {
    const lane = platform ? join(repoRoot, 'profile', String(platform), 'host-contract.json') : ''
    const p = lane && (!fallbackToRoot || existsSync(lane)) ? lane : contractPath(repoRoot)
    const doc = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))
    if (!doc || typeof doc !== 'object') return null
    // 老版本（上游 QcWyGm 时期）写的是一份残缺的「手写契约」：只有 appVersion + generatedAt + note，
    // 没有 electronVersion / platforms / platformFamily。那种文件里的 appVersion 常被填成
    // Electron 版本（实测 44.7.0），拿它跟本机 0.2.2-rc.5 比主版本必然「不一致」，
    // 于是 pull 被永久 block。残缺契约一律当「没有契约」：不拦同步，下次推送按现在的结构重写一份。
    const looksComplete = Array.isArray(doc.platforms) || typeof doc.electronVersion === 'string'
    if (!looksComplete) return null
    return {
      appVersion: typeof doc.appVersion === 'string' ? doc.appVersion : '',
      electronVersion: typeof doc.electronVersion === 'string' ? doc.electronVersion : '',
      // 新字段：一律宽容读取，缺失就是空
      platforms: Array.isArray(doc.platforms) ? doc.platforms.map(String).filter(Boolean) : [],
      platformFamily: typeof doc.platformFamily === 'string' ? doc.platformFamily : '',
      os: typeof doc.os === 'string' ? doc.os : '',
      arch: typeof doc.arch === 'string' ? doc.arch : '',
      // 未知字段原样保留，避免写回时丢掉别人加的东西
      raw: doc,
    }
  } catch {
    return null
  }
}

/**
 * 启动配置快照：云端同一个文件只保留一份（`profile/package.json` 等共享根布局）。
 * 旧版本会按平台分区写到 `profile/<platform>/`，读取时仍兼容：
 * 根目录与平台分区同时存在时取最后修改时间更新的一份（迁移期两者可能并存）；
 * 时间相同或只有根目录时以共享根为准。契约始终随选中的那份配置一起读。
 */
function _profileDirStamp(dir) {
  let max = 0
  for (const leaf of ['package.json', 'cordis.patch.yml', 'host-contract.json']) {
    try { max = Math.max(max, statSync(join(dir, leaf)).mtimeMs) } catch { /* 缺文件不算 */ }
  }
  return max
}

export function profileSnapshot(repoRoot, platform = '') {
  if (!repoRoot) return { dir: '', contract: null }
  const root = join(repoRoot, 'profile')
  const lane = platform && join(repoRoot, 'profile', platform)
  const hasRoot = existsSync(join(root, 'package.json'))
  const hasLane = Boolean(lane && existsSync(join(lane, 'package.json')))
  if (hasLane && (!hasRoot || _profileDirStamp(lane) > _profileDirStamp(root))) {
    return { dir: lane, contract: readContract(repoRoot, platform, { fallbackToRoot: false }) }
  }
  return { dir: root, contract: readContract(repoRoot) }
}

/** 用产出快照的宿主版本原样记录，包括预发布号；不再取仓库里的最大版本。 */
export function buildContract(local = {}) {
  return {
    appVersion: String(local.dshVersion || ''),
    electronVersion: String(local.electronVersion || ''),
    platforms: local.os ? [String(local.os)] : [],
    platformFamily: String(local.osFamily || ''),
    os: String(local.os || ''),
    arch: String(local.arch || ''),
  }
}

/** 契约的序列化文本（LF、无 BOM、字段顺序稳定，便于比较是否变化）。 */
export function contractText(contract) {
  const body = {
    appVersion: contract.appVersion || '',
    electronVersion: contract.electronVersion || '',
    platforms: contract.platforms || [],
    platformFamily: contract.platformFamily || '',
    os: contract.os || '',
    arch: contract.arch || '',
  }
  return JSON.stringify(body, null, 2).replace(/\r\n/g, '\n') + '\n'
}

/**
 * 决定是否保留本机的启动配置，而不是决定插件是否工作。
 * build/RC 差异也不能证明启动配置兼容；跨平台移植另行处理。
 */
export function checkContract(contract, local) {
  const c = contract || {}
  const l = local || {}
  const crossPlatform = Boolean(l.os && c.os && String(l.os).toLowerCase() !== String(c.os).toLowerCase())
  // 没有可用契约（老仓库/老格式）时无法证明启动配置兼容：只同步可移植内容，
  // 启动配置留在本机。危险的历史会话仍由会话护栏单独把关。
  if (!c.appVersion) return { level: 'warn', reason: 'no-contract', preserveProfile: true, crossPlatform }
  const localVersion = String(l.dshVersion || '')
  if (localVersion !== c.appVersion) {
    return { level: 'warn', reason: `version-drift:${localVersion || '?'}!=${c.appVersion}`, preserveProfile: true, crossPlatform }
  }
  return { level: 'ok', reason: crossPlatform ? `cross-platform:${c.os}->${l.os}` : '', preserveProfile: false, crossPlatform }
}

/** 主版本号（0.2.2-rc.5 → 0.2）。解析失败返回空串。 */
export function majorOf(version) {
  const m = String(version || '').match(/^(\d+)\.(\d+)/)
  return m ? `${m[1]}.${m[2]}` : ''
}

/**
 * 契约里是否声明了某个平台。
 * 旧契约 platforms 为空 → 视为「任何平台都认」（不做限制）。
 */
export function contractSupportsPlatform(contract, os) {
  const c = contract || {}
  if (!c.platforms || c.platforms.length === 0) return true
  return c.platforms.includes(String(os))
}
