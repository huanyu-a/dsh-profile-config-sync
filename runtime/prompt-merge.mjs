/**
 * AGENTS.md 显式合并（issue #35 阶段二）。
 *
 * 纯函数决策 + 严格落盘护栏，供面板 `/config-sync/conflict`（prompt-preview / prompt-commit）调用。
 *
 * 合并语义：
 * - 有可信共同基线（base 为非空字符串）→ diff3 三方合并：两侧非重叠修改自动合并；
 *   同一区段双边都改且内容不同 → 记为冲突，绝不整份拼接或猜测删除。
 * - 没有可信共同基线（base 为 null）→ 双边差异人工选择：LCS 公共行直接保留，
 *   每个差异块都交给用户显式选「用本机 / 用云端 / 两边都保留 / 自定义文本」。
 * - 冲突未全部解决时 `text` 恒为空串、`ok:false` —— 从返回值结构上杜绝把半截合并结果或冲突标记写进生效文件。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

export const PROMPT_MAX_BYTES = 2 * 1024 * 1024

export function hashPromptText(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

/** 统一行尾与 BOM 后按行切分（CRLF 差异不应当作整篇冲突）。 */
export function promptToLines(text) {
  const s = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (s === '') return []
  return s.split('\n')
}

export function linesToPrompt(lines) {
  return lines.join('\n')
}

/** LCS 编辑脚本：把 base 改成 other 所需的最小编辑块 [{ start, end, lines }]（end 为开区间，插入时 start===end）。 */
export function diffEdits(baseLines, otherLines) {
  const n = baseLines.length
  const m = otherLines.length
  if (n === 0 && m === 0) return []
  // 共同前后缀先剥离：大多数编辑只改几行，剥完后矩阵极小
  let start = 0
  while (start < n && start < m && baseLines[start] === otherLines[start]) start += 1
  let endB = n
  let endO = m
  while (endB > start && endO > start && baseLines[endB - 1] === otherLines[endO - 1]) {
    endB -= 1
    endO -= 1
  }
  if (start === endB && start === endO) return []
  // 超大输入兜底：不建巨型 DP 矩阵，中间部分作为单个差异块交给人工选择（安全，不卡死）
  if ((endB - start) * (endO - start) > 1500000) {
    return [{ start, end: endB, lines: otherLines.slice(start, endO) }]
  }
  const width = endO - start + 1
  const height = endB - start + 1
  const dp = new Uint32Array(width * height)
  for (let i = height - 2; i >= 0; i--) {
    const row = i * width
    const nextRow = (i + 1) * width
    for (let j = width - 2; j >= 0; j--) {
      dp[row + j] = baseLines[start + i] === otherLines[start + j]
        ? dp[nextRow + j + 1] + 1
        : Math.max(dp[nextRow + j], dp[row + j + 1])
    }
  }
  const raw = []
  let i = 0, j = 0
  let cur = null
  const flush = () => { if (cur) { raw.push(cur); cur = null } }
  while (i < height - 1 || j < width - 1) {
    if (i < height - 1 && j < width - 1 && baseLines[start + i] === otherLines[start + j]) {
      flush()
      i += 1
      j += 1
    } else {
      let advB = false
      if (j >= width - 1) advB = true
      else if (i < height - 1) advB = dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]
      if (advB) {
        if (!cur) cur = { start: start + i, end: start + i, lines: [] }
        cur.end += 1
        i += 1
      } else {
        if (!cur) cur = { start: start + i, end: start + i, lines: [] }
        cur.lines.push(otherLines[start + j])
        j += 1
      }
    }
  }
  flush()
  return raw
}

/** 把某一侧的编辑块应用到 base 的 [gs, ge) 区间（edits 已是本组该侧的编辑，过滤不能误删纯插入 start===end）。 */
function applySideEdits(baseLines, edits, gs, ge) {
  const out = []
  let pos = gs
  for (const e of edits) {
    const s = Math.min(Math.max(e.start, pos), Math.max(pos, ge))
    if (s > pos) out.push(...baseLines.slice(pos, s))
    out.push(...e.lines)
    pos = Math.max(pos, e.end)
  }
  if (pos < ge) out.push(...baseLines.slice(pos, ge))
  return out
}

function normalizeResolutionChoice(res, conflictIndex) {
  if (!res || typeof res !== 'object') return null
  // 支持数组按序号传，或对象按字符串下标传
  const r = Array.isArray(res) ? res[conflictIndex] : res[conflictIndex]
  if (!r) return null
  if (r === 'local' || r === 'cloud' || r === 'both') return r
  if (r === 'custom' && typeof r.text === 'string') return r
  if (typeof r === 'object' && (r.choice === 'custom' || r.mode === 'custom') && typeof r.text === 'string') {
    return { mode: 'custom', text: r.text }
  }
  return null
}

/**
 * 合并预览（纯函数，不写任何文件）。
 * 返回：
 *   { ok, hasConflicts, unresolvedCount, mode, text, conflicts, stats }
 * conflicts 每项：{ index, baseLines, localLines, cloudLines, choice: 'local'|'cloud'|'both'|null, customText? }
 */
export function mergePromptText({ base = null, local = '', cloud = '', resolutions = null } = {}) {
  const localLines = promptToLines(local)
  const cloudLines = promptToLines(cloud)
  const hasBase = typeof base === 'string'
  const mode = hasBase ? 'three-way' : 'two-way'

  // 快速路径：本机与云端一致 → 无需选择
  if (linesToPrompt(localLines) === linesToPrompt(cloudLines)) {
    return {
      ok: true, hasConflicts: false, unresolvedCount: 0, mode, text: linesToPrompt(localLines),
      conflicts: [],
      stats: { localLines: localLines.length, cloudLines: cloudLines.length, mergedLines: localLines.length, conflictGroups: 0 },
    }
  }
  // 三方且有基线时：一侧没改就直接用另一侧（不算冲突）
  if (hasBase) {
    const baseStr = linesToPrompt(promptToLines(base))
    if (linesToPrompt(localLines) === baseStr) {
      return {
        ok: true, hasConflicts: false, unresolvedCount: 0, mode, text: linesToPrompt(cloudLines),
        conflicts: [],
        stats: { localLines: localLines.length, cloudLines: cloudLines.length, mergedLines: cloudLines.length, conflictGroups: 0 },
      }
    }
    if (linesToPrompt(cloudLines) === baseStr) {
      return {
        ok: true, hasConflicts: false, unresolvedCount: 0, mode, text: linesToPrompt(localLines),
        conflicts: [],
        stats: { localLines: localLines.length, cloudLines: cloudLines.length, mergedLines: localLines.length, conflictGroups: 0 },
      }
    }
  }

  const baseLines = hasBase ? promptToLines(base) : localLines
  const groups = []

  if (hasBase) {
    const editsA = diffEdits(baseLines, localLines)
    const editsB = diffEdits(baseLines, cloudLines)
    const all = [
      ...editsA.map((e) => ({ ...e, side: 'local' })),
      ...editsB.map((e) => ({ ...e, side: 'cloud' })),
    ].sort((x, y) => (x.start - y.start) || (x.end - y.end) || (x.side === 'local' ? -1 : 1))

    const overlaps = (e, gs, ge) => {
      // 同位置双插入才算重叠；紧贴前一个修改块之后的插入是顺序插入，不算冲突
      if (e.start === e.end && gs === ge) return e.start === gs
      return e.start < ge && e.end > gs
    }

    let i = 0
    while (i < all.length) {
      let gs = all[i].start, ge = all[i].end
      const members = [all[i]]
      let j = i + 1
      while (j < all.length && overlaps(all[j], gs, ge)) {
        members.push(all[j])
        if (all[j].end > ge) ge = all[j].end
        if (all[j].start < gs) gs = all[j].start
        j += 1
      }
      groups.push({ gs, ge, localEdits: members.filter((m) => m.side === 'local'), cloudEdits: members.filter((m) => m.side === 'cloud') })
      i = j
    }
  } else {
    // 无共同基线：以本机行为基准，所有差异块交给用户选择（绝不自动拼接）
    for (const e of diffEdits(localLines, cloudLines)) {
      groups.push({ gs: e.start, ge: e.end, localEdits: [{ ...e, side: 'local' }], cloudEdits: [{ start: e.start, end: e.end, lines: e.lines, side: 'cloud' }] })
    }
  }

  const outLines = []
  const conflicts = []
  let unresolved = 0
  let pos = 0

  for (const g of groups) {
    const gs = Math.min(Math.max(g.gs, pos), baseLines.length)
    const ge = Math.min(Math.max(g.ge, gs), baseLines.length)
    if (gs > pos) outLines.push(...baseLines.slice(pos, gs))
    const localOut = hasBase
      ? applySideEdits(baseLines, g.localEdits, gs, ge)
      : baseLines.slice(gs, ge)
    const cloudOut = hasBase
      ? applySideEdits(baseLines, g.cloudEdits, gs, ge)
      : (g.cloudEdits[0] ? g.cloudEdits[0].lines : baseLines.slice(gs, ge))

    const onlyLocalEdited = g.localEdits.length > 0 && g.cloudEdits.length === 0
    const onlyCloudEdited = g.cloudEdits.length > 0 && g.localEdits.length === 0
    if (onlyLocalEdited || (hasBase && linesToPrompt(localOut) === linesToPrompt(cloudOut))) {
      outLines.push(...localOut)
      pos = ge
      continue
    }
    if (onlyCloudEdited) {
      outLines.push(...cloudOut)
      pos = ge
      continue
    }

    const index = conflicts.length
    const res = normalizeResolutionChoice(resolutions, index)
    const item = {
      index,
      baseLines: hasBase ? baseLines.slice(gs, ge) : localOut,
      localLines: localOut,
      cloudLines: cloudOut,
      choice: res === null ? null : (typeof res === 'string' ? res : 'custom'),
    }
    if (res === 'local') outLines.push(...localOut)
    else if (res === 'cloud') outLines.push(...cloudOut)
    else if (res === 'both') {
      outLines.push(...localOut)
      if (localOut.length && cloudOut.length && localOut[localOut.length - 1] !== '' && cloudOut[0] !== '') outLines.push('')
      outLines.push(...cloudOut)
    } else if (res && typeof res === 'object' && typeof res.text === 'string') {
      item.customText = res.text
      let cLines = promptToLines(res.text)
      while (cLines.length && cLines[cLines.length - 1] === '') cLines = cLines.slice(0, -1)
      outLines.push(...cLines)
    } else {
      item.choice = null
      unresolved += 1
      // 冲突未解决时该段暂时留空——最终 text 不会返回，仅供内部计数/结构稳定
    }
    conflicts.push(item)
    pos = ge
  }
  if (pos < baseLines.length) outLines.push(...baseLines.slice(pos))

  const hasConflicts = unresolved > 0
  const merged = hasConflicts ? '' : linesToPrompt(outLines)
  return {
    ok: !hasConflicts,
    hasConflicts,
    unresolvedCount: unresolved,
    mode,
    text: merged,
    conflicts,
    stats: {
      localLines: localLines.length,
      cloudLines: cloudLines.length,
      mergedLines: hasConflicts ? 0 : outLines.length,
      conflictGroups: conflicts.length,
    },
  }
}

/** 提交前校验合并结果：非空、不含 git 冲突标记、不超过体积上限。 */
export function validatePromptForCommit(text, { allowEmpty = false, maxBytes = PROMPT_MAX_BYTES } = {}) {
  const errors = []
  if (typeof text !== 'string') return { ok: false, errors: ['合并结果不是字符串'] }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) errors.push(`合并结果超过大小上限（${maxBytes} 字节）`)
  if (!allowEmpty && text.trim().length === 0) errors.push('合并结果为空，拒绝清空全局提示词')
  if (/^<{7,}(?:\s|$)/m.test(text) || /^>{7,}(?:\s|$)/m.test(text)) errors.push('合并结果含冲突标记（<<<<<<< / >>>>>>>），拒绝作为生效提示写入')
  return { ok: errors.length === 0, errors }
}

/** 严格原子写：同目录临时文件 + rename；重试失败则抛错并清理临时文件，绝不退回非原子直写。 */
export function writePromptAtomicSync(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = join(dirname(file), `.${basename(file)}.merge-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`)
  let mode = 0o600
  try { mode = statSync(file).mode & 0o777 } catch { /* 新文件默认 0600 */ }
  writeFileSync(tmp, text, { encoding: 'utf8', mode })
  let renamed = false
  for (let i = 0; i < 20 && !renamed; i++) {
    try {
      renameSync(tmp, file)
      renamed = true
    } catch (e) {
      if (i === 19) {
        try { unlinkSync(tmp) } catch { /* 清理失败不掩盖原错误 */ }
        throw e
      }
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (i + 1)) } catch { /* 不支持时直接重试 */ }
    }
  }
  // 落盘后校验：读回内容必须一致
  if (readFileSync(file, 'utf8') !== text) {
    throw new Error(`原子写入后内容校验失败：${file}`)
  }
}

// ── 平台分区共存（issue #33）：Mac 与 Windows 专属规则同时存在，Agent 自判平台读取对应段 ──
// 仓库与本机 AGENTS.md 都可保存为「通用 / macOS / Windows（/ Linux）」分区结构：
// - capture（本机 → 仓库）：只更新本机平台段（以及已结构化本机文件的通用段），保留仓库其他平台段。
// - apply（仓库 → 本机）：落地仓库各段，同时保留仓库尚未包含的本机已有非空段；本机旧文件由调用方先备份。
// 段落值只存用户正文；说明头与段落标题在序列化时生成、解析时剥离，保证往返幂等、重复同步不叠标题。

export const PROMPT_PLATFORM_KEYS = Object.freeze(['common', 'darwin', 'win32', 'linux'])
export const PROMPT_PLATFORM_DOC_MARKER = '<!-- dsh-sync:prompt-platforms v1 -->'
export const PROMPT_SECTION_END = '<!-- /dsh-sync:section -->'

export function promptPreambleLines() {
  return [
    PROMPT_PLATFORM_DOC_MARKER,
    '> **平台规则说明（供 Agent 阅读）**：本文件同时包含 macOS 与 Windows 专属规则。请先判断当前操作系统，只遵循对应平台的规则：',
    '> - 你是 **macOS / Darwin**：遵循「通用规则」（如有）与「macOS 专属规则」，忽略「Windows 专属规则」。',
    '> - 你是 **Windows**：遵循「通用规则」（如有）与「Windows 专属规则」，忽略「macOS 专属规则」。',
    '> 不要执行另一平台的命令、Shell 或路径规则。',
  ]
}

export function promptSectionHeading(key) {
  switch (key) {
    case 'common': return '## 通用规则（所有平台均遵循）'
    case 'darwin': return '## macOS 专属规则（仅 macOS 遵循，Windows 忽略）'
    case 'win32': return '## Windows 专属规则（仅 Windows 遵循，macOS 忽略）'
    case 'linux': return '## Linux 专属规则（仅 Linux 遵循）'
    default: return ''
  }
}

export function normalizePromptPlatform(os) {
  const s = String(os || '').trim().toLowerCase()
  if (s === 'win32' || s === 'windows') return 'win32'
  if (s === 'darwin' || s === 'macos' || s === 'osx' || s === 'mac') return 'darwin'
  if (s === 'linux') return 'linux'
  return ''
}

/** 无契约平台字段时的保守兜底：看文本路径特征判断这份未标记提示来自哪套系统，再退到本机平台。 */
export function inferPromptSourcePlatform(text, contractOs = '', contractFamily = '', localPlatform = '') {
  const fromOs = normalizePromptPlatform(contractOs)
  if (fromOs) return fromOs
  const fam = String(contractFamily || '').toLowerCase()
  const t = String(text || '')
  if (/(?<![A-Za-z0-9_])[A-Za-z]:[\\/]|%[A-Za-z0-9_]+%[\\/]|\\\\[^\s\\]+\\/i.test(t)) return 'win32'
  if (/\/Users\/[^/\s]+/.test(t)) return 'darwin'
  if (fam === 'windows') return 'win32'
  if (fam === 'posix') return 'darwin'
  return normalizePromptPlatform(localPlatform)
}

function trimBlankLines(arr) {
  const out = [...arr]
  while (out.length && !out[0].trim()) out.shift()
  while (out.length && !out[out.length - 1].trim()) out.pop()
  return out
}

/**
 * 解析提示文本为平台分区。
 * 未带分区标记的普通文本（旧格式/手写整篇）归入 fallbackPlatform 对应的平台段；返回 structured=false。
 */
export function parsePromptSections(text, { fallbackPlatform = '' } = {}) {
  let s = String(text ?? '')
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1)
  const lines = s.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const preLines = promptPreambleLines()
  const outside = []
  const sections = { common: '', darwin: '', win32: '', linux: '' }
  let found = false
  let broken = false

  for (let i = 0; i < lines.length; i++) {
    const m = /^<!-- dsh-sync:section=(common|darwin|win32|linux) -->$/.exec(lines[i])
    if (!m) { outside.push(lines[i]); continue }
    const key = m[1]
    const inner = []
    let j = i + 1
    while (j < lines.length && lines[j] !== PROMPT_SECTION_END) { inner.push(lines[j]); j += 1 }
    if (j >= lines.length) { broken = true; break }
    let bodyLines = trimBlankLines(inner)
    if (bodyLines.length && bodyLines[0].trim() === promptSectionHeading(key)) {
      bodyLines = trimBlankLines(bodyLines.slice(1))
    }
    const body = bodyLines.join('\n')
    if (body.trim()) {
      sections[key] = sections[key] ? `${sections[key]}\n\n${body}` : body
    }
    found = true
    i = j
  }

  if (broken) found = false
  const fbKey = normalizePromptPlatform(fallbackPlatform) || 'common'
  if (!found) {
    const plain = trimBlankLines(lines).join('\n')
    return { structured: false, sections: plain.trim() ? { [fbKey]: plain } : {} }
  }

  const stray = trimBlankLines(outside.filter((l) => !preLines.includes(l))).join('\n')
  if (stray.trim()) {
    sections.common = sections.common ? `${sections.common}\n\n${stray}` : stray
  }
  const cleaned = {}
  for (const k of PROMPT_PLATFORM_KEYS) {
    if (sections[k] && sections[k].trim()) cleaned[k] = trimBlankLines(sections[k].split('\n')).join('\n')
  }
  return { structured: true, sections: cleaned }
}

/** 把分区对象序列化成规范文本（固定说明头、固定段落顺序、LF、末尾单换行）。 */
export function serializePromptSections(sections) {
  const src = sections || {}
  const blocks = []
  for (const k of PROMPT_PLATFORM_KEYS) {
    const raw = String(src[k] || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    const bodyLines = trimBlankLines(raw.split('\n'))
    if (!bodyLines.length || !bodyLines.join('').trim()) continue
    const blockLines = [
      `<!-- dsh-sync:section=${k} -->`,
      promptSectionHeading(k),
      '',
      ...bodyLines,
      PROMPT_SECTION_END,
    ]
    blocks.push(blockLines.join('\n'))
  }
  if (!blocks.length) return ''
  return `${promptPreambleLines().join('\n')}\n\n${blocks.join('\n\n')}\n`
}

/** 仓库某平台段为空且旧平台分区 prompt/<lane>/AGENTS.md 有内容时，把旧分区正文并入该平台段一次。 */
function applyLegacyPromptSections(base, legacyPrompts) {
  const out = { ...(base || {}) }
  const lp = legacyPrompts && typeof legacyPrompts === 'object' ? legacyPrompts : {}
  for (const laneKey of ['darwin', 'win32', 'linux']) {
    if (out[laneKey] && String(out[laneKey]).trim()) continue
    const raw = typeof lp[laneKey] === 'string' ? lp[laneKey] : ''
    if (!raw.trim()) continue
    const parsed = parsePromptSections(raw, { fallbackPlatform: laneKey })
    const body = parsed.sections[laneKey] || ''
    if (body.trim()) out[laneKey] = body
  }
  return out
}

export function promptSectionShortLabel(key) {
  switch (key) {
    case 'common': return '通用规则段 (common)'
    case 'darwin': return 'macOS 专属段 (darwin)'
    case 'win32': return 'Windows 专属段 (win32)'
    case 'linux': return 'Linux 专属段 (linux)'
    default: return String(key || '')
  }
}

/** capture 用（token 形态文本进出）：旧分区补空段 → 更新本机平台段/通用段，保留对方平台段。 */
export function mergePromptForCapture({ repoText = '', localText = '', localPlatform = '', repoPlatform = '', legacyPrompts = {} } = {}) {
  const rp = parsePromptSections(repoText, { fallbackPlatform: repoPlatform })
  const lp = parsePromptSections(localText, { fallbackPlatform: localPlatform })
  const base = applyLegacyPromptSections(rp.sections, legacyPrompts)
  const out = { ...base }
  const localKey = normalizePromptPlatform(localPlatform) || 'common'
  out[localKey] = lp.sections[localKey] || ''
  if (lp.structured) out.common = lp.sections.common || ''
  return serializePromptSections(out)
}

/** apply 用（本机已展开占位符的文本进出）：仓库非空段优先，本机非空但仓库为空的段保留不丢。 */
export function mergePromptForApply({ repoText = '', localText = '', localPlatform = '', repoPlatform = '', legacyPrompts = {} } = {}) {
  const rp = parsePromptSections(repoText, { fallbackPlatform: repoPlatform })
  const lp = parsePromptSections(localText, { fallbackPlatform: localPlatform })
  const baseRepo = applyLegacyPromptSections(rp.sections, legacyPrompts)
  const out = {}
  for (const k of PROMPT_PLATFORM_KEYS) {
    out[k] = (baseRepo[k] || '') || (lp.sections[k] || '')
  }
  return serializePromptSections(out)
}

/** apply 实际用仓库段替换掉的「本机非空且内容不同」的段 key 列表（忽略纯反/正斜杠与 CRLF 差异，防误报）。 */
export function getPromptOverwrittenSections({ repoText = '', localText = '', localPlatform = '', repoPlatform = '', legacyPrompts = {} } = {}) {
  const rp = applyLegacyPromptSections(parsePromptSections(repoText, { fallbackPlatform: repoPlatform }).sections, legacyPrompts)
  const lp = parsePromptSections(localText, { fallbackPlatform: localPlatform }).sections
  const norm = (s) => String(s || '').replace(/\\/g, '/').replace(/\r\n/g, '\n').trim()
  const hit = []
  for (const k of PROMPT_PLATFORM_KEYS) {
    const r = rp[k] || ''
    const l = lp[k] || ''
    if (r.trim() && l.trim() && norm(r) !== norm(l)) hit.push(k)
  }
  return hit
}
