#!/usr/bin/env node
// dsh-sync-allow-secret: 本文件含**假的**令牌/私钥字符串（自检夹具），打包本地插件时不算凭据。
/**
 * WebDAV 通道自检（离线、零依赖、只连 127.0.0.1）。
 *
 * 为什么要单独一份：`tools/selftest.mjs` 覆盖的是 git 通道与宿主逻辑，WebDAV 那条路
 * （PROPFIND 解析、逐级 MKCOL、按 sha256 判重、冲突留底、安全拦截）之前只能靠手搓
 * 一个假服务器临时验，验完就扔了。这台 Mac 上真正的云端就是 WebDAV，它属于主路径。
 *
 * 做法：进程内起一个最小 WebDAV 服务器（真 HTTP、真 XML、真落盘），让引擎像对待
 * 真服务器一样对待它 —— 不 mock fetch，也不碰外网，所以 CI 能直接跑。
 *
 * 用法：
 *   node tools/webdav-selftest.mjs             # 跑全部用例
 *   node tools/webdav-selftest.mjs --keep      # 失败时保留临时目录，便于看现场
 *
 * 退出码：0 全过 / 1 有失败。不写用户的 ~/.dsh，也不改仓库里的任何文件。
 */
import http from 'node:http'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  downloadRepo, normalizeWebdav, secretSkipReason, testConnection, uploadRepo,
  listLocalFiles, archiveLocalConflictBackups, purgeConflictBackupsFromCloud,
  processMigrationCleanup, readMigrationCleanupQueue, addMigrationCleanup,
  verifyPromptLaneContent, deletePrefixes, writeCloudDeletePrefixes, runWebdavCli,
} from '../runtime/webdav.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const KEEP = process.argv.includes('--keep')

let ok = 0
let failed = 0
const failures = []

function check(name, pass, detail = '') {
  if (pass) {
    ok += 1
    console.log(`  [OK] ${name}`)
  } else {
    failed += 1
    failures.push({ name, detail })
    console.log(`  [X] ${name}${detail ? ` —— ${detail}` : ''}`)
    // 失败原因单独打一行，别把 detail 挤进标题里（长 detail 会被截断，看起来像没问题）
    if (detail && String(detail).includes('\n')) console.log(String(detail).split('\n').map((l) => `      ${l}`).join('\n'))
  }
}

const sha = (buf) => createHash('sha256').update(buf).digest('hex')

// ── 最小 WebDAV 服务器 ───────────────────────────────────────────────────────
// 只实现引擎真的会用到的方法；行为对齐「够用就好」的第三方 DAV（不自动建父目录、
// etag 用 size+mtime 拼 —— 后者正是引擎不敢信 etag 的原因）。
function startDav(root) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const stats = { propfind: 0, mkcol: 0, put: 0, get: 0 }
  const faults = { putRel: null, putStatus: 500, dropRel: null, deleteRel: null, deleteStatus: 500 }
  const ops = []

  function resolveReqPath(rawUrl) {
    const p = decodeURIComponent(new URL(rawUrl, 'http://x').pathname)
    if (p !== '/dav' && !p.startsWith('/dav/')) return null
    const rest = p.slice(4)
    const rel = rest.split('/').filter((seg) => seg && seg !== '.').join(sep)
    if (rel.split(sep).includes('..')) return null
    return rel
  }

  function entry(rel, isDir) {
    const abs = join(root, rel)
    const st = statSync(abs)
    const href = '/dav/' + rel.split(sep).map(encodeURIComponent).join('/') + (isDir ? '/' : '')
    return `<d:response><d:href>${esc(href)}</d:href><d:propstat><d:prop>`
      + `<d:resourcetype>${isDir ? '<d:collection/>' : ''}</d:resourcetype>`
      + `<d:getcontentlength>${isDir ? 0 : st.size}</d:getcontentlength>`
      + `<d:getlastmodified>${new Date(st.mtimeMs).toUTCString()}</d:getlastmodified>`
      + `<d:etag>"${st.size}-${Math.round(st.mtimeMs)}"</d:etag>`
      + `</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
  }

  const server = http.createServer((req, res) => {
    const rel = resolveReqPath(req.url)
    if (rel === null) { res.writeHead(400); res.end('bad path'); return }
    const abs = join(root, rel)
    const method = String(req.method || '').toUpperCase()
    const relSlash = rel.split(sep).join('/')
    ops.push(`${method} ${relSlash}`)

    if (method === 'OPTIONS') {
      res.writeHead(200, { DAV: '1,2', Allow: 'OPTIONS,PROPFIND,MKCOL,PUT,GET,HEAD,DELETE' })
      res.end()
      return
    }
    if (method === 'PROPFIND') {
      stats.propfind += 1
      if (!existsSync(abs)) { res.writeHead(404); res.end(); return }
      const parts = []
      if (statSync(abs).isDirectory()) {
        parts.push(entry(rel, true))
        if (String(req.headers.depth || '1') !== '0') {
          for (const name of readdirSync(abs)) parts.push(entry(rel ? join(rel, name) : name, statSync(join(abs, name)).isDirectory()))
        }
      } else parts.push(entry(rel, false))
      res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' })
      res.end(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${parts.join('')}</d:multistatus>`)
      return
    }
    if (method === 'MKCOL') {
      stats.mkcol += 1
      if (existsSync(abs)) { res.writeHead(405); res.end(); return }
      // 父目录不存在时返回 409 —— 真服务器就是这么做的（这也是「上传成功但云端空」的根因）
      if (!existsSync(dirname(abs))) { res.writeHead(409); res.end(); return }
      mkdirSync(abs)
      res.writeHead(201); res.end()
      return
    }
    if (method === 'PUT') {
      stats.put += 1
      if (faults.dropRel && relSlash === faults.dropRel) { try { req.socket.destroy() } catch { } return }
      if (faults.putRel && relSlash === faults.putRel) { req.resume(); res.writeHead(faults.putStatus); res.end('injected PUT failure'); return }
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        if (!existsSync(dirname(abs))) { res.writeHead(409); res.end(); return }
        writeFileSync(abs, Buffer.concat(chunks))
        res.writeHead(201, { 'content-length': '0' }); res.end()
      })
      return
    }
    if (method === 'GET' || method === 'HEAD') {
      stats.get += 1
      if (!existsSync(abs) || statSync(abs).isDirectory()) { res.writeHead(404); res.end(); return }
      const buf = readFileSync(abs)
      res.writeHead(200, { 'content-length': String(buf.length), 'content-type': 'application/octet-stream' })
      res.end(method === 'HEAD' ? undefined : buf)
      return
    }
    if (method === 'DELETE') {
      if (faults.deleteRel && relSlash === faults.deleteRel) { res.writeHead(faults.deleteStatus); res.end('injected DELETE failure'); return }
      if (!existsSync(abs) || statSync(abs).isDirectory()) { res.writeHead(404); res.end(); return }
      rmSync(abs)
      res.writeHead(204); res.end()
      return
    }
    res.writeHead(405); res.end()
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        url: `http://127.0.0.1:${port}/dav`,
        stats, faults, ops,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

/** 把一个目录树读成 相对路径 → 内容 的 Map（用于断言「云端到底有什么」）。 */
function treeOf(dir) {
  const out = new Map()
  if (!existsSync(dir)) return out
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const abs = join(d, name)
      if (statSync(abs).isDirectory()) walk(abs)
      else out.set(relative(dir, abs).split(sep).join('/'), readFileSync(abs))
    }
  }
  walk(dir)
  return out
}

function put(dir, rel, text) {
  const abs = join(dir, rel.split('/').join(sep))
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, text)
}

// ── 用例 ─────────────────────────────────────────────────────────────────────
const stage = mkdtempSync(join(tmpdir(), 'cfg-sync-webdav-'))
const davRoot = join(stage, 'cloud')
mkdirSync(davRoot, { recursive: true })
const dav = await startDav(davRoot)

try {
  console.log(`WebDAV 自检（夹具服务器 ${dav.url}，root=${davRoot}）`)

  // 1) 配置归一化：目录默认值、末尾斜杠、auto 语义
  const w = normalizeWebdav({ webdavUrl: `${dav.url}/`, webdavDir: '' , syncMode: 'webdav' })
  check('归一化：地址去掉末尾斜杠', w.url === dav.url, w.url)
  check('归一化：目录留空 → 默认 dsh-config-sync', w.dir === 'dsh-config-sync', w.dir)
  check('归一化：syncMode=webdav 被认下', w.mode === 'webdav' && w.enabled === true)

  // 2) 明文 http 的安全闸（面板「测试连接」走同一判断）
  delete process.env.DSH_SYNC_ALLOW_INSECURE
  const insecure = await testConnection(w)
  check('http 明文地址默认被拒（并说清怎么放开）',
    insecure.ok === false && /https|ALLOW_INSECURE/.test(insecure.error || ''), JSON.stringify(insecure))
  process.env.DSH_SYNC_ALLOW_INSECURE = '1'
  const secureOk = await testConnection(w)
  check('放开后能连上（PROPFIND 空目录 = 首次同步，不算错）',
    secureOk.ok === true && secureOk.exists === false, JSON.stringify(secureOk))

  // 3) 首次上传：要逐级 MKCOL、不能因为父目录不存在而丢文件
  const repoA = join(stage, 'repoA')
  put(repoA, 'profile/package.json', '{"name":"dsh-profile-desktop"}\n')
  put(repoA, 'profile/cordis.patch.yml', '# patch\n')
  put(repoA, 'prompt/AGENTS.md', '# agents v1\n')
  put(repoA, 'skills/demo/SKILL.md', '---\nname: demo\n---\n# demo\n')
  // 私钥三种形态都试：ssh-keygen 默认名、改名后的 PEM、PuTTY
  put(repoA, 'id_ed25519', 'PRIVATE KEY MATERIAL\n')
  put(repoA, 'notes/deploy.txt', '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----\n')
  put(repoA, 'keys/server.ppk', 'PuTTY-User-Key-File-2: ssh-rsa\n')
  put(repoA, 'notes/.env.local', 'TOKEN=abc\n')
  const up1 = await uploadRepo(w, repoA)
  const cloud1 = treeOf(join(davRoot, 'dsh-config-sync'))
  check('首次上传无错误', up1.ok === true && up1.errors.length === 0, up1.errors.join('; '))
  check('首次上传：嵌套目录里的文件真的到了云端',
    cloud1.has('skills/demo/SKILL.md') && cloud1.has('profile/cordis.patch.yml'),
    [...cloud1.keys()].join(', '))
  check('首次上传：逐级建目录（说明确实走了 MKCOL 而不是靠 PUT 自动建父级）',
    dav.stats.mkcol >= 3, `mkcol=${dav.stats.mkcol}`)
  check('安全拦截：私钥 / .env.* 绝不上传（三种私钥形态都拦）',
    !cloud1.has('id_ed25519') && !cloud1.has('notes/deploy.txt') && !cloud1.has('keys/server.ppk') && !cloud1.has('notes/.env.local'),
    [...cloud1.keys()].join(', '))
  check('安全拦截：命中项记在 skipped 里（不是静默丢弃）',
    up1.skipped.includes('id_ed25519') && up1.skipped.includes('notes/deploy.txt') && up1.skipped.includes('keys/server.ppk'),
    up1.skipped.join(', '))
  check('secretSkipReason 对非机密文件返回空', secretSkipReason('prompt/AGENTS.md', Buffer.from('# a\n')) === '')

  // 4) 幂等：内容没变就不重传（省流量是这套东西在 NAS 上的现实需求）
  const before = dav.stats.put
  const up2 = await uploadRepo(w, repoA)
  check('内容没变 → 全部跳过、一个 PUT 都不发',
    up2.uploaded.length === 0 && dav.stats.put === before, `uploaded=${up2.uploaded.length} putDelta=${dav.stats.put - before}`)

  // 4b) 推送后清理：老版本推上去的浏览器剖面必须被删掉，仓库里的其它文件不许动
  {
    const { purgeForbiddenFromCloud } = await import('../runtime/webdav.mjs')
    const profDir = join(davRoot, 'dsh-config-sync', 'plugin-data', 'browser-profiles', 'edge-cdp', 'Default')
    mkdirSync(profDir, { recursive: true })
    writeFileSync(join(profDir, 'Login Data'), 'not-really-a-db')
    writeFileSync(join(profDir, 'Cookies'), 'not-really-cookies')
    const pr = await purgeForbiddenFromCloud(w)
    // 夹具服务器的 DELETE 只删文件不删空目录，所以判「目录里再没有文件」而不是「目录不存在」
    const profLeft = existsSync(profDir) ? readdirSync(profDir, { recursive: true }).length : 0
    check('推送后清理云端浏览器剖面（Login Data / Cookies 不再留在网盘）',
      pr.deleted.length === 2 && profLeft === 0
      && existsSync(join(davRoot, 'dsh-config-sync', 'profile', 'package.json')),
      `deleted=${JSON.stringify(pr.deleted)} left=${profLeft} errors=${JSON.stringify(pr.errors)}`)
  }

  // 4c) 历史 session.lock：老版本连运行期锁一起传了，铺回另一台机器会变成陈旧锁
  {
    const { purgeStaleLocksFromCloud } = await import('../runtime/webdav.mjs')
    const sessDir = join(davRoot, 'dsh-config-sync', 'conversations', 'sessions', '--ws-1--', 's1')
    mkdirSync(sessDir, { recursive: true })
    writeFileSync(join(sessDir, 'session.lock'), '12345')
    writeFileSync(join(sessDir, 'session.v4.jsonl.zstd'), 'log')
    const lr = await purgeStaleLocksFromCloud(w)
    check('推送后清理云端历史 session.lock（陈旧锁不该铺回另一台机器）',
      lr.deleted.length === 1 && !existsSync(join(sessDir, 'session.lock'))
      && existsSync(join(sessDir, 'session.v4.jsonl.zstd')),
      `deleted=${JSON.stringify(lr.deleted)} errors=${JSON.stringify(lr.errors)}`)
  }

  // 5) 同长度不同内容也必须重传（etag 是 size+mtime 拼的，不信它）
  put(repoA, 'prompt/AGENTS.md', '# agents v2\n') // 与 v1 等长
  const up3 = await uploadRepo(w, repoA)
  const cloud2 = treeOf(join(davRoot, 'dsh-config-sync'))
  check('同长度改动：按 sha256 判出差异并重传', up3.uploaded.includes('prompt/AGENTS.md'), up3.uploaded.join(', '))
  check('同长度改动：云端内容真的变了',
    String(cloud2.get('prompt/AGENTS.md')) === '# agents v2\n',
    JSON.stringify(String(cloud2.get('prompt/AGENTS.md'))))

  // 6) 下载到另一台机器：铺开、跳过同名同内容、冲突留底
  const repoB = join(stage, 'repoB')
  mkdirSync(repoB, { recursive: true })
  const down1 = await downloadRepo(w, repoB)
  check('下载无错误', down1.ok === true && down1.errors.length === 0, down1.errors.join('; '))
  check('下载：云端有的都落地',
    existsSync(join(repoB, 'skills/demo/SKILL.md')) && existsSync(join(repoB, 'profile/package.json')))
  check('下载：本机没有的多余文件不会被凭空造出来', down1.conflicts.length === 0)

  // 本机改一处 → 再下载 → 旧版本留成 .conflict-*，落盘用云端版
  put(repoB, 'prompt/AGENTS.md', '# local edit\n')
  const down2 = await downloadRepo(w, repoB)
  const backups = readdirSync(join(repoB, 'prompt')).filter((n) => n.startsWith('AGENTS.md.conflict-'))
  check('冲突：两边都改过时被记进 conflicts', down2.conflicts.includes('prompt/AGENTS.md'), down2.conflicts.join(', '))
  check('冲突：本机那份留底成 .conflict-*（不静默丢用户的改动）', backups.length === 1, backups.join(', '))
  check('冲突：落盘的是云端版本',
    String(readFileSync(join(repoB, 'prompt/AGENTS.md'), 'utf8')) === '# agents v2\n')

  // 7) 幂等下载：刚下完再下一次，什么都不该写
  const down3 = await downloadRepo(w, repoB)
  check('再下一遍：全部跳过', down3.downloaded.length === 0 && down3.conflicts.length === 0,
    `downloaded=${down3.downloaded.length}`)

  // 8) 云端目录还不存在时：下载应报「空」而不是报错，上传应能自己建出来
  const w2 = normalizeWebdav({ webdavUrl: dav.url, webdavDir: 'nope-deep/fresh', syncMode: 'webdav' })
  const empty = await downloadRepo(w2, join(stage, 'repoC'))
  check('云端空目录：下载返回 empty 而不是失败', empty.ok === true && empty.empty === true, JSON.stringify(empty.errors))
  const upFresh = await uploadRepo(w2, repoA)
  check('云端没有目录：上传自己建出来（含多级父目录）',
    upFresh.ok === true && existsSync(join(davRoot, 'nope-deep/fresh/prompt/AGENTS.md')),
    upFresh.errors.join('; '))

  // 9) 不可达服务器：要明确报错，不能假装成功
  const bad = normalizeWebdav({ webdavUrl: 'http://127.0.0.1:1/dav', syncMode: 'webdav' })
  process.env.DSH_SYNC_ALLOW_INSECURE = '1'
  const badRes = await downloadRepo(bad, join(stage, 'repoD'))
  check('连不上时就报错（不当成空云端）',
    badRes.ok === false && badRes.errors.length > 0, JSON.stringify(badRes.errors))
  // issue #17：上传失败原因必须边跑边报，否则「失败 2907」的日志无法定位。
  // 这里直接单测格式化函数：同类原因去重、不同原因各报一次、最多 12 条。
  {
    const { uploadProgressLines } = await import(pathToFileURL(join(HERE, '..', 'runtime', 'webdav.mjs')).href)
    const st = { seen: new Set(), lines: 0 }
    let sameCount = 0
    for (let i = 0; i < 200; i++) {
      for (const l of uploadProgressLines({ phase: 'upload', done: i + 1, total: 200, uploaded: 0, skipped: 0, errors: i + 1, lastError: `prompt/f${i}.txt: 429 限流` }, st)) {
        if (l.err) sameCount++
      }
    }
    check('同一个上传失败原因只报一次（不会被几千个文件刷屏）', sameCount === 1, `报了 ${sameCount} 次`)
    const other = uploadProgressLines({ phase: 'upload', done: 201, total: 300, uploaded: 0, skipped: 0, errors: 201, lastError: 'prompt/x.txt: 401 未授权' }, st).filter((l) => l.err)
    check('换一种失败原因立刻再报', other.length === 1, JSON.stringify(other))
    // 再造 20 种不同原因，验证上限确实是 12（前面只出现了 2 种）
    for (let i = 0; i < 20; i++) {
      uploadProgressLines({ phase: 'upload', done: i, total: 9, uploaded: 0, skipped: 0, errors: 1, lastError: `f.txt: 原因${i}` }, st)
    }
    check('失败原因最多 12 条（够定位、又不淹没日志）', st.lines === 12, `实际 ${st.lines}`)
  }

  // 10) `.conflict-<ts>` 镜像留底：不上传、本地归档不丢字节、云端历史清理不误伤正常文件
  {
    const wCf = normalizeWebdav({ webdavUrl: dav.url, webdavDir: 'cf-clean', syncMode: 'webdav' })
    const repoCf = join(stage, 'repoCf')
    put(repoCf, 'prompt/AGENTS.md', '# clean cloud v1\n')
    put(repoCf, 'settings/conflict-notes.json', '{"keep":true}\n') // 名字含 conflict 但非 .conflict-<ts>，必须正常上传
    const upBase = await uploadRepo(wCf, repoCf)
    check('.conflict 测试基线：正常文件上传成功', upBase.ok === true, upBase.errors.join('; '))

    // 在本地镜像里制造历史留底副本（与 downloadRepo 冲突时生成的格式一致），外加云端历史脏数据
    put(repoCf, 'prompt/AGENTS.md.conflict-1797430048092', '# mirror leftover 1\n')
    put(repoCf, 'settings/x.json.conflict-1797430049189', '{"old":true}\n')
    mkdirSync(join(davRoot, 'cf-clean', 'settings'), { recursive: true })
    writeFileSync(join(davRoot, 'cf-clean', 'prompt', 'AGENTS.md.conflict-1795884400711'), 'cloud junk 1')
    writeFileSync(join(davRoot, 'cf-clean', 'settings', 'y.json.conflict-1795884400999'), 'cloud junk 2')

    // ① 只跑上传（未归档）：.conflict-* 也绝不能上云，而正常含 conflict 字样的文件要传
    const upFiltered = await uploadRepo(wCf, repoCf)
    check('上传扫描排除 .conflict-*（同时不误伤 settings/conflict-notes.json）',
      upFiltered.ok === true
      && listLocalFiles(repoCf).includes('settings/conflict-notes.json')
      && !listLocalFiles(repoCf).some((rel) => /\.conflict-\d+$/.test(rel))
      && !existsSync(join(davRoot, 'cf-clean', 'prompt', 'AGENTS.md.conflict-1797430048092'))
      && !existsSync(join(davRoot, 'cf-clean', 'settings', 'x.json.conflict-1797430049189')),
      `uploaded=${JSON.stringify(upFiltered.uploaded)} errors=${JSON.stringify(upFiltered.errors)}`)

    // ② 清云端历史脏副本：只删 .conflict-<ts>，不动正常文件与 conflict-notes.json
    const cfPurge = await purgeConflictBackupsFromCloud(wCf)
    check('云端历史 .conflict-* 被精确清掉，正常配置保留',
      cfPurge.ok === true && cfPurge.deleted.length === 2
      && !existsSync(join(davRoot, 'cf-clean', 'prompt', 'AGENTS.md.conflict-1795884400711'))
      && !existsSync(join(davRoot, 'cf-clean', 'settings', 'y.json.conflict-1795884400999'))
      && existsSync(join(davRoot, 'cf-clean', 'prompt', 'AGENTS.md'))
      && existsSync(join(davRoot, 'cf-clean', 'settings', 'conflict-notes.json')),
      `deleted=${JSON.stringify(cfPurge.deleted)} errors=${JSON.stringify(cfPurge.errors)}`)

    // ③ 本地归档：副本移到 backups/webdav-mirror-conflicts 且字节不变，镜像目录清干净，重复执行幂等
    const fakeHome = join(stage, 'fakeHomeCf')
    const arch1 = archiveLocalConflictBackups(repoCf, fakeHome)
    const arch2 = archiveLocalConflictBackups(repoCf, fakeHome)
    const archivedA = join(fakeHome, 'backups', 'webdav-mirror-conflicts', 'prompt', 'AGENTS.md.conflict-1797430048092')
    const archivedB = join(fakeHome, 'backups', 'webdav-mirror-conflicts', 'settings', 'x.json.conflict-1797430049189')
    check('本地镜像 .conflict-* 归档到 backups 保留原文且幂等',
      arch1.moved.length === 2 && arch2.moved.length === 0 && arch1.errors.length === 0
      && existsSync(archivedA) && String(readFileSync(archivedA, 'utf8')) === '# mirror leftover 1\n'
      && existsSync(archivedB) && String(readFileSync(archivedB, 'utf8')) === '{"old":true}\n'
      && !existsSync(join(repoCf, 'prompt', 'AGENTS.md.conflict-1797430048092'))
      && existsSync(join(repoCf, 'settings', 'conflict-notes.json')),
      `moved1=${JSON.stringify(arch1.moved)} errors=${JSON.stringify(arch1.errors)}`)

    // ④ uploadRepo 过滤共享根已就绪时的旧分区 prompt/<lane>/AGENTS.md（无共享根时仍允许旧分区迁移兜底）
    const wLane = normalizeWebdav({ webdavUrl: dav.url, webdavDir: 'lane-clean', syncMode: 'webdav' })
    const repoLane = join(stage, 'repoLane')
    put(repoLane, 'prompt/AGENTS.md', 'shared root prompt')
    put(repoLane, 'prompt/darwin/AGENTS.md', 'stale legacy prompt')
    await uploadRepo(wLane, repoLane)
    const repoLaneOnlyReal = join(stage, 'repoLaneOnlyReal')
    put(repoLaneOnlyReal, 'prompt/win32/AGENTS.md', 'legacy only prompt')
    await uploadRepo(wLane, repoLaneOnlyReal)
    check('共享根非空时旧分区提示不重复上传，无共享根时旧分区仍可兜底上传',
      existsSync(join(davRoot, 'lane-clean', 'prompt', 'AGENTS.md'))
      && !existsSync(join(davRoot, 'lane-clean', 'prompt', 'darwin', 'AGENTS.md'))
      && existsSync(join(davRoot, 'lane-clean', 'prompt', 'win32', 'AGENTS.md')))

    // ⑤ PowerShell sync.ps1 实际调用的 runWebdavCli('upload')：归档本地 .conflict-* 并清云端历史 .conflict-*
    const cliHome = join(stage, 'cliHome')
    mkdirSync(cliHome, { recursive: true })
    writeFileSync(join(cliHome, 'dsh-config-sync.json'), JSON.stringify({ webdavUrl: dav.url, webdavDir: 'cf-cli', syncMode: 'webdav' }))
    const cliRepo = join(stage, 'cliRepo')
    put(cliRepo, 'prompt/AGENTS.md', 'cli shared prompt')
    await uploadRepo(normalizeWebdav({ webdavUrl: dav.url, webdavDir: 'cf-cli', syncMode: 'webdav' }), cliRepo)
    put(cliRepo, 'settings/m.json.conflict-1234567890123', '{"leftover":1}\n')
    writeFileSync(join(davRoot, 'cf-cli', 'prompt', 'old.conflict-1234567890999'), 'cloud old conflict')
    process.env.DSH_SYNC_ALLOW_INSECURE = '1'
    let cliCode = -1
    try { cliCode = await runWebdavCli(['upload', '-DshHome', cliHome, '-RepoRoot', cliRepo]) } finally { delete process.env.DSH_SYNC_ALLOW_INSECURE }
    check('runWebdavCli upload：归档本地 .conflict-* 到 backups 并清掉云端历史 .conflict-*',
      cliCode === 0
      && !existsSync(join(cliRepo, 'settings', 'm.json.conflict-1234567890123'))
      && String(readFileSync(join(cliHome, 'backups', 'webdav-mirror-conflicts', 'settings', 'm.json.conflict-1234567890123'), 'utf8')) === '{"leftover":1}\n'
      && !existsSync(join(davRoot, 'cf-cli', 'prompt', 'old.conflict-1234567890999'))
      && !existsSync(join(davRoot, 'cf-cli', 'settings', 'm.json.conflict-1234567890123'))
      && String(readFileSync(join(davRoot, 'cf-cli', 'prompt', 'AGENTS.md'), 'utf8')) === 'cli shared prompt',
      `code=${cliCode}`)
  }

  // 11) issue #39 故障注入：迁移清理先保证替换目标在云端回读验证一致且内容等价，再删远端旧来源；失败留队可重试
  {
    const wd39 = normalizeWebdav({ webdavUrl: dav.url, webdavDir: 'mig-39', syncMode: 'webdav' })
    process.env.DSH_SYNC_ALLOW_INSECURE = '1'
    const seedCloudRel = (dir, rel, text) => {
      const p = join(dir, rel)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, text, 'utf8')
    }
    const davSub = (dir) => join(davRoot, dir)
    const collectLogs = async (fn) => {
      const lines = []
      const origLog = console.log, origErr = console.error
      console.log = (...a) => { lines.push(a.join(' ')) }
      console.error = (...a) => { lines.push(a.join(' ')) }
      try { const r = await fn(); return { r, lines } } finally { console.log = origLog; console.error = origErr }
    }

    // Case A1: 替换目标 PUT 500 失败 → 旧分区一个 DELETE 都不发、远端原文不变、队列保留、摘要不是迁移完成
    const hA = join(stage, 'mig-hA')
    mkdirSync(hA, { recursive: true })
    writeFileSync(join(hA, 'dsh-config-sync.json'), JSON.stringify({ webdavUrl: dav.url, webdavDir: 'mig-39', syncMode: 'webdav' }))
    seedCloudRel(davSub('mig-39'), 'prompt/AGENTS.md', 'OLD_SHARED_ROOT')
    const oldLaneText = 'LEGACY_MAC_ONLY_MARKER_BODY'
    seedCloudRel(davSub('mig-39'), 'prompt/darwin/AGENTS.md', oldLaneText)
    const rA = join(stage, 'mig-rA')
    put(rA, 'prompt/AGENTS.md', 'NEW_SHARED_ROOT\n' + oldLaneText + '\n')
    addMigrationCleanup(hA, { rel: 'prompt/darwin/AGENTS.md', kind: 'prompt-lane', lane: 'darwin', targets: ['prompt/AGENTS.md'], files: ['prompt/darwin/AGENTS.md'] })

    dav.ops.length = 0
    dav.faults.putRel = 'mig-39/prompt/AGENTS.md'
    dav.faults.putStatus = 500
    const failRun = await collectLogs(() => runWebdavCli(['upload', '-DshHome', hA, '-RepoRoot', rA]))
    check('issue #39 A1 替换上传失败：不发任何旧分区 DELETE，远端原文与哈希保留，队列不清，摘要如实报失败/保留',
      failRun.r === 1
      && !dav.ops.some((o) => o === 'DELETE mig-39/prompt/darwin/AGENTS.md')
      && String(readFileSync(join(davSub('mig-39'), 'prompt/darwin/AGENTS.md'), 'utf8')) === oldLaneText
      && readMigrationCleanupQueue(hA).length === 1
      && !failRun.lines.some((l) => l.includes('迁移清理结论：迁移完成')),
      `code=${failRun.r} delOps=${dav.ops.filter((o) => o.startsWith('DELETE')).join(',')} queue=${readMigrationCleanupQueue(hA).length}`)

    // Case A1b: 连接中断（socket 直接断开）注入 → 同样保留旧副本与队列
    dav.faults.putRel = null
    dav.faults.dropRel = 'mig-39/prompt/AGENTS.md'
    dav.ops.length = 0
    const dropRun = await collectLogs(() => runWebdavCli(['upload', '-DshHome', hA, '-RepoRoot', rA]))
    check('issue #39 A1b 上传连接中断：旧远端副本仍完整且迁移队列未丢',
      dropRun.r === 1 && !dav.ops.some((o) => o === 'DELETE mig-39/prompt/darwin/AGENTS.md')
      && existsSync(join(davSub('mig-39'), 'prompt/darwin/AGENTS.md'))
      && readMigrationCleanupQueue(hA).length === 1)
    dav.faults.dropRel = null

    // Case A2: 上传恢复 → 共享根先 PUT 并成功，随后 GET 回读校验 sha256 通过，最后才 DELETE 旧分区；再跑幂等
    dav.ops.length = 0
    const okRun = await collectLogs(() => runWebdavCli(['upload', '-DshHome', hA, '-RepoRoot', rA]))
    const putIdx = dav.ops.indexOf('PUT mig-39/prompt/AGENTS.md')
    const delIdx = dav.ops.indexOf('DELETE mig-39/prompt/darwin/AGENTS.md')
    const lastGetBeforeDel = dav.ops.map((o, i) => (i < delIdx && o === 'GET mig-39/prompt/AGENTS.md' ? i : -1)).filter((i) => i >= 0).pop()
    check('issue #39 A2 恢复后先上传共享根再回读验证后才删旧分区，且重复推送幂等收敛',
      okRun.r === 0 && putIdx >= 0 && delIdx > putIdx && typeof lastGetBeforeDel === 'number' && lastGetBeforeDel > putIdx
      && !existsSync(join(davSub('mig-39'), 'prompt/darwin/AGENTS.md'))
      && readMigrationCleanupQueue(hA).length === 0
      && okRun.lines.some((l) => l.includes('迁移清理结论：迁移完成')),
      `put=${putIdx} get=${lastGetBeforeDel} del=${delIdx} lines=${okRun.lines.filter((l) => l.includes('迁移')).join(' | ')}`)
    const againRun = await collectLogs(() => runWebdavCli(['upload', '-DshHome', hA, '-RepoRoot', rA]))
    check('issue #39 A2b 成功后再次上传幂等（不复活旧分区、无报错）',
      againRun.r === 0 && !existsSync(join(davSub('mig-39'), 'prompt/darwin/AGENTS.md'))
      && String(readFileSync(join(davSub('mig-39'), 'prompt/AGENTS.md'), 'utf8')) === String(readFileSync(join(rA, 'prompt/AGENTS.md'), 'utf8')))

    // Case B: 内容分歧（共享根 darwin 段非空且未含旧分区独有内容）→ 保留旧分区与原文，用户合并收敛后再清
    const divOld = 'LEGACY_DIVERGENT_ONLY_MARK'
    const hB2 = join(stage, 'mig-hB2')
    mkdirSync(hB2, { recursive: true })
    const davSubB = davSub('mig-divb')
    seedCloudRel(davSubB, 'prompt/AGENTS.md', 'SHARED_DARWIN_DIVERGENT_TEXT')
    seedCloudRel(davSubB, 'prompt/darwin/AGENTS.md', divOld)
    const rB2 = join(stage, 'mig-rB2')
    put(rB2, 'prompt/AGENTS.md', 'SHARED_DARWIN_DIVERGENT_TEXT\n')
    // 让云端已有共享根与本地目标逐字节一致（等价于此前已成功上传），从而进入第 2 道「旧分区内容是否已包含」闸
    writeFileSync(join(davSubB, 'prompt', 'AGENTS.md'), 'SHARED_DARWIN_DIVERGENT_TEXT\n')
    writeMigrationCleanupForTest(hB2, [{ rel: 'prompt/darwin/AGENTS.md', kind: 'prompt-lane', lane: 'darwin', targets: ['prompt/AGENTS.md'], files: ['prompt/darwin/AGENTS.md'] }])
    function writeMigrationCleanupForTest(homeDir, items) {
      writeFileSync(join(homeDir, 'config-sync-migration-cleanup.json'), JSON.stringify({ items }, null, 2))
    }
    const wDivB = normalizeWebdav({ webdavUrl: dav.url, webdavDir: 'mig-divb', syncMode: 'webdav' })
    const migB1 = await processMigrationCleanup(wDivB, hB2, rB2)
    check('issue #39 B1 共享根段非空但不含旧分区独有内容：保留旧远端文件并报告差异，不误报迁移完成',
      migB1.ok === false && migB1.keptDivergent.includes('prompt/darwin/AGENTS.md')
      && String(readFileSync(join(davSubB, 'prompt', 'darwin', 'AGENTS.md'), 'utf8')) === divOld
      && readMigrationCleanupQueue(hB2).length === 1
      && !migB1.lines.some((l) => l.includes('迁移清理结论：迁移完成')),
      JSON.stringify({ ok: migB1.ok, kept: migB1.keptDivergent, lines: migB1.lines }))
    // 合并使内容无损后再次执行 → 清理成功
    put(rB2, 'prompt/AGENTS.md', 'SHARED_DARWIN_DIVERGENT_TEXT\n' + divOld + '\n')
    await uploadRepo(wDivB, rB2)
    const migB2 = await processMigrationCleanup(wDivB, hB2, rB2)
    check('issue #39 B2 分歧内容进入共享根后再次清理 → 旧分区删除且队列清空',
      migB2.ok === true && !existsSync(join(davSubB, 'prompt', 'darwin', 'AGENTS.md')) && readMigrationCleanupQueue(hB2).length === 0,
      JSON.stringify(migB2.lines))

    // Case C: 多文件迁移项里一个文件 DELETE 403 失败 → 只删成功的、失败项留在队列、重试收敛
    const hC = join(stage, 'mig-hC'), rC = join(stage, 'mig-rC'), wC = normalizeWebdav({ webdavUrl: dav.url, webdavDir: 'mig-c', syncMode: 'webdav' })
    mkdirSync(hC, { recursive: true })
    put(rC, 'profile/a.json', '{"a":1}\n')
    put(rC, 'profile/b.json', '{"b":2}\n')
    await uploadRepo(wC, rC)
    const davSubC = davSub('mig-c')
    seedCloudRel(davSubC, 'profile/darwin/a.json', '{"a":1}\n')
    seedCloudRel(davSubC, 'profile/darwin/b.json', '{"b":2}\n')
    writeMigrationCleanupForTest(hC, [{ rel: 'profile/darwin', kind: 'dir', lane: '', targets: ['profile/a.json', 'profile/b.json'], files: ['profile/darwin/a.json', 'profile/darwin/b.json'] }])
    dav.faults.deleteRel = 'mig-c/profile/darwin/b.json'
    dav.faults.deleteStatus = 403
    const migC1 = await processMigrationCleanup(wC, hC, rC)
    const remC1 = readMigrationCleanupQueue(hC)
    check('issue #39 C1 部分 DELETE 403：成功项已删且出队、失败项保留原文且留在队列、不提前丢队列',
      migC1.ok === false
      && !existsSync(join(davSubC, 'profile', 'darwin', 'a.json'))
      && existsSync(join(davSubC, 'profile', 'darwin', 'b.json'))
      && remC1.length === 1 && JSON.stringify(remC1[0].files) === JSON.stringify(['profile/darwin/b.json'])
      && !migC1.lines.some((l) => l.includes('迁移清理结论：迁移完成')),
      JSON.stringify({ deleted: migC1.deleted, rem: remC1, errors: migC1.errors }))
    dav.faults.deleteRel = null
    const migC2 = await processMigrationCleanup(wC, hC, rC)
    check('issue #39 C2 去掉故障重试：剩余文件安全删除且队列清空',
      migC2.ok === true && !existsSync(join(davSubC, 'profile', 'darwin', 'b.json')) && readMigrationCleanupQueue(hC).length === 0)

    // Case D: 非 prompt 文件内容不等价（有独有行不在共享目标中）→ 不 DELETE、保留差异
    const hD = join(stage, 'mig-hD'), rD = join(stage, 'mig-rD'), wD = normalizeWebdav({ webdavUrl: dav.url, webdavDir: 'mig-d', syncMode: 'webdav' })
    mkdirSync(hD, { recursive: true })
    put(rD, 'settings/x.json', '{"shared": true}\n')
    await uploadRepo(wD, rD)
    const davSubD = davSub('mig-d')
    seedCloudRel(davSubD, 'settings/darwin/x.json', '{"shared": true, "onlyHere": "UNIQUE_DIVERGENT_KEY"}\n')
    writeMigrationCleanupForTest(hD, [{ rel: 'settings/darwin/x.json', kind: 'file', lane: '', targets: ['settings/x.json'], files: ['settings/darwin/x.json'] }])
    dav.ops.length = 0
    const migD = await processMigrationCleanup(wD, hD, rD)
    check('issue #39 D 非 prompt 旧文件含目标没有的行时不删远端、保留差异可恢复',
      migD.ok === false && migD.keptDivergent.includes('settings/darwin/x.json')
      && !dav.ops.includes('DELETE mig-d/settings/darwin/x.json')
      && existsSync(join(davSubD, 'settings', 'darwin', 'x.json')))

    // Case E: 用户主动「删除云端副本」deletePrefixes 部分失败返回 remaining 且不丢队列，也不影响上传前删语义
    const hE = join(stage, 'mig-hE')
    mkdirSync(hE, { recursive: true })
    const davSubE = davSub('mig-e')
    seedCloudRel(davSubE, 'settings/user-a.json', 'A')
    seedCloudRel(davSubE, 'settings/user-b.json', 'B')
    const wE = normalizeWebdav({ webdavUrl: dav.url, webdavDir: 'mig-e', syncMode: 'webdav' })
    dav.faults.deleteRel = 'mig-e/settings/user-b.json'
    const delE = await deletePrefixes(wE, ['settings/user-a.json', 'settings/user-b.json'])
    writeCloudDeletePrefixes(hE, delE.remaining)
    const savedQE = JSON.parse(readFileSync(join(hE, 'config-sync-delete-cloud.json'), 'utf8'))
    check('issue #39 E deleteCloud 队列部分失败只留失败前缀供重试（用户删除语义不回归）',
      delE.deleted.includes('settings/user-a.json') && JSON.stringify(delE.remaining) === JSON.stringify(['settings/user-b.json'])
      && JSON.stringify(savedQE.prefixes) === JSON.stringify(['settings/user-b.json'])
      && existsSync(join(davSubE, 'settings', 'user-b.json')) && !existsSync(join(davSubE, 'settings', 'user-a.json')),
      JSON.stringify({ deleted: delE.deleted, remaining: delE.remaining }))
    dav.faults.deleteRel = null
    const delE2 = await deletePrefixes(wE, savedQE.prefixes)
    writeCloudDeletePrefixes(hE, delE2.remaining)
    check('issue #39 E2 deleteCloud 重试成功后清空对应队列文件',
      delE2.ok === true && !existsSync(join(hE, 'config-sync-delete-cloud.json')))

    // Case F: 纯函数 verifyPromptLaneContent 在未合并时 false、合并后 true（兼容未结构化与结构化提示）
    const shSample = 'line A\nline B'
    const pureTrue = await verifyPromptLaneContent('line A', shSample, 'darwin')
    const pureFalse = await verifyPromptLaneContent('line ONLY_IN_LEGACY', shSample, 'darwin')
    check('issue #39 F verifyPromptLaneContent 包含判定准确（含则 true、缺则 false）', pureTrue === true && pureFalse === false)
  }
} catch (e) {
  check('WebDAV 自检未抛异常', false, String((e && e.stack) || e))
} finally {
  delete process.env.DSH_SYNC_ALLOW_INSECURE
  await dav.close()
  if (failed === 0 && !KEEP) rmSync(stage, { recursive: true, force: true })
  else console.log(`  [i] 现场保留在 ${stage}`)
}

console.log('')
console.log(failed === 0 ? `结论：WebDAV 通道全部通过（${ok} 项）` : `结论：${failed} 项失败（${ok} 项通过）`)
if (failed > 0) {
  for (const f of failures) console.log(`  - ${f.name}`)
}
void HERE
process.exit(failed === 0 ? 0 : 1)
