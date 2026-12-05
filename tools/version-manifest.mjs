#!/usr/bin/env node
/**
 * 维护仓库根的 version.json —— 老客户端（0.6.46 及更早）的更新清单。
 *
 * 为什么还需要它（issue #26）：0.6.47 起插件只查 npm，但**老版本仍在读这个文件**。
 * 它停在 0.6.49，而 0.6.49 从未发布到 npm，tgz 又指向 GitHub Release 里不存在的资产，
 * 于是手机端 DSH GO（跑着 0.6.41）显示「有新版本 0.6.49」，点下载三个源全部 404。
 *
 * 现在由本脚本按 npm 上的真实版本重写：version / tgz / integrity / shasum 全部取自
 * registry 的 dist，保证「宣告的版本」与「能下到的包」永远一致。
 *
 * 用法：node tools/version-manifest.mjs [--check]
 *   --check 只比对不写盘（CI 门禁用；不一致时退出码 1）
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const file = join(root, 'version.json')
const PKG = 'dsh-profile-config-sync'
const check = process.argv.includes('--check')

const res = await fetch(`https://registry.npmjs.org/${PKG}`, { headers: { accept: 'application/json' } })
if (!res.ok) { console.error(`读 npm 失败：HTTP ${res.status}`); process.exit(2) }
const doc = await res.json()
const latest = String((doc['dist-tags'] || {}).latest || '')
const v = latest && doc.versions && doc.versions[latest]
if (!v) { console.error('npm 上没有 latest 版本'); process.exit(2) }

// notes 用包里的 release-notes.json（老客户端会把它显示在更新卡片上）
let notes = ''
let notesEn = ''
try {
  const rn = JSON.parse(readFileSync(join(root, 'release-notes.json'), 'utf8'))
  notes = String(rn.notes || '')
  notesEn = String(rn.notesEn || '')
} catch { /* 没有就留空，不影响下载 */ }

// 老客户端（0.6.46 及更早）只认 sha256：留空它会跳过校验。这里把真实 sha256 算出来填上，
// 让老版本也能做完整性校验（npm 自己给的是 sha1/sha512，字段对不上）。
let sha256 = ''
let tgzBytes = 0
try {
  const tr = await fetch(String(v.dist.tarball))
  if (tr.ok) {
    const buf = Buffer.from(await tr.arrayBuffer())
    sha256 = createHash('sha256').update(buf).digest('hex')
    tgzBytes = buf.length
  }
} catch { /* 取不到就留空，老客户端会跳过校验但仍能下载 */ }

const next = {
  version: latest,
  tgz: String(v.dist.tarball),
  tgzBytes,
  sha256,
  integrity: String(v.dist.integrity || ''),
  sha1: String(v.dist.shasum || ''),
  releasedAt: String((doc.time && doc.time[latest]) || '').slice(0, 10),
  notes,
  notesEn,
  minClient: String((v.engines && v.engines.dsh) || '>=0.2.2-rc.5').replace(/^>=/, ''),
}

const prev = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
const same = prev && prev.version === next.version && prev.tgz === next.tgz && prev.sha1 === next.sha1 && prev.sha256 === next.sha256
if (check) {
  if (same) { console.log(`version.json 与 npm 一致（${latest}）`); process.exit(0) }
  console.error(`version.json 过期：本地 ${prev && prev.version} / npm ${latest}`)
  process.exit(1)
}
if (same) { console.log(`version.json 已是最新（${latest}），不改`); process.exit(0) }
writeFileSync(file, JSON.stringify(next, null, 2) + '\n', 'utf8')
console.log(`version.json 已更新到 ${latest}（tgz 指向 npm registry）`)
