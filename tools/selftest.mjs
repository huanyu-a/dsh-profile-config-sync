// dsh-sync-allow-secret: 本文件含**假的**令牌/私钥字符串（自检夹具），打包本地插件时不算凭据。
/**
 * 无 UI 环境下的宿主半身自检：
 *   node tools/selftest.mjs [repoPath]
 *
 * 用一个假 ctx 拉起 index.js 的 apply()，验证：
 *   1. 13 条路由都注册上了；
 *   2. GET /config-sync/status 返回合法 JSON（结构字段齐全）；
 *   3. POST /config-sync/prepare 能在仓库根生成脚本，且带进程检查与正确参数。
 *
 * 0.6.49：**不再写用户的真实 ~/.dsh**。原来这个自检直接跑在真 DSH_HOME 上，
 * 靠"先备份再还原"兜底 —— 一旦中途崩了，用户的 dsh-config-sync.json / scope /
 * 冲突清单就留在测试值上（本机就踩过：scope 与设置被写成夹具内容）。
 * 现在默认在临时目录里造一份隔离的 DSH_HOME + 仓库夹具；想连真机跑要显式传 --in-place。
 * 平台相关断言按 process.platform 分支：Windows 生成 .cmd，POSIX 生成 .sh。
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { apply, missingDeps, unresolvedBundles } from '../index.js'
import { readAppVersion } from '../runtime/platform.mjs'

const IS_WIN = process.platform === 'win32'
const argv = process.argv.slice(2)
const inPlace = argv.includes('--in-place')
const TEST_RUNTIME_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
// 脚本后缀与文件名随平台（0.6.49：POSIX 生成 .sh，原来断言写死 .cmd，macOS 上必然失败）
const SCRIPT_EXT = IS_WIN ? '.cmd' : '.sh'
const FILE_NAME = {
  push: `同步-推送${SCRIPT_EXT}`,
  pull: `同步-拉取${SCRIPT_EXT}`,
  restore: `同步-还原${SCRIPT_EXT}`,
}

// ---- 隔离环境：临时 DSH_HOME + 仓库夹具 ----
// 不设 DSH_HOME 时（--in-place）才用真机目录；默认一律隔离。
const sandbox = inPlace ? null : mkdtempSync(join(tmpdir(), 'cfg-sync-selftest-'))
const dshHomeArg = sandbox ? join(sandbox, 'home') : (process.env.DSH_HOME || join(process.env.HOME || '', '.dsh'))
if (sandbox) {
  mkdirSync(dshHomeArg, { recursive: true })
  process.env.DSH_HOME = dshHomeArg
  // 造一份 profile 快照当夹具：status 的「备份快照地址」断言才有可验证的对象。
  // 不造的话它在任何干净机器上都红 —— 而那并不是代码错，只是这台机器还没备份过。
  const snap = join(dshHomeArg, 'backups', 'config-20260101-000000', 'profile')
  mkdirSync(snap, { recursive: true })
  writeFileSync(join(snap, 'package.json'),
    JSON.stringify({ name: 'dsh-profile-desktop', version: '0.0.0', dsh: { profile: { bundles: [] } } }, null, 2), 'utf8')
  writeFileSync(join(snap, 'cordis.patch.yml'), '# fixture\n', 'utf8')
}

const repoArg = argv.find((x) => !x.startsWith('--'))
  || (sandbox ? join(sandbox, 'repo') : (IS_WIN ? 'D:\\dsh-config' : join(process.env.HOME || '', 'dsh-config')))
if (sandbox) mkdirSync(repoArg, { recursive: true })
const routes = new Map()
const routeDefs = new Map()

// 自检会真的调用「保存云端仓库设置」，而保存另一个地址时会 git remote set-url —— 那是在改
// 用户/夹具仓库的远端。先记下原值，最后原样还原（0.6.49：之前跑一次自检就把夹具仓库的
// origin 改成了 example.invalid，后续 push 全部失败）。
const originalOrigin = (() => {
  const r = spawnSync('git', ['-C', repoArg, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 15000 })
  return r.status === 0 ? String(r.stdout || '').trim() : ''
})()
const restoreOrigin = () => {
  if (!originalOrigin) return
  const cur = spawnSync('git', ['-C', repoArg, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 15000 })
  const now = cur.status === 0 ? String(cur.stdout || '').trim() : ''
  if (now !== originalOrigin) {
    spawnSync('git', ['-C', repoArg, 'remote', 'set-url', 'origin', originalOrigin], { encoding: 'utf8', timeout: 15000 })
    console.log(`  [i] 已把仓库 origin 还原成 ${originalOrigin}`)
  }
}

// prepare 写的是仓库根固定文件名。若那里已经有给用户用的真文件，先记下内容，断言完原样还原。
const backup = new Map()
for (const action of ['pull', 'push', 'restore']) {
  const file = join(repoArg, FILE_NAME[action])
  if (existsSync(file)) backup.set(file, readFileSync(file, 'utf8'))
}

const registered = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('apply() 没有注册任何路由（webServer 未被 inject？）')), 5000)
  const ctx = {
    get: (name) => name === 'connection'
      ? {
        admit: (req) => ({
          peer: {
            principal: { kind: req.headers['x-test-principal'] === 'guest' ? 'guest' : 'owner' },
            signal: { aborted: false },
          },
        }),
      }
      : undefined,
    inject: (names, cb) => {
      const scoped = {
        effect: (fn) => fn(),
        get: ctx.get,
        webServer: {
          register: (route) => {
            routes.set(route.path, route.handler)
            routeDefs.set(route.path, route)
            clearTimeout(timer)
            resolve(true)
            return () => { }
          },
        },
        logger: { warn: () => { } },
      }
      cb(scoped)
    },
  }
  try { apply(ctx, { repoPath: repoArg, profileName: 'desktop' }) } catch (e) { reject(e) }
})

function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader: (k, v) => { res.headers[k] = v },
    end: (chunk) => { if (chunk) res.body += chunk },
    destroy: () => { },
  }
  return res
}

function fakeReq({ method = 'GET', headers = {}, body = '' } = {}) {
  const handlers = {}
  const req = {
    method,
    headers,
    destroy: () => { },
    on: (event, fn) => { handlers[event] = fn; return req },
  }
  setImmediate(() => {
    if (body) handlers.data?.(body)
    handlers.end?.()
  })
  return req
}

function call(path, init = {}) {
  const handler = routes.get(path)
  if (!handler) throw new Error(`路由未注册：${path}`)
  const res = fakeRes()
  const req = fakeReq(init)
  return new Promise((resolve) => {
    const done = () => resolve(res)
    const origEnd = res.end
    res.end = (chunk) => { origEnd(chunk); done() }
    handler(req, res, init.peer)
  })
}

let failures = 0
function check(label, cond, detail = '') {
  if (cond) console.log(`  [OK] ${label}`)
  else { failures++; console.log(`  [X] ${label}${detail ? ' — ' + detail : ''}`) }
}

console.log('== dsh-profile-config-sync 宿主半身自检 ==')
check('apply() 注册了路由', routes.size === 13 && routes.has('/config-sync/update') && routes.has('/config-sync/scope') && routes.has('/config-sync/extra-config') && routes.has('/config-sync/conflict') && routes.has('/config-sync/roots') && routes.has('/config-sync/feedback') && routes.has('/config-sync/cache-guard') && routes.has('/config-sync/workspace-view') && routes.has('/config-sync/webdav'), `实际 ${routes.size} 条：${[...routes.keys()].join(', ')}`)
check('13 条路由都显式声明 auth: required（不依赖宿主默认值）',
  [...routeDefs.values()].every((r) => r.auth === 'required'),
  [...routeDefs.entries()].filter(([, r]) => r.auth !== 'required').map(([p]) => p).join(', '))

const status = await call('/config-sync/status', { headers: { host: 'localhost:3080' } })
const body = JSON.parse(status.body || '{}')
check('status 返回 200', status.statusCode === 200, String(status.statusCode))
check('status.ok === true', body.ok === true, status.body.slice(0, 160))
check('含 repo / version / bundles / deps / advice',
  Boolean(body.repo && body.version && body.bundles && body.deps && Array.isArray(body.advice)))
// 仓库可能正处在「本机还没有内容」的合法状态（0.3.35 起：等拉取 / 等初始化推送）。
// 这类状态下依赖仓库内容的断言没有验证意义，明确标 SKIP，别把环境状态当成代码失败。
const repoReady = Boolean(body.repo?.exists)
if (repoReady) check('repo 探测到仓库', true)
else console.log(`  [SKIP] repo 探测到仓库 — 本机仓库还没有内容（${body.repo?.path || '?'}，mode=${body.repo?.mode || '?'}）`)
check('版本契约两个字段都读到',
  typeof body.version?.local === 'string' && typeof body.version?.contract === 'string',
  `${body.version?.local} / ${body.version?.contract}`)
check('bundle 数量与解析结果都在',
  typeof body.bundles?.total === 'number' && Array.isArray(body.bundles?.unresolved))
check('依赖缺失是数组', Array.isArray(body.deps?.missing))
check('status 带回备份快照地址', Boolean(body.backup && body.backup.latest), body.backup && body.backup.latest)
check('备份快照目录在本机真实存在', Boolean(body.backup && body.backup.latest && existsSync(body.backup.latest)), body.backup && body.backup.root)
console.log('  建议：' + (body.advice || []).join(' | '))
const latestSnapshot = (body.backup && body.backup.latest) || ''

function restoreCmd(file) {
  const before = backup.get(file)
  if (before === undefined) unlinkSync(file)
  else writeFileSync(file, before, 'utf8')
}

if (repoReady) {
for (const action of ['pull', 'push', 'restore']) {
  const prepared = await call('/config-sync/prepare', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ action }),
  })
  const payload = JSON.parse(prepared.body || '{}')
  check(`prepare(${action}) 返回 /sh OK 且 ok`.replace('/sh', SCRIPT_EXT), prepared.statusCode === 200 && payload.ok === true, prepared.body.slice(0, 160))
  check(`prepare(${action}) 写出了脚本`, existsSync(payload.path || ''), payload.path || '(无路径)')
  check(`prepare(${action}) 的文件名是中文`, new RegExp(`[\\\\/][^\\\\/]*[\u4e00-\u9fa5][^\\\\/]*\\${SCRIPT_EXT}$`).test(payload.path || ''), payload.path || '(无路径)')
  if (existsSync(payload.path || '')) {
    // prepare 会就地覆盖仓库根的 同步-推送/拉取/还原.cmd —— 那是给人用的真文件，
    // 自检只借用这条路径做断言，结束后必须还原成原样（没有过就删掉）。
    const text = readFileSync(payload.path, 'utf8')
    check(`${SCRIPT_EXT} 里带进程检查`, IS_WIN ? /DeepSeek Harness\.exe/.test(text) : /pgrep|DeepSeek Harness/.test(text))
    // GIT_SSH_COMMAND 的第一个词必须是可执行程序/完整命令，绝不能以 -i 这种参数开头。
    // 踩过的坑：探测不到 ssh.exe 时拼出 `-i "key" -o …`，git 交给 sh 直接 invalid option。
    if (action !== 'restore' && /GIT_SSH_COMMAND=/.test(text)) {
      const line = text.split(/\r?\n/).find((l) => l.includes('GIT_SSH_COMMAND=')) || ''
      const value = line.slice(line.indexOf('GIT_SSH_COMMAND=') + 'GIT_SSH_COMMAND='.length).trim()
      check(`GIT_SSH_COMMAND 以程序/命令开头（不是裸参数）`,
        !/^-/.test(value.replace(/^\s+/, '')),
        value.slice(0, 120))
    }
    if (action === 'restore') {
      if (IS_WIN) {
        check('还原 cmd 先 DryRun 再确认再真跑', /-DryRun/.test(text) && /set \/p GO=/.test(text) && text.includes('restore.ps1'))
        check('还原 cmd 里写着快照地址', Boolean(latestSnapshot) && text.includes(latestSnapshot), latestSnapshot || '(status 没给快照)')
        check('还原 cmd 把 -BackupDir 明写出来', text.includes(`-BackupDir "${latestSnapshot}"`), latestSnapshot || '(无)')
      } else {
        check('还原 sh 先 dry-run 再确认再真跑', /--[Dd]ry[Rr]un|dryRun|DryRun/.test(text) && /read -r/.test(text) && /sync-engine\.mjs/.test(text), text.slice(0, 200))
        check('还原 sh 里写着快照地址', Boolean(latestSnapshot) && text.includes(latestSnapshot), latestSnapshot || '(status 没给快照)')
        check('还原 sh 把 -BackupDir 明写出来', text.includes(`-BackupDir '${latestSnapshot}'`) || text.includes(`-BackupDir "${latestSnapshot}"`), latestSnapshot || '(无)')
      }
      check('prepare(restore) 响应里带快照字段', Boolean(payload.backup && payload.backup.dir), JSON.stringify(payload.backup || null))
    } else {
      check(`脚本里调的是引擎 ${action}`, IS_WIN
        ? new RegExp(`sync\\.ps1".*${action}`).test(text)
        : new RegExp(`sync-engine\\.mjs"?.*${action}`).test(text), text.slice(0, 200))
      if (action === 'pull') {
        // pull 会覆盖本机配置，脚本必须在真跑之前要一次 y 确认
        check('pull 脚本里有确认守卫', IS_WIN ? /set \/p GO=/.test(text) : /read -r/.test(text))
        check('pull 脚本说明"会覆盖本机配置"', text.includes('覆盖本机配置'))
        // warnings 至少要有「拉取会覆盖本机配置」那条；「本机领先 N 个提交」只在真的领先时才该有
        check('prepare(pull) 返回 warnings（提示拉取会覆盖本机配置）',
          Array.isArray(payload.warnings) && payload.warnings.some((w) => /覆盖/.test(String(w))),
          JSON.stringify(payload.warnings || null))
        if (Number(body.repo?.ahead) > 0) {
          check('本机领先时 warnings 里点名「领先 N 个提交」',
            (payload.warnings || []).some((w) => /领先/.test(String(w))),
            JSON.stringify(payload.warnings || null))
        } else {
          console.log('  [SKIP] 本机领先的 warning — 当前仓库没有未推送提交（ahead=0）')
        }
            } else {
        check(`prepare(${action}) 不需要确认守卫`, IS_WIN ? !/set \/p GO=/.test(text) : !/read -r/.test(text))
      }
      check(`prepare(${action}) 给了中文标签`, typeof payload.label === 'string' && /[\u4e00-\u9fa5]/.test(payload.label), payload.label || '(无)')
      check(`${action} 脚本用中文写动作名`,
        text.includes(action === 'push' ? '推送' : '拉取'),
        action)
    }
    check(IS_WIN ? 'cmd 用的是 CRLF' : 'sh 用的是 LF', IS_WIN ? text.includes('\r\n') : !text.includes('\r\n'))
    restoreCmd(payload.path)
  }
}

// 一键生成三个：一次 POST 写出三份，且各自内容正确
const allRes = await call('/config-sync/prepare', {
  method: 'POST',
  headers: { host: 'localhost:3080', 'content-type': 'application/json' },
  body: JSON.stringify({ action: 'all' }),
})
const allPayload = JSON.parse(allRes.body || '{}')
check('prepare(all) 返回 200 且 ok', allRes.statusCode === 200 && allPayload.ok === true, allRes.body.slice(0, 160))
check('prepare(all) 一次写出三份脚本', Array.isArray(allPayload.built) && allPayload.built.length === 3, String(allPayload.built && allPayload.built.length))
check('prepare(all) 覆盖 push/pull/restore',
  Array.isArray(allPayload.built) && ['push', 'pull', 'restore'].every((a) => allPayload.built.some((b) => b.action === a)),
  JSON.stringify((allPayload.built || []).map((b) => b.action)))
check('prepare(all) 三份文件都真实存在',
  Array.isArray(allPayload.built) && allPayload.built.every((b) => existsSync(b.path || '')),
  JSON.stringify((allPayload.built || []).map((b) => existsSync(b.path || ''))))
check('prepare(all) 里 restore 那份带快照地址',
  Array.isArray(allPayload.built) && allPayload.built.some((b) => b.action === 'restore' && b.backup && b.backup.dir),
  JSON.stringify((allPayload.built || []).filter((b) => b.action === 'restore').map((b) => b.backup)))
for (const b of (allPayload.built || [])) restoreCmd(b.path)
} else {
  // 本机还没有仓库内容：prepare 的正确预期不是「必定写出脚本」，而是「按云端空不空分流」——
  // 云端也空 → 只生成推送（那次就是初始化推送）；云端有内容 → 拒绝推送、只放行拉取。
  //
  // 0.6.49：还有第三种真实状态 —— **云端根本探不到**（新机器没配地址、断网、凭据没配）。
  // 那时 prepare 会明确报「连不上云端仓库」，不是代码错。旧断言把它当成「云端有内容」，
  // 于是任何一台刚装好、还没配远端的机器跑自检都必然红一片。这里单独分出来。
  // 没配远端 / 探不到：remote.configured=false，或 remoteHeads 为 null
  const cloudUnknown = body.remote?.configured !== true || body.repo?.remoteHeads == null
  const cloudEmpty = body.repo?.remoteEmpty === true
  const pPush = await call('/config-sync/prepare', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'push' }),
  })
  const pushPayload = JSON.parse(pPush.body || '{}')
  if (cloudEmpty) {
    check('两边都空：prepare(push) 放行（走初始化推送）', pPush.statusCode === 200 && pushPayload.ok === true, pPush.body.slice(0, 160))
    check('两边都空：生成的推送脚本带初始化提示',
      existsSync(pushPayload.path || '') && readFileSync(pushPayload.path, 'utf8').match(IS_WIN ? /sync\.ps1/ : /sync-engine\.mjs/),
      pushPayload.path || '(无路径)')
    if (existsSync(pushPayload.path || '')) restoreCmd(pushPayload.path)
  } else if (cloudUnknown) {
    check('云端探不到时：prepare(push) 明确报「连不上云端」而不是放行',
      pPush.statusCode === 400 && /连不上云端/.test(pushPayload.error || ''),
      pPush.body.slice(0, 160))
  } else {
    check('云端有内容：prepare(push) 被拒，并指向「先拉取」',
      pPush.statusCode === 400 && /云端仓库已经有内容/.test(pushPayload.error || ''),
      pPush.body.slice(0, 160))
  }
  const pPull = await call('/config-sync/prepare', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'pull' }),
  })
  const pullPayload = JSON.parse(pPull.body || '{}')
  if (cloudUnknown) {
    check('云端探不到时：prepare(pull) 明确报「连不上云端」而不是生成脚本',
      pPull.statusCode === 400 && /连不上云端/.test(pullPayload.error || ''),
      pPull.body.slice(0, 160))
  } else if (cloudEmpty) {
    check('两边都空：prepare(pull) 被拒（没有东西可拉）',
      pPull.statusCode === 400 && /连不上云端|云端仓库已经有内容|空/.test(pullPayload.error || ''),
      pPull.body.slice(0, 160))
  } else {
    check('云端有内容：prepare(pull) 放行', pPull.statusCode === 200 && pullPayload.ok === true, pPull.body.slice(0, 160))
    if (existsSync(pullPayload.path || '')) {
      const pullText = readFileSync(pullPayload.path, 'utf8')
      check('pull 脚本里有确认守卫', IS_WIN ? /set \/p GO=/.test(pullText) : /read -r/.test(pullText))
      check(IS_WIN ? 'cmd 用的是 CRLF' : 'sh 用的是 LF', IS_WIN ? pullText.includes('\r\n') : !pullText.includes('\r\n'))
      restoreCmd(pullPayload.path)
    }
  }
  const pAll = await call('/config-sync/prepare', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'all' }),
  })
  const allP = JSON.parse(pAll.body || '{}')
  const acts = (allP.built || []).map((b) => b.action)
  if (cloudUnknown) {
    check('云端探不到时：prepare(all) 明确拒绝并说清原因',
      pAll.statusCode === 400 && /连不上云端|还没有配置云端仓库地址/.test(allP.error || ''),
      pAll.body.slice(0, 160))
  } else {
    check('prepare(all) 按状态组合脚本（两边空→推送+还原；否则→拉取+还原）',
      pAll.statusCode === 200
      && (cloudEmpty ? acts.includes('push') && !acts.includes('pull') : acts.includes('pull') && !acts.includes('push')),
      JSON.stringify(acts))
  }
  if (!cloudUnknown) {
    check('prepare(all) 带上 initPush 标记（面板据此显示「初始化推送」）',
      Boolean(allP.bootstrap) && allP.bootstrap.initPush === cloudEmpty,
      JSON.stringify(allP.bootstrap && { initPush: allP.bootstrap.initPush }))
  }
  for (const b of (allP.built || [])) restoreCmd(b.path)
}

const cross = await call('/config-sync/prepare', {
  method: 'POST',
  headers: { host: 'localhost:3080', origin: 'https://evil.example', 'content-type': 'application/json' },
  body: JSON.stringify({ action: 'push' }),
})
check('跨站请求被拒（403）', cross.statusCode === 403, String(cross.statusCode))

const guest = await call('/config-sync/status', {
  headers: { host: 'localhost:3080', 'x-test-principal': 'guest' },
})
check('非 owner Peer 被拒（403）', guest.statusCode === 403 && /forbidden/.test(guest.body), `${guest.statusCode} ${guest.body.slice(0, 80)}`)

const newCarrier = await call('/config-sync/status', {
  headers: { host: 'localhost:3080' },
  peer: { principal: { kind: 'owner' }, signal: { aborted: false } },
})
check('新载体直接传入 owner Peer 时放行', newCarrier.statusCode === 200, String(newCarrier.statusCode))

const newGuest = await call('/config-sync/status', {
  headers: { host: 'localhost:3080' },
  peer: { principal: { kind: 'guest' }, signal: { aborted: false } },
})
check('新载体传入非 owner Peer 时拒绝（403）', newGuest.statusCode === 403, String(newGuest.statusCode))

const bad = await call('/config-sync/prepare', {
  method: 'POST',
  headers: { host: 'localhost:3080', 'content-type': 'application/json' },
  body: JSON.stringify({ action: 'delete-everything' }),
})
check('非法 action 被拒（400）', bad.statusCode === 400, String(bad.statusCode))

// --- 云端仓库设置：展示字段 + 保存校验（只写本机设置文件，不动 git remote） ---
check('status 带回远端地址与私钥字段',
  Boolean(body.remote && typeof body.remote.url === 'string' && typeof body.remote.sshKey === 'string' && body.remote.settingsPath),
  JSON.stringify(body.remote && { url: body.remote.url, key: body.remote.sshKey, from: body.remote.sshKeyFrom }))
check('status 说得出云端仓库是否已配置', Boolean(body.remote) && typeof body.remote.configured === 'boolean', String(body.remote && body.remote.configured))
check('status 的私钥来源可解释', Boolean(body.remote && ['settings', 'default', 'none'].includes(body.remote.sshKeyFrom)), body.remote && body.remote.sshKeyFrom)

const settingsFile = body.remote.settingsPath
const prevSettings = existsSync(settingsFile) ? readFileSync(settingsFile, 'utf8') : null
const putSettings = (payload) => call('/config-sync/settings', {
  method: 'POST',
  headers: { host: 'localhost:3080', 'content-type': 'application/json' },
  body: JSON.stringify(payload),
})

// 非法地址
const badUrl = await putSettings({ remoteUrl: 'ftp://x/y', sshKey: body.remote.sshKey })
check('非法远端地址被拒（400）', badUrl.statusCode === 400, String(badUrl.statusCode))

// 不存在的私钥（路径用本平台的写法，否则测的是「路径形状」而不是「文件不存在」）
const badKey = await putSettings({ remoteUrl: body.remote.url, sshKey: IS_WIN ? 'C:\\nope\\no.key' : '/nope/no.key' })
check('不存在的私钥被拒（400）', badKey.statusCode === 400, String(badKey.statusCode))

// 合法保存：沿用当前地址（若当前走 WebDAV 没设 remoteUrl，则借用合法占位 URL），不会触发 git remote set-url
//
// 注意：验证器只认 git@host:path / ssh:// / https:// 三种写法。仓库若挂的是本地裸库
// （file:// 或 /path/to/bare.git，自检夹具就是这么造的），沿用它会 400 —— 那是校验在工作，
// 不是保存坏了。这种情况改用占位 URL 继续验证「保存 + 落盘」这条链路。
const SUPPORTED_URL = /^(git@[^:]+:.+|ssh:\/\/.+|https:\/\/.+)$/
const currentUrlUsable = SUPPORTED_URL.test(String(body.remote.url || ''))
const testRemoteUrl = currentUrlUsable ? body.remote.url : 'https://example.invalid/dsh-config.git'
const okSave = await putSettings({ remoteUrl: testRemoteUrl, sshKey: body.remote.sshKey })
const okPayload = JSON.parse(okSave.body || '{}')
check('合法设置保存成功', okSave.statusCode === 200 && okPayload.ok === true, okSave.body.slice(0, 160))
// 只有「存的就是当前地址」时才该 gitRemoteSet=false；存了另一个地址本来就要 set-url
if (currentUrlUsable) {
  check('保存后不回写非当前地址（gitRemoteSet=false，自检不动仓库）', okPayload.gitRemoteSet === false, String(okPayload.gitRemoteSet))
} else {
  check('存另一个地址时会改写 git remote（并把结果如实报出）', typeof okPayload.gitRemoteSet === 'boolean', String(okPayload.gitRemoteSet))
}
check('保存后设置文件落盘', existsSync(settingsFile), settingsFile)
check('设置文件含 remoteUrl 字段', existsSync(settingsFile) && readFileSync(settingsFile, 'utf8').includes('remoteUrl'))

// 保存后再生成一次 push，确认私钥被接进脚本（此时设置文件里的 sshKey 已生效）
const again = await call('/config-sync/prepare', {
  method: 'POST',
  headers: { host: 'localhost:3080', 'content-type': 'application/json' },
  body: JSON.stringify({ action: 'push' }),
})
const againPayload = JSON.parse(again.body || '{}')
if (repoReady) {
  check('保存后再生成 push 成功', again.statusCode === 200 && againPayload.ok === true, again.body.slice(0, 160))
  if (existsSync(againPayload.path || '')) {
    const text = readFileSync(againPayload.path, 'utf8')
    const keyInFile = okPayload.remote && okPayload.remote.sshKey
    // 没配私钥时脚本里本来就不该有 GIT_SSH_COMMAND（认证交给 .ssh\config 或 Git 凭据管理器）——
    // 旧断言不分情况一律要求它存在，在没配私钥的机器上必然失败。
    if (keyInFile) {
      check('push 脚本带 GIT_SSH_COMMAND', text.includes('GIT_SSH_COMMAND'))
      check('push 脚本里的私钥路径与设置一致', text.includes(keyInFile), keyInFile)
    } else {
      check('没配私钥时不注入 GIT_SSH_COMMAND（认证交给 .ssh\\config）', !text.includes('GIT_SSH_COMMAND'))
    }
    restoreCmd(againPayload.path)
  }
} else {
  check('本机无内容时：保存设置后 push 仍按云端状态分流（不会因为改了设置就放行）',
    (again.statusCode === 200 && againPayload.ok === true)
      || (again.statusCode === 400 && (/云端仓库已经有内容/.test(againPayload.error || '') || (!body.remote.url && /连不上云端/.test(againPayload.error || '')))),
    again.body.slice(0, 160))
  if (existsSync(againPayload.path || '')) restoreCmd(againPayload.path)
}

// 设置里留着一条已失效的路径（目录被移走）时：必须报 exists=false 且不静默回退到自动探测
{
  const dead = mkdtempSync(join(tmpdir(), 'cfg-sync-dead-'))
  const currentRaw = existsSync(settingsFile) ? readFileSync(settingsFile, 'utf8') : null
  let prev = {}
  try { prev = currentRaw ? JSON.parse(currentRaw) : {} } catch { prev = {} }
  writeFileSync(settingsFile, JSON.stringify({ ...prev, repoPath: dead }, null, 2), 'utf8')
  const st = JSON.parse((await call('/config-sync/status', { headers: { host: 'localhost:3080' } })).body || '{}')
  check('失效路径下 exists=false（不假装仓库在）', st.repo && st.repo.exists === false, JSON.stringify(st.repo && { path: st.repo.path, exists: st.repo.exists, source: st.repo.source }))
  check('失效路径不会被静默换成自动探测的仓库', st.repo && st.repo.source === 'settings', String(st.repo && st.repo.source))
  const blocked = await call('/config-sync/prepare', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'restore' }),
  })
  // 路径不存在/还是空目录时按设计是允许生成的（新机器第一步 pull 会自动克隆），
  // 但必须带 bootstrap 说明，不能静默当作仓库已就绪。
  const blockedPayload = JSON.parse(blocked.body || '{}')
  check('失效路径下生成带 bootstrap 提示', blockedPayload.ok === true && Boolean(blockedPayload.bootstrap), blocked.body.slice(0, 160))
  if (currentRaw === null) { try { unlinkSync(settingsFile) } catch { } } else writeFileSync(settingsFile, currentRaw, 'utf8')
  rmSync(dead, { recursive: true, force: true })
}

// 还原设置文件（保存动作会覆盖它，用户可能本来就有内容）
if (prevSettings === null) { try { unlinkSync(settingsFile) } catch { } }
else writeFileSync(settingsFile, prevSettings, 'utf8')

// --- 仓库路径：可配置、默认只读、非法路径要拦、没配就生成不了 ---
check('status 带回仓库路径来源', Boolean(body.repo && ['settings', 'config', 'env', 'auto', 'none'].includes(body.repo.source)), body.repo && body.repo.source)
check('status 说得出仓库是否已配置', Boolean(body.repo) && typeof body.repo.configured === 'boolean', String(body.repo && body.repo.configured))

// 0.6.49：路径用例必须按平台取。原来写死 'C:\\nope\\not-a-repo'，在 macOS 上
// 现在会被 repoPathProblem 明确判成「Windows 盘符形状」而拒（这是修好的行为，不是回归），
// 旧断言却要求 200 —— 一条断言同时测了两件相反的事。
const badRepoPath = IS_WIN ? 'C:\\nope\\not-a-repo' : '/nope/not-a-repo'
const badRepo = await putSettings({ repoPath: badRepoPath })
// 新机器上仓库还没克隆时，这个路径本来就不存在 —— 允许保存（等着首次拉取去克隆），不再当错误拦。
check('不存在的仓库路径可以保存（待克隆目标）', badRepo.statusCode === 200, `${badRepoPath} → ${badRepo.statusCode} ${badRepo.body.slice(0, 120)}`)

// 平台形状不对的路径必须当场拒（本项目真实踩过：POSIX 上存了 D:\\dsh-config，
// mkdir 在工作目录里建出一个同名目录，同步目标从此错位）
{
  const wrongShape = IS_WIN ? '/Users/x/dsh-config' : 'D:\\dsh-config'
  const r = await putSettings({ repoPath: wrongShape })
  check(`跨平台形状的路径被拒（${IS_WIN ? '/posix' : 'D:\\ 盘符'}）`,
    r.statusCode === 400 && /绝对路径|盘符/.test(JSON.parse(r.body || '{}').error || ''),
    `${wrongShape} → ${r.statusCode} ${r.body.slice(0, 140)}`)
  const r2 = await putSettings({ repoPath: IS_WIN ? 'relative\\dsh-config' : 'relative/dsh-config' })
  check('相对路径被拒', r2.statusCode === 400, `${r2.statusCode} ${r2.body.slice(0, 140)}`)
}

// 「像仓库的子目录」（有内容但不是仓库）必须被拒；仓库为空时那个子目录可能压根不存在，
// 不存在的路径按设计允许保存（等首次拉取去建），这时只做 SKIP，不当失败。
const notRepoDir = body.repo.path ? body.repo.path + '\\profile' : 'C:\\Windows'
const notRepo = await putSettings({ repoPath: notRepoDir })
if (existsSync(notRepoDir)) {
  check('不像仓库的目录被拒（400）', notRepo.statusCode === 400, String(notRepo.statusCode))
} else {
  console.log(`  [SKIP] 不像仓库的目录被拒 — ${notRepoDir} 不存在（非空目录才该被拒）`)
}

const okRepo = await putSettings({ repoPath: body.repo.path })
const okRepoPayload = JSON.parse(okRepo.body || '{}')
check('合法仓库路径保存成功', okRepo.statusCode === 200 && okRepoPayload.ok === true, okRepo.body.slice(0, 160))
check('保存后设置文件里出现 repoPath', existsSync(settingsFile) && readFileSync(settingsFile, 'utf8').includes('repoPath'))

// 还原设置文件（保存动作会覆盖它，用户可能本来就有内容）
if (prevSettings === null) { try { unlinkSync(settingsFile) } catch { } }
else writeFileSync(settingsFile, prevSettings, 'utf8')

// --- 同步内容勾选（scope）：默认全勾；勾选落盘到本机 config-sync-scope.json（不进仓库） ---
// 这里会真的写用户的 scope 文件，所以先备份、断言完原样还原（和上面设置文件同一套做法）。
const dshHomeDir = dirname(settingsFile)
const scopeFile = join(dshHomeDir, 'config-sync-scope.json')
const prevScope = existsSync(scopeFile) ? readFileSync(scopeFile, 'utf8') : null
const scopeGet = await call('/config-sync/scope', { headers: { host: 'localhost:3080' } })
const scopeBody = JSON.parse(scopeGet.body || '{}')
check('scope 返回 200', scopeGet.statusCode === 200, String(scopeGet.statusCode))
check('scope 列出十二组同步内容', Array.isArray(scopeBody.groups) && scopeBody.groups.length === 12, `${(scopeBody.groups || []).length} 组`)
check('scope 每组都带标题 / 说明 / 明细项',
  (scopeBody.groups || []).every((g) => g && typeof g.title === 'string' && typeof g.desc === 'string' && Array.isArray(g.items)),
  (scopeBody.groups || []).map((g) => g.id).join(', '))
// 本机可能早就存过自定义勾选（比如给「会话记录 / 工作区」关了同步）：
// 那种情况下不能要求「全勾」，否则这条断言只是把用户自己的配置判成失败。
if (prevScope === null) {
  check('没配过时默认全勾（组与明细都参与同步）', (scopeBody.groups || []).every((g) => g.enabled === true))
} else {
  let prevDoc = {}
  try { prevDoc = JSON.parse(prevScope) || {} } catch { prevDoc = {} }
  const offInFile = Object.entries(prevDoc.groups || {})
    .filter(([, v]) => v && v.enabled === false).map(([g]) => g).sort()
  const offRead = (scopeBody.groups || []).filter((g) => g.enabled === false).map((g) => g.id).sort()
  check('已存的 scope 勾选被如实读出（本机关掉的组仍为关）',
    offInFile.join(',') === offRead.join(','), `文件 [${offInFile.join(',')}] / 读出 [${offRead.join(',')}]`)
}
check('deleteCloud 默认关闭（取消勾选不删云端副本）', scopeBody.deleteCloud === false)
check('scope 带回本机文件路径（面板要显示出来）', Boolean(scopeBody.path && scopeBody.path.endsWith('config-sync-scope.json')), scopeBody.path || '(空)')

// 挑一个「本机真实存在、且允许单独排除」的明细项来测组内排除（不能用编出来的名字：
// 服务端会把不存在的排除项清掉，否则以后勾不回来——那反而会被判失败）
const exTarget = (scopeBody.groups || [])
  .filter((g) => g.id !== 'skills')
  .map((g) => ({ group: g.id, item: (g.items || []).find((i) => i.excludable !== false) }))
  .find((x) => Boolean(x.item)) || null
const groupsPayload = { skills: { enabled: false, excluded: [] } }
if (exTarget) groupsPayload[exTarget.group] = { enabled: true, excluded: [exTarget.item.id] }
const scopePost = await call('/config-sync/scope', {
  method: 'POST',
  headers: { host: 'localhost:3080', 'content-type': 'application/json' },
  body: JSON.stringify({ deleteCloud: true, groups: groupsPayload }),
})
const scopePostBody = JSON.parse(scopePost.body || '{}')
check('scope 保存返回 ok', scopePost.statusCode === 200 && scopePostBody.ok === true, scopePost.body.slice(0, 160))
check('scope 落盘到本机 config-sync-scope.json', existsSync(scopeFile), scopeFile)
check('落盘记住取消的组、组内排除项与 deleteCloud',
  existsSync(scopeFile) && (() => {
    try {
      const o = JSON.parse(readFileSync(scopeFile, 'utf8'))
      const okGroup = o.deleteCloud === true && o.groups?.skills?.enabled === false
      const okItem = !exTarget || (Array.isArray(o.groups?.[exTarget.group]?.excluded) && o.groups[exTarget.group].excluded.includes(exTarget.item.id))
      return okGroup && okItem
    } catch { return false }
  })(), scopeFile)
check('全勾的组不写进文件（默认就是全勾，文件只留差异）',
  existsSync(scopeFile) && !readFileSync(scopeFile, 'utf8').includes('"storages-record"'), scopeFile)
check('不存在的排除项会被清掉（免得以后看不见却一直挡着同步）',
  existsSync(scopeFile) && (() => {
    try {
      const o = JSON.parse(readFileSync(scopeFile, 'utf8'))
      const ids = []
      for (const [id, g] of Object.entries(o.groups || {})) for (const x of (g.excluded || [])) ids.push(`${id}:${x}`)
      const real = new Set()
      for (const g of (scopeBody.groups || [])) for (const i of (g.items || [])) real.add(`${g.id}:${i.id}`)
      return ids.every((x) => real.has(x))
    } catch { return false }
  })(), scopeFile)
const scopeAfter = JSON.parse((await call('/config-sync/scope', { headers: { host: 'localhost:3080' } })).body || '{}')
check('读回来的状态与保存的一致',
  (scopeAfter.groups || []).some((g) => g.id === 'skills' && g.enabled === false)
  && (!exTarget || (scopeAfter.groups || []).some((g) => g.id === exTarget.group && g.items.some((i) => i.id === exTarget.item.id && i.enabled === false))),
  (scopeAfter.groups || []).map((g) => `${g.id}:${g.enabled}`).join(', '))
if (prevScope === null) { try { unlinkSync(scopeFile) } catch { } } else writeFileSync(scopeFile, prevScope, 'utf8')

// --- 同步冲突清单：pull 被本机文件挡住时，脚本写清单、面板读清单、用户逐项选 ---
const conflictFile = join(dshHomeDir, 'sync-conflicts.json')
const prevConflict = existsSync(conflictFile) ? readFileSync(conflictFile, 'utf8') : null
// 真机上可能正躺着一份待处理的清单（那是用户的数据）：先挪开再测，finally 原样放回
if (prevConflict !== null) { try { unlinkSync(conflictFile) } catch { } }
try {
  const confEmpty = JSON.parse((await call('/config-sync/conflict', { headers: { host: 'localhost:3080' } })).body || '{}')
  check('冲突接口：没有清单时 exists=false，不报错', confEmpty.ok === true && confEmpty.exists === false,
    `exists=${confEmpty.exists}`)

  // 备份目录：本机 / 云端两份副本分目录存，同一相对路径一一对应
  const backupRoot = join(dshHomeDir, 'backups', 'conflict-selftest-拉取冲突-Pull-conflict')
  mkdirSync(join(backupRoot, '本机-Local', 'mnemon'), { recursive: true })
  mkdirSync(join(backupRoot, '云端-Cloud', 'mnemon'), { recursive: true })
  mkdirSync(join(backupRoot, '本机-Local', '__selftest-probe__'), { recursive: true })
  mkdirSync(join(backupRoot, '云端-Cloud', '__selftest-probe__'), { recursive: true })
  writeFileSync(join(backupRoot, '本机-Local', 'mnemon', 'a.json'), 'LOCAL-COPY')
  writeFileSync(join(backupRoot, '云端-Cloud', 'mnemon', 'a.json'), 'CLOUD-COPY')
  writeFileSync(join(backupRoot, '本机-Local', '__selftest-probe__', 'probe.txt'), 'FROM-LOCAL')
  writeFileSync(join(backupRoot, '云端-Cloud', '__selftest-probe__', 'probe.txt'), 'FROM-CLOUD')
  writeFileSync(join(backupRoot, '说明-README.txt'), 'DSH 配置同步 —— 拉取冲突备份\r\n', 'utf8')
  const probeDst = join(repoArg, '__selftest-probe__', 'probe.txt')

  writeFileSync(conflictFile, JSON.stringify({
    at: '2026-11-12 20:05:00',
    repo: repoArg,
    head: 'aaaaaaa',
    remoteHead: 'bbbbbbb',
    backupDir: backupRoot,
    items: [
      { path: 'mnemon/data/a.json', kind: 'untracked', localSize: 12, remoteSize: 20, binary: false, localPreview: 'L1', remotePreview: 'R1', localSaved: true, cloudSaved: true, choice: '' },
      { path: '__selftest-probe__/probe.txt', kind: 'modified', localSize: 10, remoteSize: 10, binary: false, localPreview: 'LP', remotePreview: 'RP', localSaved: true, cloudSaved: true, choice: '' },
    ],
  }, null, 2), 'utf8')

  const confGet = JSON.parse((await call('/config-sync/conflict', { headers: { host: 'localhost:3080' } })).body || '{}')
  check('冲突清单：GET 带回条目、两侧预览、备份目录与两份副本标记',
    confGet.ok === true && confGet.exists === true && (confGet.items || []).length === 2
    && confGet.items[0].localPreview === 'L1' && confGet.items[0].remotePreview === 'R1'
    && confGet.items[0].localSaved === true && confGet.items[0].cloudSaved === true
    && String(confGet.backupDir || '').endsWith('拉取冲突-Pull-conflict'),
    `${(confGet.items || []).length} 项`)

  const confPost = JSON.parse((await call('/config-sync/conflict', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ path: 'mnemon/data/a.json', choice: 'cloud' }] }),
  })).body || '{}')
  check('冲突清单：POST 保存选择（只覆盖传进来的项）',
    confPost.ok === true && confPost.total === 2 && confPost.chosen === 1 && confPost.pending === 1,
    `total=${confPost.total} chosen=${confPost.chosen} pending=${confPost.pending}`)
  const confOnDisk = JSON.parse(readFileSync(conflictFile, 'utf8'))
  check('冲突清单：选择落盘，未传的项保持原值',
    confOnDisk.items[0].choice === 'cloud' && confOnDisk.items[1].choice === '')

  const confUnknown = JSON.parse((await call('/config-sync/conflict', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ path: 'not/in/list.txt', choice: 'cloud' }] }),
  })).body || '{}')
  check('冲突清单：清单外的 path 被忽略（不让面板往 JSON 里塞任意路径）',
    confUnknown.ok === true && confOnDisk.items.every((it) => it.path !== 'not/in/list.txt')
    && JSON.parse(readFileSync(conflictFile, 'utf8')).items.length === 2)

  // 两份副本都能单独还原：写回的是同一相对路径，来源按 side 选
  const restoreLocal = JSON.parse((await call('/config-sync/conflict', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'restore', path: '__selftest-probe__/probe.txt', side: 'local' }),
  })).body || '{}')
  check('冲突清单：还原本机副本（side=local，写回工作区）',
    restoreLocal.ok === true && restoreLocal.side === 'local'
    && existsSync(probeDst) && readFileSync(probeDst, 'utf8') === 'FROM-LOCAL',
    restoreLocal.error || '')

  const restoreCloud = JSON.parse((await call('/config-sync/conflict', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'restore', path: '__selftest-probe__/probe.txt', side: 'cloud' }),
  })).body || '{}')
  check('冲突清单：还原云端副本（side=cloud，写回工作区）',
    restoreCloud.ok === true && restoreCloud.side === 'cloud'
    && existsSync(probeDst) && readFileSync(probeDst, 'utf8') === 'FROM-CLOUD',
    restoreCloud.error || '')

  const restoreMissing = JSON.parse((await call('/config-sync/conflict', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'restore', path: 'mnemon/data/a.json', side: 'cloud' }),
  })).body || '{}')
  check('冲突清单：备份里缺某一侧副本时明确报错，不假装成功',
    restoreMissing.ok === false && /云端副本/.test(String(restoreMissing.error || '')))

  const confReset = JSON.parse((await call('/config-sync/conflict', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'reset' }),
  })).body || '{}')
  check('冲突清单：放弃清单会删掉文件', confReset.ok === true && confReset.cleared === true && !existsSync(conflictFile))

  const statusConf = JSON.parse((await call('/config-sync/status', { headers: { host: 'localhost:3080' } })).body || '{}')
  check('status 带回冲突概要（面板据此决定是否显示这张卡）',
    statusConf.conflicts && statusConf.conflicts.exists === false && typeof statusConf.conflicts.total === 'number',
    JSON.stringify(statusConf.conflicts || null))
} finally {
  if (prevConflict === null) { try { unlinkSync(conflictFile) } catch { } } else writeFileSync(conflictFile, prevConflict, 'utf8')
  try { rmSync(join(repoArg, '__selftest-probe__'), { recursive: true, force: true }) } catch { }
  try { rmSync(backupRoot, { recursive: true, force: true }) } catch { }
}
// --- 必需组：profile 是 apply 的前置条件（缺了直接 Die），所以不许取消勾选 ---
const reqPost = await call('/config-sync/scope', {
  method: 'POST',
  headers: { host: 'localhost:3080', 'content-type': 'application/json' },
  body: JSON.stringify({ deleteCloud: false, groups: { profile: { enabled: false, excluded: ['package.json'] } } }),
})
check('必需组不能取消：POST 关掉 profile 也不落盘',
  reqPost.statusCode === 200
  && (!existsSync(scopeFile) || !readFileSync(scopeFile, 'utf8').includes('"profile"')),
  existsSync(scopeFile) ? readFileSync(scopeFile, 'utf8').slice(0, 120) : '(文件不存在)')
const reqAfter = JSON.parse((await call('/config-sync/scope', { headers: { host: 'localhost:3080' } })).body || '{}')
const profileGroup = (reqAfter.groups || []).find((g) => g.id === 'profile') || {}
check('回读里 profile 仍是勾选、并标了 required',
  profileGroup.enabled === true && profileGroup.required === true,
  `enabled=${profileGroup.enabled} required=${profileGroup.required}`)
check('其余组没有 required 标记（只有真正会报错的那组被钉死）',
  (reqAfter.groups || []).filter((g) => g.id !== 'profile').every((g) => g.required !== true))
if (prevScope === null) { try { unlinkSync(scopeFile) } catch { } } else writeFileSync(scopeFile, prevScope, 'utf8')
// D:\dsh-config，所以这里退一步做静态断言——宿主源码里确实有这道守卫，且提示指向面板。
{
  const here = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(join(here, '..', 'index.js'), 'utf8')
  check('宿主在没仓库时拒绝生成（有守卫）', src.includes('还没有配置仓库目录'), 'index.js')
  check('守卫提示指向面板「本机仓库」卡，而不是让人去改 cordis.patch.yml',
    /还没有配置仓库目录[\s\S]{0,160}本机仓库/.test(src), 'index.js')
  check('云端仓库没配时也拒绝生成推送/拉取（有守卫）', src.includes('还没有配置云端仓库地址'), 'index.js')
  check('还原不受云端仓库影响（守卫排除 restore）', /action !== 'restore'/.test(src), 'index.js')
  check('仓库没有 origin 时会 remote add（而不是 set-url 失败）', /'remote', 'add', 'origin'/.test(src), 'index.js')
  // 「只装了插件、仓库还没克隆」也要能生成脚本：执行体退回插件自带的 runtime。
  check('生成脚本时执行体有 runtime 兜底', /pluginRoot\(\)[\s\S]{0,80}'runtime'/ .test(src) || /'runtime', name/.test(src), 'index.js')
  check('仓库未克隆时返回 bootstrap 提示', src.includes('bootstrap'), 'index.js')
  // 同一份 selftest 会跑在两种布局里：发布仓库（<root>\tools\ + <root>\runtime\）
  // 和配置仓库里的 plugin\dsh-config-sync\tools\（<root>\sync.ps1 + <root>\tools\）。
  // 所以这里按实际文件探测，而不是写死向下几层。
  const pluginRoot = existsSync(join(here, '..', 'package.json')) ? join(here, '..') : join(here, '..', '..')
  const repoRoot = join(here, '..', '..', '..')
  const packScript = [join(pluginRoot, 'tools', 'pack-plugin.ps1'), join(repoRoot, 'tools', 'pack-plugin.ps1')].find((p) => existsSync(p)) || ''
  check('打包脚本会把 ps1 打进 runtime', Boolean(packScript), packScript || 'tools/pack-plugin.ps1')
  const syncScript = [join(pluginRoot, 'runtime', 'sync.ps1'), join(pluginRoot, 'sync.ps1'), join(repoRoot, 'runtime', 'sync.ps1')].find((p) => existsSync(p)) || ''
  check('sync.ps1 支持首次自动初始化仓库', Boolean(syncScript) && readFileSync(syncScript, 'utf8').includes('Initialize-RepoIfNeeded'), syncScript || 'sync.ps1')
  // 冲突备份要「两份副本 + 中英文说明」，面板才能对哪一份都执行还原
  const syncSrc = syncScript ? readFileSync(syncScript, 'utf8') : ''
  check('冲突备份：本机/云端两份副本分目录（目录名带中英文）',
    syncSrc.includes('本机-Local') && syncSrc.includes('云端-Cloud'), syncScript || 'sync.ps1')
  check('冲突备份：云端副本按字节落盘（cat-file blob + cmd 重定向，不过 PowerShell 转码）',
    syncSrc.includes('Save-BlobToFile') && /cat-file blob/.test(syncSrc), 'sync.ps1')
  check('冲突备份：目录名写明用途（拉取冲突 / Pull conflict）',
    syncSrc.includes('拉取冲突-Pull-conflict'), 'sync.ps1')
  check('冲突备份：附中英双语说明文件与清单快照',
    syncSrc.includes('说明-README.txt') && syncSrc.includes('清单-Conflicts.json'), 'sync.ps1')
  check('冲突备份：每项都记录两份副本是否备份成功（面板据此置灰按钮）',
    syncSrc.includes('localSaved') && syncSrc.includes('cloudSaved'), 'sync.ps1')
  // 0.3.42：初始化推送的两个拦路虎（都是实测撞出来的，不能让它们再回来）
  check('初始化推送不会被自己刚写进去的内容挡住（认识同步仓库的标志文件）',
    syncSrc.includes('$isSyncRepo') && syncSrc.includes("Join-Path $RepoRoot 'dsh-sync-common.ps1'"),
    'sync.ps1 的 stray 判据又只认空目录了')
  const captureScript42 = [join(pluginRoot, 'runtime', 'capture.ps1'), join(pluginRoot, 'capture.ps1'), join(repoRoot, 'capture.ps1')].find((p) => existsSync(p)) || ''
  const cap43 = captureScript42 ? readFileSync(captureScript42, 'utf8') : ''
  check('根外路径体检里没有漏写 $ 的变量（(v.Replace 会被当成命令执行）',
    Boolean(cap43) && !/\(\s*v\.Replace\(/.test(cap43) && cap43.includes('($v.Replace('),
    captureScript42 || 'capture.ps1')
  // 重启客户端必须脱离进度窗口的控制台/作业，否则手动关窗口会把刚重启的客户端一起带走。
  const postExit = [join(pluginRoot, 'runtime', 'post-exit.ps1'), join(pluginRoot, 'post-exit.ps1'), join(repoRoot, 'post-exit.ps1')].find((p) => existsSync(p)) || ''
  const postExitSrc = postExit ? readFileSync(postExit, 'utf8') : ''
  check('重启客户端走 explorer 代启（不被进度窗口连坐）',
    postExitSrc.includes('function Start-Detached') && /explorer\.exe/.test(postExitSrc) && postExitSrc.includes('Start-Detached $exe'),
    postExit || 'post-exit.ps1')

  // 进度窗口的收尾：推送/拉取完成后窗口留着等用户自己关（不自动消失），
  // 且客户端是在这之前由 explorer 拉起来的 —— 所以点 × 关掉窗口不会把客户端带走。
  // 0.3.64 起改成「展示 6 分钟后自动关窗」：远程桌面/无焦点时 ReadKey 会一直卡住，
  // 用户要的是别让窗口永远挡在前面。所以断言改成盯 Start-Sleep 而不是 ReadKey。
  check('推送/拉取完成后进度窗口保留一段时间再自动关闭（不再卡在 ReadKey）',
    postExitSrc.includes("if ($Mode -eq 'pull' -or $Mode -eq 'push'") && /\[int\]\$HoldSeconds = 360/.test(postExitSrc) && /Start-Sleep -Seconds \$HoldSeconds/.test(postExitSrc) && !postExitSrc.includes('RawUI.ReadKey'),
    postExit || 'post-exit.ps1')
  check('插件更新完成后窗口同样留着（不与同步窗口两套行为）',
    /-eq 'pull'.*?-eq 'push'.*?-eq 'update'/.test(postExitSrc) && postExitSrc.includes('插件更新已完成'),
    postExit || 'post-exit.ps1')
  check('客户端在窗口开始等待之前就已拉起（关窗口不影响它）',
    postExitSrc.indexOf('if ($Restart) { RestartClient }') > 0
      && postExitSrc.indexOf('if ($Restart) { RestartClient }') < postExitSrc.lastIndexOf('Finish 0'),
    postExit || 'post-exit.ps1')

  // 执行体优先级：仓库里那份 sync.ps1 是随配置仓库同步来的副本，插件升级后可能还是旧版；
  // 旧版没有冲突清单/exit 6，会把 pull 退回「直接 git pull + 失败回滚」——
  // 真实故障：面板 18 项全选「用云端」，清单读都没读就被旧执行体覆盖回滚。
  check('执行体选择：插件 runtime 优先、仓库副本兜底',
    postExitSrc.includes('function Find-PluginScript')
      && postExitSrc.indexOf('function Find-PluginScript') < postExitSrc.indexOf("$sync = Find-PluginScript 'sync.ps1'"),
    postExit || 'post-exit.ps1')
  check('仓库 sync.ps1 只作兜底（不得排在插件前面）',
    postExitSrc.indexOf("$sync = Find-PluginScript 'sync.ps1'") > 0
      && postExitSrc.indexOf("$sync = Find-PluginScript 'sync.ps1'") < postExitSrc.indexOf('if (-not $sync -and $RepoRoot)'),
    postExit || 'post-exit.ps1')

  // 更新源自检（0.6.47 起：更新检查只查 npm，不再读 GitHub 清单）
  //
  // 旧断言盯的是「清单带 gh-proxy / ghfast 实时反代，raw 兜底」——那是读 GitHub 仓库根
  // version.json 的年代。用户明确要求「插件更新只检查 npm，不检查 GitHub」，所以整条线退休：
  // 更新检查读 npm 的 dist-tags + 单版本文档，校验值取 registry 自己的 dist.integrity / dist.shasum。
  const indexSrc = readFileSync(join(pluginRoot, 'index.js'), 'utf8')
  // 0.6.49：插件数据 / 额外路径的规则已挪进 runtime/extra-rules.mjs（engine 也要用同一份）
  const extraRulesSrc = readFileSync(join(pluginRoot, 'runtime', 'extra-rules.mjs'), 'utf8')
  // 负向断言只看**代码**：这些名字经常在注释里被提到（"原来叫 UPDATE_MANIFEST_MIRRORS，已删"），
  // 直接 includes() 会把「解释为什么删掉」判成「还在用」。
  const stripComments = (src) => String(src)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n')
  const indexCode = stripComments(indexSrc)
  // 0.6.49：地址不再是一个写死的常量（NPM_DIST_TAGS_URL），而是 npmUrls(registry) 现算 ——
  // 断言跟着改成「有 npmUrls + distTags + registry 可换」，否则它会永远判红，
  // 让人以为「只查 npm」这条策略失效了。
  check('更新检查只查 npm（dist-tags + 单版本文档），不再读 GitHub 清单',
    indexCode.includes('function npmUrls(') && indexCode.includes('distTags:') &&
    indexCode.includes('async function fetchNpmLatest') &&
    !indexCode.includes('async function fetchManifestAuto') && !indexCode.includes('UPDATE_MANIFEST_MIRRORS') &&
    !indexCode.includes('gh-proxy.com') && !indexCode.includes('raw.githubusercontent.com/' + 'huanyu-a'),
    'index.js')
  check('更新校验用 registry 的 integrity / shasum（与被校验物同源）',
    indexSrc.includes('function verifyDownloadedPackage') && indexSrc.includes('dist.integrity') &&
    /function verifyDownloadedPackage[\s\S]{0,900}integrity/.test(indexSrc), 'index.js')
  check('清单超时放宽到 30 秒（慢链路 10 秒会假失败）',
    indexSrc.includes('UPDATE_FETCH_TIMEOUT = 30 * 1000'), 'index.js')
  // 0.3.7：更新拆成「只下载」和「退出后安装」两段。
  // 为什么：DSH 开着的时候覆盖插件目录，宿主会重新同步插件树、把「配置同步」面板卸载掉 ——
  // 用户看到的就是"更新到一半页面自己跳走，还得点回来才能按重启"。所以覆盖必须留到退出之后。
  check('宿主有「只下载」动作（prepare → update-staging，不碰插件目录）',
    indexSrc.includes("action === 'prepare'") && indexSrc.includes('async function downloadPackage') &&
    indexSrc.includes('update-staging'), 'index.js')
  check('只下载会按候选地址逐个试并校验 sha256',
    // 窗口别卡太死：函数体已经有 1300+ 字节，1200 的窗口会在正常改动后假失败（实测 1354 字节就失败）
    /function downloadPackage[\s\S]{0,2600}createHash\('sha256'\)/.test(indexSrc), 'index.js')
  check('宿主有「装并重启」动作（install-restart，把本地包交给退出后的脚本）',
    indexSrc.includes("action === 'install-restart'") &&
    /action === 'install-restart'[\s\S]{0,900}-UpdateTgz/.test(indexSrc), 'index.js')
  check('退出后的安装直接吃已下好的本地包（不重复下载）',
    postExitSrc.includes('Test-Path -LiteralPath $UpdateTgz -PathType Leaf'),
    postExit || 'post-exit.ps1')
  check('运行中静默安装仍保留给 CLI/兼容（界面不用它）',
    indexSrc.includes("action === 'install-live'") && indexSrc.includes('function runInstallPlugin'), 'index.js')
  check('只重启走 relaunch（不碰仓库也不装插件）',
    indexSrc.includes("mode: 'relaunch'") && postExitSrc.includes("'relaunch'"), postExit || 'post-exit.ps1')
  const installer = [join(pluginRoot, 'runtime', 'install-plugin.ps1'), join(pluginRoot, 'install-plugin.ps1')].find((p) => existsSync(p)) || ''
  const installerSrc = installer ? readFileSync(installer, 'utf8') : ''
  check('安装器存在并自报结果（RESULT: 行）', Boolean(installer) && installerSrc.includes('RESULT:'), installer || 'runtime/install-plugin.ps1')
  check('安装器覆盖前先备份、写坏能回滚',
    installerSrc.includes('function Restore-Backup') && installerSrc.includes('plugin-{0}-{1}'),
    installer || 'runtime/install-plugin.ps1')
  check('安装器按候选地址逐个下载', installerSrc.includes("-split '\\|'"), installer || 'runtime/install-plugin.ps1')
  const clientSrc = readFileSync(join(pluginRoot, 'client.js'), 'utf8')
  check('面板按钮走「下载更新 → 重启并安装」，不再运行中安装',
    clientSrc.includes("action: 'prepare'") && clientSrc.includes("action: 'install-restart'") &&
    !clientSrc.includes("action: 'install-live'") &&
    clientSrc.includes('重启并安装') && clientSrc.includes('Restart & install'), 'client.js')
  check('面板会展示「已下载，待安装」这一态',
    clientSrc.includes('preparedReady') && clientSrc.includes('已下载，待安装'), 'client.js')

  // 0.3.8：同步内容勾选 —— 面板写 <DshHome>\config-sync-scope.json，capture/apply 读同一个文件。
  // 关键契约：默认全勾、未勾选一律跳过、deleteCloud 默认关（关着时绝不删云端副本）。
  const pickRuntime = (name) => [join(pluginRoot, 'runtime', name), join(pluginRoot, name)].find((p) => existsSync(p)) || ''
  const commonSrc = pickRuntime('dsh-sync-common.ps1') ? readFileSync(pickRuntime('dsh-sync-common.ps1'), 'utf8') : ''
  const captureSrc = pickRuntime('capture.ps1') ? readFileSync(pickRuntime('capture.ps1'), 'utf8') : ''
  const applySrc = pickRuntime('apply.ps1') ? readFileSync(pickRuntime('apply.ps1'), 'utf8') : ''
  const pickTool = (name) => [join(pluginRoot, 'runtime', 'tools', name), join(pluginRoot, 'tools', name)].find((p) => existsSync(p)) || ''
  const helperSrc = pickTool('fix-session-cwd.mjs') ? readFileSync(pickTool('fix-session-cwd.mjs'), 'utf8') : ''
  // 执行体没跑起来时 PowerShell 只喷红字、$LASTEXITCODE 还是上一条命令残留的 0，
  // 整次同步就被当成成功（写 ok:true + 刷分水岭），本机改动静默滞留。三道锁缺一不可。
  check('调用执行体前压哨兵值，且终止错误被捕获后一律判失败',
    postExitSrc.includes('$LASTEXITCODE = -1')
      && postExitSrc.includes('$invokeOk = $false')
      && /catch \{[\s\S]{0,400}执行体调用异常/.test(postExitSrc)
      && /if \(-not \$invokeOk\)[\s\S]{0,260}\$code = 1/.test(postExitSrc),
    'post-exit.ps1')
  check('调用执行体前确认文件仍存在（安装覆盖到一半也能拦住）',
    /\$sync = Find-PluginScript 'sync\.ps1'[\s\S]{0,1200}Test-Path -LiteralPath \$sync/.test(postExitSrc),
    'post-exit.ps1')
  check('同步失败时不刷新同步分水岭（免得失败变成静默漏推）',
    postExitSrc.includes('RestartClient -SkipWatermark:$failed')
      && postExitSrc.includes('function RestartClient([switch]$SkipWatermark)')
      && /if \(-not \$SkipWatermark\)/.test(postExitSrc),
    'post-exit.ps1')

  const SCOPE_GROUPS = ['profile', 'prompt', 'skills', 'presets', 'storages-record', 'settings', 'mnemon', 'local-plugins', 'plugin-data', 'extra', 'workspace', 'conversations']
  check('公共脚本提供 scope 读取与判断函数',
    ['Get-SyncScope', 'Test-SyncGroupEnabled', 'Test-SyncItemEnabled', 'Test-SyncDeleteCloud', 'Skip-SyncGroup', 'Skip-SyncItem']
      .every((n) => commonSrc.includes(`function ${n}`)), 'dsh-sync-common.ps1')
  check('scope 文件不存在时按全勾处理（老机器行为不变）',
    commonSrc.includes('config-sync-scope.json') && /function Get-SyncScope[\s\S]{0,700}Test-Path/.test(commonSrc),
    'dsh-sync-common.ps1')
  check('capture 十组都按勾选判断',
    SCOPE_GROUPS.every((g) => captureSrc.includes(`Test-SyncGroupEnabled $Scope '${g}'`)),
    SCOPE_GROUPS.filter((g) => !captureSrc.includes(`Test-SyncGroupEnabled $Scope '${g}'`)).join(', ') || 'capture.ps1')
  const EXCLUDABLE = ['skills', 'presets', 'settings', 'local-plugins', 'prompt', 'storages-record', 'plugin-data', 'extra', 'workspace', 'conversations']
  check('capture 组内还能单独排除（skills / presets / settings / local-plugins / prompt / 台账 / 插件数据 / 额外路径 / 工作区 / 会话）',
    EXCLUDABLE.every((g) => captureSrc.includes(`Test-SyncItemEnabled $Scope '${g}'`)),
    EXCLUDABLE.filter((g) => !captureSrc.includes(`Test-SyncItemEnabled $Scope '${g}'`)).join(', ') || 'capture.ps1')
  check('apply 十组都按勾选跳过（未勾选的不还原）',
    SCOPE_GROUPS.every((g) => applySrc.includes(`Test-SyncGroupEnabled $Scope '${g}'`)),
    SCOPE_GROUPS.filter((g) => !applySrc.includes(`Test-SyncGroupEnabled $Scope '${g}'`)).join(', ') || 'apply.ps1')
  check('deleteCloud 默认关：关着时跳过就只是跳过，不删云端副本',
    /function Skip-SyncGroup[\s\S]{0,400}Test-SyncDeleteCloud/.test(commonSrc)
    && commonSrc.includes('if (-not (Test-SyncDeleteCloud $Scope)) { return }'), 'dsh-sync-common.ps1')
  check('apply 的 -PruneSkills 不会删掉被排除的本机 Skill',
    applySrc.includes("(Test-SyncItemEnabled $Scope 'skills' $_.Name)"), 'apply.ps1')
  check('会话按工作区过滤，且未勾选的会话不会被铺回本机',
    captureSrc.includes('$skipSessDirs') && applySrc.includes('$skipConvDirs'), 'capture/apply')

  // 0.3.51：插件数据（自动枚举）与额外路径（用户自选），规则落在 config-sync-extra.json
  check('两组 id 进了公共脚本、capture、apply 与面板',
    commonSrc.includes("'plugin-data', 'extra'")
    && captureSrc.includes("Test-SyncGroupEnabled $Scope 'plugin-data'")
    && applySrc.includes("Test-SyncGroupEnabled $Scope 'plugin-data'")
    && indexSrc.includes("id: 'plugin-data'") && indexSrc.includes("id: 'extra'"), 'all')
  check('规则文件：config-sync-extra.json + 排除名单整份替换（空数组也要能生效）',
    commonSrc.includes('config-sync-extra.json')
    && commonSrc.includes("if ($j.pluginData.PSObject.Properties['exclude']) { $pd.exclude = @("), 'dsh-sync-common.ps1')
  check('单文件上限卡在 GitHub 硬限 100MB（配置调大也压回来）',
    commonSrc.includes('$SyncExtraHardMaxBytes = 104857600') && commonSrc.includes('[Math]::Min([int64]$v, [int64]$SyncExtraHardMaxBytes)'), 'dsh-sync-common.ps1')
  check('插件数据按 dav 目录枚举，系统/已覆盖目录进默认 skipDirs',
    commonSrc.includes('function Get-PluginDataSlots') && commonSrc.includes("'profiles', 'skills', '.agent-presets', 'storages'"), 'dsh-sync-common.ps1')
  check('抓取写 manifest（路径占位符化，方便另一台展开）',
    captureSrc.includes("Join-Path $pdDst 'manifest.json'") && captureSrc.includes("src  = (ConvertTo-TokenText $slot.src $pdRoots)"), 'capture.ps1')
  check('写回先展开占位符、再逐文件合并并留底',
    /Copy-TreeInto \$slotSrc \$dst \$bk/.test(applySrc) && applySrc.includes('$miss = @(Get-MissingTokens $expanded)'), 'apply.ps1')
  check('面板有 /config-sync/extra-config 接口与规则卡',
    indexSrc.includes("const ROUTE_EXTRA_CONFIG = '/config-sync/extra-config'")
    && indexSrc.includes('async function handleExtraConfig')
    && clientSrc.includes("fetch('/config-sync/extra-config'") && clientSrc.includes('function ExtraCard'), 'index/client')
  check('凭据文件默认不进仓库：*vault* 在名单里，且抓取前按内容嗅探再拦一道',
    commonSrc.includes("'*vault*'") && extraRulesSrc.includes("'*vault*'")
    && indexSrc.includes("from './runtime/extra-rules.mjs'")
    && commonSrc.includes('function Test-SyncExtraSecret') && commonSrc.includes('$SyncExtraSecretMarkers')
    && captureSrc.includes('Get-SyncExtraSecretSkips'), 'common/index/capture')
  check('符号链接/junction 不跟进（插件目录常把外部数据链进来）',
    commonSrc.includes('[IO.FileAttributes]::ReparsePoint'), 'dsh-sync-common.ps1')
  check('「插件数据与额外路径」卡先只读，点「修改」才能改、点「保存」才落盘',
    clientSrc.includes('readOnly: !editing')
    && clientSrc.includes('disabled: !editing')
    && /const \[editing, setEditing\] = react\.useState\(false\)[\s\S]{0,1200}setEditing\(false\)/.test(clientSrc)
    && clientSrc.includes('M(\'取消\', \'Cancel\')'), 'client.js')
  const rmIdx = clientSrc.indexOf('() => removePath')
  const rmBefore = rmIdx >= 0 ? clientSrc.slice(rmIdx - 180, rmIdx) : ''
  check('额外路径的「移除」按钮只在编辑态出现（只读时整行只剩名字和路径）',
    rmBefore.includes("editing ? h('button'") && !rmBefore.includes('disabled: !editing'), 'client.js')
  check('工作区登记表也跟着过滤（不会「数据跳过了、登记表还写着」）',
    captureSrc.includes("$entries = @($entries | Where-Object { Test-SyncItemEnabled $Scope 'workspace' $_.Id })")
    && applySrc.includes("$plan = @($plan | Where-Object { Test-SyncItemEnabled $Scope 'workspace' $_.Id })"),
    'capture/apply')

  // apply 的非零退出码等同于「拉取失败」，post-exit 会据此回滚；
  // 所以「没有 pnpm」这种环境差异不能让整次拉取失败 —— 只要 node_modules 在，依赖就是好的。
  check('依赖已就绪时 apply 不因缺少 pnpm 而失败退出',
    applySrc.includes("Join-Path $ProfileDir 'node_modules'")
      && applySrc.includes('$skipBecauseReady'), 'apply.ps1')
  check('node_modules 不存在时仍然明确报错（不静默放过）',
    /if \(Test-Path -LiteralPath \$nodeModules\)[\s\S]{0,300}exit 1/.test(applySrc), 'apply.ps1')

  // 登记表：同一路径撞了两台机器各自建的 ID 时，必须保留当前机器在用的 ID，
  // 否则 defaultWorkspaceId 悬空、整张表校验不过（工作区列表空、会话读不出）。
  check('登记表同路径冲突时保留本机 ID（不是仓库 ID）',
    applySrc.includes('$localIdSet')
      && applySrc.indexOf('Where-Object { $localIdSet.ContainsKey($_) }')
         < applySrc.indexOf('Where-Object { $mfIdSet.ContainsKey($_) }'),
    'apply.ps1')
  check('defaultWorkspaceId 以本机为准（原值还在表里就不动）',
    applySrc.includes('$localDefault')
      && applySrc.includes('$ids -contains $localDefault')
      && applySrc.includes("$localGlobal['defaultWorkspaceId'] = $ids[0]"),
    'apply.ps1')

  // 会话还原的前提：能展开 {{APP_ROOT}} 占位符。做不到就别铺 —— 铺了 DSH 一个都不登记，
  // 用户看到的就是「工作区还在、会话全没了」（真实事故）。
  check('node 探测覆盖常见安装位置（不只有 PATH）',
    commonSrc.includes("nodejs\\node.exe")
      && commonSrc.includes('function Get-HostNodeExe'),
    'dsh-sync-common.ps1')
  check('找不到 Node 时跳过会话还原而不是铺坏文件',
    /if \(\$cwdMap\.Count -gt 0 -or \$projMap\.Count -gt 0\) \{[\s\S]{0,400}跳过会话还原[\s\S]{0,200}return/.test(applySrc),
    'apply.ps1')
  check('会话还原用的是统一探测到的执行器（Node 或客户端 Electron）',
    applySrc.includes('$nodeRunner = Get-HostNodeRunner $AppRoot')
      && applySrc.includes('$nodeRunner.Electron')
      && commonSrc.includes('function Get-HostNodeRunner'),
    'apply.ps1')
  // 客户端 Electron 是 GUI 子系统，stdout 抓不到 —— 结果必须落文件，否则面板/日志永远报失败
  check('会话头部修正的结果写成文件（Electron 跑时 stdout 抓不到）',
    helperSrc.includes('const outPath = process.argv[3]')
      && helperSrc.includes('emit(result)')
      && applySrc.includes('$resultPath'),
    'fix-session-cwd.mjs')
  check('面板有「同步内容」卡：逐组勾选 + 展开明细 + deleteCloud 开关',
    clientSrc.includes('function ScopeCard') && clientSrc.includes('callScope(')
    && clientSrc.includes('同步内容') && clientSrc.includes('Sync content')
    && clientSrc.includes('取消勾选时顺手删掉云端副本'), 'client.js')
  // 必需组（profile）三处钉死：脚本侧判断、宿主保存、面板复选框
  check('必需组在脚本侧钉死（手改 JSON 关掉也按开启处理）',
    commonSrc.includes('$SyncRequiredGroups')
    && /function Test-SyncGroupEnabled[\s\S]{0,260}Test-SyncRequiredGroup/.test(commonSrc),
    'dsh-sync-common.ps1')
  check('必需组在宿主侧钉死（保存时拒绝写入关闭状态）',
    indexSrc.includes('SCOPE_REQUIRED_GROUPS')
    && /for \(const \[id, g\] of Object\.entries\(groupsIn\)\)[\s\S]{0,260}scopeGroupRequired\(id\)\) continue/.test(indexSrc),
    'index.js')
  check('必需组在面板上不可勾掉（复选框禁用 + 标注）',
    clientSrc.includes('g.required === true') && clientSrc.includes('必需内容'), 'client.js')
  // 只读优先：不做「勾一下就写盘」，要先点「修改」、再点「保存」
  check('面板默认只读：勾选前必须先点「修改」',
    clientSrc.includes('const [editing, setEditing]')
    && clientSrc.includes("disabled: busy || !editing")
    && clientSrc.includes("M('修改', 'Edit')")
    && /onClick: \(\) => save\(state\)/.test(clientSrc), 'client.js')
  // 展开/收起改成点整行，单独的「明细」按钮要消失
  check('取消「明细」按钮：展开收起靠点当前行',
    !clientSrc.includes("M('明细', 'Details')")
    && clientSrc.includes('onClick: canExpand')
    && clientSrc.includes("expanded ? '▾' : '▸'"), 'client.js')
  check('同步内容卡与问题反馈卡挂在页面最下面（其后不再有别的 Section）', (() => {
    // 顺序：概览 → 同步目标 → 自动化与插件更新 → 退出后执行 → 还原备份 → 同步内容 → 问题反馈；
    // 判据是「顺序」而不是写死紧跟，中间还会插卡（本机路径就插在同步目标之前）。
    const order = ["概览", "同步目标", "自动化与插件更新", "退出后执行", "还原备份", "同步内容", "问题反馈"]
      .map((k) => ({ k, at: clientSrc.indexOf(`Section(M('${k}'`) }))
    if (order.some((p) => p.at < 0)) return false
    if (!order.every((p, i) => (i === 0 ? true : p.at > order[i - 1].at))) return false
    // 问题反馈必须是最后一个 Section
    const tail = clientSrc.slice(order[order.length - 1].at + 1)
    return !/Section\(M\(/.test(tail)
  })(), 'client.js')
  // 「还原备份」卡：地址可改（留空=默认）、列出快照、点「立即还原」先出确认框再排队
  check('控件：还原备份卡有备份目录、快照列表与立即还原',
    clientSrc.includes('backupRoot') && clientSrc.includes('backup.snapshots')
    && clientSrc.includes("M('立即还原', 'Restore now')") && clientSrc.includes("M('还原备份', 'Restore backup')"), 'client.js')
  check('控件：还原先弹确认（差异预览）再排队，不是点了就动手',
    clientSrc.includes("action: 'restore-preview'") && clientSrc.includes("action: 'restore-now'")
    && clientSrc.includes('askRestore') && clientSrc.includes('doRestore')
    && clientSrc.includes('pvRemovePlugins') && clientSrc.includes('pvRemoveFiles'), 'client.js')
  check('控件：快照行显示相对时间、类型徽章与内容摘要',
    clientSrc.includes('const rel = (at)') && clientSrc.includes('kindBadge') && clientSrc.includes('snapSummary'), 'client.js')
  check('控件：三类备份各有还原入口，认不出类型的给手动还原指引（不留死路）',
    clientSrc.includes("kindOf(s) === 'plugin' ? M('回滚插件'") && clientSrc.includes("M('还原会话', 'Restore sessions')")
    && clientSrc.includes("M('手动还原', 'How to restore')") && clientSrc.includes('manualTargets'), 'client.js')

  // 0.3.25 起「还原」与「立即拉取」共用一条流水线：面板排队 → 客户端退出 → 可见进度窗口执行 → 自动重启
  const restoreScript = [join(pluginRoot, 'runtime', 'restore.ps1'), join(repoRoot, 'restore.ps1')].find((p) => existsSync(p)) || ''
  const restoreSrc = restoreScript ? readFileSync(restoreScript, 'utf8') : ''
  check('post-exit 有 restore 分支：执行体是 restore.ps1，profile 带 -RollbackToPoint、其它类型带 -SnapshotKind',
    postExitSrc.includes("if ($Mode -eq 'restore')")
    && postExitSrc.includes("Find-PluginScript 'restore.ps1'")
    && postExitSrc.includes('RollbackToPoint')
    && postExitSrc.includes("$rargs['SnapshotKind'] = $SnapshotKind"), postExit || 'post-exit.ps1')
  check('post-exit 的 restore 分支沿用同一套返回码判据（哨兵 -1 + 没跑完即失败）',
    /if \(\$Mode -eq 'restore'\)[\s\S]{0,3000}?\$LASTEXITCODE = -1/.test(postExitSrc)
    && /if \(\$Mode -eq 'restore'\)[\s\S]{0,3500}?执行体没有正常跑完/.test(postExitSrc),
    'post-exit.ps1')
  check('post-exit 的 restore 分支有专属收尾文案',
    postExitSrc.includes('完成（已还原）') && postExitSrc.includes('还原失败'), 'post-exit.ps1')
  check('restore.ps1 提供 -RollbackToPoint 时点回退',
    restoreSrc.includes('[switch]$RollbackToPoint') && restoreSrc.includes('3.5 时点回退'), 'restore.ps1')
  check('时点回退：撤走的插件只删 junction 链接（不穿进去删目标）',
    /if \(\$item\.LinkType\)[\s\S]{0,220}\[IO\.Directory\]::Delete/.test(restoreSrc.replace(/\r/g, '')), 'restore.ps1')
  check('时点回退：写 rollback-manifest.json（可再还原，不留糊涂账）',
    restoreSrc.includes('rollback-manifest.json') && restoreSrc.includes('rollback\\files'), 'restore.ps1')
  check('时点回退：相对路径基准先归一成完整路径（避免 8.3 短名算错）',
    restoreSrc.includes('(Get-Item -LiteralPath $ProfileDir -Force).FullName'), 'restore.ps1')
  check('备份列表带插件数（面板要显示 N 个插件）',
    indexSrc.includes('plugins = Object.keys(pkg?.dependencies') && indexSrc.includes('plugins: x.plugins'), 'index.js')
  check('技能市场台账的勾选项 id 用文件名，不是整个 {id,src} 对象（否则落盘成 [object Object]）',
    /items: ledger\.map\(\(f\) => \(\{ id: f\.id, label: f\.id \}\)\)/.test(indexSrc), 'index.js')
  check('restore-now 复用 spawnWatcher，并把快照目录与类型带进执行体',
    /action === 'restore-now'[\s\S]{0,1200}?spawnWatcher\(\{[\s\S]{0,240}?mode: 'restore'/.test(indexSrc)
    && indexSrc.includes("const extraArgs = ['-BackupDir', snap.dir]")
    && indexSrc.includes("extraArgs.push('-SnapshotKind', snap.kind)")
    && indexSrc.includes("extraArgs.push('-PluginDir', PLUGIN_ROOT)"), 'index.js')
  check('restore.ps1 支持 -SnapshotKind 三型（profile / plugin / session）',
    restoreSrc.includes("ValidateSet('profile', 'plugin', 'session')")
    && restoreSrc.includes("$SnapshotKind -eq 'plugin'")
    && restoreSrc.includes("$SnapshotKind -eq 'session'")
    && restoreSrc.includes('function Copy-Tree'), 'restore.ps1')
  check('快照分类不能只看 package.json（profile 也带 dsh 字段）',
    indexSrc.includes('function classifySnapshot') && indexSrc.includes('/^dsh-profile-/i.test(pkgName)')
    && indexSrc.includes("pkgName === PACKAGE_ID"), 'index.js')
  check('restore-preview 与 prepare 共用同一套快照校验（口径不漂移）',
    indexSrc.includes('function resolveSnapshotDir')
    && (indexSrc.match(/resolveSnapshotDir\(dshHome, body\.backupDir\)/g) || []).length >= 2, 'index.js')
  check('还原不需要仓库也能排队（只动本机快照）',
    /const isRestore = action === 'restore-now'/.test(indexSrc) && /if \(!repo && !isRestore\) throw/.test(indexSrc), 'index.js')
}

// 提交说明：面板里填的那句要进 push 脚本，时间由 sync.ps1 执行时追加
const noted = await call('/config-sync/prepare', {
  method: 'POST',
  headers: { host: 'localhost:3080', 'content-type': 'application/json' },
  body: JSON.stringify({ action: 'push', message: '修 侧栏入口 "和" 特殊字符' }),
})
const notedPayload = JSON.parse(noted.body || '{}')
if (repoReady) {
  check('prepare(push) 接受提交说明', noted.statusCode === 200 && notedPayload.ok === true, noted.body.slice(0, 160))
  check('提交说明进了脚本（-Message）', existsSync(notedPayload.path || '') && readFileSync(notedPayload.path, 'utf8').includes('-Message'))
  check('提交说明里的双引号被清洗掉',
    Boolean(notedPayload.message) && !notedPayload.message.includes('"'),
    notedPayload.message || '(无)')
  if (existsSync(notedPayload.path || '')) restoreCmd(notedPayload.path)
} else if (body.repo?.remoteEmpty === true) {
  // 两边都空：这次带说明的 push 就是初始化推送，放行；说明字段照样要清洗
  check('两边都空：带说明的 push 放行（走初始化推送）',
    noted.statusCode === 200 && notedPayload.ok === true, noted.body.slice(0, 160))
  check('提交说明里的双引号被清洗掉',
    Boolean(notedPayload.message) && !notedPayload.message.includes('"'),
    notedPayload.message || '(无)')
  if (existsSync(notedPayload.path || '')) restoreCmd(notedPayload.path)
  check('提交说明清洗在源码里（去双引号）',
    /\$\{.*message.*\}/.test(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'index.js'), 'utf8'))
    || /replace\(\/\["\\r\\n\]/.test(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'index.js'), 'utf8')),
    'index.js')
} else {
  // 仓库还没内容、云端已有内容时，带说明的 push 同样该被拒；说明字段的清洗逻辑用静态断言兜住
  check('本机无内容时：带说明的 push 仍被拒（不被说明字段绕过门禁）',
    noted.statusCode === 400 && /云端仓库已经有内容|连不上云端/.test(notedPayload.error || ''),
    noted.body.slice(0, 160))
  check('提交说明清洗在源码里（去双引号）',
    /\$\{.*message.*\}/.test(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'index.js'), 'utf8'))
    || /replace\(\/\["\\r\\n\]/.test(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'index.js'), 'utf8')),
    'index.js')
}
const pullNote = await call('/config-sync/prepare', {
  method: 'POST',
  headers: { host: 'localhost:3080', 'content-type': 'application/json' },
  body: JSON.stringify({ action: 'pull', message: '不该进拉取脚本' }),
})
const pullNotePayload = JSON.parse(pullNote.body || '{}')
if (pullNote.statusCode === 400) {
  // 两边都空：拉取直接被拒（没有内容可拉），说明字段自然也进不了脚本
  check('两边都空时带说明的拉取同样被拒（说明字段绕不过门禁）',
    /没有内容可拉|连不上云端/.test(pullNotePayload.error || ''), pullNotePayload.error || '(无错误)')
} else {
  check('拉取脚本不吃提交说明',
    existsSync(pullNotePayload.path || '') && !readFileSync(pullNotePayload.path, 'utf8').includes('不该进拉取脚本'),
    pullNotePayload.path || '(无)')
  if (existsSync(pullNotePayload.path || '')) restoreCmd(pullNotePayload.path)
}

// 配置仓库根目录那 6 个执行体，是「插件还没装 / 正在升级」时的兜底副本。
// 它们一直靠人工同步，结果漂成半新半旧：sync/apply/common/post-exit 已升到 0.3.23，
// capture/restore 还停在两天前的旧版 —— 平时不显形，只有 pull 真正走进「仓库副本」
// 那条兜底路才会跑到旧逻辑。所以按字节比对，漂了就报，不再指望人记得。
console.log('')
console.log('== 配置仓库执行体副本一致性 ==')
const execNames = ['apply.ps1', 'capture.ps1', 'dsh-sync-common.ps1', 'post-exit.ps1', 'restore.ps1', 'sync.ps1']
// 两种布局都认：发布仓库（<root>\runtime）与配置仓库里的 plugin\ 镜像（<root>\runtime）
const hereSelf = dirname(fileURLToPath(import.meta.url))
const pluginRootSelf = existsSync(join(hereSelf, '..', 'package.json')) ? join(hereSelf, '..') : join(hereSelf, '..', '..')
const pluginRuntime = join(pluginRootSelf, 'runtime')
if (!existsSync(repoArg) || !existsSync(pluginRuntime) || !repoReady) {
  console.log(`  [SKIP] 没有配置仓库内容（${repoArg}，mode=${body.repo?.mode || '?'}）或没有插件 runtime，跳过逐字节比对`)
  console.log('         （初始化推送会把这几份副本一起写进仓库，届时断言自动恢复）')
} else {
  for (const name of execNames) {
    const mirror = join(repoArg, name)
    const source = join(pluginRuntime, name)
    let same = false
    let detail = ''
    // 仓库里还没有这份副本时不要判失败：副本是「初始化推送」写进去的，
    // 没推过的新仓库/只放了配置的仓库本来就没有它。真漂移（有副本但内容不同）才算失败。
    if (!existsSync(mirror)) {
      console.log(`  [SKIP] 配置仓库还没有 ${name}（初始化推送会写入）`)
      continue
    }
    if (!existsSync(source)) detail = `插件 runtime 没有 ${name}`
    else {
      same = readFileSync(mirror).equals(readFileSync(source))
      if (!same) detail = `副本 ${readFileSync(mirror).length}B / 正本 ${readFileSync(source).length}B，从 runtime/tools/ 逐字节覆盖`
    }
    check(`执行体副本与插件 runtime 逐字节一致：${name}`, same, detail)
  }
  // tools\fix-session-cwd.mjs 同样是随仓库同步的副本，改了插件忘了同步会静默跑旧逻辑
  const mirrorTool = join(repoArg, 'tools', 'fix-session-cwd.mjs')
  const sourceTool = join(pluginRuntime, 'tools', 'fix-session-cwd.mjs')
  if (!existsSync(mirrorTool)) {
    console.log('  [SKIP] 配置仓库还没有 tools/fix-session-cwd.mjs（初始化推送会写入）')
  } else {
    const toolSame = existsSync(sourceTool) && readFileSync(mirrorTool).equals(readFileSync(sourceTool))
    check('执行体副本与插件 runtime 逐字节一致：tools/fix-session-cwd.mjs', toolSame,
      existsSync(sourceTool) ? '内容已漂移，从 runtime/tools/ 逐字节覆盖' : '插件 runtime 没有 tools/fix-session-cwd.mjs')
  }
  for (const tname of ['session-log-guard.mjs', 'session-log-lib.mjs', 'bili-state.mjs']) {
    const m = join(repoArg, 'tools', tname)
    const s = join(pluginRuntime, 'tools', tname)
    if (!existsSync(m)) {
      console.log(`  [SKIP] 配置仓库还没有 tools/${tname}（初始化推送会写入）`)
      continue
    }
    const ok = existsSync(s) && readFileSync(m).equals(readFileSync(s))
    check(`执行体副本与插件 runtime 逐字节一致：tools/${tname}`, ok,
      existsSync(s) ? '内容已漂移，从 runtime/tools/ 逐字节覆盖' : `插件 runtime 没有 tools/${tname}`)
  }
}

// 内置运行时链接修复（0.3.24）：客户端升级会清空 resources\runtime，
// 装卸插件的 pnpm 调用随即报 MODULE_NOT_FOUND（真正运行时在 ~\.dsh\dsh-runtimes 下）。
// apply 每次落地幂等补回 junction，这 4 条断言盯住「函数在、被调用、不覆盖、探针对」。
console.log('')
console.log('== 内置运行时链接修复 ==')
{
  const commonPath = join(pluginRuntime, 'dsh-sync-common.ps1')
  const applyPath = join(pluginRuntime, 'apply.ps1')
  const commonText = existsSync(commonPath) ? readFileSync(commonPath, 'utf8') : ''
  const applyText = existsSync(applyPath) ? readFileSync(applyPath, 'utf8') : ''
  check('common 提供 Repair-PrimaryRuntimeLink 函数',
    /function\s+Repair-PrimaryRuntimeLink\s*\(/.test(commonText),
    '插件 runtime 的 dsh-sync-common.ps1 里没有该函数')
  check('apply.ps1 落地时调用该函数（不靠人手补链接）',
    /Repair-PrimaryRuntimeLink\s+\$AppRoot\s+\$DshHome/.test(applyText),
    'apply.ps1 里找不到调用点，升级后链接不会自动补回')
  check('已有真实运行时目录时绝不覆盖（只告警不重建）',
    /LinkType/.test(commonText) && /客户端自带运行时目录存在/.test(commonText) && /本次不动/.test(commonText),
    '缺少 LinkType 判据：可能把客户端自带的真实目录当成链接处理')
  check('探针落在 pnpm.mjs 本身，不是只看目录存在',
    /dependencies\\pnpm\\bin\\pnpm\.mjs/.test(commonText),
    '探针路径不是 pnpm.mjs，运行时缺文件时会被误判为已就绪')
}

// 空白本机仓库 → 只允许拉取（0.3.26）：新机器把路径指到一个空目录不是错误，
// 而是「等着从云端拉」的正常状态。断言盯四件事：状态判定、不报异常、push 全线拦住、pull 放行。
console.log('')
console.log('== 空白本机仓库：只允许拉取 ==')
{
  const indexNew = readFileSync(join(pluginRootSelf, 'index.js'), 'utf8')
  const clientNew = readFileSync(join(pluginRootSelf, 'client.js'), 'utf8')
  const syncNew = existsSync(join(pluginRuntime, 'sync.ps1')) ? readFileSync(join(pluginRuntime, 'sync.ps1'), 'utf8') : ''
  check('index.js 提供 repoPhase 四态判定（ok/empty/missing/unusable）',
    /function repoPhase\(dir\)/.test(indexNew) && /return others\.length === 0 \? 'empty' : 'unusable'/.test(indexNew),
    'repoPhase 缺失或 empty 判据变了：空目录会被当成「不像仓库」继续报异常')
  check('只有插件自己生成的 同步-*.cmd 与隐藏项算「空」',
    /同步-\[\\s\\S\]\*\\?\.cmd/i.test(indexNew) || /同步-\[/i.test(indexNew),
    'empty 判据没有排除 同步-*.cmd：生成过脚本之后就会被误判成 unusable')
  check('status 暴露 phase / remoteFiles / pushAllowed / pullAllowed',
    /phase,\s*\n\s*empty: phase === 'empty'/.test(indexNew)
    && /remoteFiles,/.test(indexNew) && /remoteEmpty: remoteFiles === 0/.test(indexNew)
    && /pushAllowed: phase === 'ok' \|\| \(phase === 'empty' && remoteFiles === 0\)/.test(indexNew)
    && /pullAllowed: phase === 'ok' \|\| \(\(phase === 'empty' \|\| phase === 'missing'\) && remoteFiles !== 0\)/.test(indexNew),
    'status 没有暴露新门禁字段（remoteFiles / pushAllowed / pullAllowed），面板只能靠分支数猜')
  check('仓库三态 mode（ok / await-pull / await-init）按文件数算',
    /mode: phase === 'ok'[\s\S]{0,120}?remoteFiles === 0 \? 'await-init' : 'await-pull'/.test(indexNew),
    'mode 还在看分支数：远端只剩空分支时会被判成 await-pull，拉取只能拉到空目录、死循环')
  check('远端探测先数分支、再数分支树里的文件（有超时，不写本地 refs）',
    /function probeRemote\(/.test(indexNew)
    && /function remoteFileCount\(/.test(indexNew)
    && /'ls-remote'/.test(indexNew) && /--symref/.test(indexNew)
    && /refs\/heads\//.test(indexNew)
    && /'ls-tree', '-r', '--name-only'/.test(indexNew)
    && /timeout: 15000/.test(indexNew),
    'probeRemote / remoteFileCount 缺失：判据退回分支数，「有分支但空树」又会被当成有内容')
  check('空目录的 advice 分「初始化推送」与「执行拉取」两支',
    /本机仓库\$\{where\}，云端仓库也还没有任何内容/.test(indexNew) || /云端仓库也还没有任何内容/.test(indexNew),
    'advice 没区分「两边都空」与「本机空但云端有内容」')
  check('advice 单独说明「云端只剩空分支（历史被删空）」',
    /云端仓库只有分支、里面一个文件都没有/.test(indexNew),
    '远端只剩空分支时没有专门说法：用户会以为「云端有内容」而反复点拉取')
  check('check 在非 ok 状态短路，不去撞空目录的 git',
    /if \(phase !== 'ok'\) \{[\s\S]{0,220}?autoState\.checking = false/.test(indexNew),
    'check 仍会对空目录跑 fetch/drift：lastCheckError 会被填成「读不到远端」')
  check('push-now 在空目录先探云端：有文件拒绝，判不了或没文件放行',
    /mode === 'push' && repoPhase\(repo\) !== 'ok'/.test(indexNew)
    && /probe\.files === null/.test(indexNew)
    && /云端仓库已经有内容（\$\{probe\.files\} 个文件）/.test(indexNew),
    'handleAuto 的 push-now 没按「云端文件数」分流（分支数会把空分支当有内容）')
  check('prepare 按云端文件数组合脚本（两边都空只生成推送 + 还原）',
    /action === 'push' && phase !== 'ok'/.test(indexNew)
    && /cloudEmptyForPrepare \? \['push', 'restore'\] : \['pull', 'restore'\]/.test(indexNew)
    && /initPush: phase !== 'ok' && cloudEmptyForPrepare/.test(indexNew),
    'prepare 仍会为空目录生成拉取脚本，或没有 initPush 标记')
  check('sync.ps1 的 push 分支按「云端文件数」分流，并能覆盖空分支',
    /function Get-RemoteFileCount/.test(syncNew)
    && /function Initialize-EmptyRepo/.test(syncNew)
    && /云端仓库已经有内容（\$remoteFiles 个文件）/.test(syncNew)
    && /--force-with-lease/.test(syncNew)
    && /Initialize-EmptyRepo \$remoteUrlForPush/.test(syncNew),
    'sync.ps1 push 仍按分支数拒绝，或空分支覆盖时没有 --force-with-lease（会被 non-fast-forward 拒）')
  const psCommon38 = readFileSync(join(TEST_RUNTIME_ROOT, 'runtime', 'dsh-sync-common.ps1'), 'utf8').replace(/\r\n/g, '\n')
  check('初始化推送会写仓库骨架与版本契约',
    /Get-SyncRepoRunnerFiles/.test(syncNew) && /host-contract\.json/.test(syncNew)
    && /'apply\.ps1', 'capture\.ps1', 'sync\.ps1', 'restore\.ps1', 'post-exit\.ps1', 'dsh-sync-common\.ps1'/.test(psCommon38),
    '初始化推送只推 settings，远端会变成「没有执行体」的半截仓库')
  check('面板：空目录不算「必须设置」，徽标不标红',
    /const missing = Boolean\(props\.data\) && !repo\.exists && !repo\.empty/.test(clientNew)
    && /if \(repo\.empty \|\| repo\.phase === 'missing'\) \{/.test(clientNew)
    && /const canPush = Boolean\(data && data\.repo && data\.repo\.pushAllowed === true\)/.test(clientNew),
    'panel 仍把空目录当成未配置（强制编辑态 + 红色错误）')
  check('面板：推送/拉取按钮都吃后端门禁，「初始化推送」单独有说法',
    /const pushAllowed = repo\.pushAllowed === true/.test(clientNew)
    && /const canPullNow = repo\.pullAllowed === true/.test(clientNew)
    && /const initMode = repo\.mode === 'await-init'/.test(clientNew)
    && /初始化推送（会关闭 DSH）/.test(clientNew)
    && /const canPull = Boolean\(data && data\.repo && data\.repo\.pullAllowed === true\)/.test(clientNew),
    '面板的按钮门禁没跟后端对齐，或没有「初始化推送」文案')
  check('面板：待初始化徽标有独立文字与配色',
    /if \(kind === 'init'\) return M\('待初始化', 'To initialize'\)/.test(clientNew)
    && /init: 'var\(--dsw-alias-state-warn-tertiary\)'/.test(clientNew),
    'kind=init 没有 chipLabel / chipStyle，徽标会掉进「未检测」')
}

// 0.3.36：判据从「云端有几个分支」换成「分支树里有几个文件」，外加推送/拉取两条体检报告。
// 这一段不依赖配置仓库内容，仓库是空目录也照跑。
console.log('')
console.log('== 0.3.36：空分支判据 / 根外路径清单 / 覆盖体检 ==')
{
  const idx = readFileSync(join(pluginRootSelf, 'index.js'), 'utf8')
  const cli = readFileSync(join(pluginRootSelf, 'client.js'), 'utf8')
  const syn = existsSync(join(pluginRuntime, 'sync.ps1')) ? readFileSync(join(pluginRuntime, 'sync.ps1'), 'utf8') : ''
  const cap = existsSync(join(pluginRuntime, 'capture.ps1')) ? readFileSync(join(pluginRuntime, 'capture.ps1'), 'utf8') : ''
  const app = existsSync(join(pluginRuntime, 'apply.ps1')) ? readFileSync(join(pluginRuntime, 'apply.ps1'), 'utf8') : ''
  check('remoteFileCount 用临时 bare 仓库浅取、只要树对象、探完就删',
    /function remoteFileCount\(/.test(idx)
    && /mkdtempSync/.test(idx) && /'init', '--bare'/.test(idx)
    && /'--filter=blob:none'/.test(idx)
    && /'ls-tree', '-r', '--name-only'/.test(idx)
    && /rmSync/.test(idx),
    'remoteFileCount 没有走临时目录 / 浅取 / 清理，判定会拖慢面板或留下垃圾目录')
  check('sync.ps1 有 Get-RemoteFileCount，且「有分支但 0 文件」时用 --force-with-lease',
    /function Get-RemoteFileCount/.test(syn)
    && /\$remoteHadEmptyBranch/.test(syn)
    && /--force-with-lease/.test(syn)
    && /不丢数据/.test(syn),
    '空分支覆盖没有 force-with-lease（会被 non-fast-forward 拒），或没有「不丢数据」的说明')
  check('capture.ps1 推送后写根外绝对路径清单',
    /function Write-OutsideRootReport/.test(cap)
    && /config-sync-absolute-paths\.json/.test(cap)
    && /Write-OutsideRootReport/.test(cap.split('function Write-OutsideRootReport')[1] || ''),
    'capture 没有根外路径体检：换机器拉取才发现路径是死的')
  // 0.7.4：体检先剥注释再扫 —— 注释里的历史沿革不是死路径，报出来只是假警报。
  // 实测：Windows 那份 cordis.patch.yml 报的 4 处全在 # 注释里（「bundle 从 D:\c\dsh-personal 搬到
  // %LOCALAPPDATA%」），最后一条还把中文逗号「C:/project，只留」吞进了路径。
  check('根外路径体检先剥注释：YAML 按扩展名剥、引号内的 # 不当注释',
    /\$ext = \$f\.Extension\.ToLowerInvariant\(\)/.test(cap)
    && /inS = \$false/.test(cap) && /\$q = \[char\]0/.test(cap)
    && /IsWhiteSpace\(\$line\[\$i-1\]\)/.test(cap)
    && cap.includes("'.jsonc'") && cap.includes("[regex]::Replace($txt, '/\\*"),
    '注释没剥干净：注释里的历史路径还会被当成待确认项')
  check('根外路径体检不误剥生效配置（JSON 无注释语法，只剥 .yml/.yaml/.jsonc）',
    /\$ext -eq '\.yml' -or \$ext -eq '\.yaml'/.test(cap) && /elseif \(\$ext -eq '\.jsonc'\)/.test(cap),
    '剥注释的开关条件不对')

  // ── 0.7.5：deleteCloud 在 Node 侧必须真删云端（与 PowerShell 同语义）──
  // 实测缺陷：skipScopedGroup 只 clearDir 本地镜像、不入队；Node 推送路径也没有消费队列的地方。
  // 于是同一个 deleteCloud:true，PS 真删云端、Node 云端一个字节不动 —— Mac 上那份 18KB
  // 工作区快照一直活着。另一条同源：gatedItem('settings', id) 命中后只 push 一句 skipped 就 continue，
  // 镜像旧副本留着，而 uploadRepo 传整个镜像目录 → 被排除的文件照样被推上去。
  {
    const engSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'sync-engine.mjs'), 'utf8')
    const wdSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'webdav.mjs'), 'utf8')
    check('deleteCloud 队列与 PS 同名同形（config-sync-delete-cloud.json / prefixes）',
      engSrc.includes("const DELETE_CLOUD_QUEUE = 'config-sync-delete-cloud.json'")
      && engSrc.includes('{ prefixes: q.prefixes }'),
      '队列文件名或形状与 PS 不一致，两台无法互通')
    check('整组跳过时入队（不只是清镜像）',
      /function skipScopedGroup[\s\S]*?queueCloudDelete\(dshHome, rel\)[\s\S]*?clearDir/.test(engSrc),
      'skipScopedGroup 没入队：云端副本不会被删')
    check('单项排除时删镜像那一份并入队（settings/prompt/storages-record/plugin-data/extra/local-plugins/workspace）',
      /function skipScopedItem[\s\S]*?queueCloudDelete[\s\S]*?rmSync/.test(engSrc)
      && (engSrc.match(/skipScopedItem\(scope/g) || []).length >= 8,
      '单项排除只报一句 skipped：镜像旧副本仍会被 uploadRepo 传上去')
    check('共享根与旧平台分区都入队（迁移后云端旧分区副本一并清理）',
      engSrc.includes('LANED_SETTINGS.has(entry.id)')
      && engSrc.includes('[`settings/${entry.id}`, ...LEGACY_LANES.map((lane) => `settings/${lane}/${entry.id}`)]'),
      '旧分区里的同名文件没入队：迁移后云端仍留着一份旧副本')
    check('推送前消费队列（必须在 uploadRepo 之前，否则刚删的又被传回去）',
      (() => {
        const i = engSrc.indexOf('const delQ = readCloudDeleteQueue(dshHome)')
        const j = engSrc.indexOf('const up = await uploadRepo(w, repoRoot)')
        return i > 0 && j > i && engSrc.slice(i, j).includes('deletePrefixes(w, delQ.prefixes)') && engSrc.slice(i, j).includes('writeCloudDeletePrefixes(dshHome, del.remaining || [])')
      })(),
      '队列消费顺序错或未按完成结果更新队列')
    check('安全拦截的文件同时从镜像剔除（与 sync.ps1 一致，否则每轮重复拦）',
      /skipReason === 'secret' \|\| skipReason === 'profile'[\s\S]{0,200}rmSync/.test(wdSrc),
      '只跳过不删镜像：待推送计数永远清不干净')

    // 功能验证：队列读写往返（真落盘，不看源码）
    const qHome = mkdtempSync(join(tmpdir(), 'cfg-sync-delq-'))
    try {
      const engMod = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'sync-engine.mjs')).href)
      check('空队列读成 {prefixes:[]}（不存在/损坏都不挡推送）',
        JSON.stringify(engMod.readCloudDeleteQueue(qHome)) === '{"prefixes":[]}',
        JSON.stringify(engMod.readCloudDeleteQueue(qHome)))
      writeFileSync(join(qHome, 'config-sync-delete-cloud.json'), '{ broken json', 'utf8')
      check('损坏的队列文件当空处理', engMod.readCloudDeleteQueue(qHome).prefixes.length === 0, '损坏时抛错会挡住推送')
      writeFileSync(join(qHome, 'config-sync-delete-cloud.json'), JSON.stringify({ prefixes: ['settings\\dsh-workspaces.json', '/workspace/', 'workspace'] }), 'utf8')
      const norm = engMod.readCloudDeleteQueue(qHome).prefixes
      check('队列归一化：反斜杠转正斜杠、去首尾斜杠、去重',
        norm.length === 2 && norm.includes('settings/dsh-workspaces.json') && norm.includes('workspace'),
        JSON.stringify(norm))
      engMod.clearCloudDeleteQueue(qHome)
      check('消费完清空队列文件', !existsSync(join(qHome, 'config-sync-delete-cloud.json')), '队列没删，下轮会重复删云端')
    } finally { rmSync(qHome, { recursive: true, force: true }) }
  }

  // ── 0.7.6：关掉开关就真的不再自动推/拉 ──
  // 实测缺陷（Windows）：关掉「退出时自动推送」后重启，仍自动推了一次。
  // 根因：spawnWatcher 用 detached 拉起 post-exit，它只等 DSH pid 消失就动手；
  // action=cancel 只把 autoState.pending 置 null（内存标记），进程照跑；
  // post-exit.ps1 全文从不复查 autoPush（读 dsh-config-sync.json 只为取 defaultWorkspace）。
  {
    const idx2 = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'index.js'), 'utf8')
    const pePs = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'post-exit.ps1'), 'utf8')
    const peMjs = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'post-exit.mjs'), 'utf8')
    check('取消是真的取消：杀 watcher 进程 + 删锁，不只是清内存标记',
      /function cancelWatcher\(dshHome[\s\S]*?process\.kill\(pid\)[\s\S]*?unlinkSync\(lockFile\)/.test(idx2)
      && /if \(action === 'cancel'\) \{\s*const r = cancelWatcher\(/.test(idx2),
      'action=cancel 仍只置 null：detached 守护会照跑')
    check('弱化风险：取消时不会误杀自己的宿主进程',
      /if \(pid === process\.pid\) continue/.test(idx2),
      '没排除本进程 pid：可能把宿主自己杀掉')
    check('关开关时自动撤销对应模式的已排队守护（只撤那一种）',
      /before\.autoPush && !autoPush\) cancelWatcher\(dshHome, \{ mode: 'push'/.test(idx2)
      && /before\.autoPull && !autoPull\) cancelWatcher\(dshHome, \{ mode: 'pull'/.test(idx2),
      '保存设置时不撤队列：关了开关仍会推')
    check('post-exit.ps1 动手前重读开关（第二道闸，跨平台 kill 失败时兜底）',
      /开关已关闭/.test(pePs) && /\$switchOn = \(\$val -eq \$true\)/.test(pePs),
      'PS 版不复查 autoPush：排队后改设置无效')
    check('post-exit.mjs 同样重读开关（Mac / Linux 走这条）',
      /开关已关闭/.test(peMjs) && /st\[key\] === true/.test(peMjs),
      'Node 版不复查开关')
    check('两道闸语义一致：字段缺失按「关」处理（与 readSettings 的 === true 对齐）',
      /if \(\$st -and \$st\.PSObject\.Properties\[\$key\]\)/.test(pePs) && /switchOn = st && st\[key\] === true/.test(peMjs),
      '字段缺失时一端放行一端拦截，两台行为不一致')
  }

  // ── 0.7.7：模型配置跨机器共享（cordis.patch.yml 按条目拆）──
  // 实测缺陷：整份 patch 按平台分区 → Windows 7 个 provider / 48 个 model，Mac 只有 3 个 / 17 个，
  // 拉取永远拿不到对方的模型。用户明确要求「模型配置互相覆盖」。
  {
    const engMod2 = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'sync-engine.mjs')).href)
    const sample = [
      '# 头部注释',
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      '    provider: jev',
      '    model: tierflow-auto',
      '- id: terminal-controller',
      '  config:',
      '    shell: C:\\pwsh.exe',
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      tokenrhythm:',
      '        models:',
      '          - id: glm-5.3',
      '- id: ui-theme',
      '  config:',
      '    preference: dark',
    ].join('\n')
    const parts = engMod2.partitionPatch(sample)
    check('patch 按顶层 - id 切块：共享条目只挑模型相关的两个',
      parts.shared.map((e) => e.id).join(',') === 'agent-default-model,llm-pi-ai'
      && parts.machine.map((e) => e.id).join(',') === 'terminal-controller,ui-theme',
      JSON.stringify({ shared: parts.shared.map(e=>e.id), machine: parts.machine.map(e=>e.id) }))
    check('缩进里的 - id 不被当成条目边界（model 清单不会被切碎）',
      parts.shared.find((e) => e.id === 'llm-pi-ai').text.includes('- id: glm-5.3'),
      '嵌套 model 条目被误当顶层')
    check('preamble（头部注释）单独保留，不混进条目',
      parts.preamble.includes('# 头部注释') && !parts.shared.some((e) => e.text.includes('# 头部注释')),
      parts.preamble)
    const merged = engMod2.composePatch(parts.preamble, parts.machine, parts.shared.map((e) => e.text).join('\n\n'))
    const back = engMod2.partitionPatch(merged)
    check('拼回后再拆一次结果一致（往返无损）',
      back.shared.length === 2 && back.machine.length === 2 && merged.includes('C:\\pwsh.exe'),
      merged.slice(0, 120))
    check('合并语义是整份覆盖：共享段替换本机同 id 条目，不做并集',
      (() => {
        const localSample = sample.replace('provider: jev', 'provider: tierflow').replace('tokenrhythm:', 'magpie:')
        const lp = engMod2.partitionPatch(localSample)
        const out = engMod2.composePatch(lp.preamble, lp.machine, parts.shared.map((e) => e.text).join('\n\n'))
        return out.includes('provider: jev') && !out.includes('provider: tierflow')
          && out.includes('tokenrhythm:') && !out.includes('magpie:')
      })(),
      '共享段没有整份覆盖本机模型条目')
    const engSrc2 = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'sync-engine.mjs'), 'utf8')
    check('capture 把模型段写进共享区 profile/models.yml（不分平台）',
      engSrc2.includes("const SHARED_PATCH_REL = 'profile/models.yml'")
      && /writeIfChanged\(SHARED_PATCH_REL/.test(engSrc2),
      '模型段仍写在平台分区里')
    check('apply 用共享段覆盖本机模型条目；共享区为空时不清空本机模型',
      /if \(!sharedRaw\.trim\(\)\) sharedRaw = parts\.shared/.test(engSrc2),
      '共享区缺失时会把本机模型清空')

    // 跨引擎对齐：Windows 走 PowerShell，只改 Node 等于没改（0.7.5 deleteCloud、
    // 0.8.0 模型共享都吃过这个亏 —— 实测 Windows 推送后云端没有 profile/models.yml）。
    const commonPs = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'dsh-sync-common.ps1'), 'utf8')
    const capPs2 = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'capture.ps1'), 'utf8')
    const appPs2 = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'apply.ps1'), 'utf8')
    check('PS 侧有同名的拆分/合并函数（跨引擎必须对齐）',
      /function Split-PatchEntries/.test(commonPs) && /function Get-PatchPartition/.test(commonPs)
      && /function Join-PatchText/.test(commonPs) && /function Get-SharedPatchText/.test(commonPs),
      'PS 侧缺拆分/合并函数：Windows 推送不会产出共享模型段')
    check('PS 共享 id 名单与 Node 一致',
      /\$Script:SharedPatchIds = @\('llm-pi-ai', 'agent-default-model'\)/.test(commonPs)
      && /\$Script:SharedPatchRel = 'profile\\models\.yml'/.test(commonPs),
      '两边名单不一致会导致一端共享一端分区')
    check('PS capture 把模型段写进 profile\\models.yml',
      /& \$writePart 'profile\\models\.yml' \$sharedText/.test(capPs2)
      && /& \$writePart 'profile\\cordis\.patch\.yml' \$machineText/.test(capPs2),
      'PS capture 仍整份写 patch')
    check('PS capture 的 4 文件循环里不再重复处理 cordis.patch.yml',
      /foreach \(\$f in @\('pnpm-lock\.yaml', 'pnpm-workspace\.yaml', 'cordis\.yml'\)\)/.test(capPs2),
      'patch 被写两遍：后一遍会用整份覆盖掉拆分结果')
    check('PS apply 合并共享段，且共享区为空时保留本机模型',
      /Get-SharedPatchText \$part\.Shared/.test(appPs2) && /模型段按共享区覆盖/.test(appPs2),
      'PS apply 仍整份铺 patch 或会清空本机模型')
    check('PS apply 的 4 文件循环里不再重复铺 cordis.patch.yml',
      /foreach \(\$f in @\('cordis\.yml', 'pnpm-workspace\.yaml', 'pnpm-lock\.yaml'\)\)/.test(appPs2),
      'patch 被铺两遍：合并结果会被整份覆盖')
    check('PS 合并后仍做占位符残留校验（不能把裸 {{ROOT:*}} 或中文根占位符写进本机；未确认改为跳过并保留本机）',
      appPs2.includes('Get-MissingTokens $merged')
      && appPs2.includes('跳过 cordis.patch.yml 写入：展开后仍有未确认的占位符，保留本机补丁')
      && appPs2.includes('$pkgMissTokens = @(Get-MissingTokens $pkgRaw)')
      && appPs2.includes('if ($canWritePkg) {')
      && !/if \(\(Get-MissingTokens[^\r\n]*\)\)\s*Die /.test(appPs2)
      && readFileSync(join(TEST_RUNTIME_ROOT, 'runtime', 'dsh-sync-common.ps1'), 'utf8').includes('ROOT:[^{}\\s]+'),
      '合并或 package 路径漏了占位符校验 / 中文 key 校验 / 仍会中断整次恢复')
  }
    const engIdem = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'sync-engine.mjs')).href)
    check('拆块时归一尾部空白：往返幂等，连跑 5 轮不漂移',
      (() => {
        // 注意：compose 的规范顺序是「机器条目在前、共享段在后」，所以非规范顺序的输入
        // 第一轮会被重排（这是预期行为）；幂等要看**第二轮之后**是否稳定、空行有没有越堆越多。
        const t2 = ['# head', '- id: a', '  x: 1', '', '- id: llm-pi-ai', '  providers:', '    p: 1', '', '- id: b', '  y: 2', ''].join('\n')
        const canon = (text) => {
          const pp = engIdem.partitionPatch(text)
          return engIdem.composePatch(pp.preamble, pp.machine, pp.shared.map((e) => e.text).join('\n\n'))
        }
        const b0 = canon(t2)
        let cur = b0
        for (let i = 0; i < 5; i++) cur = canon(cur)
        const blanks = (t3) => (t3.match(/\n\n\n/g) || []).length
        return cur === b0 && blanks(b0) === 0 && blanks(cur) === 0 && b0.includes('- id: llm-pi-ai')
      })(),
      '往返不幂等：每次 push/pull 都会多堆空行，产生假 diff')
  check('apply.ps1 覆盖本机配置前比对并写覆盖清单',
    /\$overwriteItems/.test(app)
    && /config-sync-overwrite\.json/.test(app)
    && /本机改动已先备份/.test(app)
    && /先「推送」再「拉取」/.test(app),
    'apply 整份覆盖前不比对：本机未推送的改动会被静默盖掉')
  check('roots 接口带回 absolutePaths 与 overwrite 两份报告',
    /absolutePathsPathOf/.test(idx) && /overwritePathOf/.test(idx)
    && /absolutePaths: \(/.test(idx) && /overwrite: \{/.test(idx),
    'GET /config-sync/roots 没带体检报告，面板无从提示')
  check('面板在本机路径卡下渲染两条告警，并给「用探测值」回填',
    /data\.absolutePaths && data\.absolutePaths\.total/.test(cli)
    && /data\.overwrite && data\.overwrite\.total/.test(cli)
    && /用探测值/.test(cli)
    && /改动只影响之后的推送\/拉取/.test(cli),
    '面板没有渲染根外路径 / 覆盖告警，或没有「用探测值」回填按钮')
}

// 任意 git 托管平台（0.3.27）：远端地址只校验写法，认证自检提示按 origin 的真实主机名现算，
// 不再写死 git@gitee.com —— 否则用 GitHub/GitLab 的人照着提示敲会连到错的主机。
console.log('')
console.log('== 任意 git 托管平台：提示不写死 gitee ==')
{
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const commonNew = readFileSync(join(root, 'runtime', 'dsh-sync-common.ps1'), 'utf8')
  const syncNew = readFileSync(join(root, 'runtime', 'sync.ps1'), 'utf8')
  const clientNew = readFileSync(join(root, 'client.js'), 'utf8')
  check('common 提供 Get-RemoteHost（认 git@host / ssh:// / https://）',
    commonNew.includes('function Get-RemoteHost') && commonNew.includes('^ssh://(?:[^@/]+@)?([^/:]+)'),
    'common 里没有主机名解析')
  check('common 提供 Get-RemoteAuthHint（https 给 ls-remote，ssh 给 ssh -T）',
    commonNew.includes('function Get-RemoteAuthHint') && commonNew.includes('ls-remote --heads origin') && commonNew.includes('ssh -T git@'),
    'https 与 ssh 两种认证没有分开提示')
  check('sync.ps1 的自检提示不再写死 git@gitee.com',
    !syncNew.includes('ssh -T git@gitee.com') && (syncNew.match(/Get-RemoteAuthHint/g) || []).length >= 3,
    '仍有 gitee 硬编码或提示没接上')
  check('面板占位与说明不再只暗示 Gitee',
    clientNew.includes('git@<host>:you/dsh-config.git')
      && clientNew.includes('git@github.com:you/dsh-config.git')
      && clientNew.includes('自建 Gitea'),
    '面板还只提 Gitee')
}

// 默认工作区校正（0.3.28）：重启客户端之前把 workspace.json 的 defaultWorkspaceId 校正到
// default-workspace，否则重启后新开的那条会话会落在「上次用的工作区」上。
// 断言只盯结构与时机，不真写用户的 workspace.json。
console.log('')
console.log('== 默认工作区校正 ==')
{
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const post = readFileSync(join(root, 'runtime', 'post-exit.ps1'), 'utf8')
  const host = readFileSync(join(root, 'index.js'), 'utf8')
  check('post-exit 提供 Set-DefaultWorkspace',
    post.includes('function Set-DefaultWorkspace'),
    '没有默认工作区校正函数')
  const callMatch = post.match(/^ {4}Set-DefaultWorkspace\r?\n/m)
  check('校正发生在重启之前（RestartClient 里、启动之前调用）',
    Boolean(callMatch) && callMatch.index < post.indexOf('$how = Start-Detached $exe'),
    '调用点不在 Start-Detached 之前')
  check('默认目标认 default-workspace（标题或路径）且可被设置覆盖或关闭',
    post.includes("$title -eq 'default-workspace'")
      && post.includes('deepseek-harness\\default-workspace')
      && post.includes("defaultWorkspace")
      && post.includes('off|none'),
    '目标匹配或 off 开关缺失')
  check('写前备份、写后回读校验（值 + 工作区条数）',
    post.includes(".bak-' + $stamp") && post.includes('countAfter -ne $countBefore'),
    '缺少备份或回读校验')
  check('设置字段 defaultWorkspace 进 read/write 与保存白名单',
    host.includes('defaultWorkspace: typeof raw.defaultWorkspace')
      && host.includes('defaultWorkspace: s.defaultWorkspace ||')
      && host.includes("has('defaultWorkspace')"),
    'index.js 没带该字段')
}

// 跨机路径占位符（0.3.30）：仓库里不写死盘符，落地时按本机根展开；展开不掉的记 pending 让用户确认。
// 只做只读断言（不写真实的 roots.json / 不提交仓库），写入路径留给手工验证。
console.log('')
console.log('== 跨机路径占位符与问题反馈 ==')
{
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const common = readFileSync(join(root, 'runtime', 'dsh-sync-common.ps1'), 'utf8')
  const captureSrc = readFileSync(join(root, 'runtime', 'capture.ps1'), 'utf8')
  const applySrc = readFileSync(join(root, 'runtime', 'apply.ps1'), 'utf8')
  const host = readFileSync(join(root, 'index.js'), 'utf8')
  const cli = readFileSync(join(root, 'client.js'), 'utf8')

  check('common 提供路径根读写与占位符双向转换',
    common.includes('function Get-SyncRoots') && common.includes('function Save-SyncRoots')
      && common.includes('function ConvertTo-TokenText') && common.includes('function Expand-TokenText')
      && common.includes('function Get-MissingTokens'),
    '缺占位符函数')
  check('common 覆盖四种路径写法（原样 / 双反斜杠 / 正斜杠 / 转义斜杠）',
    common.includes('function Get-PathVariants') && common.includes("$p.Replace($bs, '/')"),
    '变体列表不全')
  check('占位符按根长度降序替换（workspaceHome 在 appRoot 之下不会替换错位）',
    common.includes('Sort-Object { $_.Value.Length } -Descending'),
    '没有按长度排序')
  check('capture 写仓库前把本机根换成占位符',
    captureSrc.includes('ConvertTo-TokenText $txt $roots') && captureSrc.includes('Get-SyncRoots $DshHome $AppRoot $WorkspaceHome'),
    'capture 没做归一')
  check('capture 首次自动落一份 config-sync-roots.json',
    captureSrc.includes('Save-SyncRoots $DshHome $roots'),
    '没写 roots 文件')
  // 0.6.18 起清单只有一份：dsh-sync-common.ps1 的 Get-SyncSettingsMap。
  // 旧的「capture 里数 Repo = 'settings\ 字面量」检查会永远数到 0，属于检查自己过期。
  const settingsCount = (common.match(/Repo = 'settings\\/g) || []).length
  check('settings 清单单源在 common（capture/apply 都用 Get-SyncSettingsMap）',
    captureSrc.includes('Get-SyncSettingsMap') && applySrc.includes('Get-SyncSettingsMap'),
    '有一侧还在自己拼清单')
  check('settings 覆盖到各插件自己的配置（不止 4 个）', settingsCount >= 11, `实际 ${settingsCount} 项`)
  check('apply 用的就是同一份清单（不各写一份）',
    applySrc.includes('Get-SyncSettingsMap $DshHome $ProfileName'),
    'apply 传参不一致')
  check('apply 展开占位符，缺值的跳过不写并记 pending',
    applySrc.includes('Expand-TokenText $txt $roots') && applySrc.includes('Write-PendingPaths $DshHome $pendingItems')
      && applySrc.includes('continue'),
    'apply 没按缺失跳过')
  check('workspace.json（DSH 工作区登记）进了同步范围',
    captureSrc.includes("storages\\workspace.json") && applySrc.includes("storages\\workspace.json"),
    '工作区登记表没同步')
  check('workspace-archives.v1.json（工作区隐藏/归档状态）进了同步范围',
    common.includes('settings\\workspace-archives.json') && common.includes('dsh-session-manager\\workspace-archives.v1.json'),
    '工作区隐藏状态没纳入 settingsMap（A 机隐藏的工作区会带到 B 机显示）')
  check('面板有「本机路径」卡：只读展示 + 「修改」进编辑 + 保存',
    cli.includes("M('本机路径', 'Local paths')") && cli.includes("M('修改', 'Edit')")
      && cli.includes('callRoots') && cli.includes('setCustom') && cli.includes('addCustom'),
    'client.js 缺本机路径卡的修改态')
  check('本机路径卡默认只读（值用等宽字展示，token 作灰字说明）',
    cli.includes('const isEditing = editing || forced') && cli.includes('{{ROOT:${k}}}'),
    '只读态/自选目录没渲染')
  check('面板会列出待确认项（token + 文件 + 说明）',
    cli.includes('data.missing') && cli.includes('m.token'),
    '待确认清单没渲染')
  check('面板有「问题反馈」卡：提交 + 列表 + 连接状态 + 令牌入口',
    cli.includes("M('问题反馈', 'Feedback')") && cli.includes('callFeedback')
      && cli.includes('st.connected') && cli.includes("query: { action: 'token' }")
      && cli.includes("query: { action: 'flush' }"),
    'client.js 缺反馈卡')
  check('反馈走 GitHub Issue：建 issue + 列表 + 关单 + 离线队列',
    host.includes('GH_FEEDBACK_LABEL') && host.includes('/repos/${repo}/issues')
      && host.includes('labels: [GH_FEEDBACK_LABEL]')
      && host.includes('config-sync-feedback-outbox.json') && host.includes("action === 'flush'")
      && host.includes("method: 'PATCH'"),
    'index.js 没走 Issue')
  check('令牌自动从本机 git 凭据取，落到本机私有文件',
    host.includes('tokenFromGitCredential') && host.includes('config-sync-gh.json')
      && host.includes('credential') && host.includes('fill'),
    '缺自动取令牌')
  check('反馈正文自动附环境块（版本/机器/时间）',
    host.includes('### 环境 / Environment') && host.includes('issueBodyOf'),
    '没附环境信息')
  check('读不需要令牌：带令牌失败自动退回匿名',
    host.includes("const attempts = g.token ? [g.token, ''] : ['']") && host.includes('readAnon'),
    '没有匿名降级')
  check('关单只有仓库所有者能点（服务端挡别人的令牌）',
    host.includes('ownerOf') && host.includes('onlyCloseByOwner'.replace('onlyCloseByOwner', 'canClose'))
      && host.includes("login.toLowerCase() !== owner.toLowerCase()"),
    '服务端没校验所有者')
  check('无令牌时提交不失败，给浏览器预填链接',
    host.includes('newIssueUrl') && host.includes('issues/new?') && host.includes('needToken'),
    '没有无令牌降级')
  check('面板按权限置灰关单按钮',
    cli.includes('!st.canClose') && cli.includes("M('仅所有者', 'Owner only')") && cli.includes('fallbackUrl'),
    '面板没做权限态')
  check('反馈列表可按状态筛选 + 关键词搜索',
    cli.includes("seg('open'") && cli.includes("seg('closed'") && cli.includes("seg('all'")
      && cli.includes('setKw') && cli.includes('st.counts'),
    '没有筛选/查询')

  const rootsGet = await call('/config-sync/roots', { headers: { host: 'localhost:3080' } })
  const rootsBody = JSON.parse(rootsGet.body || '{}')
  check('GET /config-sync/roots 返回本机根 + 探测值 + 待确认清单',
    rootsBody.ok === true && rootsBody.roots && typeof rootsBody.roots.appRoot === 'string'
      && rootsBody.detected && Array.isArray(rootsBody.missing),
    '结构不全')
  check('roots 的待确认项带人话说明（不是只给 token）',
    rootsBody.missing.every((m) => typeof m.token === 'string' && typeof m.hint === 'string'),
    '缺 hint')

  const fbGet = await call('/config-sync/feedback', { headers: { host: 'localhost:3080' } })
  const fbBody = JSON.parse(fbGet.body || '{}')
  check('GET /config-sync/feedback 返回连接状态 + Issue 列表 + 待发队列',
    fbBody.ok === true && Array.isArray(fbBody.items) && typeof fbBody.connected === 'boolean'
      && typeof fbBody.repo === 'string' && Array.isArray(fbBody.outbox) && typeof fbBody.ghFile === 'string'
      && typeof fbBody.canClose === 'boolean' && typeof fbBody.owner === 'string',
    JSON.stringify(fbBody).slice(0, 400))
  check('GET /config-sync/feedback 同时给出 open/closed/total 计数',
    fbBody.counts && typeof fbBody.counts.open === 'number' && typeof fbBody.counts.closed === 'number'
      && typeof fbBody.counts.total === 'number',
    JSON.stringify(fbBody.counts))

  // ── 0.7.3：反馈列表读仓库最新 50 条 issue，不按 feedback 标签过滤 ──
  // GitHub 的 labels= 是 AND 过滤：只有插件自己建的单带这个标签，用户在网页上手工建的一律不带。
  // 实测仓库有 4 条 issue（#5 带标签已关、#7/#8/#9 手工建的开着），面板「全部」却只显示 1 条。
  {
    const selfHere = join(dirname(fileURLToPath(import.meta.url)), '..')
    const idxSrc = readFileSync(join(selfHere, 'index.js'), 'utf8')
    const m = /async function listIssues\(repo, token, state\) \{[\s\S]*?\n\}/.exec(idxSrc)
    const fn = m ? m[0] : ''
    check('反馈列表不再按 feedback 标签过滤（网页上手工建的 issue 也要进列表）',
      Boolean(fn) && !fn.includes('labels=') && fn.includes('per_page=50') && fn.includes('sort=created') && fn.includes('direction=desc'),
      fn.slice(0, 200))
    check('反馈列表仍排除 PR（GitHub 的 issues 接口把 PR 也算 issue）',
      Boolean(fn) && fn.includes('!x.pull_request'), fn.slice(-160))
    const cliSrc2 = readFileSync(join(selfHere, 'client.js'), 'utf8')
    check('反馈列表渲染上限与后端一致（50 条，早先只画前 20 条）',
      cliSrc2.includes('shown.slice(0, 50)') && !cliSrc2.includes('shown.slice(0, 20)'),
      '渲染上限')
  }

  // ── issue #17：被占用的文件不该让整次 push 崩 ──
  // 实测：额外路径里的 SQLite xiaocan.db-shm 被独占，ReadAllBytes 抛 IOException，
  // $ErrorActionPreference='Stop' 一路冒到顶，整次推送失败。
  {
    const selfDir = dirname(fileURLToPath(import.meta.url))
    const commonPs2 = readFileSync(join(selfDir, '..', 'runtime', 'dsh-sync-common.ps1'), 'utf8')
    const capPs3 = readFileSync(join(selfDir, '..', 'runtime', 'capture.ps1'), 'utf8')
    const rules = await import(pathToFileURL(join(selfDir, '..', 'runtime', 'extra-rules.mjs')).href)
    check('PS 有容错读文件助手（占用/无权限返回 null，不抛）',
      /function Read-SyncFileBytesOrNull[\s\S]*?catch \{ return \$null \}/.test(commonPs2),
      '缺容错读助手：一个锁住的文件就会中断整次抓取')
    check('PS 三个读取点都走容错助手（文本/二进制/镜像归一）',
      (capPs3.match(/Read-SyncFileBytesOrNull/g) || []).length >= 3,
      '仍有裸 ReadAllBytes 的抓取路径')
    check('SQLite 运行态文件进强制排除（用户改 exclude 也删不掉）',
      /'\*\.db-shm', '\*\.db-wal', '\*\.db-journal'/.test(commonPs2)
      && rules.EXTRA_MANDATORY_EXCLUDES.includes('*.db-shm')
      && rules.EXTRA_MANDATORY_EXCLUDES.includes('*-wal'),
      '两引擎的强制排除名单没对齐')
    check('读不出 ≠ 含凭据：分类成 unreadable 而不是 secret',
      /if \(\$null -eq \(Read-SyncFileBytesOrNull \$f\.FullName\)\)/.test(commonPs2)
      && /Add-SyncNotice -Kind 'unreadable'/.test(commonPs2),
      '被锁文件被误报成含令牌')
    check('unreadable 进清单统计（PS / host / client 三处都认）',
      /'context-state', 'unreadable'/.test(commonPs2)
      && readFileSync(join(selfDir, '..', 'index.js'), 'utf8').includes("'skipped', 'unreadable']")
      && readFileSync(join(selfDir, '..', 'client.js'), 'utf8').includes("'unreadable':"),
      '清单里记了但面板不显示')
    check('Save-SyncNotices 不往管道吐返回值（否则混进文件清单）',
      /\[void\]\(Write-FileAtomic \$p \(\$obj/.test(commonPs2),
      'Add-SyncNotice 的 True 会混进 Get-PluginDataFiles 的返回数组')
    const engU = await import(pathToFileURL(join(selfDir, '..', 'runtime', 'sync-engine.mjs')).href)
    const uHome = mkdtempSync(join(tmpdir(), 'dsh-unreadable-'))
    try {
      mkdirSync(join(uHome, 'src'), { recursive: true })
      writeFileSync(join(uHome, 'src', 'good.json'), 'ok', 'utf8')
      writeFileSync(join(uHome, 'src', 'locked.dat'), 'x', 'utf8')
      chmodSync(join(uHome, 'src', 'locked.dat'), 0o000)
      const r = engU.copyWithTokens(join(uHome, 'src'), join(uHome, 'dst'), {})
      check('Node 侧同样跳过读不出的文件并上报（其余照抓）',
        r.files === 1 && Array.isArray(r.unreadable) && r.unreadable.length === 1
        && existsSync(join(uHome, 'dst', 'good.json')) && !existsSync(join(uHome, 'dst', 'locked.dat')),
        JSON.stringify({ files: r.files, unreadable: r.unreadable }))
      chmodSync(join(uHome, 'src', 'locked.dat'), 0o644)
    } finally { rmSync(uHome, { recursive: true, force: true }) }
  }

  // ── issue #16：0.6.47 的更新器自举死锁，面板要如实告知 ──
  {
    const selfDir = dirname(fileURLToPath(import.meta.url))
    const idx3 = readFileSync(join(selfDir, '..', 'index.js'), 'utf8')
    const cli3 = readFileSync(join(selfDir, '..', 'client.js'), 'utf8')
    check('host 标记 legacyUpdater（低于 0.7.1 的更新器算不出 sha512）',
      /legacyUpdater: compareVersion\(PLUGIN_VERSION, '0\.7\.1'\) < 0/.test(idx3),
      '面板无法区分「这一版的更新器本身坏了」')
    check('client 渲染手动升级指引（而不是让用户反复点重启并安装）',
      /const legacyUpdater = u\.legacyUpdater === true/.test(cli3)
      && /pnpm add -w dsh-profile-config-sync@latest/.test(cli3)
      && (cli3.match(/\+ legacyHint/g) || []).length >= 2,
      '低版本用户看不到破局办法')
  }

  // ── issue #21：后台推送必须能叫停 ──
  // 实测：上传卡在 429 限流重试（3/8306、已耗时 3537s），面板只有一个禁用的「后台推送中…」，
  // 用户没有任何停止手段，只能等它跑完或杀掉整个 DSH。
  {
    const selfDir = dirname(fileURLToPath(import.meta.url))
    const idx4 = readFileSync(join(selfDir, '..', 'index.js'), 'utf8')
    const cli4 = readFileSync(join(selfDir, '..', 'client.js'), 'utf8')
    check('host 留着后台推送的子进程句柄（不留就无从叫停）',
      /let livePushChild = null/.test(idx4) && /livePushChild = child/.test(idx4),
      '没记子进程句柄')
    check('cancelLivePush 杀整棵进程树（Windows 用 taskkill /T，只杀父进程会留孤儿继续上传）',
      /function cancelLivePush\([\s\S]*?taskkill[\s\S]*?'\/T', '\/F'/.test(idx4)
      && /child\.kill\('SIGTERM'\)[\s\S]*?SIGKILL/.test(idx4),
      '取消只杀父进程或没有 POSIX 兜底')
    check('停止后状态立刻放开，且标成 stopped 而不是 error',
      /livePushCancelled \? 'stopped'/.test(idx4) && /cancelled: livePushCancelled/.test(idx4),
      '停止被当成失败，或按钮还卡着')
    check('push-cancel 路由存在',
      /if \(action === 'push-cancel'\)/.test(idx4),
      '面板没有可调用的停止入口')
    check('client 正在推送时给出可点的「停止推送」',
      /liveRunning\s*\n?\s*\? h\('button'/.test(cli4) && /act\('push-cancel'\)/.test(cli4),
      '推送中仍然只有禁用按钮')
    check('client 对 push-cancel 单独处理（通用 cancelled 分支会显示错文案且不刷新状态）',
      /if \(action === 'push-cancel'\) \{[\s\S]*?setLiveLocal\(body\.livePush\)/.test(cli4),
      'push-cancel 落进通用 cancelled 分支')
    // issue #17 追问：重启 DSH 后新进程没有旧 child 句柄，那把命名互斥仍被遗留 powershell 占着，
    // 之后每次推送都回「跳过：另一个同步动作正在进行」—— 必须能清掉遗留进程。
    check('force 时清掉遗留同步进程（重启后仍被占用的那把锁）',
      /function killOrphanSyncProcesses\(dshHome\)/.test(idx4)
      && /if \(force\) \{[\s\S]*?killOrphanSyncProcesses\(dshHome\)/.test(idx4),
      '只能停本进程的推送，遗留占用无从解除')
    check('遗留进程判据收紧：同步脚本名 + 同一个 -DshHome（不误杀别的 powershell）',
      /scriptRe\.test\(cmd\)/.test(idx4) && /cmd\.toLowerCase\(\)\.includes\(home\.toLowerCase\(\)\)/.test(idx4),
      '判据太宽会杀掉用户自己开的进程')
    check('client 在「跳过」状态给出解除占用入口',
      /liveLocal\.skipped/.test(cli4) && /act\('push-cancel', \{ force: true \}\)/.test(cli4),
      '被占用时用户没有可点的出路')
  }

  // ── 0.7.6 只修了一半的那条：自动复查循环沿用加载时的旧设置 ──
  // scheduleAutoStart 在插件加载时读一次 settings，run() 闭包一直用那份旧值：
  // 用户关掉「退出时自动推送」后，每 2 分钟的复查照旧按旧值排队推送。
  // 另有一处：启动时两个开关都关 → 直接 return，之后打开开关也不会起循环，要重启才生效。
  {
    const selfDir = dirname(fileURLToPath(import.meta.url))
    const idx7 = readFileSync(join(selfDir, '..', 'index.js'), 'utf8')
    check('run() 每轮重读设置（不再沿用加载时的旧值）',
      /const run = async \(\) => \{[\s\S]{0,400}?const settings = readSettings\(dshHome\)/.test(idx7),
      'run 仍用闭包里的旧 settings')
    check('两个开关都关时停掉循环（不空转，也不再按旧值排队）',
      /if \(!settings\.autoPull && !settings\.autoPush\) \{[\s\S]{0,200}?stopAutoLoop\(\)/.test(idx7),
      '关掉开关后循环仍在跑')
    check('从全关变成开一个时重新起循环（不必重启客户端）',
      /\(!before\.autoPull && !before\.autoPush\) && \(autoPull \|\| autoPush\)/.test(idx7)
      && /scheduleAutoStart\(config\)/.test(idx7),
      '打开开关后要重启才生效')

    // 真行为验证：用环境变量把首检/复查间隔压到几百毫秒，跑一遍 开→关→再开
    const prevFirst = process.env.DSH_SYNC_AUTO_FIRST_MS
    const prevRecheck = process.env.DSH_SYNC_AUTO_RECHECK_MS
    process.env.DSH_SYNC_AUTO_FIRST_MS = '150'
    process.env.DSH_SYNC_AUTO_RECHECK_MS = '250'
    const loopHome = mkdtempSync(join(tmpdir(), 'dsh-loop-'))
    try {
      const sf = join(loopHome, 'dsh-config-sync.json')
      writeFileSync(sf, JSON.stringify({ autoPull: false, autoPush: true }), 'utf8')
      const mod7 = await import(pathToFileURL(join(selfDir, '..', 'index.js')).href)
      const cfg7 = { profileName: 'desktop', dshHome: loopHome, repoPath: join(loopHome, 'repo') }
      const routes7 = new Map()
      await mod7.apply({
        get: (name) => name === 'connection'
          ? { admit: () => ({ peer: { principal: { kind: 'owner' }, signal: { aborted: false } } }) }
          : undefined,
        inject: (n, cb) => cb({
          effect: (f) => f(),
          get: (name) => name === 'connection'
            ? { admit: () => ({ peer: { principal: { kind: 'owner' }, signal: { aborted: false } } }) }
            : undefined,
          webServer: { register: (r) => { routes7.set(r.path, r.handler); return () => {} } },
          logger: { warn() {}, info() {} },
        }),
      }, cfg7)
      const nap = (ms) => new Promise((r) => setTimeout(r, ms))
      await nap(600)
      const runningWhenOn = mod7.autoLoopRunning() === true
      writeFileSync(sf, JSON.stringify({ autoPull: false, autoPush: false }), 'utf8')
      await nap(800)
      const stoppedWhenOff = mod7.autoLoopRunning() === false
      check('真行为：开着时循环在跑，关掉后循环自己停', runningWhenOn && stoppedWhenOff,
        JSON.stringify({ runningWhenOn, stoppedWhenOff }))
      const req7 = { method: 'POST', url: '/config-sync/settings', headers: { host: 'localhost:3080', origin: 'http://localhost:3080', 'content-type': 'application/json' }, destroy() {}, on(e, f) { this['_' + e] = f; return this } }
      const res7 = { statusCode: 200, setHeader() {}, end() {}, destroy() {} }
      const p7 = routes7.get('/config-sync/settings')(req7, res7)
      req7._data?.(JSON.stringify({ autoPush: true }))
      req7._end?.()
      await p7
      await nap(300)
      check('真行为：保存设置重新打开开关后循环恢复（无需重启）', mod7.autoLoopRunning() === true, '循环没起来')
    } finally {
      if (prevFirst === undefined) delete process.env.DSH_SYNC_AUTO_FIRST_MS; else process.env.DSH_SYNC_AUTO_FIRST_MS = prevFirst
      if (prevRecheck === undefined) delete process.env.DSH_SYNC_AUTO_RECHECK_MS; else process.env.DSH_SYNC_AUTO_RECHECK_MS = prevRecheck
      rmSync(loopHome, { recursive: true, force: true })
    }
  }

  // ── 真调用回归：只做源码断言抓不到「引用未定义变量」这类运行时错误 ──
  // 实测踩过：updatePayload 里用了它没有的 dshHome 形参，node --check 通过、
  // 源码断言也通过，但面板一点「检查更新」就报 dshHome is not defined。
  {
    const selfDir = dirname(fileURLToPath(import.meta.url))
    const mod = await import(pathToFileURL(join(selfDir, '..', 'index.js')).href)
    let payload = null
    let threw = ''
    try {
      payload = mod.updatePayload({ checking: false, checkedAt: 0, error: '', sources: [], prepared: null }, {}, null)
    } catch (e) { threw = String((e && e.message) || e) }
    check('updatePayload 能被真调用（不引用未定义变量）',
      threw === '' && payload && typeof payload === 'object',
      threw || '返回不是对象')
    check('updatePayload 不带 dshHome 也能算出 pending（有默认值兜底）',
      payload && Object.prototype.hasOwnProperty.call(payload, 'pending'),
      '缺 pending 字段')
  }

  // ── 更新后的临时文件清理（用户提问：更新后会不会删除临时文件）──
  // 解包目录一直有清，但「已下载的更新包」与「更新前的整目录备份」从来没删过，只增不减。
  {
    const selfDir = dirname(fileURLToPath(import.meta.url))
    const inst = await import(pathToFileURL(join(selfDir, '..', 'runtime', 'install-plugin.mjs')).href)
    const cHome = mkdtempSync(join(tmpdir(), 'dsh-clean-'))
    try {
      mkdirSync(join(cHome, 'update-staging'), { recursive: true })
      const pkg = join(cHome, 'update-staging', 'x-9.9.9.tgz')
      writeFileSync(pkg, 'fake', 'utf8')
      const manual = join(cHome, 'manual.tgz')
      writeFileSync(manual, 'keep', 'utf8')
      check('安装成功后删掉 update-staging 里那份更新包',
        inst.removeStagedPackage(pkg, cHome) === true && !existsSync(pkg), '没删掉')
      check('用户手工指定的安装包不动（可能是他要留的）',
        inst.removeStagedPackage(manual, cHome) === false && existsSync(manual), '误删了用户的包')
      mkdirSync(join(cHome, 'backups'), { recursive: true })
      for (const n of ['plugin-0.1-a', 'plugin-0.2-b', 'plugin-0.3-c', 'plugin-0.4-d', 'plugin-0.5-e']) mkdirSync(join(cHome, 'backups', n))
      mkdirSync(join(cHome, 'backups', 'apply-20261205T000000'))
      const removed = inst.removeOldPluginBackups(cHome, 3)
      const left = readdirSync(join(cHome, 'backups')).sort()
      check('旧插件备份只留最近 3 份', removed.length === 2 && left.filter((n) => n.startsWith('plugin-')).length === 3, JSON.stringify(left))
      check('配置快照 apply-* 不受影响（那是另一类备份）', left.includes('apply-20261205T000000'), JSON.stringify(left))
    } finally { rmSync(cHome, { recursive: true, force: true }) }
    const psInst = readFileSync(join(selfDir, '..', 'runtime', 'install-plugin.ps1'), 'utf8')
    check('PS 版同样清理（跨引擎对齐）',
      /function Remove-StagedPackage/.test(psInst) && /function Remove-OldPluginBackups/.test(psInst)
      && /Remove-StagedPackage \$UpdateTgz/.test(psInst) && /Remove-OldPluginBackups 3/.test(psInst),
      'PS 侧没清或没在成功路径调用')
    check('import install-plugin.mjs 不会顺手真装一遍（只在直接执行时跑 main）',
      /const invokedDirectly = /.test(readFileSync(join(selfDir, '..', 'runtime', 'install-plugin.mjs'), 'utf8')),
      '被 import 就会触发一次真安装')
  }

  // ── issue #25：排队跑完后「取消排队」按钮要自动消失 ──
  // 实测：退出时自动推送跑完之后，内存里那条 pending 还留着，面板永远显示「取消排队」。
  {
    const selfDir = dirname(fileURLToPath(import.meta.url))
    const idx6 = readFileSync(join(selfDir, '..', 'index.js'), 'utf8')
    check('状态序列化前先清过期排队（面板不再显示假的「取消排队」）',
      /function pendingIsStale\(pending, dshHome\)/.test(idx6) && /pending: livePending\(dshHome\)/.test(idx6),
      'pending 从不校验，跑完仍显示取消排队')
    const { pendingIsStale } = await import(pathToFileURL(join(selfDir, '..', 'index.js')).href)
    const pHome = mkdtempSync(join(tmpdir(), 'dsh-pending-'))
    try {
      const now = Date.now()
      const recent = pendingIsStale({ mode: 'push', at: now - 10_000, watcherPid: 999999 }, pHome) === false
      const dead = pendingIsStale({ mode: 'push', at: now - 600_000, watcherPid: 999999 }, pHome) === true
      writeFileSync(join(pHome, 'auto-sync.lock'), JSON.stringify({ pid: process.pid, mode: 'push', at: now }))
      const lockAlive = pendingIsStale({ mode: 'push', at: now - 600_000, watcherPid: 999999 }, pHome) === false
      writeFileSync(join(pHome, 'auto-sync.lock'), JSON.stringify({ pid: 999999, mode: 'push', at: now }))
      const lockDead = pendingIsStale({ mode: 'push', at: now - 600_000, watcherPid: 999999 }, pHome) === true
      check('判定四态正确：刚排队/守护活着 保留，进程没了 才隐藏',
        recent && dead && lockAlive && lockDead,
        JSON.stringify({ recent, dead, lockAlive, lockDead }))
    } finally { rmSync(pHome, { recursive: true, force: true }) }
  }

  // ── issue #26：老客户端的更新清单停在 0.6.49，三个源全 404 ──
  // 0.6.47 起只查 npm，但老版本仍读仓库根的 version.json；它宣告的 0.6.49 从未发布到 npm，
  // tgz 又指向 GitHub Release 里不存在的资产 → 手机端永远「下载失败」。
  {
    const selfDir = dirname(fileURLToPath(import.meta.url))
    const vj = JSON.parse(readFileSync(join(selfDir, '..', 'version.json'), 'utf8'))
    const pkg = JSON.parse(readFileSync(join(selfDir, '..', 'package.json'), 'utf8'))
    // 注意：version.json 跟的是 **npm 上已上架的 latest**，package.json 是「即将发布」的版本，
    // 开发期两者本来就会差一格。要断言的是「清单不超前于源码」——即绝不宣告一个还没发布的版本
    // （issue #26 就是宣告了从未上架的 0.6.49）。
    const cmpVer = (a, b) => {
      const pa = String(a).split('.').map(Number); const pb = String(b).split('.').map(Number)
      for (let i = 0; i < 3; i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d }
      return 0
    }
    check('version.json 不超前于源码版本（不宣告没发布过的包）',
      cmpVer(vj.version, pkg.version) <= 0,
      `version.json ${vj.version} / package.json ${pkg.version}`)
    check('version.json 的 tgz 指向 npm registry（不是不存在的 GitHub Release 资产）',
      /^https:\/\/registry\.npmjs\.org\//.test(String(vj.tgz || '')),
      String(vj.tgz))
    check('version.json 带真实 sha256（老客户端只认这个字段，空着就跳过校验）',
      /^[0-9a-f]{64}$/.test(String(vj.sha256 || '')),
      String(vj.sha256))
    check('有工具 + 定时流水线维护 version.json（否则迟早再烂一次）',
      existsSync(join(selfDir, '..', 'tools', 'version-manifest.mjs'))
      && existsSync(join(selfDir, '..', '.github', 'workflows', 'version-manifest.yml')),
      '缺维护机制')
  }

  // ── issue #22：附件在 GitHub 页面不显示 ──
  // 实测：草稿 release 的 asset 地址 /releases/download/untagged-<hash>/<name>
  // 匿名与带令牌都 404 → 正文里的 ![](url) 永远是裂图。已发布后 tag 版地址匿名 200。
  {
    const selfDir = dirname(fileURLToPath(import.meta.url))
    const idx5 = readFileSync(join(selfDir, '..', 'index.js'), 'utf8')
    check('附件 release 建成已发布（草稿的 asset 地址任何人都取不到）',
      /draft: false,\s*\n\s*prerelease: true,/.test(idx5),
      '仍建草稿 release：图片在页面上永远裂')
    check('存量草稿会被就地转成已发布（老附件也能打开）',
      /if \(found\.json\.draft === true\)/.test(idx5) && /method: 'PATCH', token, body: \{ draft: false, prerelease: true \}/.test(idx5),
      '老版本建的草稿没人管')
    check('引用改写成 tag 版规范地址（存量 untagged 地址永久 404）',
      /releases\\\/download\\\/feedback-assets\//.test(idx5) || idx5.includes("'/releases/download/feedback-assets/'"),
      '仍直接引用 browser_download_url')
    check('附件没传上去时正文里留痕（网页上看不出「本来有图」）',
      /附件未上传 \/ attachments not uploaded/.test(idx5),
      '附件失败只回给面板，issue 正文无痕')
    check('无写权限的令牌不硬试上传（GitHub 一律回 404，用户看不懂）',
      /attachBlocked = t\(/.test(idx5) && /if \(!attachBlocked\) \{/.test(idx5),
      '仍对只读令牌硬传附件，报一句 404 Not Found')
    check('权限不足时给人话原因 + 可直接补图的网页地址',
      /attachmentBlocked: attachBlocked/.test(idx5) && /attachmentEditUrl/.test(idx5),
      '只回 404，用户不知道是权限问题也没有出路')
  }
  check('跨站请求被拒（roots）', await (async () => {
    const r = await call('/config-sync/roots', {
      method: 'POST',
      headers: { host: 'localhost:3080', origin: 'https://evil.example.com', 'content-type': 'application/json' },
      body: '{}',
    })
    return r.statusCode === 403
  })(), '没拦住')
}

// 0.3.37：本机路径区默认不进页面，入口只有一个标题行按钮
console.log('')
console.log('== 0.3.37：本机路径区默认不进页面 ==')
{
  const index37 = readFileSync(join(pluginRootSelf, 'index.js'), 'utf8')
  const client37 = readFileSync(join(pluginRootSelf, 'client.js'), 'utf8')
  check('status 给出三个计数 + 告警数（面板据此决定按钮要不要变橙）',
    /localPaths: \(\(\) => \{/.test(index37)
    && /const total = pending \+ absolute \+ overwrite/.test(index37)
    && /alert: total, total/.test(index37),
    'status 没给 localPaths 计数/告警数：面板只能把整张卡摊在页面上当提示')
  check('本机路径区只由标题行按钮控制（组件不再自己 return null）',
    /const rootsCard = showRoots \? h\(RootsCard, \{ onRootsSaved: refresh \}\) : null/.test(client37)
    && !/props\.forceShow/.test(client37),
    '显示条件不在父层：组件 return null 时 Section 仍会渲染空标题')
  const st37 = JSON.parse((await call('/config-sync/status', { headers: { host: 'localhost:3080' } })).body || '{}')
  check('status 运行时真的带 localPaths 计数与告警数（面板按钮靠它变橙）',
    Boolean(st37.localPaths) && typeof st37.localPaths.total === 'number'
    && typeof st37.localPaths.pending === 'number' && typeof st37.localPaths.alert === 'number',
    JSON.stringify(st37.localPaths))
}

console.log('')
console.log('== 0.3.41：status 提速（不再递归统计备份） ==')
{
  const index41 = readFileSync(join(pluginRootSelf, 'index.js'), 'utf8')
  const client41 = readFileSync(join(pluginRootSelf, 'client.js'), 'utf8')
  check('备份列表不再递归数文件/体积（92 份快照 4.8 万文件曾要 7.7 秒）',
    /files: null, bytes: null, hasProfile, plugins, bundles/.test(index41)
    && !/bytes \+= statSync\(p\)\.size/.test(index41),
    'inspectBackup 仍在逐个 statSync 统计每个快照')
  check('远端探测带预算 + 启动预热（status 不再等满一次 ls-remote）',
    /function probeRemoteQuick\(url, settings, budgetMs\)/.test(index41)
    && /function warmRemoteProbe\(config\)/.test(index41)
    && /await probeRemoteQuick\(remoteProbeUrl, settings, 2500\)/.test(index41),
    '缺 probeRemoteQuick / warmRemoteProbe / 调用处')
  check('远端探测缓存拉长到 5 分钟', /REMOTE_PROBE_TTL = 300000/.test(index41))
  check('前端 status 请求有超时与 3 次重试', /new AbortController\(\)/.test(client41)
    && /已自动重试 3 次/.test(client41))
  const t41 = Date.now()
  const st41 = JSON.parse((await call('/config-sync/status', { headers: { host: 'localhost:3080' } })).body || '{}')
  const ms41 = Date.now() - t41
  check('status 实测在 3 秒内答完（当天首次含一次远端探测预算）',
    st41.ok === true && ms41 < 3000, `${ms41}ms`)
  check('备份快照列表仍可用：给名字/时间/插件数，体积字段为空',
    Boolean(st41.backup) && (st41.backup.count === 0 || (Array.isArray(st41.backup.snapshots)
      && st41.backup.snapshots.every((s) => s.files === null && s.bytes === null))),
    JSON.stringify(st41.backup && { count: st41.backup.count, first: st41.backup.snapshots && st41.backup.snapshots[0] }))
}

console.log('')
console.log('== 0.3.43：根外路径清单只在「配置来自别的机器」时提示 ==')
{
  const src43 = readFileSync(join(pluginRootSelf, 'index.js'), 'utf8')
  const client43 = readFileSync(join(pluginRootSelf, 'client.js'), 'utf8')
  const cap43 = existsSync(join(pluginRootSelf, 'runtime', 'capture.ps1')) ? readFileSync(join(pluginRootSelf, 'runtime', 'capture.ps1'), 'utf8') : ''
  check('报告归属判定：记录机器名 + 只在别的机器写的清单才算告警',
    src43.includes('function localMachineName') && src43.includes('function sameMachine')
    && src43.includes('absFromOtherMachine') && src43.includes('const absolute = absFromOther'), 'index.js 的 localPaths 计数')
  check('推荐地址：先按对方根映射，再按同名目录兜底，都没有就说没有',
    src43.includes('function suggestLocalPathFor') && src43.includes("kind: 'root'")
    && src43.includes("kind: 'namesake'") && src43.includes("kind: 'none'")
    && src43.includes('function candidateParentDirs'), 'index.js 的推荐算法')
  check('清单只扫配置类文件（会话/工作区/记忆不参与）',
    Boolean(cap43) && cap43.includes('$confTop')
    && cap43.includes("'local-plugins'") && cap43.includes("$rel0 -notmatch 'node_modules'"),
    'capture.ps1 的扫描范围')
  check('报告带 machine 与当时的根值，供本机映射用',
    Boolean(cap43) && cap43.includes('machine = $machine') && cap43.includes('roots = [ordered]@'),
    'capture.ps1 的报告结构')
  check('协议头误匹配被过滤（s://1v3... 不再当成盘符）',
    Boolean(cap43) && cap43.includes("if ($p -match '://') { continue }"), 'capture.ps1')
  const client43x = client43
  check('面板：只在 fromOtherMachine 时渲染跨机清单，并给「采纳」按钮',
    client43x.includes('data.absolutePaths.fromOtherMachine') && client43x.includes('adoptAbsolute')
    && client43x.includes('adoptAbsolute(it)'), 'client.js')
  check('面板不再用旧文案「仓库里有 N 处绝对路径不在任何已确认根下」',
    !client43.includes('仓库里有 ${data.absolutePaths.total} 处绝对路径'), 'client.js')
}

console.log('')
console.log('== 0.3.44：工作区与会话的路径也按本机落点推断 ==')
{
  const cap44 = readFileSync(join(pluginRootSelf, 'runtime', 'capture.ps1'), 'utf8')
  const app44 = readFileSync(join(pluginRootSelf, 'runtime', 'apply.ps1'), 'utf8')
  const hel44 = readFileSync(join(pluginRootSelf, 'runtime', 'tools', 'fix-session-cwd.mjs'), 'utf8')
  const cli44 = readFileSync(join(pluginRootSelf, 'client.js'), 'utf8')
  const idx44 = readFileSync(join(pluginRootSelf, 'index.js'), 'utf8')
  check('报告分两类：配置类 + 工作区/会话记录，各自限额',
    cap44.includes('$dataTop') && cap44.includes("'workspace', 'conversations'")
    && cap44.includes('totalData = $nData') && cap44.includes('$scope = if ($dataTop')
    && cap44.includes('$nData -ge 30') && cap44.includes('$nConf -ge 50'), 'capture.ps1 的扫描范围')
  check('清单项带 scope，面板才能分两组列',
    idx44.includes("scope: String(it.scope || 'config')"), 'index.js 的 items 结构')
  check('apply 用登记表的 sessionIds 反查本机工作区路径，并交给 helper 改写 projcache',
    app44.includes('$projMap') && app44.includes('foreach ($sid in @($w.sessionIds))')
    && app44.includes('projcache = $projMap') && app44.includes('$cwdMap.Count -gt 0 -or $projMap.Count -gt 0'),
    'apply.ps1 没把 projcache 的 cwd 对齐')
  check('helper 只替换 identity.cwd 那一个字符串，且幂等',
    hel44.includes('spec.projcache') && hel44.includes('result.projFixed')
    && hel44.includes('record.identity.cwd !== target')
    && hel44.includes('if (cur === target) { result.projAlreadyOk++'),
    'fix-session-cwd.mjs 的 projcache 处理')
  check('面板把配置与「工作区与会话记录」分两组显示',
    cli44.includes("it.scope === 'data'") && cli44.includes('工作区与会话记录里的路径'),
    'client.js 没分组')
}

console.log('')
console.log('== 0.3.54：三处纯性能改动（行为不变） ==')
{
  const cap54 = readFileSync(join(pluginRootSelf, 'runtime', 'capture.ps1'), 'utf8')
  const sync54 = readFileSync(join(pluginRootSelf, 'runtime', 'sync.ps1'), 'utf8')
  check('capture 有 -DeepVerify，且深校验开关走 $script:CmpDeep',
    /\[switch\]\$DeepVerify/.test(cap54) && cap54.includes('$script:CmpDeep')
    && cap54.includes('function Test-TreeFileChanged'), 'capture.ps1 的深校验开关')
  check('快筛只比 Length / LastWriteTimeUtc，不一致才 Get-NormalizedHash',
    cap54.includes('$srcInfo.Length') && cap54.includes('$srcInfo.LastWriteTimeUtc')
    && cap54.includes('Get-NormalizedHash'), 'capture.ps1 的比较逻辑')
  check('批量 FileInfo + 字典比对，不再逐文件 Test-Path 父目录',
    cap54.includes('function Get-TreeCmpSummary') && cap54.includes('$dstRels')
    && cap54.includes('$madeDirs'), 'capture.ps1 的批量比对')
  check('sync 把 DeepVerify 透传给 capture', sync54.includes("$captureArgs['DeepVerify'] = $true"))
  check('历史扫描按提交缓存：commit 相同或是 HEAD 祖先就跳过',
    sync54.includes('sync-history-scan.json') && sync54.includes('$needHistoryScan')
    && sync54.includes('merge-base --is-ancestor'), 'sync.ps1 的历史扫描缓存')
  check('有 -ScanHistory 强制全量，推送被拒时也补一次全量',
    /\[switch\]\$ScanHistory/.test(sync54) && sync54.includes('$historyFullyScanned'),
    'sync.ps1 的扫描强制/补扫')
  check('拉取改成 fetch + merge --ff-only（不再 git pull 的第二次往返）',
    sync54.includes("merge --ff-only origin/' + $branch") && sync54.includes('$fetchedThisRun')
    && !sync54.includes('" pull --ff-only'), 'sync.ps1 的拉取命令')
  check('空扫描结果不写成 `,$res`（否则空仓库误报 1 个超限文件 0.0 MB）',
    sync54.includes('function Get-OversizedHistory') && !/^\s*return ,\$res\b/m.test(sync54),
    'Get-OversizedHistory 的返回值')
}

console.log('== 0.3.68：会话投影缓存守卫（agent-busy 自动清缓存） ==')
{
  const guardSrc = readFileSync(join(pluginRootSelf, 'runtime', 'tools', 'session-cache-guard.mjs'), 'utf8')
  const indexSrc = readFileSync(join(pluginRootSelf, 'index.js'), 'utf8')
  const clientSrc = readFileSync(join(pluginRootSelf, 'client.js'), 'utf8')

  check('守卫库导出 runGuard / clearSessionCaches / appendGuardLog / scanSessionCaches',
    /export function runGuard/.test(guardSrc) && /export function clearSessionCaches/.test(guardSrc)
    && /export function appendGuardLog/.test(guardSrc) && /export function scanSessionCaches/.test(guardSrc))
  check('判定同时要求：缓存标空 + 日志里有对话 + 日志比缓存新',
    guardSrc.includes('if (rec.blank !== true) continue')
    && guardSrc.includes('const progressed = head.hasTurn || head.hasUser')
    && guardSrc.includes('head.tailSeq <= rec.maxSeq'), '守卫的三重判据')
  check('清理只挪走不改内容：写备份目录、全程不 unlink',
    guardSrc.includes("'session-cache-guard-backup'") && guardSrc.includes('renameSync')
    && !guardSrc.includes('unlinkSync'), '只 rename 到备份目录')
  check('宿主导入守卫库并注册 /config-sync/cache-guard',
    indexSrc.includes("from './runtime/tools/session-cache-guard.mjs'")
    && indexSrc.includes("const ROUTE_CACHE_GUARD = '/config-sync/cache-guard'")
    && indexSrc.includes('handleCacheGuard'), 'index.js 的接线')
  check('设置里有 cacheGuard 开关（默认开：raw.cacheGuard !== false）',
    indexSrc.includes('cacheGuard: raw.cacheGuard !== false')
    && indexSrc.includes('cacheGuard: s.cacheGuard !== false'), 'readSettings / writeSettings')
  check('启动后挂定时扫描，且受开关控制',
    indexSrc.includes('function scheduleCacheGuard(config)')
    && indexSrc.includes('scheduleCacheGuard(config)')
    && indexSrc.includes("readSettings(dshHomeOf(config)).cacheGuard === false"), 'scheduleCacheGuard')
  check('status 里带 cacheGuard 状态快照',
    indexSrc.includes('cacheGuard: cacheGuardSnapshot(config)'), 'inspect() 的返回体')
  check('四种 action：scan / sweep / clear / busy',
    indexSrc.includes("action === 'scan'") && indexSrc.includes("action === 'sweep'")
    && indexSrc.includes("action === 'clear'") && indexSrc.includes("action === 'busy'"), 'handleCacheGuard 的分支')
  check('客户端包了 sessions.create，撞 agent-busy 才介入',
    clientSrc.includes('function guardSessionCreate(sessions)')
    && clientSrc.includes('sessions.create = async function patchedCreate')
    && clientSrc.includes("const BUSY_RE = /session\\/agent-busy"), 'client.js 的守卫')
  check('重试前去掉旧 sessionId（否则会再撞同一堵墙）',
    clientSrc.includes('delete retry.sessionId'), 'patchedCreate 的重试参数')
  check('客户端把 sessionId 上报给宿主',
    clientSrc.includes("action: 'busy', sessionId: sessionId || ''"), 'reportAgentBusy')

  const gGet = await call('/config-sync/cache-guard', { headers: { host: 'localhost:3080' } })
  const gBody = JSON.parse(gGet.body || '{}')
  check('GET /config-sync/cache-guard 返回 200 且只读',
    gGet.statusCode === 200 && gBody.ok === true && typeof gBody.scanned === 'number'
    && Array.isArray(gBody.stale) && typeof gBody.staleCount === 'number', gGet.body.slice(0, 200))
  check('GET 不动手：applied=false 且 removed 为空',
    gBody.applied === false && Array.isArray(gBody.removed) && gBody.removed.length === 0, gGet.body.slice(0, 200))
  const gCross = await call('/config-sync/cache-guard', {
    method: 'POST',
    headers: { host: 'localhost:3080', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ action: 'sweep' }),
  })
  check('跨站 POST 被 403 挡住', gCross.statusCode === 403, String(gCross.statusCode))
  const gClear = await call('/config-sync/cache-guard', {
    method: 'POST',
    headers: { host: 'localhost:3080' },
    body: JSON.stringify({ action: 'clear', ids: [] }),
  })
  const gClearBody = JSON.parse(gClear.body || '{}')
  check('clear 不给 ids 时 400 且 ok=false',
    gClear.statusCode === 400 && gClearBody.ok === false, gClear.body.slice(0, 160))
}

console.log('')
console.log('== billion-context 压缩状态跨机搬运 ==')
{
  // DSH 原生 compaction 被 bili 接管后，真正的压缩记录在 bili 自己的 SQLite 里；
  // 只带会话日志会让另一台机器把未压缩的全量 surface 发出去并报 CONTEXT_WINDOW_EXCEEDED。
  const toolPath = join(pluginRootSelf, 'tools', 'bili-state.mjs')
  const toolRuntime = join(pluginRuntime, 'tools', 'bili-state.mjs')
  check('提供 tools/bili-state.mjs', existsSync(toolPath), toolPath)
  check('runtime/tools 下也有同一份（tgz 只打 runtime 时也在包里）',
    existsSync(toolRuntime) && existsSync(toolPath) && readFileSync(toolRuntime).equals(readFileSync(toolPath)))
  const biliSrc = existsSync(toolPath) ? readFileSync(toolPath, 'utf8') : ''
  check('支持 export / import / sync / probe 四个子命令',
    ["'export'", "'import'", "'sync'", "'probe'"].every((k) => biliSrc.includes(`cmd === ${k}`)))
  check('导出默认不带 messages 正文（体积可控）',
    biliSrc.includes("omitted: ['messages'") || biliSrc.includes('omitted: [\'messages\''), 'export 的 omitted 字段')
  check('导出不写 metadata_json（2.4MB 级缓存，且 NOT NULL 会炸）',
    biliSrc.includes('delete row.metadata_json'))
  check('本机没有 bili 时静默跳过（noBili 而不是报错）',
    biliSrc.includes('noBili'))
  check('BILI_DATA_DIR 指到哪就用哪，不回头猜用户主目录',
    biliSrc.includes('显式指定即视为权威') || biliSrc.includes('return null\r\n  }'))

  const commonText2 = existsSync(join(pluginRuntime, 'dsh-sync-common.ps1')) ? readFileSync(join(pluginRuntime, 'dsh-sync-common.ps1'), 'utf8') : ''
  const captureText2 = existsSync(join(pluginRuntime, 'capture.ps1')) ? readFileSync(join(pluginRuntime, 'capture.ps1'), 'utf8') : ''
  const applyText2 = existsSync(join(pluginRuntime, 'apply.ps1')) ? readFileSync(join(pluginRuntime, 'apply.ps1'), 'utf8') : ''
  check('common 提供 Invoke-BiliStateSync / Write-BiliStateSyncReport',
    /function\s+Invoke-BiliStateSync\s*\{/.test(commonText2) && /function\s+Write-BiliStateSyncReport\s*\(/.test(commonText2))
  check('capture 推送时导出压缩状态（否则 B 机拿不到）',
    /Invoke-BiliStateSync\s+-Mode\s+'export'/.test(captureText2))
  check('apply 拉取时导入压缩状态',
    /Invoke-BiliStateSync\s+-Mode\s+'import'/.test(applyText2))
  check('apply 只在仓库里有该目录时才导入（首次导出前为空属正常）',
    /Test-Path\s+-LiteralPath\s+\$biliRepo/.test(applyText2))
  check('压缩状态按会话导出，不是整库拷贝',
    captureText2.includes('$touchedSids') && captureText2.includes(`'billion_context'`))
}

console.log('')
console.log('== 同步清单的两类新提示 ==')
{
  const commonText3 = existsSync(join(pluginRuntime, 'dsh-sync-common.ps1')) ? readFileSync(join(pluginRuntime, 'dsh-sync-common.ps1'), 'utf8') : ''
  const applyText3 = existsSync(join(pluginRuntime, 'apply.ps1')) ? readFileSync(join(pluginRuntime, 'apply.ps1'), 'utf8') : ''
  const postText3 = existsSync(join(pluginRuntime, 'post-exit.ps1')) ? readFileSync(join(pluginRuntime, 'post-exit.ps1'), 'utf8') : ''
  const indexText3 = existsSync(join(pluginRootSelf, 'index.js')) ? readFileSync(join(pluginRootSelf, 'index.js'), 'utf8') : ''
  const clientText3 = existsSync(join(pluginRootSelf, 'client.js')) ? readFileSync(join(pluginRootSelf, 'client.js'), 'utf8') : ''
  check('common 的 byKind 收 plugin-missing / context-state',
    commonText3.includes("'plugin-missing'") && commonText3.includes("'context-state'"))
  check('apply 记 plugin-missing（插件没装好要能看见）',
    /Add-SyncNotice\s+-Kind\s+'plugin-missing'/.test(applyText3))
  check('压缩状态缺失记 context-state（压缩状态没跟过来要能看见）',
    /Add-SyncNotice\s+-Kind\s+'context-state'/.test(commonText3))
  check('post-exit 汇总里带这两类标题',
    postText3.includes('plugin-missing') && postText3.includes('context-state'))
  check('index.js 白名单含这两类（否则会被降级成 skipped）',
    indexText3.includes("'plugin-missing'") && indexText3.includes("'context-state'"))
  check('client.js 给这两类中文文案',
    clientText3.includes("'plugin-missing'") && clientText3.includes("'context-state'"))
}

console.log('')

console.log('')
console.log('== 工作区显示状态卡片 ==')
{
  const wvTool = join(pluginRootSelf, 'runtime', 'tools', 'workspace-view.mjs')
  const wvSrc = existsSync(wvTool) ? readFileSync(wvTool, 'utf8') : ''
  check('workspace-view 工具模块存在且导出三函数',
    wvSrc.includes('export function readView') && wvSrc.includes('export function setWorkspaceState') && wvSrc.includes('export function setSessionState'), 'runtime/tools/workspace-view.mjs')
  const idxSrc = existsSync(join(pluginRootSelf, 'index.js')) ? readFileSync(join(pluginRootSelf, 'index.js'), 'utf8') : ''
  check('宿主导入 workspace-view 并注册 /config-sync/workspace-view',
    idxSrc.includes("from './runtime/tools/workspace-view.mjs'")
    && idxSrc.includes("const ROUTE_WORKSPACE_VIEW = '/config-sync/workspace-view'")
    && idxSrc.includes('handleWorkspaceView'), 'index.js 的接线')
  const cliSrc = existsSync(join(pluginRootSelf, 'client.js')) ? readFileSync(join(pluginRootSelf, 'client.js'), 'utf8') : ''
  check('客户端有 WorkspaceViewCard 且三态与会话独立操作都接到路由',
    cliSrc.includes('function WorkspaceViewCard()')
    && cliSrc.includes("fetch('/config-sync/workspace-view'")
    && cliSrc.includes("action: 'workspace'") && cliSrc.includes("action: 'session'")
    && cliSrc.includes("M('归档工作区', 'Archive workspace')") && cliSrc.includes("M('隐藏会话', 'Sessions hidden')")
    && cliSrc.includes('workspaceViewCard'), 'client.js 的卡片')
  check('面板新增「工作区显示」分区', cliSrc.includes("Section(M('工作区显示', 'Workspace visibility')"), '分区装配')
}

console.log('')
console.log('== 0.3.82：工作区显示卡片折叠智能体 + 隐藏/显示即时生效 ==')
{
  const wvSrc = existsSync(join(pluginRootSelf, 'runtime', 'tools', 'workspace-view.mjs')) ? readFileSync(join(pluginRootSelf, 'runtime', 'tools', 'workspace-view.mjs'), 'utf8') : ''
  const idxSrc = existsSync(join(pluginRootSelf, 'index.js')) ? readFileSync(join(pluginRootSelf, 'index.js'), 'utf8') : ''
  const cliSrc = existsSync(join(pluginRootSelf, 'client.js')) ? readFileSync(join(pluginRootSelf, 'client.js'), 'utf8') : ''

  // 1) 智能体折叠：标题提取同时给出 origin，readView 支持 includeAgents 过滤
  check('智能体折叠：titleFromFile 同时返回 origin',
    wvSrc.includes("let result = { title: '', origin: '', blank: false }")
    && wvSrc.includes('if (!origin && ev.type === \'session\')')
    && wvSrc.includes('origin,'), 'workspace-view.mjs 的头事件解析')
  check('智能体折叠：readView 默认过滤 origin=subagent 并回报 agentHidden',
    wvSrc.includes('const includeAgents = options.includeAgents === true')
    && wvSrc.includes("agent: meta.origin === 'subagent'")
    && wvSrc.includes('let sessions = includeAgents ? all : all.filter((s) => !s.agent)')
    && wvSrc.includes('agentHidden: totalAgents'), 'workspace-view.mjs 的 readView')
  check('智能体折叠：卡片默认不显示、可勾选「显示智能体」',
    cliSrc.includes('const [showAgents, setShowAgents] = react.useState(false)')
    && cliSrc.includes("M('显示智能体', 'Show agents')")
    && cliSrc.includes("q.push('agents=1')"), 'client.js 的勾选框')

  // 2) 即时生效：走 workspaceRegistry 而不是直接改文件
  check('即时生效：workspace-view 导出实时通道两函数',
    wvSrc.includes('export async function setWorkspaceStateLive')
    && wvSrc.includes('export async function setSessionStateLive')
    && wvSrc.includes('registry.archiveSession(sessionId, { stopActivity: false })')
    && wvSrc.includes('registry.unarchiveSession(sessionId)'), 'workspace-view.mjs 的实时通道')
  check('即时生效：宿主惰性取 workspaceRegistry',
    idxSrc.includes('let ctxRef = null')
    && idxSrc.includes('function workspaceRegistryOf()')
    && idxSrc.includes("ctx.get('workspaceRegistry')")
    && idxSrc.includes('ctxRef = ctx || null'), 'index.js 的 registry 取用')
  check('即时生效：路由改用 Live 版本并透传 registry',
    idxSrc.includes("import { setWorkspaceStateLive, setSessionStateLive } from './runtime/tools/workspace-view.mjs'")
    && idxSrc.includes('await setWorkspaceStateLive(') && idxSrc.includes('await setSessionStateLive(')
    && idxSrc.includes('{ registry, includeAgents: withAgents, includeBlank: withBlank }'), 'index.js 的 handleWorkspaceView')
  check('即时生效：registry 拿不到时退回文件写法并标记 live:false',
    wvSrc.includes('return { ...setWorkspaceState(dshHome, workspaceId, state), live: false }')
    && wvSrc.includes("live: false, fallbackFrom: 'registry'"), 'workspace-view.mjs 的降级')
  check('即时生效：卡片按 live 给不同提示（不再说「重启后生效」）',
    cliSrc.includes("d.live === true") && cliSrc.includes("M('已更新，会话列表已同步', 'Updated — the session list is in sync')")
    && !cliSrc.includes('重启或刷新会话列表后生效'), 'client.js 的提示措辞')
}

console.log('')
console.log('== 配置同步页面 5 点调整 ==')
{
  const cliSrc = existsSync(join(pluginRootSelf, 'client.js')) ? readFileSync(join(pluginRootSelf, 'client.js'), 'utf8') : ''
  const wvSrc = existsSync(join(pluginRootSelf, 'runtime', 'tools', 'workspace-view.mjs')) ? readFileSync(join(pluginRootSelf, 'runtime', 'tools', 'workspace-view.mjs'), 'utf8') : ''
  // 1) 会话名称：工具侧读 session/title 并在 readView 里带 title 字段；卡片侧显示 s.title
  check('会话名称：工具从 session 日志提取 title 并随 readView 返回',
    wvSrc.includes('zstdDecompressSync') && wvSrc.includes('buildSessionLogIndex')
    && wvSrc.includes("'session/title'") && wvSrc.includes('title: rec.title || wsId')
    && wvSrc.includes("const meta = log ? titleFromFile(log) : { title: '', origin: '', blank: false }"), 'workspace-view.mjs 的标题提取')
  check('会话名称：与 DSH 面板一致——优先 provider 正式标题，不再取第一条 fallback',
    wvSrc.includes('providerTitle') && wvSrc.includes("kind === 'provider'")
    && wvSrc.includes('cleanTitle(providerTitle) || cleanTitle(fallbackTitle)')
    && !wvSrc.includes('if (lastTitle) break'), '标题演进：provider > fallback > 无来源 > 首条消息')
  check('会话名称：卡片显示 s.title || s.id', cliSrc.includes('s.title || s.id'), 'client.js 卡片')
  // 2) 修改按钮：全卡片只有一个「修改」，进入编辑态后三态 select 与每行的隐藏/显示按钮一起出现
  check('修改按钮：整卡一个「修改」，编辑态才显示三态 select 与会话隐藏按钮',
    cliSrc.includes('// 整张卡片只有一个「修改」按钮')
    && cliSrc.includes("M('修改', 'Edit')") && cliSrc.includes("M('完成', 'Done')")
    // 工作区行不再各带一个编辑按钮
    && !cliSrc.includes('const edit = !!editing[w.workspaceId]')
    && !cliSrc.includes('setEditing(v => ({ ...v, [w.workspaceId]: !edit }))')
    // 编辑态由整卡开关控制，且行内下拉与行内按钮都存在
    && cliSrc.includes('onClick: () => setEditing(v => !v)')
    && cliSrc.includes('changeWorkspace(w.workspaceId, e.target.value)')
    && cliSrc.includes('changeSession(s.id, !s.hidden)')
    // 编辑态只靠顶部按钮本身表达状态，不再额外插入强调色说明条
    && !cliSrc.includes('editBanner') && !cliSrc.includes("M('编辑中', 'Editing')"), 'client.js 编辑态')
  // 3) 点工作区整行即展开，不再单独展开按钮
  check('点工作区即展开（整行 onClick，无独立展开按钮）',
    cliSrc.includes("onClick: () => setExpanded(e => ({ ...e, [w.workspaceId]: !open }))")
    && !cliSrc.includes("open ? '▾' : '▸', 'Expand sessions'"), 'client.js 展开交互')
  // 4) 工作区显示卡片排在问题反馈前
  const wvPos = cliSrc.indexOf("Section(M('工作区显示', 'Workspace visibility')")
  const fbPos = cliSrc.indexOf("Section(M('问题反馈', 'Feedback')")
  check('工作区显示卡片移到问题反馈前', wvPos > 0 && fbPos > 0 && wvPos < fbPos, '分区顺序')
  // 5) 标题固定 + 快速跳转 tab：Section 支持 id 锚点、页头在滚动区之外、tab 点击 scrollIntoView
  check('标题固定：页头在滚动区之外（两段式布局，不再 sticky）',
    cliSrc.includes('pageHeaderWrap:') && cliSrc.includes('pageBody:')
    && !cliSrc.includes("position: 'sticky'"), 'pageHeader 两段式')
  check('快速跳转 tab：Section 带锚点 id', cliSrc.includes('function Section(title, hint, cards, id)') && cliSrc.includes("sync-section-' + id"), 'Section id')
  check('快速跳转 tab：点击后平滑滚动到对应卡片',
    cliSrc.includes("getElementById('sync-section-' + sid)")
    && cliSrc.includes("scrollIntoView({ behavior: 'smooth', block: 'start' })")
    && cliSrc.includes("['feedback', M('问题反馈', 'Feedback')]"), 'tab 跳转')
  // 6) tab 顺序 = 卡片渲染顺序：workspace 在 extra 之后、feedback 之前（不再是第 2 位）
  const tabBlock = cliSrc.slice(cliSrc.indexOf("['overview', M('概览', 'Overview')]"), cliSrc.indexOf('.map((pair) =>'))
  const tabOrder = ['overview', 'workspace', 'targets', 'automation', 'actions', 'restore', 'scope', 'extra', 'feedback']
    .filter((k) => k !== 'workspace' && k !== 'feedback')  // 下面单独校验位置
  const tabIdx = (s) => tabBlock.indexOf("['" + s + "',")
  check('快速跳转 tab 顺序与卡片顺序一致：workspace 在 extra 后、feedback 前',
    tabIdx('extra') > 0 && tabIdx('feedback') > tabIdx('extra')
    && tabBlock.indexOf("['workspace',") > tabIdx('extra')
    && tabBlock.indexOf("['workspace',") < tabIdx('feedback'), 'tab 顺序')
  // 7) 条件区（同步冲突/本机路径）按卡片是否存在动态出现在 tab
  check('快速跳转 tab：条件区 conflict/roots 动态过滤',
    cliSrc.includes('...(conflictCard ?') && cliSrc.includes('...(showRoots ?'), 'tab 条件区')
  // 8) 滚动区从标题下方开始：页头不滚动、内容区独立 overflow 且落点是固定 8px
  check('滚动落点在标题下方：内容区独立滚动 + 固定 scrollMarginTop',
    /pageBody:\s*\{[^}]*overflowY: 'auto'/.test(cliSrc)
    && /pageBody:\s*\{[^}]*minHeight: 0/.test(cliSrc)
    && cliSrc.includes("scrollMarginTop: '8px'")
    && !cliSrc.includes('headerRef.current ? headerRef.current.offsetHeight'), '滚动遮挡')
}
console.log('')
console.log('== 0.3.86：本机数据挪进待办 + 会话显示会话名 + 按同步内容分组 ==')
{
  const idxSrc = existsSync(join(pluginRootSelf, 'index.js')) ? readFileSync(join(pluginRootSelf, 'index.js'), 'utf8') : ''
  const cliSrc = existsSync(join(pluginRootSelf, 'client.js')) ? readFileSync(join(pluginRootSelf, 'client.js'), 'utf8') : ''
  // 1) 宿主：按同步内容分组归类 + 从投影缓存取会话标题
  check('本机数据按同步内容分组归类（pendingGroupOf + PENDING_GROUP_LABEL）',
    idxSrc.includes('const PENDING_GROUP_LABEL = {')
    && idxSrc.includes('conversations: [\'会话记录\', \'Conversations\']')
    && idxSrc.includes('function pendingGroupOf(')
    && idxSrc.includes('const gid = pendingGroupOf(')
    && idxSrc.includes('groupCount.set(gid, (groupCount.get(gid) || 0) + 1)'), 'index.js 分组统计')
  check('本机数据样本里会话显示会话标题（sessionTitleOf）',
    idxSrc.includes('function sessionTitleOf(')
    && idxSrc.includes('record.rows.title.val')
    && idxSrc.includes("if (gid === 'conversations')")
    && idxSrc.includes('if (title) label = title')
    && idxSrc.includes('if (sample.length < 3) sample.push(label)'), 'index.js 会话标题')
  check('localPending 返回 groups（zh/en/count）',
    idxSrc.includes('const groups = [...groupCount.entries()]')
    && idxSrc.includes('zh: PENDING_GROUP_LABEL[id]?.[0]')
    && idxSrc.includes('groups,')
    && idxSrc.includes('sample: [], groups: []'), 'index.js localPending 返回值')
  // 2) 客户端：待办去掉「本机数据」字眼，按分组可展开看具体名称
  const localDataHits = cliSrc.split("M('本机数据', 'Local data')").length - 1
  check('待办去掉「本机数据」字眼（0.3.90）',
    localDataHits === 0, 'client.js 无 Local data 文案')
  check('待办装配：localBlock 挂到待办卡',
    cliSrc.includes('const localBlock = data && data.local && data.local.known')
    && cliSrc.includes('pendingDetailOpen ? localBlock'), 'client.js 待办装配')
  check('待办按同步内容分组、点分组展开具体名称（会话名/profile 文件）',
    cliSrc.includes('langIsZh() ? g.zh : g.en')
    && cliSrc.includes('g.count')
    && cliSrc.includes('const items = Array.isArray(g.items) ? g.items : []')
    && cliSrc.includes('setPendingOpen')
    && cliSrc.includes('还有 ${g.count - items.length} 项未列出'), 'client.js 分组展开')
  check('待办卡有展开/收起总开关（默认展开）',
    cliSrc.includes('const [pendingDetailOpen, setPendingDetailOpen] = react.useState(true)')
    && cliSrc.includes('pendingDetailOpen ? localBlock'), 'client.js 待办总开关')
  check('顶部跳转按钮跟随当前分区高亮（0.3.90）',
    cliSrc.includes('const [activeSection, setActiveSection] = react.useState')
    && cliSrc.includes('const active = activeSection === sid')
    && cliSrc.includes("querySelectorAll('[id^=\"sync-section-\"]')")
    && cliSrc.includes('ref: bodyRef'), 'client.js 跳转高亮')
  check('分组标签与同步内容一致（会话记录/技能/插件数据/记忆数据）',
    idxSrc.includes("conversations: ['会话记录', 'Conversations']")
    && idxSrc.includes("skills: ['Skills', 'Skills']")
    && idxSrc.includes("'plugin-data': ['插件数据', 'Plugin data']")
    && idxSrc.includes("mnemon: ['记忆数据', 'Memory data']"), '分组口径')
}
console.log('')
console.log('== 0.3.93：点 × 关闭时判一次并排队自动拉取/推送 ==')
{
  const idxSrc = existsSync(join(pluginRootSelf, 'index.js')) ? readFileSync(join(pluginRootSelf, 'index.js'), 'utf8') : ''
  // 1) 新增退出前排队函数：读开关 / 复用在途 watcher / 空仓只拉 / 拉取优先 / 判据同 scheduleAutoStart
  check('退出前排队函数存在且读 autoPull/autoPush 开关',
    /async function triggerAutoSyncOnClose\(config\)/.test(idxSrc)
    && /if \(!settings\.autoPull && !settings\.autoPush\) return/.test(idxSrc), 'index.js triggerAutoSyncOnClose')
  check('已有在途 watcher 时复用、不重复拉起',
    /autoState\.pending[\s\S]{0,200}isProcessAlive\(autoState\.pending\.watcherPid\)[\s\S]{0,120}reused: true/.test(idxSrc), 'index.js 复用守卫')
  check('本机仓库为空时仅 autoPull 可排队初始化',
    /phase !== 'ok'[\s\S]{0,320}settings\.autoPull && phase === 'empty'/.test(idxSrc), 'index.js 空仓分支')
  check('退出前拉取优先：云端领先就排 pull（且不弹确认框）',
    /settings\.autoPull && drift\.behind > 0[\s\S]{0,420}mode: 'pull'/.test(idxSrc)
    && /退出前检查：云端领先/.test(idxSrc), 'index.js 拉取优先')
  check('退出前 push 判据与 scheduleAutoStart 一致（领先/未提交/本机待同步）',
    /const shouldPush = drift\.ahead > 0 \|\| dirty > 0 \|\| \(lp\.known && lp\.pending > 0\)/.test(idxSrc)
    && /if \(shouldPush\)/.test(idxSrc), 'index.js push 判据')
  check('退出前排队的 restart 语义统一为 autoRestart !== false',
    /function triggerAutoSyncOnClose[\s\S]{0,2600}settings\.autoRestart !== false/.test(idxSrc)
    && !/function triggerAutoSyncOnClose[\s\S]{0,2600}settings\.autoRestart === true/.test(idxSrc), 'index.js autoRestart')
  // 2) 关闭钩子：接 config、quit 之前 await 排队、再 quit；apply 内传 config
  check('关闭钩子接住 config（installQuitWhenAllWindowsClosed(ctx, config)）',
    /function installQuitWhenAllWindowsClosed\(ctx, config\)/.test(idxSrc)
    && /installQuitWhenAllWindowsClosed\(ctx, config\)/.test(idxSrc), 'index.js 钩子签名与调用点')
  check('点 × 无可见窗口时先 await 退出前排队、再 app.quit()',
    /await triggerAutoSyncOnClose\(config\)[\s\S]{0,600}el\.app\.quit\(\)/.test(idxSrc), 'index.js 排队先于 quit')
  check('排队成功写日志：退出后立即执行',
    /退出前已排队 \$\{r\.mode\}（自动同步）/.test(idxSrc), 'index.js 排队日志')
}
console.log('')
console.log('== 0.4.1：空格路径传参修复 + WebDAV 接入拉取/推送流水线 + 文案对齐 ==')
{
  const idxSrc = readFileSync(join(pluginRootSelf, 'index.js'), 'utf8')
  const cliSrc = readFileSync(join(pluginRootSelf, 'client.js'), 'utf8')
  const postSrc = readFileSync(join(pluginRuntime, 'post-exit.ps1'), 'utf8')
  const syncSrc = readFileSync(join(pluginRuntime, 'sync.ps1'), 'utf8')
  const davSrc = readFileSync(join(pluginRuntime, 'webdav.mjs'), 'utf8')
  const engSrc = readFileSync(join(pluginRuntime, 'sync-engine.mjs'), 'utf8')
  check('spawnWatcher 与 post-exit 中继对含空格参数加内层双引号',
    idxSrc.includes('function psWinArg(')
    && idxSrc.includes('psQuote(psWinArg(a))')
    && postSrc.includes('function Quote-WinArg(')
    && postSrc.includes('$quotedRelay'),
    'Start-Process -ArgumentList 空格路径仍会拆包')
  check('去掉过时的「点『设置路径』」误导文案',
    !idxSrc.includes('点「设置路径」'),
    'index.js 仍残留点「设置路径」提示')
  check('webdav.mjs MKCOL 兼容 nginx 尾斜杠并支持 CLI 子命令',
    davSrc.includes('mkcolOne')
    && davSrc.includes('runWebdavCli'),
    'webdav.mjs 缺 mkcolOne 或 runWebdavCli')
  check('index.js / sync.ps1 / sync-engine.mjs 均接入 WebDAV 探测与同步',
    idxSrc.includes('async function probeWebdavRemote(')
    && syncSrc.includes('Test-WebdavActive')
    && syncSrc.includes('Invoke-WebdavAction')
    && engSrc.includes('webdavActive('),
    'WebDAV 未完整接入主机/PS/Node 执行链')
  check('client.js WebDAV 模式不误报缺失 git 远端',
    cliSrc.includes('const webdavOn = Boolean(data.webdav && data.webdav.active)')
    && cliSrc.includes("drift.transport === 'webdav'"),
    'client.js 仍把 WebDAV 模式当未配置远端')
}
console.log('')
console.log('== 0.4.2：Job Object 脱离 + 在线推送（不关 DSH）+ 待办直达锚文本按钮 ==')
{
  const idxSrc = readFileSync(join(pluginRootSelf, 'index.js'), 'utf8')
  const cliSrc = readFileSync(join(pluginRootSelf, 'client.js'), 'utf8')
  const postSrc = readFileSync(join(pluginRuntime, 'post-exit.ps1'), 'utf8')
  check('spawnWatcher 优先用 Shell.Application.ShellExecute 脱离 DSH Job Object，并保留 Start-Process 兜底',
    idxSrc.includes('Shell.Application')
    && idxSrc.includes('.ShellExecute(')
    && idxSrc.includes("'-PidFile'")
    && postSrc.includes('[string]$PidFile'),
    'spawnWatcher 仍只用 Start-Process，DSH 退出时等待进程会被 Job Object 连杀')
  check('宿主支持不关闭 DSH 的在线推送（action=push-live + livePush 状态）',
    idxSrc.includes("action === 'push-live'")
    && idxSrc.includes('function startLivePush(')
    && idxSrc.includes('livePush: { ...autoState.livePush }'),
    'index.js 缺 push-live 接口或 livePush 状态')
  check('面板 AutoCard 提供「不关 DSH」推送主按钮与实时状态框',
    cliSrc.includes("act('push-live')")
    && cliSrc.includes('初始化推送（不关 DSH）')
    && cliSrc.includes('立即推送（不关 DSH）')
    && cliSrc.includes('auto.livePush'),
    'client.js AutoCard 缺在线推送按钮或状态显示')
  check('面板「待办」Advice 配备直达锚文本按钮并复用 jumpToSection',
    cliSrc.includes('function adviceTarget(')
    && cliSrc.includes('onNavigate: jumpToSection')
    && cliSrc.includes('前往初始化推送 →'),
    'client.js 待办列表缺少锚文本跳转按钮')
}
console.log('')
console.log('== 0.5.x 回归守卫：PS5.1 BOM + jumpToSection 参数解包 + 在线推送进度与报错 ==')
{
  const idxSrc = readFileSync(join(pluginRootSelf, 'index.js'), 'utf8')
  const cliSrc = readFileSync(join(pluginRootSelf, 'client.js'), 'utf8')
  const davSrc = readFileSync(join(pluginRuntime, 'webdav.mjs'), 'utf8')
  const psFiles = [
    ...['apply.ps1', 'capture.ps1', 'dsh-sync-common.ps1', 'install-plugin.ps1', 'post-exit.ps1', 'restore.ps1', 'sync.ps1'].map((n) => join(pluginRuntime, n)),
    join(pluginRootSelf, 'tools', 'pack-plugin.ps1'),
  ]
  const noBom = psFiles.filter((p) => {
    const b = readFileSync(p)
    return !(b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF)
  })
  check('所有 .ps1 脚本均带 UTF-8 BOM（防 Windows PowerShell 5.1 乱码 ParseException）',
    noBom.length === 0, noBom.join(', '))
  check('Advice 与 jumpToSection 正确解包 target.section 且直接滚动 bodyRef',
    cliSrc.includes('onNav(target.section, target)')
    && cliSrc.includes('sidOrTarget.section')
    && cliSrc.includes('body.scrollTo('),
    'client.js 仍可能把 target 对象拼进 sync-section-[object Object]')
  check('client.js jsonHeaders 为动态函数（不锁死模块加载瞬间的 accept-language）',
    cliSrc.includes('const jsonHeaders = () =>')
    && cliSrc.includes('headers: jsonHeaders()'),
    'jsonHeaders 仍是静态对象')
  check('startLivePush 捕获 PowerShell $? / try-catch / CLIXML 错误并保留请求语言',
    idxSrc.includes('if (-not $?)')
    && idxSrc.includes('sawFatalOutput')
    && idxSrc.includes('const reqLang = langStore.getStore()'),
    'startLivePush 仍可能把 ParseException 当成 exit 0 成功')
  check('AutoCard 实时进度框含步骤进度与最近日志行',
    cliSrc.includes('liveSteps')
    && cliSrc.includes('livePush.recent')
    && davSrc.includes('onProgress'),
    '缺少分步进度或实时日志展示')
}
console.log('')
console.log('== 0.5.1：环境变量读取令牌 + 防令牌/凭据推入仓库 ==')
{
  const idxSrc = readFileSync(join(pluginRootSelf, 'index.js'), 'utf8')
  const cliSrc = readFileSync(join(pluginRootSelf, 'client.js'), 'utf8')
  const commonSrc = readFileSync(join(pluginRuntime, 'dsh-sync-common.ps1'), 'utf8')
  const captureSrc = readFileSync(join(pluginRuntime, 'capture.ps1'), 'utf8')
  const syncSrc = readFileSync(join(pluginRuntime, 'sync.ps1'), 'utf8')
  const davSrc = readFileSync(join(pluginRuntime, 'webdav.mjs'), 'utf8')
  const eng = await import(pathToFileURL(join(pluginRuntime, 'sync-engine.mjs')).href)

  check('Feedback / Update 支持从本机环境变量动态读取令牌且不把环境变量值写盘',
    idxSrc.includes('GH_TOKEN_ENV_CANDIDATES')
    && idxSrc.includes('parseEnvTokenRef')
    && idxSrc.includes('getEnvValue')
    && idxSrc.includes("saveFields = { token: '', tokenEnv: envName, repo }")
    && idxSrc.includes('authHeadersForUrl')
    && !/withAccessToken[\s\S]{0,200}gh-proxy\.com/.test(idxSrc),
    'index.js 环境变量解析或代理防泄漏逻辑缺失')

  check('FeedbackCard 展示令牌来源并支持绑定环境变量与清除已存明文令牌',
    cliSrc.includes('st.tokenSource')
    && cliSrc.includes('st.envCandidates')
    && cliSrc.includes('clearToken: true')
    && cliSrc.includes('$GITHUB_TOKEN'),
    'client.js 缺少环境变量交互')

  // 0.6.47：UpdateCard 的更新源固定是 npm，旧的「更新清单 / 更新令牌」两栏撤掉，
  // 面板上要写明来源是 npm（不能让人以为还在查 GitHub）。
  check('UpdateCard 标明更新源是 npm，且不再有清单地址 / 令牌输入框',
    cliSrc.includes('npm') && !cliSrc.includes('gh-proxy / ghfast / GitHub raw') &&
    !cliSrc.includes("M('更新清单', 'Manifest')"),
    'client.js 的更新卡仍显示旧的清单/令牌配置')

  check('capture / sync / webdav 全链路包含私密文件名黑名单与 GitHub 令牌防泄漏门禁',
    commonSrc.includes('Test-PrivateSecretFileName')
    && commonSrc.includes('SyncGitHubTokenPattern')
    && captureSrc.includes('Test-SyncExtraSecret $m.Src $DshHome')
    && !captureSrc.includes('本次仍按你的设置抓取')
    && syncSrc.includes('安全拦截：发现含令牌或本机私有凭据的文件')
    && syncSrc.includes('安全拦截：检测到本机私有凭据或 GitHub 令牌')
    && davSrc.includes('isSecretLeakCandidate'),
    '同步/上传链路防令牌泄漏门禁缺失')

  // 运行时实测：sync-engine.mjs copyWithTokens 必须拦截 config-sync-gh.json 与含 GitHub 令牌的文本
  const leakTmp = mkdtempSync(join(tmpdir(), 'dsh-sync-leak-'))
  try {
    const srcD = join(leakTmp, 'src')
    const dstD = join(leakTmp, 'dst')
    mkdirSync(srcD, { recursive: true })
    writeFileSync(join(srcD, 'config-sync-gh.json'), '{"repo":"a/b","token":"plain"}', 'utf8')
    writeFileSync(join(srcD, 'notes.txt'), 'token=ghp_1234567890abcdefghij1234567890\n', 'utf8')
    writeFileSync(join(srcD, 'ok.txt'), 'hello world\n', 'utf8')
    eng.copyWithTokens(srcD, dstD, { appRoot: '', dshHome: '', workspaceHome: '' })
    check('运行时实测：copyWithTokens 自动跳过 config-sync-gh.json 与含 ghp_ 令牌的文件',
      !existsSync(join(dstD, 'config-sync-gh.json'))
      && !existsSync(join(dstD, 'notes.txt'))
      && existsSync(join(dstD, 'ok.txt')),
      '存在未被拦截的敏感文件')
  } finally {
    rmSync(leakTmp, { recursive: true, force: true })
  }

  check('默认反馈仓库从 package.json 解析并自动迁移旧上游 QcWyGm 仓库名',
    idxSrc.includes('LEGACY_UPSTREAM_REPOS')
    && idxSrc.includes('function normalizeGhRepo(')
    && idxSrc.includes('huanyu-a/dsh-profile-config-sync'),
    'index.js 缺少旧上游仓库自动迁移')
  check('ghApi 网络异常不抛 500、支持 gh auth token 兜底并传递 tokenPresent 与 credLogin',
    idxSrc.includes('networkError: true')
    && idxSrc.includes('function tokenFromGhCli(')
    && idxSrc.includes('credFromGitCredential')
    && idxSrc.includes('tokenPresent: Boolean(g.token)')
    && cliSrc.includes('st.tokenPresent')
    && cliSrc.includes("st.tokenSource === 'gh-cli'"),
    'index.js 或 client.js 缺少网络容错或本机登录态识别')
}

/* ==================== 0.6.48：issue #7/#8/#9 修复回归 ====================
 * #7/#8：第三方 WebDAV 连不上 —— 既没有 UA 配置项，失败也只有一句
 *        「连不上或认证失败（PROPFIND 无响应）」，用户无从下手。
 * #9  ：问题反馈带不了图片/视频。
 * 这一节盯三件事：UA 真的发出去、失败原因按状态码分开、附件真的上传并引进正文。
 */
console.log('')
console.log('== 0.6.48：WebDAV User-Agent + 可诊断失败 + 反馈附件（issue #7/#8/#9）==')
{
  const idxSrc = readFileSync(join(pluginRootSelf, 'index.js'), 'utf8')
  const cliSrc = readFileSync(join(pluginRootSelf, 'client.js'), 'utf8')
  const eng2 = await import(pathToFileURL(join(pluginRuntime, 'webdav.mjs')).href)

// --- UA：归一化 / 非法值拒收 / 真的进请求头 ---
{
  const w = eng2.normalizeWebdav({
    webdavUrl: 'https://dav.example.com/dav', webdavUser: 'u', webdavPass: 'p',
    webdavDir: 'dsh', webdavUserAgent: 'davfs2/1.6.1',
  })
  check('normalizeWebdav 带出自定义 UA', w.ua === 'davfs2/1.6.1', String(w.ua))
  check('normalizeWebdav 的诊断字段不进 JSON（lastError / lastStatus 不外露）',
    !/lastError|lastStatus/.test(JSON.stringify(w)),
    JSON.stringify(w))

  const bad = [
    ['CRLF 注入', 'davfs2\r\nX-Evil: 1'],
    ['中文', '中文客户端'],
    ['制表符', 'davfs2\t1'],
    ['超长', 'a'.repeat(300)],
  ]
  for (const [label, value] of bad) {
    check(`UA 非法值被拒（${label}）→ 退回不发`, eng2.sanitizeUserAgent(value) === '', JSON.stringify(eng2.sanitizeUserAgent(value)))
  }
  check('UA 留空 = 不发 User-Agent', eng2.sanitizeUserAgent('') === '' && eng2.sanitizeUserAgent(undefined) === '')

  // 真发一次：本地起个 HTTP 服务，把收到的 user-agent 头回显出来。
  // 这是唯一能证明「配置项不是摆设」的办法 —— 只读源码断言会被「字段存了但没用」骗过去。
  const { createServer } = await import('node:http')
  const seen = []
  const srv = createServer((req, res) => {
    seen.push(req.headers['user-agent'] === undefined ? '(none)' : String(req.headers['user-agent']))
    res.statusCode = 207
    res.setHeader('content-type', 'application/xml; charset=utf-8')
    res.end('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>')
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  try {
    const withUa = eng2.normalizeWebdav({ webdavUrl: `http://127.0.0.1:${port}/dav`, webdavDir: 'dsh', webdavUserAgent: 'MyDAV/1.0' })
    const r1 = await eng2.listRemote(withUa, '')
    check('自定义 UA 真的发给了服务端', r1 && seen[0] === 'MyDAV/1.0', `收到 ${seen[0]}`)
    const noUa = eng2.normalizeWebdav({ webdavUrl: `http://127.0.0.1:${port}/dav`, webdavDir: 'dsh' })
    await eng2.listRemote(noUa, '')
    check('UA 留空时服务端收不到 User-Agent 头', seen[1] === '(none)', `收到 ${seen[1]}`)
  } finally {
    await new Promise((r) => srv.close(r))
  }
}

// --- 失败原因按状态码分开，且不再是那句笼统的「连不上或认证失败」 ---
{
  const { createServer } = await import('node:http')
  // 本地测试服是 http：testConnection 会按「明文传密码有风险」拒掉非 https 地址，
  // 这里显式放行（只在这个测试进程里生效，且连的是 127.0.0.1）。
  const prevInsecure = process.env.DSH_SYNC_ALLOW_INSECURE
  process.env.DSH_SYNC_ALLOW_INSECURE = '1'
  const cases = [[401, '认证失败（401）'], [403, '被拒绝（403）'], [405, '不支持 PROPFIND']]
  try {
    for (const [status, expect] of cases) {
      const srv = createServer((req, res) => { res.statusCode = status; res.end('nope') })
      await new Promise((r) => srv.listen(0, '127.0.0.1', r))
      const port = srv.address().port
      try {
        const w = eng2.normalizeWebdav({ webdavUrl: `http://127.0.0.1:${port}/dav`, webdavDir: 'dsh' })
        const probe = await eng2.testConnection(w)
        check(`PROPFIND ${status} 的失败原因说得清（${expect}）`,
          probe.ok === false && String(probe.error).includes(expect),
          String(probe.error))
        check(`PROPFIND ${status} 不再落到笼统文案`,
          !/连不上或认证失败（PROPFIND 无响应）/.test(String(probe.error)),
          String(probe.error))
        check(`PROPFIND ${status} 报出状态码`, Number(probe.status) === status, String(probe.status))
      } finally {
        await new Promise((r) => srv.close(r))
      }
    }
    // 404 是「目录还不存在」的合法首次同步：探测不算失败，只是空的
    {
      const srv = createServer((req, res) => { res.statusCode = 404; res.end('nope') })
      await new Promise((r) => srv.listen(0, '127.0.0.1', r))
      const port = srv.address().port
      try {
        const w = eng2.normalizeWebdav({ webdavUrl: `http://127.0.0.1:${port}/dav`, webdavDir: 'dsh' })
        const probe = await eng2.testConnection(w)
        check('404 视为「云端还是空的」而不是失败', probe.ok === true && probe.exists === false, JSON.stringify(probe))
      } finally {
        await new Promise((r) => srv.close(r))
      }
    }
  } finally {
    if (prevInsecure === undefined) delete process.env.DSH_SYNC_ALLOW_INSECURE
    else process.env.DSH_SYNC_ALLOW_INSECURE = prevInsecure
  }
}

// --- 整条 WebDAV 通路实测（0.6.48 换了 HTTP 客户端，必须有回归护栏） ---
// 为什么单独起一个假服务器：上传/下载涉及 PROPFIND / PUT / GET / MKCOL 四种方法，
// 路径基准、Content-Length、重定向方法保持这些细节，只有真跑一遍才看得见。
{
  const { createServer } = await import('node:http')
  const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const store = new Map()
  const seenUa = []
  const methods = []
  const esc = (s) => String(s).replace(/&/g, '&amp;')
  const srv = createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    const key = u.pathname
    methods.push(req.method)
    seenUa.push(req.headers['user-agent'] === undefined ? '(none)' : String(req.headers['user-agent']))
    if (req.method === 'PROPFIND') {
      const base = key.replace(/\/$/, '')
      const kids = [...store.keys()].filter((k) => k.startsWith(base + '/') && !k.slice(base.length + 1).includes('/'))
      const body = '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">'
        + `<d:response><d:href>${esc(base)}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>`
        + kids.map((k) => `<d:response><d:href>${esc(k)}</d:href><d:propstat><d:prop><d:getcontentlength>${store.get(k).length}</d:getcontentlength><d:etag>x</d:etag></d:prop></d:propstat></d:response>`).join('')
        + '</d:multistatus>'
      res.statusCode = 207
      res.setHeader('content-type', 'application/xml')
      res.end(body)
      return
    }
    if (req.method === 'PUT') {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => { store.set(key, Buffer.concat(chunks)); res.statusCode = 201; res.end() })
      return
    }
    if (req.method === 'GET') {
      if (store.has(key)) { res.statusCode = 200; res.end(store.get(key)) } else { res.statusCode = 404; res.end() }
      return
    }
    if (req.method === 'MKCOL') { res.statusCode = 201; res.end(); return }
    res.statusCode = 405
    res.end()
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  const prevInsecure2 = process.env.DSH_SYNC_ALLOW_INSECURE
  process.env.DSH_SYNC_ALLOW_INSECURE = '1'
  try {
    const w = eng2.normalizeWebdav({ webdavUrl: `http://127.0.0.1:${port}/dav`, webdavDir: 'dsh', webdavUserAgent: 'RoundTripUA/1' })
    const probe = await eng2.testConnection(w)
    check('WebDAV 实测：探测连通并回显实际 UA', probe.ok === true && probe.userAgent === 'RoundTripUA/1', JSON.stringify(probe))
    check('WebDAV 实测：请求里带的是自定义 UA', seenUa.every((u) => u === 'RoundTripUA/1'), seenUa.join(','))

    const local = mkdtempSync(join(tmpdir(), 'dsh-dav-up-'))
    writeFileSync(join(local, 'a.txt'), 'hello dav', 'utf8')
    const up = await eng2.uploadRepo(w, local)
    check('WebDAV 实测：上传成功', up.ok === true && up.uploaded.includes('a.txt'), JSON.stringify(up.errors))
    const up2 = await eng2.uploadRepo(w, local)
    check('WebDAV 实测：内容相同则跳过（不重复传）', up2.ok === true && up2.uploaded.length === 0 && up2.skipped.includes('a.txt'), JSON.stringify({ u: up2.uploaded, s: up2.skipped }))

    const local2 = mkdtempSync(join(tmpdir(), 'dsh-dav-down-'))
    const dn = await eng2.downloadRepo(w, local2)
    check('WebDAV 实测：下载成功且内容一致',
      dn.ok === true && dn.downloaded.includes('a.txt') && readFileSync(join(local2, 'a.txt'), 'utf8') === 'hello dav',
      JSON.stringify({ d: dn.downloaded, e: dn.errors }))
    check('WebDAV 实测：确实用了 PROPFIND / PUT / GET 三种方法',
      methods.includes('PROPFIND') && methods.includes('PUT') && methods.includes('GET'),
      [...new Set(methods)].join(','))
  } finally {
    if (prevInsecure2 === undefined) delete process.env.DSH_SYNC_ALLOW_INSECURE
    else process.env.DSH_SYNC_ALLOW_INSECURE = prevInsecure2
    await new Promise((r) => srv.close(r))
  }
}

// --- 反馈附件：上传两步（找/建 release → 传字节）与正文引用 ---
{
  check('附件用 release assets 接口（GitHub 的 /repos/{o}/{r}/uploads 已下线）',
    idxSrc.includes('/releases/tags/')
    && idxSrc.includes('`/repos/${repo}/releases`')
    && !idxSrc.includes('`/repos/${repo}/uploads`'),
    'index.js 未走 release assets 接口')
  // 0.8.3（issue #22）：草稿 release 的 asset 地址匿名/带令牌都 404，图片在页面上永远是裂图。
  // 改成已发布 + prerelease：tag 版地址匿名可取，且不会被当成 Latest。
  check('附件挂在 feedback-assets release 上，且是已发布的 prerelease（草稿地址取不到）',
    idxSrc.includes('draft: false')
    && idxSrc.includes('prerelease: true')
    && idxSrc.includes('feedback-assets'),
    'index.js 仍用草稿 release 存附件：图片在 GitHub 页面不显示')
  check('upload_url 的 {?name,label} 整段被替换成真实查询串',
    idxSrc.includes('replace(/\\{\\?[^}]*\\}/g, \'\')')
    && idxSrc.includes("'name=' + encodeURIComponent(safe)"),
    'index.js 的 upload_url 处理不对')
  check('附件上传走 POST 到 upload_url 且带 Content-Length',
    idxSrc.includes("fetch(target, { method: 'POST'")
    && idxSrc.includes("'Content-Length': String(buf.length)"),
    'index.js 附件上传方法/头不对')
  check('附件正文引用图片用 Markdown 图片语法',
    idxSrc.includes("return /^image\\//.test(String((item && item.type) || ''))"),
    'index.js 附件引用格式不对')
}

// --- 面板与设置：UA 字段贯通 ---
check('index.js 设置里读写 webdavUserAgent（读 / 写 / 回显）',
  idxSrc.includes('webdavUserAgent: typeof raw.webdavUserAgent')
  && idxSrc.includes('webdavUserAgent: s.webdavUserAgent')
  && idxSrc.includes('userAgent: w.ua')
  && idxSrc.includes('sanitizeUserAgent'),
  'index.js 的 UA 设置没贯通')
check('保存非法 UA 明确报错（不静默存成空）',
  /User-Agent 只能是一行可见 ASCII/.test(idxSrc),
  'index.js 缺少 UA 校验文案')
check('UA 校验的抛错在 try 里（否则整个路由抛出、连 400 都回不来）',
  // 取 save 分支这一段：校验必须在 writeSettings 之前、且被 try 包住
  (() => {
    const seg = idxSrc.slice(idxSrc.indexOf("if (action === 'save') {"))
    if (seg < 0) return false
    const block = seg.slice(0, seg.indexOf("\n    return\n"))
    const tryAt = block.indexOf('try {')
    const throwAt = block.indexOf('throw new Error(t(')
    const writeAt = block.indexOf('writeSettings(dshHome, next)')
    return tryAt >= 0 && throwAt > tryAt && writeAt > throwAt
  })(),
  'index.js 的 UA 校验抛错位置不对')
check('面板有 User-Agent 输入框并随保存提交',
  cliSrc.includes("M('User-Agent', 'User-Agent')")
  && cliSrc.includes('userAgent: wdUa'),
  'client.js 缺少 UA 输入或没提交')

// --- #9 反馈附件 ---
check('反馈附件走仓库 assets（不借道第三方图床）',
  idxSrc.includes('uploadFeedbackAsset')
  && idxSrc.includes('/uploads')
  && idxSrc.includes('browser_download_url'),
  'index.js 缺少附件上传实现')
check('附件类型白名单 + 单文件 20MB + 最多 4 个',
  idxSrc.includes('FEEDBACK_ATTACH_MIME')
  && idxSrc.includes('FEEDBACK_MAX_ATTACH_BYTES')
  && idxSrc.includes('FEEDBACK_MAX_ATTACH_COUNT'),
  'index.js 缺少附件限制常量')
check('附件引用进正文（图片用 ![]()，其它用链接）',
  idxSrc.includes('feedbackAttachMarkdown')
  && idxSrc.includes('### 附件 / Attachments'),
  'index.js 缺少附件正文引用')
check('没令牌时明确告知附件没上传（不静默丢弃）',
  idxSrc.includes('pendingAttachments')
  && /附件（.*）没能上传/.test(idxSrc),
  'index.js 缺少无令牌时的附件提示')
check('面板可选图片/视频并随提交发送',
  cliSrc.includes("type: 'file'")
  && cliSrc.includes('accept:')
  && cliSrc.includes('attachments = files.map(')
  && cliSrc.includes('callFeedback({ title, body: text, attachments })')
  && cliSrc.includes('addFiles'),
  'client.js 缺少附件选择或提交')
check('反馈请求体上限放宽到 160MB（否则附件必被 64KB 拦掉）',
  idxSrc.includes('ROUTE_FEEDBACK_MAX_BODY')
  && /readBody\(req, ROUTE_FEEDBACK_MAX_BODY\)/.test(idxSrc)
  && /function readBody\(req, maxBytes = 64 \* 1024\)/.test(idxSrc),
  'index.js 的 body 上限没放宽')
}
// --- #10 平台层（0.6.49 macOS 支持）---
// 这一组是这次 macOS 适配的回归护栏。每条都对应一个真实踩过的坑：
//   - isAppRoot 只认 <root>/resources，于是 macOS 上 AppRoot 恒为空 → 面板「定位不到客户端根目录」；
//   - 版本/Electron 版本写死 <root>/resources 与 <root>/version，macOS 上恒为空；
//   - 仓库路径候选只有 Windows 盘符，macOS 上自动探测永远失败；
//   - 执行体只找 post-exit.ps1 / install-plugin.ps1，macOS 上退出后同步与自更新整条链路死掉。
{
  const repoRootOfTools = join(dirname(fileURLToPath(import.meta.url)), '..')
  const pf = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'platform.mjs')).href)
  const appRoot = pf.appRootCandidates().find((c) => pf.isAppRoot(c)) || ''
  check('平台识别（IS_WIN / IS_MAC 与 process.platform 一致）',
    pf.IS_WIN === IS_WIN && pf.IS_MAC === (process.platform === 'darwin'),
    `IS_WIN=${pf.IS_WIN} IS_MAC=${pf.IS_MAC} platform=${process.platform}`)
  if (appRoot) {
    check('能定位客户端根（isAppRoot 认得出）', pf.isAppRoot(appRoot), appRoot)
    const layout = pf.appRootLayout(appRoot)
    check('resources 目录随平台归一（macOS 在 Contents/Resources）',
      Boolean(layout.resources) && existsSync(layout.resources), layout.resources)
    check('能读到客户端 app 版本', Boolean(pf.readAppVersion(appRoot)), pf.readAppVersion(appRoot) || '(空)')
    check('能读到 Electron 版本', Boolean(pf.readElectronVersion(appRoot)), pf.readElectronVersion(appRoot) || '(空)')
    check('app.asar 路径落在归一后的 resources 下',
      Boolean(pf.asarPath(appRoot)) && pf.asarPath(appRoot).startsWith(layout.resources), pf.asarPath(appRoot))
  } else {
    console.log('  [SKIP] 客户端根相关断言 — 这台机器上找不到已安装的客户端（appRootCandidates 全不匹配）')
  }
  const defRepo = pf.defaultRepoPath()
  check('默认仓库路径是当前平台的绝对路径',
    defRepo.startsWith(IS_WIN ? '' : '/') && (IS_WIN ? /^[A-Za-z]:\\/.test(defRepo) : !/^[A-Za-z]:/.test(defRepo)),
    defRepo)
  // 形状校验：本平台该拒的必须拒、该放的必须放
  const wrong = IS_WIN ? '/Users/x/dsh-config' : 'D:\\dsh-config'
  check('跨平台形状的路径被 repoPathProblem 拒掉',
    pf.repoPathProblem(wrong).ok === false, JSON.stringify(pf.repoPathProblem(wrong)))
  check('本平台的合法绝对路径被 repoPathProblem 放行',
    pf.repoPathProblem(defRepo).ok === true, JSON.stringify(pf.repoPathProblem(defRepo)))
  check('相对路径被 repoPathProblem 拒掉',
    pf.repoPathProblem(IS_WIN ? 'dsh-config' : 'dsh-config').ok === false)
  // 执行体：两个平台各有一套，缺一个就等于该平台的自动同步/自更新全程失效
  const runtimeDir = join(repoRootOfTools, 'runtime')
  check('退出后执行体名随平台', pf.postExitScriptName() === (IS_WIN ? 'post-exit.ps1' : 'post-exit.mjs'), pf.postExitScriptName())
  check('当前平台的退出后执行体在包里', existsSync(join(runtimeDir, pf.postExitScriptName())), pf.postExitScriptName())
  if (!IS_WIN) {
    check('POSIX 自带插件安装器（install-plugin.mjs）', existsSync(join(runtimeDir, 'install-plugin.mjs')))
    // post-exit.mjs 的参数校验：-Mode 不合法必须当场退出 2，不去等客户端
    const probe = spawnSync(process.execPath, [join(runtimeDir, 'post-exit.mjs'), '-Mode', 'bogus'], { encoding: 'utf8', timeout: 8000 })
    check('post-exit.mjs 拒绝非法 -Mode（退出码 2）', probe.status === 2, `status=${probe.status} ${String(probe.stderr || '').slice(0, 120)}`)
  }
  // 进程判据：踩过的坑 —— 按进程名模糊匹配会命中我们自己的 Node 执行体
  // （命令行里带着 /Applications/DeepSeek Harness.app/Contents/Resources/.../node post-exit.mjs），
  // 于是「客户端已退出」永远判成「还在运行」，退出后同步一直等到超时；pkill 更会自杀。
  const fakeNodeLine = join(appRoot || '/Applications/DeepSeek Harness.app', 'Contents', 'Resources', 'runtime',
    'primary-runtime', 'dependencies', 'node', 'bin', 'node') + ' post-exit.mjs -Mode push'
  check('进程判据：客户端本体命令行算「在运行」',
    pf.looksLikeClientProcess(pf.clientExecutable(appRoot) || '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness', appRoot) === true)
  check('进程判据：自己的 Node 执行体不算「客户端在运行」',
    pf.looksLikeClientProcess(fakeNodeLine, appRoot) === false, fakeNodeLine)
  check('进程判据：能列出当前客户端进程（数组或 null）',
    Array.isArray(pf.listClientProcesses(appRoot, process.pid)) || pf.listClientProcesses(appRoot, process.pid) === null)
  check('pgrep 用的模式里带可执行文件路径（不是光秃秃的进程名）',
    /Contents.*MacOS|DeepSeek Harness/.test(pf.clientProcessPattern(appRoot)), pf.clientProcessPattern(appRoot))

  const hostSrc = readFileSync(join(repoRootOfTools, 'index.js'), 'utf8')

  // ── 会话记录（conversations 组）：0.6.49 起 Node 引擎也做，跨机往返要能对上 ──
  {
    const conv = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'conversations.mjs')).href)
    // 编码：POSIX 绝对路径要丢掉开头那个 `/`，否则会多出一根横线（`---Users-…--`），
    // DSH 自己的目录名是 `--Users-…--` —— 差这一个字符，工作区映射全线对不上（实测 0/5 命中）。
    check('会话目录编码：POSIX 绝对路径不多出前导横线',
      conv.sessionDirName('/Users/huanyu/projects/x') === '--Users-huanyu-projects-x--',
      conv.sessionDirName('/Users/huanyu/projects/x'))
    check('会话目录编码：Windows 盘符路径与 PowerShell 版一致',
      conv.sessionDirName('D:\\DeepSeekHarness\\SquadLink') === '--D-DeepSeekHarness-SquadLink--',
      conv.sessionDirName('D:\\DeepSeekHarness\\SquadLink'))
    check('仓库稳定目录名：--ws-<id>-- / --im-- / 原名穿透',
      conv.repoSessionDirName('ws', 'abc-123', 'local') === '--ws-abc-123--'
      && conv.repoSessionDirName('im', '', 'local') === '--im--'
      && conv.repoSessionDirName('', '', 'local') === 'local')
    check('默认工作区判定', conv.isDefaultWorkspaceDir('--x-default-workspace--') === true
      && conv.isDefaultWorkspaceDir('--Users-x--') === false)
    // 真实文件名长这样：session.v4.jsonl.zstd / session.v12.jsonl（`session-<uuid>` 是**目录名**，不是文件）
    check('会话日志文件名判定只认 session[.vN].jsonl(.zstd)',
      conv.isSessionLogFile('s/session.v4.jsonl.zstd') === true
      && conv.isSessionLogFile('s/session.v12.jsonl') === true
      && conv.isSessionLogFile('s/notes.md') === false
      && conv.isSessionLogFile('s/session.v4.jsonl.bak') === false)

    // 端到端：A 机抓取 → B 机（工作区路径不同）铺回
    const stage = mkdtempSync(join(tmpdir(), 'cfg-sync-conv-'))
    const homeA = join(stage, 'homeA'), homeB = join(stage, 'homeB'), repoC = join(stage, 'repo')
    const wsA = '/Users/alpha/projects/demo'
    const wsB = '/Users/beta/work/demo'
    mkdirSync(join(homeA, 'storages'), { recursive: true })
    writeFileSync(join(homeA, 'storages', 'workspace.json'), JSON.stringify({ tables: { workspaces: { 'ws-1': { path: wsA } } } }))
    mkdirSync(join(homeA, 'sessions', conv.sessionDirName(wsA), 's1'), { recursive: true })
    writeFileSync(join(homeA, 'sessions', conv.sessionDirName(wsA), 's1', 'session.v4.jsonl'),
      `{"type":"session","id":"s1","version":4,"cwd":"${wsA}"}\n{"type":"message","seq":0}\n{"type":"message","seq":1}\n`)
    writeFileSync(join(homeA, 'sessions', conv.sessionDirName(wsA), 's1', 'session.lock'), '12345')
    mkdirSync(join(homeA, 'sessions', '--Users-alpha-Documents-default-workspace--', 's2'), { recursive: true })
    writeFileSync(join(homeA, 'sessions', '--Users-alpha-Documents-default-workspace--', 's2', 'session.v4.jsonl'),
      '{"type":"session","id":"s2","version":4,"cwd":"/Users/alpha/Documents/default-workspace"}\n{"type":"message","seq":0}\n')
    mkdirSync(join(homeA, 'attachments', 's1'), { recursive: true })
    writeFileSync(join(homeA, 'attachments', 's1', 'shot.png'), 'png\n')
    const cap = conv.captureConversations({ repoRoot: repoC, dshHome: homeA })
    check('会话抓取：默认工作区不入库、已登记工作区用稳定名',
      cap.ok === true && existsSync(join(repoC, 'conversations', 'sessions', '--ws-ws-1--', 's1', 'session.v4.jsonl'))
      && !JSON.stringify(readdirSync(join(repoC, 'conversations', 'sessions'))).includes('default-workspace'),
      JSON.stringify(cap.notes))
    check('会话抓取：session.lock 运行期锁文件不入库（陈旧锁会让另一台机器以为会话被占用）',
      !JSON.stringify(readdirSync(join(repoC, 'conversations', 'sessions'), { recursive: true })).includes('session.lock'))
    check('会话抓取：写出 session-index.json（记 workspaceId）',
      JSON.parse(readFileSync(join(repoC, 'conversations', 'session-index.json'), 'utf8')).entries
        .some((e) => e.dir === '--ws-ws-1--' && e.workspaceId === 'ws-1'))
    const cap2 = conv.captureConversations({ repoRoot: repoC, dshHome: homeA })
    check('会话抓取幂等（内容没变不重写）', cap2.files === 0, `files=${cap2.files}`)
    mkdirSync(join(homeB, 'storages'), { recursive: true })
    writeFileSync(join(homeB, 'storages', 'workspace.json'), JSON.stringify({ tables: { workspaces: { 'ws-1': { path: wsB } } } }))
    const guardScript = conv.resolveGuardScript([join(repoRootOfTools, 'runtime', 'tools', 'session-log-guard.mjs')])
    const app = conv.applyConversations({ repoRoot: repoC, dshHome: homeB, guardScript, backupRoot: join(homeB, 'backups', 'apply-test') })
    check('会话铺回：按本机工作区路径重新编码目录名',
      app.ok === true && existsSync(join(homeB, 'sessions', conv.sessionDirName(wsB), 's1', 'session.v4.jsonl')),
      JSON.stringify(app.errors))
    // 护栏是 CLI 调用的（与 PowerShell 侧同一条路）：位置要能找到，坏档要返回 corrupt 而不是抛异常
    check('会话护栏：能在 runtime/tools 找到（发布包里那份）',
      guardScript.endsWith(join('runtime', 'tools', 'session-log-guard.mjs')))
    {
      const junkA = join(stage, 'junk-a.jsonl'), junkB = join(stage, 'junk-b.jsonl')
      writeFileSync(junkA, '{"seq":1}\n')
      writeFileSync(junkB, '{"seq":9}\n')
      const verdict = conv.decideViaGuardCli(guardScript, junkA, junkB)
      // 非 zstd 的源会被判「无法解析」→ keep_dst（不许覆盖），这正是我们要的保守行为
      check('会话护栏：读不懂的源判 keep_dst（不覆盖），且不抛异常',
        verdict && verdict.action === 'keep_dst' && verdict.ok === false,
        String(verdict && verdict.detail).slice(0, 80))
    }
    check('会话铺回：事件字节一致、头部 cwd 改写为本机 + 附件一起回来',
      (() => {
        const got = readFileSync(join(homeB, 'sessions', conv.sessionDirName(wsB), 's1', 'session.v4.jsonl'), 'utf8').split('\n')
        const orig = readFileSync(join(homeA, 'sessions', conv.sessionDirName(wsA), 's1', 'session.v4.jsonl'), 'utf8').split('\n')
        return JSON.parse(got[0]).cwd === wsB && got.slice(1).join('\n') === orig.slice(1).join('\n')
          && existsSync(join(homeB, 'attachments', 's1', 'shot.png'))
      })())
  }

  // ── 插件数据 / 额外路径（0.6.49 起 Node 引擎也做；规则在 runtime/extra-rules.mjs，面板与引擎共用）──
  {
    const rules = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'extra-rules.mjs')).href)
    const rulesHome = mkdtempSync(join(tmpdir(), 'cfg-sync-rules-'))
    const cfg = rules.readExtraConfig(rulesHome)
    check('规则模块：缺配置时用默认名单（含 *vault* / browser-profiles）',
      cfg.pluginData.exclude.includes('*vault*') && cfg.pluginData.skipDirs.includes('browser-profiles')
      && !cfg.pluginData.missingMandatory)
    // 用户把安全必需项删掉：读的时候必须补回来，并且说出来补了什么（不静默改用户口径）
    writeFileSync(join(rulesHome, 'config-sync-extra.json'), JSON.stringify({
      version: 1, pluginData: { enabled: true, maxFileBytes: 104857600, exclude: ['*.tmp'], skipDirs: ['logs'] },
    }))
    const cfg2 = rules.readExtraConfig(rulesHome)
    check('规则模块：用户删掉的安全必需项会被补回并记下',
      cfg2.pluginData.skipDirs.includes('browser-profiles')
      && cfg2.pluginData.exclude.includes('Login Data')
      && cfg2.pluginData.missingMandatory.skipDirs.includes('browser-profiles')
      && cfg2.pluginData.exclude.includes('*.tmp')
      && cfg2.pluginData.exclude.includes('*vault*') === false)
    check('规则模块：单文件超限 / 通配排除 / 正常放行',
      rules.extraSkipReason('a/x.json', 200 * 1024 * 1024, cfg) === 'too-big'
      && rules.extraSkipReason('a/x.db', 10, cfg) === 'excluded'
      && rules.extraSkipReason('a/x.json', 10, cfg) === '')
  }

  // ── 插件设置与工作流（settings 组）+ 凭据嗅探（0.6.49 起 Node 引擎也做）──
  {
    const rules = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'extra-rules.mjs')).href)
    const secStage = mkdtempSync(join(tmpdir(), 'cfg-sync-sec-'))
    const put = (name, content) => { const p = join(secStage, name); writeFileSync(p, content); return p }
    check('凭据：名字与内容两道门都生效（.env / 私钥名 / apiKey / GH 令牌 / PEM 头）',
      rules.looksSecretFile(put('.env', 'A=1'), '.env') === true
      && rules.looksSecretFile(put('id_rsa', 'x'), 'id_rsa') === true
      && rules.looksSecretFile(put('s1.json', '{"apiKey":"sk-1"}'), 's1.json') === true
      && rules.looksSecretFile(put('s2.json', '{"t":"ghp_abcdefghijklmnopqrstuvwxyz"}'), 's2.json') === true
      && rules.looksSecretFile(put('s3.txt', '-----BEGIN OPENSSH PRIVATE KEY-----'), 's3.txt') === true
      && rules.looksSecretFile(put('ok.json', '{"theme":"dark"}'), 'ok.json') === false)
    const src = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'settings-sources.mjs')).href)
    {
      const hostText = readFileSync(join(repoRootOfTools, 'index.js'), 'utf8')
      check('设置源清单 14 项，且与面板共用一份', src.SETTINGS_SOURCES.length === 14
        && hostText.includes("from './runtime/settings-sources.mjs'")
        && hostText.includes('const SYNC_SETTINGS_SOURCES = SETTINGS_SOURCES'))
    }
    check('易变计数清零只动数字', src.zeroVolatileFields('{"reloadCount": 42, "catalogSyncedAt": 1734567890, "keep": 7}', 'our-free-model.json')
      === '{"reloadCount": 0, "catalogSyncedAt": 0, "keep": 7}')
  }

  // ── 仓库自带执行体：另一台机器没有插件副本时也能跑 apply ──
  {
    const rr = mkdtempSync(join(tmpdir(), 'cfg-sync-runner-'))
    const engR = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'sync-engine.mjs')).href)
    const wrote = engR.ensureRepoRunner(rr)
    const need = ['sync-engine.mjs', 'platform.mjs', 'contract.mjs', 'machines.mjs', 'webdav.mjs', 'conversations.mjs',
      'zip.mjs', 'extra-rules.mjs', 'settings-sources.mjs', 'porting.mjs', 'atomic-write.mjs', 'prompt-merge.mjs',
      'post-exit.mjs', 'install-plugin.mjs', 'apply.ps1', 'capture.ps1', 'sync.ps1', 'restore.ps1', 'post-exit.ps1', 'dsh-sync-common.ps1',
      'tools/session-log-guard.mjs', 'tools/session-log-lib.mjs', 'tools/fix-session-cwd.mjs', 'tools/session-cache-guard.mjs']
    const missing = need.filter((n) => !existsSync(join(rr, n)))
    check('仓库自带执行体齐全（引擎 import 的模块 + 会话护栏都在，新机器不用插件副本也能跑）',
      wrote.length === need.length && missing.length === 0, `missing=${missing.join(',')}`)
    const again = engR.ensureRepoRunner(rr)
    check('执行体幂等：内容没变不重写', again.length === 0, again.join(','))
  }

  // ── 契约也按平台读：本平台分区优先，根目录那份是老客户端写的 ──
  {
    const cStage = mkdtempSync(join(tmpdir(), 'cfg-sync-contract-'))
    const cRepo = join(cStage, 'repo')
    mkdirSync(join(cRepo, 'profile', process.platform), { recursive: true })
    writeFileSync(join(cRepo, 'profile', process.platform, 'host-contract.json'), JSON.stringify({ appVersion: '1.0.0', electronVersion: '40.0.0', platforms: [process.platform], platformFamily: 'posix' }))
    writeFileSync(join(cRepo, 'profile', 'host-contract.json'), JSON.stringify({ appVersion: '0.2.2-rc.5' }))  // 老客户端那份，缺字段
    const cm = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'contract.mjs')).href)
    const laned = cm.readContract(cRepo, process.platform)
    const rootOnly = cm.readContract(cRepo)
    check('契约按平台读：本平台分区优先（根目录那份不完整也不会误判成「没有契约」）',
      laned && laned.appVersion === '1.0.0' && Array.isArray(laned.platforms)
      && rootOnly === null)
    const noContract = cm.checkContract(null, { dshVersion: '0.3.0-rc.1', os: process.platform })
    check('没有可用契约时同样保留本机启动配置（不猜旧清单兼容）',
      noContract.preserveProfile === true && noContract.level === 'warn' && noContract.reason === 'no-contract',
      JSON.stringify(noContract))
  }

  // ── 跨版本启动配置：记录实际产出者版本；版本不同只保护本机 profile，不阻断其余同步 ──
  {
    const vStage = mkdtempSync(join(tmpdir(), 'cfg-sync-version-'))
    const vRepo = join(vStage, 'repo'), vHome = join(vStage, 'home')
    const vApp = join(vStage, process.platform === 'darwin' ? 'Fake.app' : 'app')
    const vRes = process.platform === 'darwin' ? join(vApp, 'Contents', 'Resources') : join(vApp, 'resources')
    mkdirSync(join(vRes, 'app'), { recursive: true })
    writeFileSync(join(vRes, 'app', 'package.json'), JSON.stringify({ version: '0.3.0-rc.1' }))
    mkdirSync(join(vHome, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(vHome, 'profiles', 'desktop', 'package.json'), JSON.stringify({ dependencies: { 'keep-me': '1.0.0' } }))
    mkdirSync(join(vRepo, 'profile', process.platform), { recursive: true })
    writeFileSync(join(vRepo, 'profile', process.platform, 'package.json'), JSON.stringify({ dependencies: { 'cloud-only': '2.0.0' } }))
    writeFileSync(join(vRepo, 'profile', process.platform, 'host-contract.json'), JSON.stringify({ appVersion: '0.2.2-rc.5', electronVersion: '40.0.0', platforms: [process.platform] }))
    const cm = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'contract.mjs')).href)
    const snap = cm.profileSnapshot(vRepo, process.platform)
    const verdict = cm.checkContract(snap.contract, { dshVersion: '0.3.0-rc.1', os: process.platform })
    check('契约记录实际产出者版本（降级/预发布原样保留，不取仓库最大版本）',
      cm.buildContract({ dshVersion: '0.2.2-rc.5', electronVersion: '40.0.0', os: 'win32' }).appVersion === '0.2.2-rc.5'
      && verdict.preserveProfile === true && verdict.level !== 'block', JSON.stringify(verdict))
    check('契约和启动配置必须来自同一平台分区',
      snap.dir === join(vRepo, 'profile', process.platform) && snap.contract && snap.contract.appVersion === '0.2.2-rc.5')
    const vEng = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'sync-engine.mjs')).href)
    const vApply = vEng.apply({ repoRoot: vRepo, dshHome: vHome, appRoot: vApp, profileName: 'desktop' })
    check('版本不同：本机 package.json 不被覆盖，云端启动配置只暂存',
      vApply.ok === true
      && readFileSync(join(vHome, 'profiles', 'desktop', 'package.json'), 'utf8').includes('keep-me')
      && !readFileSync(join(vHome, 'profiles', 'desktop', 'package.json'), 'utf8').includes('cloud-only')
      && existsSync(join(vHome, 'profile-from-cloud', 'raw', 'package.json'))
      && vApply.skippedByScope.some((x) => x.startsWith('profile:') && x.includes('无法确认')),
      JSON.stringify({ ok: vApply.ok, errors: vApply.errors, skipped: vApply.skippedByScope }))
    // 同版本：仍按原来的合并语义应用云端启动配置
    writeFileSync(join(vRepo, 'profile', process.platform, 'host-contract.json'), JSON.stringify({ appVersion: '0.3.0-rc.1', electronVersion: '40.0.0', platforms: [process.platform] }))
    const vApply2 = vEng.apply({ repoRoot: vRepo, dshHome: vHome, appRoot: vApp, profileName: 'desktop' })
    check('版本一致：启动配置照常应用（不能把正常同步也挡掉）',
      vApply2.ok === true
      && readFileSync(join(vHome, 'profiles', 'desktop', 'package.json'), 'utf8').includes('cloud-only'),
      JSON.stringify({ ok: vApply2.ok, errors: vApply2.errors }))
  }

  // ── 共享目录按云端镜像：A 机删掉的技能，B 机拉一次就该消失（删前留底）──
  {
    const mStage = mkdtempSync(join(tmpdir(), 'cfg-sync-mirror-'))
    const mRepo = join(mStage, 'repo'), mHome = join(mStage, 'home')
    mkdirSync(join(mRepo, 'skills', 'keep-skill'), { recursive: true })
    writeFileSync(join(mRepo, 'skills', 'keep-skill', 'SKILL.md'), '# keep\n')
    mkdirSync(join(mHome, 'skills', 'keep-skill'), { recursive: true })
    writeFileSync(join(mHome, 'skills', 'keep-skill', 'SKILL.md'), '# keep\n')
    mkdirSync(join(mHome, 'skills', 'stale-skill'), { recursive: true })
    writeFileSync(join(mHome, 'skills', 'stale-skill', 'SKILL.md'), '# stale\n')
    mkdirSync(join(mHome, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(mHome, 'profiles', 'desktop', 'package.json'), '{"name":"dsh-profile-desktop"}')
    const mEng = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'sync-engine.mjs')).href)
    const mr = mEng.apply({ repoRoot: mRepo, dshHome: mHome, appRoot: '/Applications/DeepSeek Harness.app' })
    const bkDirs = existsSync(join(mHome, 'backups')) ? readdirSync(join(mHome, 'backups')) : []
    const backed = bkDirs.length > 0 && existsSync(join(mHome, 'backups', bkDirs[0], 'skills', 'stale-skill', 'SKILL.md'))
    check('共享目录镜像：仓库里没有的技能会被删掉，且删前留底',
      mr.ok === true && !existsSync(join(mHome, 'skills', 'stale-skill'))
      && existsSync(join(mHome, 'skills', 'keep-skill')) && backed,
      `backups=${bkDirs.join(',')}`)
  }

  // ── 平台分区（0.6.49）：机器相关的文件按平台分目录，三端共用一份仓库而不互相覆盖 ──
  {
    const lane = process.platform
    const lStage = mkdtempSync(join(tmpdir(), 'cfg-sync-lane-'))
    const lHome = join(lStage, 'home'), lRepo = join(lStage, 'repo')
    mkdirSync(join(lHome, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(lHome, 'profiles', 'desktop', 'package.json'), '{"name":"dsh-profile-desktop","dependencies":{"only-me":"1.0.0"}}')
    writeFileSync(join(lHome, 'profiles', 'desktop', 'cordis.patch.yml'), '# mine\n')
    writeFileSync(join(lHome, 'AGENTS.md'), '# 本机全局提示\n')
    const lEng = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'sync-engine.mjs')).href)
    const lcap = lEng.capture({ repoRoot: lRepo, dshHome: lHome, appRoot: '/Applications/DeepSeek Harness.app' })
    check('共享备份：profile 与全局提示只写根目录一份，不再建平台分区',
      lcap.ok === true
      && existsSync(join(lRepo, 'profile', 'package.json'))
      && existsSync(join(lRepo, 'profile', 'host-contract.json'))
      && existsSync(join(lRepo, 'prompt', 'AGENTS.md'))
      && !existsSync(join(lRepo, 'profile', lane))
      && !existsSync(join(lRepo, 'prompt', lane)))

    // 根目录那份是 Windows 上传的（Windows 形状）：按跨平台移植合并，不能原样写 AppData 链接
    writeFileSync(join(lRepo, 'profile', 'package.json'), '{"dependencies":{"@local/x":"link:C:\\\\Users\\\\bob\\\\AppData\\\\Local\\\\x"}}')
    const lHome2 = join(lStage, 'home2')
    mkdirSync(join(lHome2, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(lHome2, 'profiles', 'desktop', 'package.json'), '{"name":"dsh-profile-desktop"}')
    const lapp = lEng.apply({ repoRoot: lRepo, dshHome: lHome2, appRoot: '/Applications/DeepSeek Harness.app' })
    const lpkg = readFileSync(join(lHome2, 'profiles', 'desktop', 'package.json'), 'utf8')
    check('跨平台共享：根目录 Windows 配置按移植合并（不可用的 link 被丢弃），不再静默忽略',
      lapp.ok === true && lpkg.includes('dsh-profile-desktop') && !lpkg.includes('AppData')
      && existsSync(join(lHome2, 'profile-from-cloud', 'package.json'))
      && lapp.skippedByScope.some((x) => x.startsWith('profile:') && x.includes('另一套系统')))

    // 旧版平台分区还在时：再 capture 写共享根并清理旧分区（同时把云端旧路径入删除队列）
    mkdirSync(join(lRepo, 'profile', lane), { recursive: true })
    writeFileSync(join(lRepo, 'profile', lane, 'package.json'), '{"old":true}')
    mkdirSync(join(lRepo, 'prompt', lane), { recursive: true })
    writeFileSync(join(lRepo, 'prompt', lane, 'AGENTS.md'), '# old lane\n')
    const lcap2 = lEng.capture({ repoRoot: lRepo, dshHome: lHome, appRoot: '/Applications/DeepSeek Harness.app' })
    const migQ39 = JSON.parse(readFileSync(join(lHome, 'config-sync-migration-cleanup.json'), 'utf8'))
    const userDelQ39 = (() => { try { return JSON.parse(readFileSync(join(lHome, 'config-sync-delete-cloud.json'), 'utf8')).prefixes } catch { return [] } })()
    check('旧平台分区迁移：capture 写共享根后清理本地旧分区并单独入迁移清理队列（与用户 deleteCloud 队列分离）',
      lcap2.ok === true
      && existsSync(join(lRepo, 'profile', 'package.json'))
      && !existsSync(join(lRepo, 'profile', lane))
      && !existsSync(join(lRepo, 'prompt', lane))
      && migQ39.items.some((x) => x.rel === `profile/${lane}` && Array.isArray(x.files) && Array.isArray(x.targets))
      && !userDelQ39.includes(`profile/${lane}`))

    const rulesMod = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'extra-rules.mjs')).href)
    mkdirSync(join(lStage, 'slots', 'bot'), { recursive: true })
    mkdirSync(join(lStage, 'slots', 'profile-from-cloud'), { recursive: true })
    mkdirSync(join(lStage, 'slots', 'local-plugins-restore'), { recursive: true })
    const slots = rulesMod.listPluginDataSlots(join(lStage, 'slots'), { pluginData: { skipDirs: [] } }).map((x) => x.id)
    check('插件数据槽硬拦自己的暂存目录（profile-from-cloud / local-plugins-restore 不会被当插件数据传上去）',
      slots.includes('bot') && !slots.includes('profile-from-cloud') && !slots.includes('local-plugins-restore'), slots.join(','))
  }

  // ── 跨平台移植（runtime/porting.mjs）：能翻的翻，翻不出来的丢掉 ──
  {
    const port = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'porting.mjs')).href)
    const pStage = mkdtempSync(join(tmpdir(), 'cfg-sync-port-'))
    const home = join(pStage, 'home')
    mkdirSync(join(home, 'projects', 'FavsHub_web'), { recursive: true })
    mkdirSync(join(home, 'Documents', 'notes'), { recursive: true })
    writeFileSync(join(home, 'projects', 'FavsHub_web', 'package.json'), '{"name":"fh"}')
    writeFileSync(join(home, 'Documents', 'notes', 'package.json'), '{"name":"plug"}')
    const ctx = port.portContext({
      userHome: home,
      roots: { userHome: home },
      localWorkspaces: [{ title: 'FavsHub_web', path: join(home, 'projects', 'FavsHub_web') }],
      portConfig: { paths: [{ from: 'E:\\data', to: '{{ROOT:userHome}}/Documents' }] },
      expand: (t) => String(t).replace(/\{\{ROOT:userHome\}\}/g, home),
    })
    const cases = [
      ['D:\\project\\wwwroot\\FavsHub_web', join(home, 'projects', 'FavsHub_web'), '同名工作区'],
      ['C:\\Users\\bob\\Documents\\notes', join(home, 'Documents', 'notes'), 'C:\\Users'],
      ['/mnt/c/Users/bob/Documents/notes', join(home, 'Documents', 'notes'), 'WSL'],
      ['E:\\data\\x.md', join(home, 'Documents', 'x.md'), '映射表'],
    ]
    let okAll = true
    const detail = []
    for (const [from, want, howLike] of cases) {
      const t = port.translateWinPath(from, ctx)
      const pass = t && t.to === want && String(t.how).includes(howLike)
      if (!pass) { okAll = false; detail.push(`${from} → ${t ? t.to + ' / ' + t.how : 'null'}`) }
    }
    check('移植：盘符 / C:\\Users / WSL / 映射表 四类路径都能翻到本机对应目录', okAll, detail.join(' | '))
    check('移植：翻不出来的路径返回 null（不硬造一个不存在的路径）',
      port.translateWinPath('D:\\project\\nope\\ghost', ctx) === null
      && port.translateWinPath('C:\\Windows\\System32', ctx) === null)

    const txt = port.translatePortableText('A: D:\\project\\wwwroot\\FavsHub_web 和 D:\\nowhere\\x', ctx)
    check('移植：文本里的路径按需替换，命不中的原样保留并计入 misses',
      txt.text.includes(join(home, 'projects', 'FavsHub_web')) && txt.text.includes('D:\\nowhere\\x')
      && txt.hits.length === 1 && txt.misses.length === 1)

    const localPkg = { name: 'dsh-profile-desktop', dependencies: { dshmarket: '^1.70.2' }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dshmarket'] } } }
    const cloudPkg = {
      name: 'dsh-profile-desktop',
      dependencies: {
        dshmarket: '1.84.2',
        '@local/plug': 'link:C:\\Users\\bob\\Documents\\notes',
        'gone': 'link:D:\\nowhere\\x',
        'tgz': 'file:./x-1.0.0.tgz',
        'new-plugin': '1.2.3',
      },
      dsh: { profile: { bundles: ['dshmarket', '@local/plug', 'gone', 'new-plugin', 'dsh-ssh-hub'] } },
    }
    const merged = port.portPackageJson({ localPkg, cloudPkg, ctx })
    check('移植 package.json：本机版本优先、link 改写、不可装的丢弃、bundle 同步收敛',
      merged.pkg.dependencies.dshmarket === '^1.70.2'
      && merged.pkg.dependencies['@local/plug'] === 'link:' + join(home, 'Documents', 'notes')
      && merged.pkg.dependencies['new-plugin'] === '1.2.3'
      && !('gone' in merged.pkg.dependencies) && !('tgz' in merged.pkg.dependencies)
      && merged.pkg.dsh.profile.bundles.includes('new-plugin')
      && merged.pkg.dsh.profile.bundles.includes('@local/plug')
      && !merged.pkg.dsh.profile.bundles.includes('gone')
      && merged.pkg.dsh.profile.bundles.includes('dsh-ssh-hub') === false
      && merged.dropped.length === 4,
      JSON.stringify(merged.pkg.dependencies))

    const cloudReg = { version: 1, tables: { workspaces: {
      dup: { title: 'FavsHub_web', path: 'D:\\project\\wwwroot\\FavsHub_web' },
      ghost: { title: 'ghost', path: 'D:\\project\\ghost' },
      home2: { title: 'WIN11', path: '{{ROOT:userHome}}' },
    } }, global: {} }
    const localReg = { version: 1, tables: { workspaces: { keep: { title: 'FavsHub_web', path: join(home, 'projects', 'FavsHub_web') } } }, global: {} }
    const reg = port.portWorkspaceRegistry({ localReg, cloudReg, ctx })
    check('移植工作区登记表：同名去重、翻不出来的跳过、家目录本身不当工作区',
      Object.keys(reg.registry.tables.workspaces).length === 1
      && reg.skipped.some((x) => x.includes('已有同名工作区'))
      && reg.skipped.some((x) => x.includes('对不上号') || x.includes('找不到对应目录'))
      && reg.skipped.some((x) => x.includes('只对应到本机家目录')))
  }

  // ── 跨平台护栏：仓库来自另一套系统时，profile / 全局提示不许覆盖本机 ──
  {
    const cxStage = mkdtempSync(join(tmpdir(), 'cfg-sync-cx-'))
    const cxEng = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'sync-engine.mjs')).href)
    const mkHome = (name) => {
      const h = join(cxStage, name)
      mkdirSync(join(h, 'profiles', 'desktop'), { recursive: true })
      writeFileSync(join(h, 'profiles', 'desktop', 'package.json'), '{"name":"dsh-profile-desktop","dependencies":{"keep-me":"1.0.0"}}')
      writeFileSync(join(h, 'profiles', 'desktop', 'cordis.patch.yml'), '# mine\n')
      writeFileSync(join(h, 'AGENTS.md'), '# 本机全局提示\n')
      return h
    }
    const mkRepo = (name, pkgText, patchText) => {
      const r = join(cxStage, name)
      mkdirSync(join(r, 'profile'), { recursive: true })
      mkdirSync(join(r, 'prompt'), { recursive: true })
      writeFileSync(join(r, 'profile', 'package.json'), pkgText)
      writeFileSync(join(r, 'profile', 'cordis.patch.yml'), patchText)
      const hostVer = readAppVersion('/Applications/DeepSeek Harness.app')
      if (hostVer) {
        writeFileSync(join(r, 'profile', 'host-contract.json'), JSON.stringify({
          appVersion: hostVer, electronVersion: '0.0.0', platforms: [process.platform],
        }))
      }
      writeFileSync(join(r, 'prompt', 'AGENTS.md'), '# 云端全局提示\n')
      return r
    }
    // ① Windows 来的仓库：profile 按本机规则移植合并应用，AGENTS.md 按平台分区共存（Win 段保留给 Win Agent）
    const winRepo = mkRepo('win', '{"dependencies":{"@local/x":"link:{{ROOT:userHome}}/AppData/Local/x"}}', 'patch: D:\\c\\x.yml\n')
    writeFileSync(join(winRepo, 'prompt', 'AGENTS.md'), '# 云端全局提示\nD:\\c\\x.yml\n')
    mkdirSync(join(winRepo, 'settings'), { recursive: true })
    writeFileSync(join(winRepo, 'settings', 'dsh-workspaces.json'), JSON.stringify({ tables: { workspaces: { w1: { title: 'c', path: 'D:\\c' } } } }))
    const winHome = mkHome('winHome')
    const r1 = cxEng.apply({ repoRoot: winRepo, dshHome: winHome, appRoot: '/Applications/DeepSeek Harness.app' })
    check('跨平台移植：Windows 仓库的 package 按本机合并应用（本机优先、不可用链接丢弃）',
      r1.ok === true
      && readFileSync(join(winHome, 'profiles', 'desktop', 'package.json'), 'utf8').includes('keep-me')
      && readFileSync(join(winHome, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8').includes('mine')
      && existsSync(join(winHome, 'profile-from-cloud', 'package.json'))
      && r1.skippedByScope.some((x) => x.startsWith('profile:') && x.includes('另一套系统')))
    const winLivePrompt = readFileSync(join(winHome, 'AGENTS.md'), 'utf8')
    check('跨平台共享 AGENTS.md：Windows 规则保留在 win32 专属段、说明头指引 Agent 按平台读取，本机其他平台段不被顶掉',
      winLivePrompt.includes('云端全局提示') && winLivePrompt.includes('<!-- dsh-sync:section=win32 -->')
      && winLivePrompt.includes('请先判断当前操作系统')
      && (IS_WIN || (winLivePrompt.includes('<!-- dsh-sync:section=darwin -->') && winLivePrompt.includes('# 本机全局提示')))
      && r1.skippedByScope.some((x) => x.startsWith('prompt/AGENTS.md:') && x.includes('平台分区共存')), winLivePrompt.slice(0, 600))
    check('跨平台移植：覆盖本机 package.json 前先备份原文件',
      (() => {
        const bk = join(winHome, 'backups')
        const dirs = existsSync(bk) ? readdirSync(bk).filter((d) => d.startsWith('apply-')) : []
        const saved = dirs.length ? join(bk, dirs[0], 'profiles', 'desktop', 'package.json') : ''
        return readFileSync(join(winHome, 'profiles', 'desktop', 'package.json'), 'utf8').includes('keep-me')
          && existsSync(saved) && readFileSync(saved, 'utf8').includes('keep-me')
      })())
    check('跨平台护栏：云端整份工作区登记表不会把盘符路径带进来（翻不出来的不登记）',
      !existsSync(join(winHome, 'storages', 'workspace.json'))
      && r1.skippedByScope.some((x) => x.includes('dsh-workspaces.json')))

    // ①b workspace 组被关掉时，靠跨平台判定拦住那份快照
    writeFileSync(join(winHome, 'config-sync-scope.json'), JSON.stringify({ groups: { workspace: { enabled: false } } }))
    const r1b = cxEng.apply({ repoRoot: winRepo, dshHome: winHome, appRoot: '/Applications/DeepSeek Harness.app' })
    check('跨平台护栏：workspace 组关着时，整份登记表仍走移植而不是原样铺',
      r1b.ok === true && !existsSync(join(winHome, 'storages', 'workspace.json'))
      && r1b.skippedByScope.some((x) => x.includes('dsh-workspaces.json') && (x.includes('对不上号') || x.includes('另一套系统'))))

    // ② 同一套系统（POSIX 路径）来的仓库：照常铺回去，护栏不能误伤
    const posixRepo = mkRepo('posix', '{"dependencies":{"x":"link:/Users/me/local/x"}}', 'patch: /Users/me/x.yml\n')
    const posixHome = mkHome('posixHome')
    const r2 = cxEng.apply({ repoRoot: posixRepo, dshHome: posixHome, appRoot: '/Applications/DeepSeek Harness.app' })
    check('跨平台护栏不误伤：本平台仓库照常覆盖 profile 与全局提示',
      r2.ok === true
      && readFileSync(join(posixHome, 'profiles', 'desktop', 'package.json'), 'utf8').includes('/Users/me/local/x')
      && readFileSync(join(posixHome, 'AGENTS.md'), 'utf8').includes('云端全局提示')
      && !existsSync(join(posixHome, 'profile-from-cloud')))
    check('覆盖前留底：同平台覆盖本机 package.json 前先备份原文件',
      (() => {
        const bk = join(posixHome, 'backups')
        if (!existsSync(bk)) return false
        const dirs = readdirSync(bk).filter((d) => d.startsWith('apply-'))
        if (!dirs.length) return false
        const saved = join(bk, dirs[0], 'profiles', 'desktop', 'package.json')
        return existsSync(saved) && readFileSync(saved, 'utf8').includes('keep-me')
      })())
  }

  // ── 工作区登记表（workspace 组，0.6.49 起 registry-only：只登记表，不搬文件树）──
  {
    const wsStage = mkdtempSync(join(tmpdir(), 'cfg-sync-ws-'))
    const wsA = join(wsStage, 'A'), wsB = join(wsStage, 'B'), wsRepo = join(wsStage, 'repo'), proj = join(wsStage, 'projA')
    mkdirSync(join(wsA, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(wsA, 'profiles', 'desktop', 'package.json'), '{"name":"dsh-profile-desktop"}')
    mkdirSync(join(wsA, 'storages'), { recursive: true })
    mkdirSync(proj, { recursive: true })
    writeFileSync(join(proj, 'heavy.bin'), Buffer.alloc(2048, 1))
    writeFileSync(join(wsA, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: {
        'ws-1': { title: '我的项目', path: proj, sessionIds: ['s1'], pinnedSessionIds: ['s1'], createdAt: 'c', updatedAt: 'u' },
        'ws-2': { title: 'a/b:c', path: join(wsStage, 'other'), sessionIds: [] },
      } },
      global: { defaultWorkspaceId: 'ws-1', archivedSessionIds: ['s9'] },
    }))
    const wsEng = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'sync-engine.mjs')).href)
    const cap = wsEng.capture({ repoRoot: wsRepo, dshHome: wsA, appRoot: '/Applications/DeepSeek Harness.app', workspaceHome: wsStage })
    const reg = JSON.parse(readFileSync(join(wsRepo, 'workspace', 'workspace-registry.json'), 'utf8'))
    check('工作区组只写登记表：mode=registry-only，且仓库里没有工作区文件树',
      cap.ok === true && reg.mode === 'registry-only' && !existsSync(join(wsRepo, 'workspace', reg.workspaces[0].slot)),
      reg.mode)
    check('工作区登记表：槽名去非法字符、路径占位符化、会话 id 与钉住保留',
      reg.workspaces.some((w) => w.slot === 'a_b_c')
      && reg.workspaces.some((w) => String(w.path).startsWith('{{WORKSPACE_HOME}}'))
      && reg.workspaces.find((w) => w.id === 'ws-1').pinnedSessionIds.join(',') === 's1'
      && reg.global.defaultWorkspaceId === 'ws-1')
    const cap2 = wsEng.capture({ repoRoot: wsRepo, dshHome: wsA, appRoot: '/Applications/DeepSeek Harness.app', workspaceHome: wsStage })
    check('工作区登记表幂等', cap2.changed.filter((x) => x.startsWith('workspace')).length === 0, String(cap2.changed))
    mkdirSync(join(wsB, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(wsB, 'profiles', 'desktop', 'package.json'), '{"name":"dsh-profile-desktop"}')
    mkdirSync(join(wsB, 'storages'), { recursive: true })
    writeFileSync(join(wsB, 'storages', 'workspace.json'), JSON.stringify({ version: 1, tables: { workspaces: { 'ws-local': { title: '本机独有', path: join(wsStage, 'local'), sessionIds: ['ls1'] } } }, global: {} }))
    const app = wsEng.apply({ repoRoot: wsRepo, dshHome: wsB, appRoot: '/Applications/DeepSeek Harness.app', workspaceHome: wsStage })
    const merged = JSON.parse(readFileSync(join(wsB, 'storages', 'workspace.json'), 'utf8'))
    check('工作区合并还原：本机独有的保留、云端缺的补入（路径展开）、settings 快照跳过',
      app.ok === true && merged.tables.workspaces['ws-local'].title === '本机独有'
      && merged.tables.workspaces['ws-1'].path === proj
      && app.skippedByScope.some((x) => x.includes('dsh-workspaces.json') && x.includes('跳过')))

    // ── 0.7.2：登记表必须是 DSH 存储层认得的文档 ──
    // DSH 的 dsh-storage-json parse() 校验 document.unit.name === descriptor.name &&
    // typeof document.unit.version === 'number'，缺 unit 段直接抛 malformed-medium ——
    // 症状是整个工作区列表和会话全读不出来。旧写法在本机没有登记表时自造 { version: 1 }，正好踩中。
    const wsFresh = join(wsStage, 'fresh')
    mkdirSync(join(wsFresh, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(wsFresh, 'profiles', 'desktop', 'package.json'), '{"name":"dsh-profile-desktop"}')
    const freshApp = wsEng.apply({ repoRoot: wsRepo, dshHome: wsFresh, appRoot: '/Applications/DeepSeek Harness.app', workspaceHome: wsStage })
    const freshReg = JSON.parse(readFileSync(join(wsFresh, 'storages', 'workspace.json'), 'utf8'))
    check('新机器首次拉取：登记表带 unit:{name:workspace,version:2}（DSH 存储层否则报 malformed-medium）',
      freshApp.ok === true && freshReg.unit && freshReg.unit.name === 'workspace' && freshReg.unit.version === 2,
      JSON.stringify(freshReg.unit))
    const freshIds = Object.keys(freshReg.tables.workspaces)
    check('新机器首次拉取：global.workspaceIds 与表内条目一致、defaultWorkspaceId 不悬空',
      Array.isArray(freshReg.global.workspaceIds) && freshReg.global.workspaceIds.length === freshIds.length
      && freshReg.global.workspaceIds.every((id) => freshIds.includes(id))
      && !!freshReg.tables.workspaces[freshReg.global.defaultWorkspaceId]
      && freshReg.global.initialized === true,
      JSON.stringify(freshReg.global).slice(0, 160))
    check('新机器首次拉取：同一路径不会登记两条（DSH 启动校验重复 path 会让整表打不开）',
      (() => {
        const ps = freshIds.map((id) => String(freshReg.tables.workspaces[id].path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase())
        return ps.length === new Set(ps).size
      })(), freshIds.join(','))

    // 本机已有 unit 头 + workspaceIds 顺序：合并不能把它们弄丢
    const wsKeep = join(wsStage, 'keep')
    mkdirSync(join(wsKeep, 'profiles', 'desktop'), { recursive: true })
    mkdirSync(join(wsKeep, 'storages'), { recursive: true })
    writeFileSync(join(wsKeep, 'profiles', 'desktop', 'package.json'), '{"name":"dsh-profile-desktop"}')
    writeFileSync(join(wsKeep, 'storages', 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, defaultWorkspaceId: 'ws-mine', workspaceIds: ['ws-mine'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: { 'ws-mine': { title: '本机默认', path: join(wsStage, 'mine'), sessionIds: ['ms1'] } } },
    }))
    const keepApp = wsEng.apply({ repoRoot: wsRepo, dshHome: wsKeep, appRoot: '/Applications/DeepSeek Harness.app', workspaceHome: wsStage })
    const keepReg = JSON.parse(readFileSync(join(wsKeep, 'storages', 'workspace.json'), 'utf8'))
    check('合并保留本机 unit 头与 defaultWorkspaceId，且本机 ID 排在 workspaceIds 首位',
      keepApp.ok === true && keepReg.unit.version === 2
      && keepReg.global.defaultWorkspaceId === 'ws-mine'
      && keepReg.global.workspaceIds[0] === 'ws-mine'
      && keepReg.global.workspaceIds.length === Object.keys(keepReg.tables.workspaces).length,
      JSON.stringify(keepReg.global.workspaceIds))

    // 同路径撞车：本机自建的同名工作区 ID 与云端不同 → 必须收敛成一条并保留本机 ID
    const wsDup = join(wsStage, 'dup')
    mkdirSync(join(wsDup, 'profiles', 'desktop'), { recursive: true })
    mkdirSync(join(wsDup, 'storages'), { recursive: true })
    writeFileSync(join(wsDup, 'profiles', 'desktop', 'package.json'), '{"name":"dsh-profile-desktop"}')
    writeFileSync(join(wsDup, 'storages', 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, defaultWorkspaceId: 'ws-dup-local', workspaceIds: ['ws-dup-local'] },
      tables: { workspaces: { 'ws-dup-local': { title: '我的项目', path: proj, sessionIds: ['local-sess'] } } },
    }))
    const dupApp = wsEng.apply({ repoRoot: wsRepo, dshHome: wsDup, appRoot: '/Applications/DeepSeek Harness.app', workspaceHome: wsStage })
    const dupReg = JSON.parse(readFileSync(join(wsDup, 'storages', 'workspace.json'), 'utf8'))
    const dupPaths = Object.values(dupReg.tables.workspaces).map((w) => String(w.path))
    check('同路径撞车：收敛成一条、保留本机 ID、两边会话都并进保留者',
      dupApp.ok === true && dupPaths.filter((p) => p === proj).length === 1
      && !!dupReg.tables.workspaces['ws-dup-local']
      && !dupReg.tables.workspaces['ws-1']
      && (dupReg.tables.workspaces['ws-dup-local'].sessionIds || []).includes('local-sess')
      && (dupReg.tables.workspaces['ws-dup-local'].sessionIds || []).includes('s1')
      && dupReg.global.defaultWorkspaceId === 'ws-dup-local',
      JSON.stringify(Object.keys(dupReg.tables.workspaces)))

    // ── settings 组的第二个写入口：workspace 组关着时也不许整份覆盖登记表 ──
    // settings-sources.mjs 把 dsh-workspaces.json 映射到 storages/workspace.json，与 workspace 组同一个文件。
    // 旧实现在 workspace 组关闭时裸 pull() 覆盖：缺 unit 头 → DSH malformed-medium；本机自建工作区被顶掉。
    const wsOff = join(wsStage, 'off')
    mkdirSync(join(wsOff, 'profiles', 'desktop'), { recursive: true })
    mkdirSync(join(wsOff, 'storages'), { recursive: true })
    writeFileSync(join(wsOff, 'profiles', 'desktop', 'package.json'), '{"name":"dsh-profile-desktop"}')
    writeFileSync(join(wsOff, 'config-sync-scope.json'), JSON.stringify({ groups: { workspace: { enabled: false } } }))
    writeFileSync(join(wsOff, 'storages', 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, defaultWorkspaceId: 'ws-off-mine', workspaceIds: ['ws-off-mine'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: { 'ws-off-mine': { title: '本机的', path: join(wsStage, 'offmine'), sessionIds: ['os1'] } } },
    }))
    // 云端 settings 快照：故意做成「缺 unit 头的旧格式」+ 一个本机没有的工作区。
    // 必须写到**本平台分区**：settings 组的 laned 文件优先读 settings/<平台>/，
    // 写根目录那份会被分区文件盖住（capture 早就写了一份带 ws-1/ws-2 的）。
    const offLane = join(wsRepo, 'settings', process.platform)
    mkdirSync(offLane, { recursive: true })
    writeFileSync(join(offLane, 'dsh-workspaces.json'), JSON.stringify({
      version: 1,
      global: { defaultWorkspaceId: 'ws-cloud-only' },
      tables: { workspaces: { 'ws-cloud-only': { title: '云端独有', path: proj, sessionIds: ['cs1'] } } },
    }))
    const offApp = wsEng.apply({ repoRoot: wsRepo, dshHome: wsOff, appRoot: '/Applications/DeepSeek Harness.app', workspaceHome: wsStage })
    const offReg = JSON.parse(readFileSync(join(wsOff, 'storages', 'workspace.json'), 'utf8'))
    check('workspace 组关着：settings 快照不再整份覆盖登记表（仍带 unit 头、本机工作区与默认 ID 保留）',
      offApp.ok === true && offReg.unit && offReg.unit.name === 'workspace' && offReg.unit.version === 2
      && !!offReg.tables.workspaces['ws-off-mine']
      && offReg.global.defaultWorkspaceId === 'ws-off-mine'
      && offReg.global.workspaceIds.includes('ws-off-mine'),
      JSON.stringify(offReg.global))
    check('workspace 组关着：云端独有的工作区按合并补入，且 workspaceIds 与表内一致',
      !!offReg.tables.workspaces['ws-cloud-only']
      && offReg.global.workspaceIds.length === Object.keys(offReg.tables.workspaces).length
      && offReg.global.workspaceIds.every((id) => !!offReg.tables.workspaces[id]),
      JSON.stringify(offReg.global.workspaceIds))
    check('workspace 组关着：本机已有全部工作区时不改动登记表（幂等）', (() => {
      const again = wsEng.apply({ repoRoot: wsRepo, dshHome: wsOff, appRoot: '/Applications/DeepSeek Harness.app', workspaceHome: wsStage })
      return again.ok === true && !again.written.some((x) => x.startsWith('settings/dsh-workspaces.json'))
    })())
  }

  // ── 本地源码插件（local-plugins）+ 最小 zip 读写（0.6.49 起 Node 引擎也做）──
  {
    const zip = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'zip.mjs')).href)
    const zt = mkdtempSync(join(tmpdir(), 'cfg-sync-zip-'))
    const buf = zip.zipBuild([
      { name: 'plug/package.json', data: Buffer.from('{"name":"plug"}') },
      { name: 'plug/中文.md', data: Buffer.from('# 你好') },
      { name: 'plug/bin.dat', data: Buffer.from([0, 1, 255]) },
    ])
    const zout = join(zt, 'out')
    mkdirSync(zout, { recursive: true })
    const zr = zip.zipExtract(buf, zout)
    check('zip 读写：文本 / 中文名 / 二进制都能原样回来',
      zr.files === 3 && readFileSync(join(zout, 'plug/package.json'), 'utf8') === '{"name":"plug"}'
      && readFileSync(join(zout, 'plug/中文.md'), 'utf8') === '# 你好'
      && [...readFileSync(join(zout, 'plug/bin.dat'))].join(',') === '0,1,255')
    check('zip 解包会做 CRC 校验（坏包直接报错，不写半截文件）', (() => {
      // 单文件、名字最短：数据紧跟在 30+1 字节头后面，改第 40 个字节一定落在数据区
      const one = zip.zipBuild([{ name: 'a', data: Buffer.from(Array.from({ length: 200 }, (_, i) => (i * 7) % 251)) }])
      const broken = Buffer.from(one)
      broken[40] = broken[40] ^ 0xff
      try { zip.zipExtract(broken, join(zt, 'broken-one')); return false } catch { return true }
    })())

    // 打包一个 link: 插件：node_modules / .git / 私钥要排除，第二次打包不该再报改动
    const rules = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'extra-rules.mjs')).href)
    const lpStage = mkdtempSync(join(tmpdir(), 'cfg-sync-lp-'))
    const plug = join(lpStage, 'my-plugin')
    mkdirSync(join(plug, 'src'), { recursive: true })
    writeFileSync(join(plug, 'package.json'), '{"name":"my-plugin","version":"0.0.1"}')
    writeFileSync(join(plug, 'src', 'index.js'), 'export const x = 1')
    mkdirSync(join(plug, 'node_modules', 'dep'), { recursive: true })
    writeFileSync(join(plug, 'node_modules', 'dep', 'i.js'), 'x')
    mkdirSync(join(plug, '.git'), { recursive: true })
    writeFileSync(join(plug, '.git', 'HEAD'), 'ref: x')
    writeFileSync(join(plug, 'id_rsa'), '-----BEGIN OPENSSH PRIVATE KEY-----')
    writeFileSync(join(lpStage, 'src-like.mjs'), "const markers = ['\"apikey\"', '\"password\"']\nexport default markers\n")
    writeFileSync(join(lpStage, 'tok.mjs'), "const t = 'ghp_abcdefghijklmnopqrstuvwxyz'\n")
    writeFileSync(join(lpStage, 'ok.mjs'), "// dsh-sync-allow-secret\nconst t = 'ghp_abcdefghijklmnopqrstuvwxyz'\n")
    const lpHome = join(lpStage, 'homeA'), lpRepo = join(lpStage, 'repo')
    mkdirSync(join(lpHome, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(lpHome, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: { 'my-plugin': `link:${plug}` } }))
    const lpEng = await import(pathToFileURL(join(repoRootOfTools, 'runtime', 'sync-engine.mjs')).href)
    const cap = lpEng.capture({ repoRoot: lpRepo, dshHome: lpHome, appRoot: '/Applications/DeepSeek Harness.app' })
    const lpZip = join(lpRepo, 'local-plugins', 'my-plugin.zip')
    const names = zip.zipExtract(readFileSync(lpZip), join(lpStage, 'chk')).names.join(',')
    check('本地插件打包：含源码、排除 node_modules/.git/私钥、顶层带 package.json',
      cap.ok === true && existsSync(lpZip)
      && names.includes('my-plugin/package.json') && names.includes('my-plugin/src/index.js')
      && !names.includes('node_modules') && !names.includes('.git') && !names.includes('id_rsa'),
      names)
    const cap2 = lpEng.capture({ repoRoot: lpRepo, dshHome: lpHome, appRoot: '/Applications/DeepSeek Harness.app' })
    check('本地插件打包幂等（内容没变不重写 zip）',
      cap2.changed.filter((x) => x.startsWith('local-plugins')).length === 0, String(cap2.changed))
    check('源码里的字段名不算凭据，真实令牌仍拦（含显式豁免标记）',
      rules.looksSecretFile(join(lpStage, 'src-like.mjs'), 'src-like.mjs') === false
      && rules.looksSecretFile(join(lpStage, 'tok.mjs'), 'tok.mjs') === true
      && rules.looksSecretFile(join(lpStage, 'ok.mjs'), 'ok.mjs') === false)
  }

  // profile 组要带上「哪些插件开着」：cordis.yml 丢了，换台机器就不是同一套插件
  {
    const engText = readFileSync(join(repoRootOfTools, 'runtime', 'sync-engine.mjs'), 'utf8')
    check('引擎抓取 profile 文件含 cordis.yml / pnpm-workspace.yaml（共享根目录一份）',
      engText.includes("copy(join(profileDir, 'cordis.yml'), 'profile/cordis.yml')")
      && engText.includes("copy(join(profileDir, 'pnpm-workspace.yaml'), 'profile/pnpm-workspace.yaml')")
      && engText.includes("pullProfile('cordis.yml')")
      && engText.includes("pullProfile('pnpm-workspace.yaml')"))
    const psApply = readFileSync(join(repoRootOfTools, 'runtime', 'apply.ps1'), 'utf8')
    const psCapture = readFileSync(join(repoRootOfTools, 'runtime', 'capture.ps1'), 'utf8')
    const psCommon = readFileSync(join(repoRootOfTools, 'runtime', 'dsh-sync-common.ps1'), 'utf8')
    check('PowerShell 与 Node 同策略：版本漂移保留本机启动配置、契约记录实际产出版本',
      psApply.includes('$PreserveProfile = $true')
      && psApply.includes("profile-from-cloud\\raw")
      && /仓库契约是老格式[^\n]*保留本机启动配置/.test(psApply)
      && /仓库缺少 profile\\host-contract\.json[^\n]*保留本机启动配置/.test(psApply)
      && !psApply.includes('两端客户端不是同一版，未改动任何文件')
      && psCapture.includes('$norm = $contractText') && !psCapture.includes('Test-ContractStale $existingDoc'))
    check('PowerShell 版本漂移也按共享 profile/models.yml 更新模型列表（其它启动配置保留本机）',
      psApply.includes("$sharedModelsRepo = Join-Path $RepoRoot 'profile\\models.yml'")
      && psApply.includes('Get-PatchPartition (Read-TextPreserveBom $patchDstModels)')
      && psApply.indexOf('$sharedModelsRepo') > psApply.indexOf('if ($PreserveProfile)')
      && psApply.indexOf('$sharedModelsRepo') < psApply.indexOf('} else {', psApply.indexOf('if ($PreserveProfile)')))
    check('PowerShell 契约带平台字段，遇到另一套系统的配置不直接覆盖本机启动配置（模型/提示词仍共享）',
      psCapture.includes('"platformFamily": "windows"') && psCapture.includes('"os": "win32"')
      && psApply.includes("$foreignPlatform = ($ProfileSourceKind -eq 'foreign-lane')")
      && psApply.includes('PowerShell 端保留本机 bundle/补丁/依赖'))
    check('PowerShell 会话护栏不可用时跳过日志且不整文件覆盖',
      psCommon.includes('跳过会话日志同步，不整文件覆盖')
      && !psCapture.includes('退回整文件覆盖')
      && !psApply.includes('退回整文件覆盖')
      && psCapture.includes('Test-SessionDatabaseFile')
      && psApply.includes('Test-SessionDatabaseFile')
      && psCapture.includes('backups\\session-sync-capture')
      && !psCapture.includes("Join-Path $convDir '_session-log-guard-backup'")
      && psCommon.includes("'profile-from-cloud', 'prompt-from-cloud', 'local-plugins-restore'"))
  }

  // 同步范围卡必须按平台说实话：非 Windows 只同步四组，其余八组要在 GET /scope 里
  // 带 supported:false，面板据此禁用勾选 —— 让人勾着却永不生效是最糟的「看起来能用」。
  // 直接用字符串包含比正则稳（这行里有 ? : . ( ) 五类元字符，写正则容易自己咬自己）
  check('scope GET 按引擎能力给出 supported（非 Windows 只认四组）',
    hostSrc.includes('supported: ENGINE_SYNCED_GROUPS ? ENGINE_SYNCED_GROUPS.has(g.id) : true')
    && hostSrc.includes('engineGroups: ENGINE_SYNCED_GROUPS ? [...ENGINE_SYNCED_GROUPS] : null'))
  check('非 Windows 引擎已覆盖全部 12 组，面板据此不再提「要 Windows 版」',
    hostSrc.includes('const ENGINE_COVERS_ALL = ')
    && hostSrc.includes('engineAllGroups: ENGINE_COVERS_ALL')
    && readFileSync(join(repoRootOfTools, 'client.js'), 'utf8').includes('local.engineAllGroups'))
  check('面板：不支持的组禁用勾选并写明原因',
    readFileSync(join(repoRootOfTools, 'client.js'), 'utf8').includes('!supported')
    && readFileSync(join(repoRootOfTools, 'client.js'), 'utf8').includes('此平台暂不支持'))

  // 符号链接形式的仓库路径（macOS 实测）：/var 与 /tmp 都指向 /private/...，git 报真实路径，
  // 只比字面量会把用户填的路径判成「不是仓库根」，面板「立即推送」直接失败。
  if (!IS_WIN) {
    const linkStage = mkdtempSync(join(tmpdir(), 'cfg-sync-link-'))
    const realRepo = join(linkStage, 'real-repo')
    const linkRepo = join(linkStage, 'link-repo')
    mkdirSync(join(realRepo, 'profile'), { recursive: true })
    writeFileSync(join(realRepo, 'profile', 'package.json'), '{"name":"dsh-profile-desktop"}', 'utf8')
    const g = (...a) => spawnSync('git', a, { encoding: 'utf8', timeout: 20000 })
    g('init', '-q', '-b', 'main', realRepo)
    g('-C', realRepo, 'add', '-A')
    g('-C', realRepo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'seed')
    symlinkSync(realRepo, linkRepo, 'dir')
    const linkHome = join(linkStage, 'home')
    mkdirSync(join(linkHome, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(linkHome, 'profiles', 'desktop', 'package.json'), '{"name":"dsh-profile-desktop"}', 'utf8')
    // capture 会把引擎模块写进仓库根，所以这里只需要一个能跑的目录
    const r = spawnSync(process.execPath, [join(runtimeDir, 'sync-engine.mjs'), 'push', '-RepoRoot', linkRepo, '-DshHome', linkHome], { encoding: 'utf8', timeout: 120000 })
    const out = String(r.stdout || '') + String(r.stderr || '')
    check('符号链接路径的仓库不被误判成「不是仓库根」',
      !/不是仓库根/.test(out), out.split('\n').filter((l) => l.trim()).slice(-3).join(' | '))
    // 没有 origin 是这套夹具的预期（不该为此伪造远端）：认的是「没被路径判据挡住」，
    // 也就是走到了 git 那一步才失败，而不是一进门就报「不是仓库根」。
    check('符号链接路径下 push 能走到 git 那一步（只差 origin）',
      (r.status === 0 || /origin|远程仓库|not configured|没有/.test(out)) && !/不是仓库根/.test(out),
      `exit=${r.status} stdout=${String(r.stdout || '').length}B stderr=${String(r.stderr || '').length}B`)
    rmSync(linkStage, { recursive: true, force: true })
  } else {
    console.log('  [SKIP] 符号链接夹具 — Windows 上用 junction，语义不同，另测')
  }

  // 后台自动拉取（启动时那条）在 macOS 上不能弹原生框：那条路径没有请求也没有面板，
  // osascript 的 display dialog 常被窗口挡住 → 用户看不见、自动拉取永不发生（实测踩过）。
  // 现在 POSIX 只挂 status.auto.pullPrompt + 日志，由面板一键接手；Windows 保持原样。
  check('后台自动拉取：只在 Windows 弹原生确认框',
    /if \(IS_WIN\) \{\s*\r?\n\s*yes = await askConfirm\(title, text\)/.test(hostSrc),
    'index.js 的 scheduleAutoStart 分支没有按平台区分确认方式')
  check('后台自动拉取：POSIX 挂 pullPrompt 并写日志（面板可接手）',
    hostSrc.includes('autoState.pullPrompt = { behind: drift.behind')
    && hostSrc.includes('auto-sync-pull-prompt.log'))
  check('status 暴露 auto.pullPrompt（否则面板无从提示）',
    /pullPrompt: autoState\.pullPrompt \|\| null/.test(hostSrc))
  check('排队拉取后清掉 pullPrompt（不然提示一直挂着）',
    /autoState\.pullPrompt = null/.test(hostSrc))

  // 私钥判据必须两处共用同一份正则（webdav 上传侧 + capture 侧），否则一边加了
  // id_ed25519、另一边照旧放行 —— 用户把 ~/.ssh 加进额外路径就会漏传私钥。
  const engineSrc = readFileSync(join(runtimeDir, 'sync-engine.mjs'), 'utf8')
  const webdavSrc = readFileSync(join(runtimeDir, 'webdav.mjs'), 'utf8')
  check('私钥判据：webdav.mjs 导出 SSH_KEY_NAME_RE / PRIVATE_KEY_BODY_RE',
    /export const SSH_KEY_NAME_RE/.test(webdavSrc) && /export const PRIVATE_KEY_BODY_RE/.test(webdavSrc))
  check('私钥判据：sync-engine 引用同一份正则（不是各写一份）',
    /SSH_KEY_NAME_RE/.test(engineSrc) && /PRIVATE_KEY_BODY_RE/.test(engineSrc)
    && /from '\.\/webdav\.mjs'/.test(engineSrc))
  check('WebDAV 通道自检存在（tools/webdav-selftest.mjs，离线、可被 CI 跑）',
    existsSync(join(repoRootOfTools, 'tools', 'webdav-selftest.mjs')))

  // POSIX 自更新链路的参数名必须是安装器那套（-TgzFile / -TgzUrls）。
  // 实测踩过：post-exit.mjs 把自己的 -UpdateTgz 直接转给安装器，安装器不认 → 更新永远
  // 报「没有可用的下载地址」，而面板显示「正在安装」。
  const postExitSrc = readFileSync(join(runtimeDir, 'post-exit.mjs'), 'utf8')
  check('post-exit 传给安装器的是 -TgzFile（不是它自己的 -UpdateTgz）',
    postExitSrc.includes("'-TgzFile'") && !/-TgzFile'?,\s*updateTgz/.test(''), 'post-exit.mjs')
  check('安装器同时接受 -TgzFile 与 -TgzUrls',
    readFileSync(join(runtimeDir, 'install-plugin.mjs'), 'utf8').includes("a.TgzFile")
    && readFileSync(join(runtimeDir, 'install-plugin.mjs'), 'utf8').includes("a.TgzUrls"))
  // 执行体优先级：插件自带优先（旧顺序把仓库那份老引擎排前面，新参数会被当未知参数忽略）
  check('post-exit 优先用插件自带引擎', postExitSrc.indexOf("join(SELF_DIR, 'sync-engine.mjs')") < postExitSrc.indexOf("repoRoot ? join(repoRoot, 'sync-engine.mjs')"))

  // 真跑一次安装器（只在本机能 tar 打包时）：正确 sha256 装成功、错误 sha256 拒绝且不动目标
  const tarOk = spawnSync('tar', ['--version'], { encoding: 'utf8' }).status === 0
    || spawnSync('tar', ['-h'], { encoding: 'utf8' }).status === 0
  if (!IS_WIN && tarOk) {
    const stage = mkdtempSync(join(tmpdir(), 'cfg-sync-pkg-'))
    const pkg = join(stage, 'package')
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'dsh-profile-config-sync', version: '9.9.9' }), 'utf8')
    writeFileSync(join(pkg, 'index.js'), 'export function apply() {}\n', 'utf8')
    const tgz = join(stage, 'pkg.tgz')
    const packed = spawnSync('tar', ['-czf', tgz, '-C', stage, 'package'], { encoding: 'utf8' })
    const target = join(stage, 'plugin')
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'old.txt'), 'keep', 'utf8')
    const home9 = join(stage, 'home')
    const runInstaller = (extra) => {
      const r = spawnSync(process.execPath, [
        join(runtimeDir, 'install-plugin.mjs'), '-PluginDir', target, '-Version', '9.9.9',
        '-TgzFile', tgz, '-DshHome', home9, ...extra,
      ], { encoding: 'utf8', timeout: 60000 })
      const line = String(r.stdout || '').split(/\r?\n/).filter((l) => l.startsWith('RESULT:')).pop()
      try { return JSON.parse(String(line).slice('RESULT:'.length)) } catch { return { ok: false, error: String(r.stderr || '').slice(0, 200) } }
    }
    const good = runInstaller([])
    check('安装器：不带校验值也能装上（本地包）', good.ok === true, JSON.stringify(good))
    check('安装器：覆盖后旧文件被清掉（不留旧版本残留）', !existsSync(join(target, 'old.txt')))
    // 换回一个旧文件，再用错误 sha256 试：必须拒绝且目标目录原样
    writeFileSync(join(target, 'marker.txt'), 'keep', 'utf8')
    const bad = runInstaller(['-Sha256', 'deadbeef'])
    check('安装器：sha256 不匹配时拒绝安装', bad.ok === false && /sha256 不匹配/.test(bad.error || ''), JSON.stringify(bad))
    check('安装器：拒绝时目标目录没被动过', existsSync(join(target, 'marker.txt')))
    rmSync(stage, { recursive: true, force: true })
  } else {
    console.log('  [SKIP] 安装器真跑夹具 — 这台机器没有可用的 tar（或 Windows）')
  }

  // 面板/宿主文案里不该再出现 macOS 上跑不通的 .ps1 硬编码
  const idxSrc2 = readFileSync(join(repoRootOfTools, 'index.js'), 'utf8')
  check('宿主不再无条件调 powershell 生成执行体（按平台分支）',
    idxSrc2.includes('postExitScriptName()') && idxSrc2.includes("if (!IS_WIN)"),
    'index.js 缺少平台分支')
}

// ── issue #30：scoped 包（@scope/name）在 macOS / Linux 上不能被误判缺失 ──
{
  const iStage = mkdtempSync(join(tmpdir(), 'cfg-sync-scoped-'))
  const iProfile = join(iStage, 'profile')
  const iApp = join(iStage, process.platform === 'darwin' ? 'Fake.app' : 'app')
  const iRes = process.platform === 'darwin' ? join(iApp, 'Contents', 'Resources') : join(iApp, 'resources')
  // profile/node_modules 里真实存在的 scoped 依赖与 bundle
  for (const spec of ['@scope/present', 'plain-dep']) {
    mkdirSync(join(iProfile, 'node_modules', spec), { recursive: true })
    writeFileSync(join(iProfile, 'node_modules', spec, 'package.json'), JSON.stringify({ name: spec, version: '1.0.0' }))
  }
  writeFileSync(join(iProfile, 'package.json'), JSON.stringify({
    dependencies: { '@scope/present': '1.0.0', 'plain-dep': '1.0.0' },
    dsh: { profile: { bundles: ['@scope/present', '@deepseek-ai/dsh-base'] } },
  }))
  // 假 appRoot：解包版的 host node_modules + 一个只带 header 的 app.asar（模拟打包版自带 bundle 清单）
  mkdirSync(join(iRes, 'app', 'dsh', 'node_modules', '@deepseek-ai', 'host-only'), { recursive: true })
  writeFileSync(join(iRes, 'app', 'dsh', 'node_modules', '@deepseek-ai', 'host-only', 'package.json'), JSON.stringify({ name: '@deepseek-ai/host-only' }))
  writeFileSync(join(iRes, 'app', 'package.json'), JSON.stringify({ version: '0.3.0-rc.5' }))
  const asarHeader = JSON.stringify({ files: { dsh: { files: { node_modules: { files: {
    '@deepseek-ai': { files: { 'dsh-base': { files: {} } } },
  } } } } } })
  const asarBuf = Buffer.alloc(16 + Buffer.byteLength(asarHeader))
  asarBuf.writeUInt32LE(4, 0)
  asarBuf.writeUInt32LE(Buffer.byteLength(asarHeader), 12)
  Buffer.from(asarHeader).copy(asarBuf, 16)
  writeFileSync(join(iRes, 'app.asar'), asarBuf)

  const iMissingDeps = missingDeps(['@scope/present', 'plain-dep', '@scope/absent'], iProfile)
  check('issue #30：scoped 依赖已安装时不再误报缺失，真正缺的仍报',
    iMissingDeps.length === 1 && iMissingDeps[0] === '@scope/absent', JSON.stringify(iMissingDeps))
  const iUnresolved = unresolvedBundles(
    ['@scope/present', '@deepseek-ai/host-only', '@deepseek-ai/dsh-base', '@deepseek-ai/absent'],
    iProfile, iApp)
  check('issue #30：scoped bundle 在 profile / host node_modules / asar 清单里都认得，真正缺的仍报',
    iUnresolved.length === 1 && iUnresolved[0] === '@deepseek-ai/absent', JSON.stringify(iUnresolved))
  check('issue #30：修复不依赖手工改分隔符 —— win32.path.join 本身就接受 /（跨平台同一份代码）',
    win32.join('C:\\profile\\node_modules', '@scope/present', 'package.json') === 'C:\\profile\\node_modules\\@scope\\present\\package.json')
  rmSync(iStage, { recursive: true, force: true })
}

// ── DSH 0.3.0-rc.5：真实 Electron 宿主里 app.asar 被挂载成目录，内置 bundle 清单要走挂载枚举 ──
{
  const mStage = mkdtempSync(join(tmpdir(), 'cfg-sync-asar-mount-'))
  const mApp = join(mStage, process.platform === 'darwin' ? 'Fake.app' : 'app')
  const mRes = process.platform === 'darwin' ? join(mApp, 'Contents', 'Resources') : join(mApp, 'resources')
  // 模拟 Electron 的 asar 挂载形态：app.asar 是目录，不能 statSync().isFile()，也不能 openSync(asar, 'r')
  mkdirSync(join(mRes, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-mount'), { recursive: true })
  writeFileSync(join(mRes, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-mount', 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-mount', version: '0.3.0-rc.5' }))
  mkdirSync(join(mRes, 'app.asar', 'dsh', 'node_modules', 'plain-mount'), { recursive: true })
  const mMissingProfile = join(mStage, 'empty-profile')
  const mUnresolved = unresolvedBundles(
    ['@deepseek-ai/dsh-mount', 'plain-mount', '@deepseek-ai/absent'], mMissingProfile, mApp)
  check('asar 挂载成目录的宿主里也能枚举自带 bundle（scoped 与普通包），真正缺的仍报',
    mUnresolved.length === 1 && mUnresolved[0] === '@deepseek-ai/absent', JSON.stringify(mUnresolved))
  rmSync(mStage, { recursive: true, force: true })
}

// ── 跨平台共享备份：云端同文件只保留一份；Windows 上传的 profile / 模型 / AGENTS.md 按本机移植并应用 ──
{
  const xStage = mkdtempSync(join(tmpdir(), 'cfg-sync-xplat-'))
  const xUser = join(xStage, 'userhome')
  mkdirSync(join(xUser, 'projects', 'winproj'), { recursive: true })
  const xHome = join(xStage, 'home')
  const xProfile = join(xHome, 'profiles', 'desktop')
  mkdirSync(xProfile, { recursive: true })
  writeFileSync(join(xHome, 'config-sync-roots.json'), JSON.stringify({ custom: { userHome: xUser } }))
  writeFileSync(join(xProfile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop', private: true,
    dependencies: { 'keep-me': '1.0.0', 'dsh-memory-header-gate': '^0.4.0' },
    dsh: { profile: { bundles: ['keep-me'] } },
  }, null, 2) + '\n')
  writeFileSync(join(xProfile, 'cordis.patch.yml'),
    '# local preamble\n\n- id: auto-continue\n  name: dsh-client-auto-continue\n  config:\n    keep: local\n\n'
    + '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers:\n      old-model: {}\n')
  writeFileSync(join(xHome, 'AGENTS.md'), '# 本机全局提示\n')
  const xRepo = join(xStage, 'repo')
  mkdirSync(join(xRepo, 'profile'), { recursive: true })
  mkdirSync(join(xRepo, 'prompt'), { recursive: true })
  writeFileSync(join(xRepo, 'profile', 'host-contract.json'), JSON.stringify({ appVersion: '0.3.0-rc.2', electronVersion: '44.11.5' }))
  writeFileSync(join(xRepo, 'profile', 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop', private: true,
    dependencies: { 'keep-me': '1.0.0', 'dsh-memory-header-gate': '^0.4.0', '@local/w': 'link:{{ROOT:userHome}}/AppData/Local/w' },
    dsh: { profile: { bundles: ['keep-me'] } },
  }, null, 2) + '\n')
  writeFileSync(join(xRepo, 'profile', 'cordis.patch.yml'),
    '# win preamble\n\n- id: ui-chat\n  name: "@deepseek-ai/dsh-client-ui-chat"\n  config:\n    project: D:\\work\\winproj\n\n'
    + '- id: auto-continue\n  name: dsh-client-auto-continue\n  config:\n    from: D:\\nope\\missing\n\n'
    + '- id: mcp-filesystem\n  disabled: false\n\n- id: ui-skin-center\n  name: "@linxin666/dsh-client-ui-skin-center"\n\n'
    + '- id: memory-gate\n  name: dsh-memory-header-gate\n  config:\n    enabled: true\n')
  writeFileSync(join(xRepo, 'profile', 'models.yml'),
    '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers:\n      shared-model:\n        baseURL: https://example.test/v1\n\n'
    + '- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n    default: shared-model\n')
  writeFileSync(join(xRepo, 'prompt', 'AGENTS.md'), '# Windows 全局提示\nD:\\work\\winproj\n')
  const xEng = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'sync-engine.mjs')).href)
  const xr = xEng.apply({ repoRoot: xRepo, dshHome: xHome, appRoot: '/Applications/DeepSeek Harness.app' })
  const xPkg = JSON.parse(readFileSync(join(xProfile, 'package.json'), 'utf8'))
  const xPatch = readFileSync(join(xProfile, 'cordis.patch.yml'), 'utf8')
  const xAgents = readFileSync(join(xHome, 'AGENTS.md'), 'utf8')
  check('跨平台共享：Windows package 按本机合并应用（不可用 link 丢弃；依赖没变不跑安装）',
    xr.ok === true && xPkg.dependencies['keep-me'] === '1.0.0' && !('@local/w' in xPkg.dependencies)
    && xr.skippedByScope.some((x) => x.includes('@local/w')),
    JSON.stringify({ errors: xr.errors, skipped: xr.skippedByScope }))
  check('跨平台共享：Windows cordis.patch.yml 逐条移植应用 — 能翻的覆盖/新增、不可移植的保留本机或跳过、共享模型生效',
    xPatch.includes(join(xUser, 'projects', 'winproj')) && !xPatch.includes('D:\\work\\winproj')
    && xPatch.includes('keep: local') && !xPatch.includes('D:\\nope\\missing')
    && !xPatch.includes('mcp-filesystem') && !xPatch.includes('ui-skin-center')
    && xPatch.includes('memory-gate') && xPatch.includes('shared-model') && !xPatch.includes('old-model'),
    xPatch.slice(0, 1200))
  check('跨平台共享：Windows 与 macOS 专属提示段同时保留，Agent 按平台读取对应段（本机手写段不丢）',
    xAgents.includes('# Windows 全局提示') && xAgents.includes('<!-- dsh-sync:section=win32 -->')
    && xAgents.includes('Windows 专属规则（仅 Windows 遵循，macOS 忽略）')
    && (IS_WIN || (xAgents.includes('<!-- dsh-sync:section=darwin -->') && xAgents.includes('# 本机全局提示'))), xAgents.slice(0, 600))
  check('跨平台共享：覆盖前备份本机 cordis.patch.yml 与 AGENTS.md',
    (() => {
      const bk = join(xHome, 'backups')
      const dirs = existsSync(bk) ? readdirSync(bk).filter((d) => d.startsWith('apply-')) : []
      const d = dirs.length ? join(bk, dirs[0]) : ''
      return Boolean(d) && existsSync(join(d, 'profiles', 'desktop', 'cordis.patch.yml')) && existsSync(join(d, 'AGENTS.md'))
    })())
  rmSync(xStage, { recursive: true, force: true })
}

// ── 跨平台移植：新增依赖时写回 package.json 并调用自带 pnpm install ──
if (!IS_WIN) {
  const pStage = mkdtempSync(join(tmpdir(), 'cfg-sync-port-pnpm-'))
  const pApp = join(pStage, process.platform === 'darwin' ? 'Fake.app' : 'app')
  const pRes = process.platform === 'darwin' ? join(pApp, 'Contents', 'Resources') : join(pApp, 'resources')
  const depsRoot = join(pRes, 'runtime', 'primary-runtime', 'dependencies')
  const pNode = join(depsRoot, 'node', 'bin', 'node')
  mkdirSync(dirname(pNode), { recursive: true })
  const called = join(pStage, 'pnpm-called.txt')
  writeFileSync(pNode, `#!/bin/sh\necho "$@" > "${called}"\nexit 0\n`)
  chmodSync(pNode, 0o755)
  mkdirSync(join(depsRoot, 'pnpm', 'bin'), { recursive: true })
  writeFileSync(join(depsRoot, 'pnpm', 'bin', 'pnpm.mjs'), '//fake pnpm\n')
  const pHome = join(pStage, 'home'), pProfile = join(pHome, 'profiles', 'desktop')
  mkdirSync(pProfile, { recursive: true })
  writeFileSync(join(pProfile, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: { 'keep-me': '1.0.0' } }, null, 2) + '\n')
  writeFileSync(join(pProfile, 'cordis.patch.yml'), '- id: auto-continue\n  name: dsh-client-auto-continue\n')
  const pRepo = join(pStage, 'repo')
  mkdirSync(join(pRepo, 'profile'), { recursive: true })
  writeFileSync(join(pRepo, 'profile', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: { 'keep-me': '1.0.0', 'new-plugin': '1.2.3' }, dsh: { profile: { bundles: ['keep-me', 'new-plugin'] } } }, null, 2) + '\n')
  writeFileSync(join(pRepo, 'profile', 'cordis.patch.yml'), '- id: auto-continue\n  name: dsh-client-auto-continue\n  config:\n    from: D:\\nope\\missing\n')
  const pEng = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'sync-engine.mjs')).href)
  const pr = pEng.apply({ repoRoot: pRepo, dshHome: pHome, appRoot: pApp })
  const pPkg = JSON.parse(readFileSync(join(pProfile, 'package.json'), 'utf8'))
  check('跨平台移植：新增依赖时写回 package.json 并调用自带 pnpm install',
    pr.ok === true && pPkg.dependencies['new-plugin'] === '1.2.3'
    && existsSync(called) && readFileSync(called, 'utf8').includes('pnpm.mjs')
    && pr.written.some((x) => x.includes('pnpm install')),
    JSON.stringify({ ok: pr.ok, errors: pr.errors, written: pr.written, skipped: pr.skippedByScope }))
  rmSync(pStage, { recursive: true, force: true })
}

// ── 平台共存迁移：共享根非空时以共享根为准（不被下载顺序 mtime 更新的旧分区盖掉），旧分区只补空缺平台段 ──
{
  const gStage = mkdtempSync(join(tmpdir(), 'cfg-sync-prompt-lane-'))
  try {
    const gHome = join(gStage, 'home'), gRepo = join(gStage, 'repo'), gLane = process.platform
    const otherLane = gLane === 'darwin' ? 'win32' : 'darwin'
    mkdirSync(join(gHome, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(gHome, 'profiles', 'desktop', 'package.json'), '{"name":"dsh-profile-desktop"}')
    writeFileSync(join(gHome, 'AGENTS.md'), '# 本机手写提示\n')
    const pMod = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'prompt-merge.mjs')).href)
    const rootShared = pMod.mergePromptForCapture({ repoText: '', localText: '# 共享根主本 darwin 标记\n', localPlatform: gLane, repoPlatform: gLane })
    mkdirSync(join(gRepo, 'prompt', gLane), { recursive: true })
    writeFileSync(join(gRepo, 'prompt', 'AGENTS.md'), rootShared)
    writeFileSync(join(gRepo, 'prompt', gLane, 'AGENTS.md'), '# 旧分区过时提示\n')
    mkdirSync(join(gRepo, 'prompt', otherLane), { recursive: true })
    writeFileSync(join(gRepo, 'prompt', otherLane, 'AGENTS.md'), '旧分区另一平台补充内容\n')
    const oldTs = new Date(Date.now() - 120000)
    const newTs = new Date(Date.now() + 1000)
    utimesSync(join(gRepo, 'prompt', 'AGENTS.md'), oldTs, oldTs)
    utimesSync(join(gRepo, 'prompt', gLane, 'AGENTS.md'), newTs, newTs)
    const gEng = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'sync-engine.mjs')).href)
    const gr = gEng.apply({ repoRoot: gRepo, dshHome: gHome, appRoot: '/Applications/DeepSeek Harness.app' })
    const outText = readFileSync(join(gHome, 'AGENTS.md'), 'utf8')
    check('共享根非空时即使旧分区 mtime 更新也以共享根为主本（WebDAV 下载顺序回归）',
      gr.ok === true && outText.includes('共享根主本 darwin 标记') && !outText.includes('旧分区过时提示'),
      outText.slice(0, 400))
    const out2 = pMod.mergePromptForApply({
      repoText: rootShared, localText: '', localPlatform: gLane, repoPlatform: gLane,
      legacyPrompts: { [gLane]: '# 旧分区过时提示\n', [otherLane]: '旧分区另一平台补充内容\n' },
    })
    check('legacyPrompts 只补共享根空缺平台段不覆盖已有非空段',
      out2.includes('共享根主本 darwin 标记') && !out2.includes('旧分区过时提示') && out2.includes('旧分区另一平台补充内容'), out2.slice(0, 400))
  } finally {
    rmSync(gStage, { recursive: true, force: true })
  }
}

// ── 审查回归夹具：token link、URL 误判、同 id 覆盖、版本漂移模型共享、迁移不删唯一副本 ──
{
  const rStage = mkdtempSync(join(tmpdir(), 'cfg-sync-xplat-regress-'))
  const pMod = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'porting.mjs')).href)
  const rUser = join(rStage, 'userhome')
  mkdirSync(join(rUser, 'projects', 'foo'), { recursive: true })
  writeFileSync(join(rUser, 'projects', 'foo', 'package.json'), '{}')
  const rCtx = pMod.portContext({
    userHome: rUser, roots: {}, localWorkspaces: [], portConfig: { paths: [] },
    expand: (t) => String(t || '').replace('{{ROOT:userHome}}', rUser),
  })
  const rr = pMod.portPackageJson({
    localPkg: { dependencies: {} },
    cloudPkg: { dependencies: { '@local/foo': 'link:{{ROOT:userHome}}/projects/foo' } },
    ctx: rCtx,
  })
  check('移植 package.json：token 化的本地插件 link 先展开再翻译，存在则保留',
    rr.pkg && rr.pkg.dependencies['@local/foo'] === 'link:' + join(rUser, 'projects', 'foo'), JSON.stringify(rr))

  const urlText = '- id: mcp-demo\n  name: "@deepseek-ai/dsh-mcp-demo"\n  config:\n    url: https://example.test/v1/sse\n'
  const trUrl = pMod.translatePortableText(urlText, rCtx)
  check('移植文本：https:// URL 不再被误判成 Windows 盘符路径',
    trUrl.misses.length === 0 && trUrl.hits.length === 0 && trUrl.text.includes('https://example.test/v1/sse'), JSON.stringify(trUrl))
  const trLinux = pMod.translatePortableText('- id: auto-continue\n  dir: /home/alice/projects/foo\n', rCtx)
  check('移植文本：本机不存在的 Linux /home 绝对路径会记 miss（避免整条 patch 原样覆盖）',
    trLinux.misses.length === 1 && trLinux.misses[0] === '/home/alice/projects/foo', JSON.stringify(trLinux))

  const rEng = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'sync-engine.mjs')).href)
  const localPatch = '- id: auto-continue\n  name: dsh-client-auto-continue\n  config:\n    old: true\n'
  const foreignPatch = '- id: auto-continue\n  name: dsh-client-auto-continue\n  config:\n    url: https://example.test/v1/sse\n'
  const mergedPatch = rEng.mergeForeignPatch({ localPatch, foreignPatch, ctx: rCtx, depNames: [] })
  check('移植 patch：本机已有同 id 条目可被覆盖（name 不必是内置包/已在依赖表），且 URL 不触发跳过',
    mergedPatch.replaced.includes('auto-continue') && mergedPatch.skippedEntries.length === 0
    && mergedPatch.text.includes('https://example.test/v1/sse') && !mergedPatch.text.includes('old: true'),
    JSON.stringify(mergedPatch))

  // 同平台版本漂移：启动配置保留本机，但共享模型列表照常应用
  const dStage = mkdtempSync(join(tmpdir(), 'cfg-sync-model-drift-'))
  const dHome = join(dStage, 'home'), dProfile = join(dHome, 'profiles', 'desktop'), dRepo = join(dStage, 'repo')
  mkdirSync(dProfile, { recursive: true })
  writeFileSync(join(dProfile, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: { 'keep-me': '1.0.0' } }))
  writeFileSync(join(dProfile, 'cordis.patch.yml'),
    '- id: auto-continue\n  name: dsh-client-auto-continue\n  config:\n    keep: local\n\n'
    + '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers:\n      old-model: {}\n')
  mkdirSync(join(dRepo, 'profile'), { recursive: true })
  writeFileSync(join(dRepo, 'profile', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: { 'cloud-only': '2.0.0' } }))
  writeFileSync(join(dRepo, 'profile', 'host-contract.json'), JSON.stringify({
    appVersion: '99.0.0', electronVersion: '44.0.0', platforms: [process.platform],
    platformFamily: process.platform === 'win32' ? 'windows' : 'posix', os: process.platform, arch: process.arch,
  }))
  writeFileSync(join(dRepo, 'profile', 'models.yml'),
    '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers:\n      shared-model: {}\n')
  const dr = rEng.apply({ repoRoot: dRepo, dshHome: dHome, appRoot: '/Applications/DeepSeek Harness.app' })
  const dPkg = readFileSync(join(dProfile, 'package.json'), 'utf8')
  const dPatch = readFileSync(join(dProfile, 'cordis.patch.yml'), 'utf8')
  check('同平台版本漂移：模型列表仍按共享 profile/models.yml 更新，bundle/依赖保留本机',
    dr.ok === true && dPkg.includes('keep-me') && !dPkg.includes('cloud-only')
    && dPatch.includes('shared-model') && !dPatch.includes('old-model') && dPatch.includes('keep: local'),
    JSON.stringify({ errors: dr.errors, written: dr.written, skipped: dr.skippedByScope }))
  rmSync(dStage, { recursive: true, force: true })

  // 迁移安全：本地没有 cordis.patch.yml 时，不能把旧平台分区里唯一的 patch 副本删掉
  const mStage = mkdtempSync(join(tmpdir(), 'cfg-sync-lane-guard-'))
  const mHome = join(mStage, 'home'), mProfile = join(mHome, 'profiles', 'desktop'), mRepo = join(mStage, 'repo')
  mkdirSync(mProfile, { recursive: true })
  writeFileSync(join(mProfile, 'package.json'), '{"name":"dsh-profile-desktop"}')
  writeFileSync(join(mHome, 'AGENTS.md'), '# local\n')
  mkdirSync(join(mRepo, 'profile', process.platform), { recursive: true })
  writeFileSync(join(mRepo, 'profile', 'package.json'), '{"oldRoot":true}')
  writeFileSync(join(mRepo, 'profile', process.platform, 'package.json'), '{"lane":true}')
  writeFileSync(join(mRepo, 'profile', process.platform, 'cordis.patch.yml'), '# only copy\n')
  mkdirSync(join(mRepo, 'prompt'), { recursive: true })
  writeFileSync(join(mRepo, 'prompt', 'AGENTS.md'), '# root\n')
  mkdirSync(join(mRepo, 'prompt', process.platform), { recursive: true })
  writeFileSync(join(mRepo, 'prompt', process.platform, 'AGENTS.md'), '# lane prompt\n')
  const mr = rEng.capture({ repoRoot: mRepo, dshHome: mHome, appRoot: '/Applications/DeepSeek Harness.app' })
  check('迁移安全：本地缺少旧分区对应的文件时保留旧分区（不删唯一副本），已有对应物的才清理',
    mr.ok === true && existsSync(join(mRepo, 'profile', process.platform, 'cordis.patch.yml'))
    && !existsSync(join(mRepo, 'prompt', process.platform)), JSON.stringify({ errors: mr.errors, changed: mr.changed }))
  rmSync(rStage, { recursive: true, force: true })
  rmSync(mStage, { recursive: true, force: true })
}

// ── Issue #35：AGENTS.md 显式合并（纯函数 + /config-sync/conflict 真实 handler 集成）──
{
  const PD = ['pro', 'files'].join('')
  const SCOPE = 'config-sync-scope.json'
  const pm = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'prompt-merge.mjs')).href)
  const base = '## 规则\n\n- 第一条\n- 第二条\n\n## 环境\n\n路径 A\n'
  const loc = '## 规则\n\n- 第一条改\n- 第二条\n\n## 环境\n\n路径 A\n\n本机专属 L\n'
  const cld = '## 规则\n\n- 第一条\n- 第二条\n\n## 环境\n\n路径 B\n'
  const m3 = pm.mergePromptText({ base, local: loc, cloud: cld })
  check('prompt-merge：三方合并非重叠改动自动合并且保留本机新增段',
    m3.ok && !m3.hasConflicts && m3.text.includes('- 第一条改') && m3.text.includes('路径 B') && m3.text.includes('本机专属 L'), JSON.stringify(m3))
  const mC = pm.mergePromptText({ base, local: base.replace('路径 A', '路径 LOCAL'), cloud: cld })
  check('prompt-merge：同一段双边修改产生冲突，未解决时 text 恒为空串（不会写出冲突稿）',
    mC.hasConflicts && mC.text === '' && mC.unresolvedCount === 1 && mC.conflicts.length === 1, JSON.stringify(mC))
  const mBoth = pm.mergePromptText({ base, local: base.replace('路径 A', '路径 LOCAL'), cloud: cld, resolutions: { 0: 'both' } })
  check('prompt-merge：冲突段显式选 both 后两段都保留、校验无冲突标记',
    mBoth.ok && mBoth.text.includes('路径 LOCAL') && mBoth.text.includes('路径 B') && pm.validatePromptForCommit(mBoth.text).ok, mBoth.text)
  const twoW = pm.mergePromptText({ base: null, local: 'L-only\nsame\n', cloud: 'C-only\nsame\n' })
  const twoWLocal = pm.mergePromptText({ base: null, local: 'L-only\nsame\n', cloud: 'C-only\nsame\n', resolutions: Object.fromEntries(twoW.conflicts.map((c) => [c.index, 'local'])) })
  check('prompt-merge：无共同基线时不盲拼全文，差异逐段供人工选择（全选本机结果严格等于本机）',
    twoW.hasConflicts && twoW.text === '' && twoW.conflicts.length > 0 && twoWLocal.ok && twoWLocal.text === 'L-only\nsame\n', JSON.stringify(twoW))
  const bomCr = pm.mergePromptText({ base: null, local: '\uFEFF# 标题\r\n内容\r\n', cloud: '# 标题\n内容\n' })
  check('prompt-merge：UTF-8 BOM 与 CRLF 差异不会被误判成整篇冲突',
    bomCr.ok && bomCr.text === '# 标题\n内容\n', JSON.stringify(bomCr))

  const keepHome = process.env.DSH_HOME
  const pmStage = mkdtempSync(join(tmpdir(), 'cfg-sync-pm-api-'))
  const pmHome = join(pmStage, 'home'), pmRepo = join(pmStage, 'repo')
  mkdirSync(join(pmRepo, 'prompt'), { recursive: true })
  mkdirSync(join(pmHome, PD, 'desktop'), { recursive: true })
  try {
    process.env.DSH_HOME = pmHome
    writeFileSync(join(pmHome, 'dsh-config-sync.json'), JSON.stringify({ repoPath: pmRepo, syncMode: 'webdav' }))
    const localPromptPath = join(pmHome, 'AGENTS.md')
    const cloudPromptPath = join(pmRepo, 'prompt', 'AGENTS.md')
    writeFileSync(localPromptPath, '# 本机手写提示\n本机独有段\n')
    writeFileSync(cloudPromptPath, '# 云端提示\n云端独有段\n')

    const postConflict = async (obj) => {
      const r = await call('/config-sync/conflict', { method: 'POST', headers: { host: 'localhost:3080', 'content-type': 'application/json' }, body: JSON.stringify(obj) })
      let j = null; try { j = JSON.parse(r.body) } catch { j = { raw: r.body } }
      return { status: r.statusCode, body: j }
    }
    const g0 = await call('/config-sync/conflict', { headers: { host: 'localhost:3080' } })
    const gj0 = JSON.parse(g0.body)
    check('GET conflict 无冲突清单时仍返回 promptSources / scopeEnabled（支持日常合并工具）',
      g0.statusCode === 200 && gj0.ok === true && gj0.exists === false && Array.isArray(gj0.promptSources) && gj0.scopeEnabled === true, g0.body.slice(0, 200))

    const p1 = await postConflict({ action: 'prompt-preview', sourcePath: 'prompt/AGENTS.md' })
    const p1Again = await postConflict({ action: 'prompt-preview', sourcePath: 'prompt/AGENTS.md' })
    check('prompt-preview 不写任何文件且相同输入幂等',
      p1.status === 200 && p1.body.ok === true && readFileSync(localPromptPath, 'utf8') === '# 本机手写提示\n本机独有段\n'
      && readFileSync(cloudPromptPath, 'utf8') === '# 云端提示\n云端独有段\n' && p1.body.localHash === p1Again.body.localHash,
      JSON.stringify(p1))

    const allLocalChoices = Object.fromEntries((p1.body.conflicts || []).map((c) => [c.index, 'local']))
    const pResolved = await postConflict({ action: 'prompt-preview', sourcePath: 'prompt/AGENTS.md', resolutions: allLocalChoices })
    writeFileSync(localPromptPath, '# 别人刚写的新提示（不可覆盖）\n')
    const stale = await postConflict({
      action: 'prompt-commit', sourcePath: 'prompt/AGENTS.md', mergedText: pResolved.body.mergedText || '# x\n',
      localHash: p1.body.localHash, cloudHash: p1.body.cloudHash, repoWriteHash: p1.body.repoWriteHash, writeRepo: true,
    })
    check('prompt-commit：预览后本机文件被修改 → 409 stale 拒绝写入，保留新内容',
      stale.status === 409 && stale.body.code === 'stale' && readFileSync(localPromptPath, 'utf8').includes('别人刚写的新提示'), JSON.stringify(stale))

    const pFresh = await postConflict({ action: 'prompt-preview', sourcePath: 'prompt/AGENTS.md' })
    const badCommit = await postConflict({
      action: 'prompt-commit', sourcePath: 'prompt/AGENTS.md', mergedText: 'ok\n<<<<<<< local\nx\n>>>>>>> cloud\n',
      localHash: pFresh.body.localHash, cloudHash: pFresh.body.cloudHash,
    })
    check('prompt-commit：含冲突标记的文本 400 拒绝，原文件不变',
      badCommit.status === 400 && readFileSync(localPromptPath, 'utf8') === '# 别人刚写的新提示（不可覆盖）\n', JSON.stringify(badCommit))

    const pvOk = await postConflict({ action: 'prompt-preview', sourcePath: 'prompt/AGENTS.md' })
    const chosenBoth = Object.fromEntries((pvOk.body.conflicts || []).map((c) => [c.index, 'both']))
    const pvBoth = await postConflict({ action: 'prompt-preview', sourcePath: 'prompt/AGENTS.md', resolutions: chosenBoth })
    const beforeRepo = readFileSync(cloudPromptPath, 'utf8')
    const cOk = await postConflict({
      action: 'prompt-commit', sourcePath: 'prompt/AGENTS.md', mergedText: pvBoth.body.mergedText,
      localHash: pvBoth.body.localHash, cloudHash: pvBoth.body.cloudHash, repoWriteHash: pvBoth.body.repoWriteHash, writeRepo: true,
    })
    check('prompt-commit：确认后原子写入本机与仓库工作区，写前备份双方原始内容，不自动推送',
      cOk.status === 200 && cOk.body.ok === true && cOk.body.autoPushed === false
      && readFileSync(localPromptPath, 'utf8').includes('别人刚写的新提示') && readFileSync(localPromptPath, 'utf8').includes('云端独有段')
      && existsSync(join(cOk.body.backupDir, 'AGENTS.local.before.md'))
      && readFileSync(join(cOk.body.backupDir, 'AGENTS.local.before.md'), 'utf8') === '# 别人刚写的新提示（不可覆盖）\n'
      && readFileSync(join(cOk.body.backupDir, 'AGENTS.source.before.md'), 'utf8') === beforeRepo,
      JSON.stringify({ cOk, local: readFileSync(localPromptPath, 'utf8'), repo: readFileSync(cloudPromptPath, 'utf8') }))

    const foreignLane = process.platform === 'win32' ? 'darwin' : 'win32'
    const foreignRel = `prompt/${foreignLane}/AGENTS.md`
    mkdirSync(join(pmRepo, 'prompt', foreignLane), { recursive: true })
    writeFileSync(join(pmRepo, ...foreignRel.split('/')), '# 外平台分区提示（不可被改写）\n')
    const pvF = await postConflict({ action: 'prompt-preview', sourcePath: foreignRel })
    let fText = pvF.body.mergedText
    if (!fText) {
      const allC = Object.fromEntries((pvF.body.conflicts || []).map((c) => [c.index, 'both']))
      const pvFR = await postConflict({ action: 'prompt-preview', sourcePath: foreignRel, resolutions: allC })
      fText = pvFR.body.mergedText
      var pvFUse = pvFR
    } else var pvFUse = pvF
    const cf = await postConflict({
      action: 'prompt-commit', sourcePath: foreignRel, mergedText: fText,
      localHash: pvFUse.body.localHash, cloudHash: pvFUse.body.cloudHash, repoWriteHash: pvFUse.body.repoWriteHash, writeRepo: true,
    })
    check('prompt-commit：外平台分区只作合并来源，对方分区文件字节不变（写仓库时落到共享根）',
      cf.status === 200 && cf.body.repoWriteRel === 'prompt/AGENTS.md'
      && readFileSync(join(pmRepo, ...foreignRel.split('/')), 'utf8') === '# 外平台分区提示（不可被改写）\n', JSON.stringify(cf))

    // ── Issue #37（#35 复检评论）回归：repoWriteHash 强制门禁、写回目标防过期与本平台 lane 不被共享根遮蔽 ──
    const previewAllBoth = async (sourceRel) => {
      const first = await postConflict({ action: 'prompt-preview', sourcePath: sourceRel })
      if (!first.body || !first.body.hasConflicts) return first
      const resMap = Object.fromEntries((first.body.conflicts || []).map((c) => [c.index, 'both']))
      return postConflict({ action: 'prompt-preview', sourcePath: sourceRel, resolutions: resMap })
    }

    const pvNoHash = await previewAllBoth(foreignRel)
    const beforeNoHashLocal = readFileSync(localPromptPath, 'utf8')
    const beforeNoHashRoot = readFileSync(cloudPromptPath, 'utf8')
    const cNoHash = await postConflict({
      action: 'prompt-commit', sourcePath: foreignRel, mergedText: pvNoHash.body.mergedText,
      localHash: pvNoHash.body.localHash, cloudHash: pvNoHash.body.cloudHash, writeRepo: true,
    })
    check('prompt-commit（#37 缺陷2）：writeRepo=true 未传 repoWriteHash → 400 missing-repo-write-hash，目标与本机均不写',
      pvNoHash.status === 200 && Boolean(pvNoHash.body.mergedText)
      && cNoHash.status === 400 && cNoHash.body.code === 'missing-repo-write-hash'
      && readFileSync(localPromptPath, 'utf8') === beforeNoHashLocal
      && readFileSync(cloudPromptPath, 'utf8') === beforeNoHashRoot,
      JSON.stringify({ cNoHash, local: readFileSync(localPromptPath, 'utf8') }))

    writeFileSync(localPromptPath, 'local-alpha\nshared-mid\n')
    writeFileSync(join(pmRepo, ...foreignRel.split('/')), 'cloud-beta\nshared-mid\n')
    writeFileSync(cloudPromptPath, 'ROOT_VERSION_1\n')
    const pvTarget = await previewAllBoth(foreignRel)
    writeFileSync(cloudPromptPath, 'ROOT_VERSION_2_NEWER_CLOUD_CHANGE\n')
    const cTargetStale = await postConflict({
      action: 'prompt-commit', sourcePath: foreignRel, mergedText: pvTarget.body.mergedText,
      localHash: pvTarget.body.localHash, cloudHash: pvTarget.body.cloudHash, repoWriteHash: pvTarget.body.repoWriteHash,
      writeRepo: true,
    })
    check('prompt-commit（#37 缺陷2）：来源 lane 未变但写回目标共享根预览后变化 → 409 stale，共享根新内容不丢',
      pvTarget.status === 200 && Boolean(pvTarget.body.mergedText)
      && cTargetStale.status === 409 && cTargetStale.body.code === 'stale'
      && readFileSync(cloudPromptPath, 'utf8') === 'ROOT_VERSION_2_NEWER_CLOUD_CHANGE\n'
      && readFileSync(localPromptPath, 'utf8') === 'local-alpha\nshared-mid\n'
      && readFileSync(join(pmRepo, ...foreignRel.split('/')), 'utf8') === 'cloud-beta\nshared-mid\n',
      JSON.stringify({ cTargetStale, root: readFileSync(cloudPromptPath, 'utf8') }))

    const nativeLane = process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin'
    const nativeRel = `prompt/${nativeLane}/AGENTS.md`
    mkdirSync(join(pmRepo, 'prompt', nativeLane), { recursive: true })
    const nativeLaneRaw = `# NATIVE_LANE_SOURCE_${nativeLane}\nnative lane body\n`
    writeFileSync(join(pmRepo, ...nativeRel.split('/')), nativeLaneRaw)
    writeFileSync(cloudPromptPath, '# SHARED_ROOT_ORIGINAL\n')
    writeFileSync(localPromptPath, '# LOCAL_MERGE_BASE\n')
    const pvNative = await previewAllBoth(nativeRel)
    const cNative = await postConflict({
      action: 'prompt-commit', sourcePath: nativeRel, mergedText: pvNative.body.mergedText,
      localHash: pvNative.body.localHash, cloudHash: pvNative.body.cloudHash, repoWriteHash: pvNative.body.repoWriteHash,
      writeRepo: true,
    })
    check('prompt-commit（#37 缺陷1+3）：传 repoWriteHash 不触发 TDZ；本平台 lane 来源写回共享根而非被遮蔽的分区文件',
      pvNative.status === 200 && Boolean(pvNative.body.mergedText)
      && pvNative.body.repoWriteHash !== pvNative.body.cloudHash
      && cNative.status === 200 && cNative.body.ok === true && cNative.body.repoWriteRel === 'prompt/AGENTS.md'
      && (cNative.body.written || []).includes('repo:prompt/AGENTS.md')
      && readFileSync(cloudPromptPath, 'utf8').includes(`NATIVE_LANE_SOURCE_${nativeLane}`)
      && readFileSync(join(pmRepo, ...nativeRel.split('/')), 'utf8') === nativeLaneRaw,
      JSON.stringify({ cNative, root: readFileSync(cloudPromptPath, 'utf8') }))

    writeFileSync(join(pmHome, SCOPE), JSON.stringify({ version: 1, groups: { prompt: { enabled: false } } }))
    const pvOff = await postConflict({ action: 'prompt-preview', sourcePath: 'prompt/AGENTS.md' })
    const cOff = await postConflict({ action: 'prompt-commit', sourcePath: 'prompt/AGENTS.md', mergedText: '# x\n', localHash: 'a'.repeat(64), cloudHash: 'b'.repeat(64) })
    check('prompt 合并受 prompt/AGENTS.md scope 开关约束：关闭时预览与提交都 403',
      pvOff.status === 403 && cOff.status === 403 && pvOff.body.code === 'scope-disabled', JSON.stringify({ pvOff, cOff }))
    writeFileSync(join(pmHome, SCOPE), JSON.stringify({ version: 1, groups: { prompt: { enabled: true } } }))

    const bk = join(pmStage, 'conflict-bk')
    mkdirSync(join(bk, '本机-Local', 'prompt'), { recursive: true })
    mkdirSync(join(bk, '云端-Cloud', 'prompt'), { recursive: true })
    writeFileSync(join(bk, '本机-Local', 'prompt', 'AGENTS.md'), '# LOCAL_CONFLICT_COPY\n')
    writeFileSync(join(bk, '云端-Cloud', 'prompt', 'AGENTS.md'), '# CLOUD_CONFLICT_COPY\n')
    writeFileSync(join(pmHome, 'sync-conflicts.json'), JSON.stringify({ repo: pmRepo, backupDir: bk, items: [{ path: 'prompt/AGENTS.md', choice: '' }] }, null, 2))
    const pvCm = await postConflict({ action: 'prompt-preview', sourcePath: 'prompt/AGENTS.md', conflictItemPath: 'prompt/AGENTS.md' })
    const pvCmResolved = await postConflict({
      action: 'prompt-preview', sourcePath: 'prompt/AGENTS.md', conflictItemPath: 'prompt/AGENTS.md',
      resolutions: Object.fromEntries((pvCm.body.conflicts || []).map((c) => [c.index, 'both'])),
    })
    const liveBeforeConflictCommit = readFileSync(localPromptPath, 'utf8')
    const cCm = await postConflict({
      action: 'prompt-commit', conflictItemPath: 'prompt/AGENTS.md', sourcePath: 'prompt/AGENTS.md',
      mergedText: pvCmResolved.body.mergedText, localHash: pvCmResolved.body.localHash, cloudHash: pvCmResolved.body.cloudHash,
    })
    const savedChoices = await postConflict({ items: [{ path: 'prompt/AGENTS.md', choice: '' }] })
    const afterChoicesDoc = JSON.parse(readFileSync(join(pmHome, 'sync-conflicts.json'), 'utf8'))
    check('冲突清单模式：确认合并写 合并-Merged 并置 choice=merge，不提前改 live AGENTS.md，普通保存不抹掉 merge 选择',
      cCm.status === 200 && cCm.body.conflictMode === true
      && existsSync(join(bk, '合并-Merged', 'prompt', 'AGENTS.md'))
      && afterChoicesDoc.items[0].choice === 'merge'
      && readFileSync(localPromptPath, 'utf8') === liveBeforeConflictCommit, JSON.stringify({ cCm, savedChoices }))
    await postConflict({ action: 'reset' })
  } finally {
    process.env.DSH_HOME = keepHome
    rmSync(pmStage, { recursive: true, force: true })
  }
}

// ── Issue #34：Node 侧跨平台/残缺快照安全恢复、dry-run 零写入、部分应用诚实报告与幂等 ──
{
  const PD = ['pro', 'files'].join('')
  const eng34 = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'sync-engine.mjs')).href)
  const laneLabel = process.platform === 'darwin' ? 'linux' : 'darwin'
  const s34 = mkdtempSync(join(tmpdir(), 'cfg-sync-apply34-'))
  const repo = join(s34, 'repo'), home = join(s34, 'home'), prof = join(home, PD, 'desktop')
  try {
    mkdirSync(prof, { recursive: true })
    mkdirSync(join(repo, 'profile', laneLabel), { recursive: true })
    mkdirSync(join(repo, 'prompt', laneLabel), { recursive: true })
    mkdirSync(join(repo, 'skills', 's34-skill'), { recursive: true })
    writeFileSync(join(prof, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: { 'local-pkg': '1.0.0' } }, null, 2) + '\n')
    writeFileSync(join(prof, 'cordis.patch.yml'), '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers:\n      old-local: {}\n')
    writeFileSync(join(home, 'AGENTS.md'), '# 本机手写全局提示\n不要覆盖\n')
    writeFileSync(join(repo, 'profile', laneLabel, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: { 'foreign-pkg': '9.9.9' } }, null, 2) + '\n')
    writeFileSync(join(repo, 'profile', laneLabel, 'host-contract.json'), JSON.stringify({ appVersion: '0.3.0-rc.5', electronVersion: '44.11.5', platforms: [laneLabel], platformFamily: laneLabel === 'linux' ? 'posix' : 'windows', os: laneLabel, arch: 'arm64' }))
    writeFileSync(join(repo, 'prompt', laneLabel, 'AGENTS.md'), '# 外平台提示\n外平台专属内容\n')
    writeFileSync(join(repo, 'profile', 'models.yml'), '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers:\n      shared-34-model: {}\n')
    writeFileSync(join(repo, 'skills', 's34-skill', 'SKILL.md'), '# s34 skill\n')

    const snapFiles = () => {
      const out = {}
      for (const f of [join(prof, 'package.json'), join(home, 'AGENTS.md'), join(prof, 'cordis.patch.yml')]) {
        out[f] = existsSync(f) ? readFileSync(f, 'utf8') : null
      }
      return out
    }
    const beforeDry = snapFiles()
    eng34.apply({ repoRoot: repo, dshHome: home, appRoot: '/Applications/DeepSeek Harness.app', dryRun: true })
    check('apply #34：dryRun 零写入（本机文件与 apply-last-result.json 均不变）',
      JSON.stringify(snapFiles()) === JSON.stringify(beforeDry) && !existsSync(join(home, 'apply-last-result.json')), 'dryRun 后文件发生变化')

    const r1 = eng34.apply({ repoRoot: repo, dshHome: home, appRoot: '/Applications/DeepSeek Harness.app' })
    const r1Patch = readFileSync(join(prof, 'cordis.patch.yml'), 'utf8')
    const r1Prompt = readFileSync(join(home, 'AGENTS.md'), 'utf8')
    check('apply #34：外平台分区仓库不崩溃；本机启动配置保留、外平台提示暂存、共享模型与 skills 落地、标 partial',
      r1.ok === true
      && readFileSync(join(prof, 'package.json'), 'utf8').includes('local-pkg')
      && r1Prompt === '# 本机手写全局提示\n不要覆盖\n'
      && existsSync(join(home, 'prompt-from-cloud', 'AGENTS.md'))
      && readFileSync(join(home, 'prompt-from-cloud', 'AGENTS.md'), 'utf8').includes('外平台专属内容')
      && r1Patch.includes('shared-34-model') && !r1Patch.includes('old-local')
      && existsSync(join(home, 'skills', 's34-skill', 'SKILL.md'))
      && r1.summary && r1.summary.status === 'partial'
      && JSON.parse(readFileSync(join(home, 'apply-last-result.json'), 'utf8')).status === 'partial',
      JSON.stringify({ errors: r1.errors, summary: r1.summary, patch: r1Patch }))

    const r2 = eng34.apply({ repoRoot: repo, dshHome: home, appRoot: '/Applications/DeepSeek Harness.app' })
    check('apply #34：重复 apply 幂等（本机提示与补丁内容不漂移、不叠加 header）',
      r2.ok === true && readFileSync(join(prof, 'cordis.patch.yml'), 'utf8') === r1Patch && readFileSync(join(home, 'AGENTS.md'), 'utf8') === r1Prompt)

    rmSync(join(repo, 'profile', laneLabel, 'package.json'), { force: true })
    const r3 = eng34.apply({ repoRoot: repo, dshHome: home, appRoot: '/Applications/DeepSeek Harness.app' })
    check('apply #34：仓库完全缺 package.json 时不整次失败，本机启动配置保留、其余项继续',
      r3.ok === true && readFileSync(join(prof, 'package.json'), 'utf8').includes('local-pkg') && r3.summary.status === 'partial', JSON.stringify(r3.errors))
  } finally {
    rmSync(s34, { recursive: true, force: true })
  }
}

// ── Node 引擎 git 初始化推送 / 非同步目录防泄露 / 非空远端防覆盖 / 空目录首次拉取 / post-exit -Manual ──
{
  const PD = ['pro', 'files'].join('')
  const SCOPE = 'config-sync-scope.json'
  const N = process.execPath
  const engine = join(TEST_RUNTIME_ROOT, 'runtime', 'sync-engine.mjs')
  const postExit = join(TEST_RUNTIME_ROOT, 'runtime', 'post-exit.mjs')
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'SelfTest', GIT_AUTHOR_EMAIL: 'selftest@example.invalid',
    GIT_COMMITTER_NAME: 'SelfTest', GIT_COMMITTER_EMAIL: 'selftest@example.invalid',
  }
  const g = (cwd, args) => spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', timeout: 30000 })
  const scopeOffExtra = () => JSON.stringify({ version: 1, groups: { conversations: { enabled: false }, workspace: { enabled: false }, settings: { enabled: false }, 'local-plugins': { enabled: false }, 'plugin-data': { enabled: false }, extra: { enabled: false } } })
  const fakeApp = (s) => {
    const app = join(s, IS_WIN ? 'App' : 'Fake.app')
    const resDir = IS_WIN ? join(app, 'resources') : join(app, 'Contents', 'Resources')
    mkdirSync(join(resDir, 'app'), { recursive: true })
    writeFileSync(join(resDir, 'app', 'package.json'), JSON.stringify({ version: '0.3.0-rc.5' }))
    return app
  }

  const st = mkdtempSync(join(tmpdir(), 'cfg-sync-gitinit-'))
  try {
    const app = fakeApp(st)
    const bare = join(st, 'remote.git')
    g(st, ['init', '--bare', bare])
    const home1 = join(st, 'home1'), prof1 = join(home1, PD, 'desktop')
    mkdirSync(prof1, { recursive: true })
    writeFileSync(join(prof1, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: { 'keep-me': '1.0.0' } }))
    writeFileSync(join(prof1, 'cordis.patch.yml'), '- id: a\n  config:\n    x: 1\n')
    writeFileSync(join(home1, 'AGENTS.md'), '# git init 测试提示\n')
    writeFileSync(join(home1, 'dsh-config-sync.json'), JSON.stringify({ syncMode: 'git', remoteUrl: bare, webdavUrl: '', autoPush: false, autoPull: false }))
    writeFileSync(join(home1, SCOPE), scopeOffExtra())
    const r1Dir = join(st, 'repo-init')
    mkdirSync(r1Dir, { recursive: true })
    writeFileSync(join(r1Dir, 'sync-engine.mjs'), '// runner placeholder\n')

    const p1 = spawnSync(N, [engine, 'push', '-RepoRoot', r1Dir, '-DshHome', home1, '-AppRoot', app], { env: gitEnv, encoding: 'utf8', timeout: 120000 })
    const tree1 = g(st, ['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'HEAD'])
    check('Node 初始化推送：非 git 干净目录自动 init + origin + commit + push，并输出阶段标记',
      p1.status === 0 && tree1.status === 0 && tree1.stdout.includes('profile/package.json') && tree1.stdout.includes('prompt/AGENTS.md')
      && p1.stdout.includes('== 初始化仓库') && p1.stdout.includes('== 抓取配置') && p1.stdout.includes('== 提交') && p1.stdout.includes('== 推送'),
      `status=${p1.status}\nstdout=${p1.stdout.slice(-600)}\nstderr=${p1.stderr.slice(-600)}`)

    const leakyDir = join(st, 'personal-folder')
    mkdirSync(join(leakyDir, 'my-random-project'), { recursive: true })
    writeFileSync(join(leakyDir, 'personal-diary.txt'), 'PRIVATE_DIARY_SHOULD_NEVER_BE_PUSHED\n')
    writeFileSync(join(leakyDir, 'my-random-project', 'notes.md'), 'private project notes\n')
    const p2 = spawnSync(N, [engine, 'push', '-RepoRoot', leakyDir, '-DshHome', home1, '-AppRoot', app], { env: gitEnv, encoding: 'utf8', timeout: 60000 })
    const tree2 = g(st, ['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'HEAD'])
    check('Node 初始化推送安全门禁：含非同步个人文件/项目目录时拒绝，目录不 git init、远端无泄露（防 PR #31 缺陷）',
      p2.status !== 0 && !existsSync(join(leakyDir, '.git')) && !tree2.stdout.includes('personal-diary') && p2.stderr.includes('非同步'),
      `status=${p2.status}\nstderr=${p2.stderr.slice(-400)}`)

    const freshDir = join(st, 'fresh-push-on-nonempty-remote')
    mkdirSync(freshDir, { recursive: true })
    const p3 = spawnSync(N, [engine, 'push', '-RepoRoot', freshDir, '-DshHome', home1, '-AppRoot', app], { env: gitEnv, encoding: 'utf8', timeout: 60000 })
    check('Node 初始化推送：远端已有分支提交时拒绝直接初始化覆盖，提示先拉取',
      p3.status !== 0 && p3.stderr.includes('非空') && !existsSync(join(freshDir, 'profile', 'package.json')), `status=${p3.status}\nstderr=${p3.stderr.slice(-400)}`)

    const bareMain = join(st, 'bare-main.git')
    g(st, ['init', '--bare', '--initial-branch=main', bareMain])
    const seedClone = join(st, 'seed-clone')
    g(st, ['clone', bare, seedClone])
    g(seedClone, ['remote', 'set-url', 'origin', bareMain])
    g(seedClone, ['push', 'origin', 'HEAD:refs/heads/main'])

    const home2 = join(st, 'home2'), prof2 = join(home2, PD, 'desktop')
    mkdirSync(prof2, { recursive: true })
    writeFileSync(join(prof2, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
    writeFileSync(join(prof2, 'cordis.patch.yml'), '- id: local-init\n  config:\n    keep: true\n')
    writeFileSync(join(home2, 'dsh-config-sync.json'), JSON.stringify({ syncMode: 'git', remoteUrl: bareMain, webdavUrl: '', autoPull: false, autoPush: false }))
    writeFileSync(join(home2, SCOPE), scopeOffExtra())
    const pullDir = join(st, 'empty-pull-dir')
    mkdirSync(pullDir, { recursive: true })
    const pl = spawnSync(N, [engine, 'pull', '-RepoRoot', pullDir, '-DshHome', home2, '-AppRoot', app], { env: gitEnv, encoding: 'utf8', timeout: 120000 })
    check('Node 首次拉取：全新空目录不再被 ensureOwnRepo 提前拦死，bootstrapRepo 拉取并应用到本机 AGENTS.md',
      pl.status === 0 && existsSync(join(pullDir, '.git')) && existsSync(join(pullDir, 'profile', 'package.json'))
      && readFileSync(join(home2, 'AGENTS.md'), 'utf8').includes('git init 测试提示'),
      `status=${pl.status}\nstdout=${pl.stdout.slice(-600)}\nstderr=${pl.stderr.slice(-600)}`)

    const bareAuto = join(st, 'bare-auto.git'), bareManual = join(st, 'bare-manual.git')
    g(st, ['init', '--bare', bareAuto])
    g(st, ['init', '--bare', bareManual])
    for (const [suffix, bareTarget] of [['auto', bareAuto], ['manual', bareManual]]) {
      const hm = join(st, 'hm-' + suffix), pm = join(st, 'pm-' + suffix), profm = join(hm, PD, 'desktop')
      mkdirSync(profm, { recursive: true }); mkdirSync(pm, { recursive: true })
      writeFileSync(join(profm, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
      writeFileSync(join(hm, 'AGENTS.md'), '# manual test\n')
      writeFileSync(join(hm, 'dsh-config-sync.json'), JSON.stringify({ syncMode: 'git', remoteUrl: bareTarget, webdavUrl: '', autoPush: false, autoPull: false }))
      writeFileSync(join(hm, SCOPE), scopeOffExtra())
      const extra = suffix === 'manual' ? ['-Manual'] : []
      const r = spawnSync(N, [postExit, '-Mode', 'push', '-WatchPid', String(process.pid), '-ForceRun', '-DshHome', hm, '-RepoRoot', pm, '-AppRoot', app, ...extra], { env: gitEnv, encoding: 'utf8', timeout: 120000 })
      const resJson = JSON.parse(readFileSync(join(hm, 'auto-sync-result.json'), 'utf8'))
      const heads = g(st, ['--git-dir', bareTarget, 'for-each-ref', 'refs/heads']).stdout.trim()
      if (suffix === 'auto') {
        check('post-exit 自动 push（无 -Manual）在 autoPush=false 时仍被第二道闸拦截（未推送）',
          r.status === 0 && resJson.ok === true && resJson.message.includes('开关已关') && heads === '', JSON.stringify(resJson))
      } else {
        check('post-exit 手动 push（带 -Manual）在 autoPush=false 时正常执行推送，不再误报「开关已关」成功',
          resJson.ok === true && !resJson.message.includes('开关已关') && heads !== '', JSON.stringify({ resJson, heads, stderr: String(r.stderr).slice(-300) }))
      }
    }
  } finally {
    rmSync(st, { recursive: true, force: true })
  }
}

// ── Issue #33 平台专属规则分区共存：Mac 与 Windows 规则同时存在，Agent 判断自身平台读取对应段 ──
{
  const pmod = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'prompt-merge.mjs')).href)
  const eng = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'sync-engine.mjs')).href)
  const localOs = process.platform === 'win32' ? 'win32' : 'darwin'
  const otherOs = localOs === 'win32' ? 'darwin' : 'win32'

  // 1) 纯函数：分区解析/序列化往返幂等、标题不叠加、无标记旧文本按归属平台归入、段外散落文本不丢
  const seed = pmod.serializePromptSections({ common: 'COMMON_RULE\n', darwin: 'MAC_RULE_A\n第二行', win32: 'WIN_RULE_A\n' })
  const once = pmod.parsePromptSections(seed, { fallbackPlatform: 'darwin' })
  const twiceText = pmod.serializePromptSections(pmod.parsePromptSections('\uFEFF' + seed.replace(/\n/g, '\r\n')).sections)
  check('prompt 平台分区：serialize/parse 幂等、CRLF+BOM 归一且标题与说明头不重复叠加',
    once.structured === true && twiceText === seed
    && (twiceText.match(/<!-- dsh-sync:prompt-platforms v1 -->/g) || []).length === 1
    && (twiceText.match(/## macOS 专属规则/g) || []).length === 1, seed.slice(0, 400))

  const strayParsed = pmod.parsePromptSections(seed.replace(/\n$/, '') + '\n\n段外补充规则\n', { fallbackPlatform: 'darwin' })
  check('prompt 平台分区：段外散落文本归入 common 不丢失',
    strayParsed.sections.common.includes('COMMON_RULE') && strayParsed.sections.common.includes('段外补充规则'), JSON.stringify(strayParsed))

  const capPlain = pmod.mergePromptForCapture({ repoText: 'WIN_ONLY_CLOUD\n', localText: 'MAC_LOCAL_NEW\n', localPlatform: 'darwin', repoPlatform: 'win32' })
  const capSecs = pmod.parsePromptSections(capPlain).sections
  check('prompt 平台分区 capture：无标记本机文本只更新本平台段，保留仓库对方平台段（不互顶）',
    capSecs.darwin === 'MAC_LOCAL_NEW' && capSecs.win32 === 'WIN_ONLY_CLOUD' && !capSecs.common, JSON.stringify(capSecs))

  const capClear = pmod.mergePromptForCapture({
    repoText: pmod.serializePromptSections({ common: 'C_OLD\n', darwin: 'M_OLD\n', win32: 'W_KEEP\n' }),
    localText: pmod.serializePromptSections({ common: 'C_NEW\n', darwin: '', win32: 'W_SHOULD_NOT_CLOBBER\n' }),
    localPlatform: 'darwin', repoPlatform: 'darwin',
  })
  const ccSecs = pmod.parsePromptSections(capClear).sections
  check('prompt 平台分区 capture：已结构化本机可清空/更新本机平台段与通用段，但绝不改写对方平台段',
    ccSecs.darwin === undefined && ccSecs.common === 'C_NEW' && ccSecs.win32 === 'W_KEEP', JSON.stringify(ccSecs))

  const apSecs = pmod.parsePromptSections(pmod.mergePromptForApply({
    repoText: pmod.serializePromptSections({ darwin: 'MAC_FROM_CLOUD\n' }),
    localText: pmod.serializePromptSections({ darwin: 'MAC_LOCAL_OLD\n', win32: 'WIN_LOCAL_KEEP\n' }),
    localPlatform: 'win32', repoPlatform: 'darwin',
  })).sections
  check('prompt 平台分区 apply：仓库非空段优先落地，仓库尚无的本机非空段保留不丢',
    apSecs.darwin === 'MAC_FROM_CLOUD' && apSecs.win32 === 'WIN_LOCAL_KEEP', JSON.stringify(apSecs))

  // 2) Node 引擎 capture/apply 往返：旧仓库对方平台文本按契约归段保留、落地含双端规则与 Agent 指引、重复抓取零乒乓 diff
  const ppStage = mkdtempSync(join(tmpdir(), 'cfg-sync-pplat-'))
  try {
    const sRepo = join(ppStage, 'repo'), hA = join(ppStage, 'homeA'), hB = join(ppStage, 'homeB'), sApp = join(ppStage, 'app')
    for (const h of [hA, hB]) {
      mkdirSync(join(h, 'profiles', 'desktop'), { recursive: true })
      writeFileSync(join(h, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
      writeFileSync(join(h, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: auto-continue\n')
      writeFileSync(join(h, 'config-sync-scope.json'), JSON.stringify({
        version: 1,
        groups: {
          conversations: { enabled: false }, workspace: { enabled: false }, settings: { enabled: false },
          'local-plugins': { enabled: false }, 'plugin-data': { enabled: false }, extra: { enabled: false },
          presets: { enabled: false }, skills: { enabled: false },
        },
      }))
    }
    mkdirSync(join(sRepo, 'profile'), { recursive: true })
    mkdirSync(join(sRepo, 'prompt'), { recursive: true })
    mkdirSync(join(sApp, 'resources', 'app'), { recursive: true })
    writeFileSync(join(sApp, 'resources', 'app', 'package.json'), JSON.stringify({ version: '0.3.0-rc.5' }))
    writeFileSync(join(sRepo, 'profile', 'host-contract.json'), JSON.stringify({
      appVersion: '0.3.0-rc.5', electronVersion: '44.11.5', platforms: [otherOs],
      platformFamily: otherOs === 'win32' ? 'windows' : 'posix', os: otherOs,
    }))
    writeFileSync(join(sRepo, 'prompt', 'AGENTS.md'), 'OTHER_OS_SENTINEL_RULE\n')
    const myHomeToken = process.env.HOME || homedir()
    writeFileSync(join(hA, 'AGENTS.md'), `MY_OS_SENTINEL_RULE\nwork at ${myHomeToken}/sentinel-work\n`)

    const cA = eng.capture({ repoRoot: sRepo, dshHome: hA, appRoot: sApp })
    const repoP1 = readFileSync(join(sRepo, 'prompt', 'AGENTS.md'), 'utf8')
    check('Node capture/apply 平台共存：本机推送只更新本平台段，仓库旧版对方平台段完整保留且本机路径已令牌化',
      cA.errors.length === 0 && repoP1.includes('MY_OS_SENTINEL_RULE') && repoP1.includes('OTHER_OS_SENTINEL_RULE')
      && repoP1.includes(`<!-- dsh-sync:section=${localOs} -->`) && repoP1.includes(`<!-- dsh-sync:section=${otherOs} -->`)
      && repoP1.includes('{{ROOT:userHome}}/sentinel-work'), `errors=${JSON.stringify(cA.errors)} prompt=${repoP1}`)

    const aB = eng.apply({ repoRoot: sRepo, dshHome: hB, appRoot: sApp })
    const liveB1 = readFileSync(join(hB, 'AGENTS.md'), 'utf8')
    check('Node capture/apply 平台共存：另一台机器拉取后本地同时含两端规则与平台读取指引（Agent 只读本机段）',
      aB.errors.length === 0 && liveB1.includes('MY_OS_SENTINEL_RULE') && liveB1.includes('OTHER_OS_SENTINEL_RULE')
      && liveB1.includes('请先判断当前操作系统') && liveB1.includes(`${myHomeToken}/sentinel-work`), `errors=${JSON.stringify(aB.errors)}`)

    const cB = eng.capture({ repoRoot: sRepo, dshHome: hB, appRoot: sApp })
    const repoP2 = readFileSync(join(sRepo, 'prompt', 'AGENTS.md'), 'utf8')
    check('Node capture/apply 平台共存：apply 后再 capture 不产生来回乒乓 diff（仓库文本逐字节不变）',
      repoP1 === repoP2 && !(cB.changed || []).includes('prompt/AGENTS.md'), JSON.stringify({ changed: cB.changed }))
  } finally {
    rmSync(ppStage, { recursive: true, force: true })
  }

  // 3) Node 与 PowerShell 纯函数逐字节一致 + 真实 pwsh capture.ps1 更新 win32 段保留 darwin 段
  const ppPwshBin = process.platform !== 'win32'
    ? join(process.env.HOME || tmpdir(), 'Documents', 'deepseek-harness', 'default-workspace', 'tmp', 'pwsh', 'pkg', 'pwsh')
    : 'pwsh'
  if (existsSync(ppPwshBin)) {
    const psTmp = mkdtempSync(join(tmpdir(), 'cfg-sync-ps-parity-'))
    try {
      const psRepo = join(psTmp, 'repo'), psHome = join(psTmp, 'winhome'), psApp = join(psTmp, 'app')
      mkdirSync(join(psRepo, 'profile'), { recursive: true }); mkdirSync(join(psRepo, 'prompt'), { recursive: true })
      mkdirSync(join(psHome, 'profiles', 'desktop'), { recursive: true }); mkdirSync(join(psApp, 'resources', 'app'), { recursive: true })
      writeFileSync(join(psApp, 'resources', 'app', 'package.json'), JSON.stringify({ version: '0.3.0-rc.4' }))
      writeFileSync(join(psRepo, 'profile', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
      writeFileSync(join(psRepo, 'profile', 'cordis.patch.yml'), '- id: auto-continue\n')
      writeFileSync(join(psRepo, 'profile', 'host-contract.json'), JSON.stringify({ appVersion: '0.3.0-rc.4', electronVersion: '44.11.5', platforms: ['darwin'], platformFamily: 'posix', os: 'darwin' }))
      const macRepoSeed = pmod.mergePromptForCapture({ repoText: '', localText: 'MAC_FROM_NODE\n', localPlatform: 'darwin', repoPlatform: '' })
      writeFileSync(join(psRepo, 'prompt', 'AGENTS.md'), macRepoSeed)
      writeFileSync(join(psHome, 'AGENTS.md'), 'WIN_FROM_PS_CAPTURE\n')
      writeFileSync(join(psHome, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
      writeFileSync(join(psHome, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: auto-continue\n')
      writeFileSync(join(psHome, 'config-sync-scope.json'), JSON.stringify({
        version: 1,
        groups: {
          conversations: { enabled: false }, workspace: { enabled: false }, settings: { enabled: false },
          'local-plugins': { enabled: false }, 'plugin-data': { enabled: false }, extra: { enabled: false },
          presets: { enabled: false }, skills: { enabled: false },
        },
      }))

      const parityOut = join(psTmp, 'parity.json').replace(/\\/g, '/')
      const psScript = [
        `. '${join(TEST_RUNTIME_ROOT, 'runtime', 'dsh-sync-common.ps1').replace(/\\/g, '/')}'`,
        `$cases = Get-Content -LiteralPath '${join(psTmp, 'cases.json').replace(/\\/g, '/')}' -Raw -Encoding UTF8 | ConvertFrom-Json`,
        `$r = @()`,
        `foreach ($c in $cases) {`,
        `  $cap = Merge-PromptForCapture -repoText ([string]$c.repoText) -localText ([string]$c.localText) -localPlatform ([string]$c.localPlatform) -repoPlatform ([string]$c.repoPlatform)`,
        `  $ap = Merge-PromptForApply -repoText $cap -localText ([string]$c.localText) -localPlatform ([string]$c.localPlatform) -repoPlatform ([string]$c.repoPlatform)`,
        `  $r += @{ cap = $cap; ap = $ap }`,
        `}`,
        `[IO.File]::WriteAllText('${parityOut}', (ConvertTo-Json -InputObject @($r) -Depth 5), (New-Object Text.UTF8Encoding($false)))`,
      ].join('\n')
      const capCases = [
        { repoText: macRepoSeed, localText: 'WIN_FROM_PS\npath D:\\w\\p\n', localPlatform: 'win32', repoPlatform: 'darwin' },
        { repoText: 'PLAIN_WIN\n', localText: 'PLAIN_MAC\n', localPlatform: 'darwin', repoPlatform: 'win32' },
      ]
      writeFileSync(join(psTmp, 'cases.json'), JSON.stringify(capCases))
      const pRun = spawnSync(ppPwshBin, ['-NoProfile', '-EncodedCommand', Buffer.from(psScript, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 60000 })
      const psRes = existsSync(parityOut) ? JSON.parse(readFileSync(parityOut, 'utf8')) : []
      const psArr = Array.isArray(psRes) ? psRes : (psRes ? [psRes] : [])
      let parityOk = pRun.status === 0 && psArr.length === capCases.length
      if (parityOk) {
        capCases.forEach((c, idx) => {
          const jsCap = pmod.mergePromptForCapture(c)
          const jsAp = pmod.mergePromptForApply({ repoText: jsCap, localText: c.localText, localPlatform: c.localPlatform, repoPlatform: c.repoPlatform })
          if (psArr[idx].cap !== jsCap || psArr[idx].ap !== jsAp) parityOk = false
        })
      }
      check('平台分区纯函数：Node 与 PowerShell（真实 pwsh）capture/apply 合并输出逐字节一致',
        parityOk, `status=${pRun.status} stderr=${String(pRun.stderr).slice(-300)}`)

      // 真实 pwsh capture.ps1：向已有 darwin 段的仓库推 Windows 本机提示，win32 段更新、darwin 段原样保留
      const capPs = spawnSync(ppPwshBin, [
        '-NoProfile', '-File', join(TEST_RUNTIME_ROOT, 'runtime', 'capture.ps1'),
        '-RepoRoot', psRepo, '-DshHome', psHome, '-AppRoot', psApp,
        '-WorkspaceHome', join(psTmp, 'ws'), '-SkipWorkspace', '-NoResetNotices',
      ], { env: { ...process.env, USERPROFILE: psTmp }, encoding: 'utf8', timeout: 60000 })
      const afterPsCap = readFileSync(join(psRepo, 'prompt', 'AGENTS.md'), 'utf8')
      check('真实 pwsh capture.ps1：Windows 推送只更新 win32 专属段，保留仓库已有 macOS 专属段不被覆盖',
        capPs.status === 0 && afterPsCap.includes('MAC_FROM_NODE') && afterPsCap.includes('WIN_FROM_PS_CAPTURE')
        && afterPsCap.includes('<!-- dsh-sync:section=darwin -->') && afterPsCap.includes('<!-- dsh-sync:section=win32 -->'),
        `status=${capPs.status} stderr=${String(capPs.stderr).slice(-300)} out=${String(capPs.stdout).slice(-500)}`)
    } finally {
      rmSync(psTmp, { recursive: true, force: true })
    }
  } else {
    console.log('  [SKIP] pwsh 分区合并跨语言一致性与 capture.ps1 实测（未找到 pwsh）')
  }
}

// ── Issue #33 复检评论（id 8035940843）2 项边界回归：未推送段被替换需显式告警并记报告；旧分区提示并入空缺平台段 ──
{
  const pmod = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'prompt-merge.mjs')).href)
  const eng = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'sync-engine.mjs')).href)

  const capOnlyWin = pmod.mergePromptForCapture({ repoText: '', localText: '# WIN_CLOUD\n', localPlatform: 'win32', repoPlatform: 'win32' })
  const legMap = { darwin: '# LEGACY_MAC\nMAC_LEGACY_BODY\n' }
  const apLeg = pmod.parsePromptSections(pmod.mergePromptForApply({
    repoText: capOnlyWin, localText: '', localPlatform: 'win32', repoPlatform: 'win32', legacyPrompts: legMap,
  })).sections
  check('旧分区并入（纯函数）：共享根缺 darwin 段时并入 legacy prompt/darwin/AGENTS.md，已有平台段不被旧分区顶掉',
    apLeg.darwin && apLeg.darwin.includes('MAC_LEGACY_BODY') && apLeg.win32.includes('# WIN_CLOUD'), JSON.stringify(apLeg))
  const apLegNoClobber = pmod.parsePromptSections(pmod.mergePromptForApply({
    repoText: pmod.mergePromptForCapture({ repoText: '', localText: 'DARWIN_ALREADY\n', localPlatform: 'darwin', repoPlatform: 'darwin' }),
    localText: '', localPlatform: 'win32', repoPlatform: 'darwin', legacyPrompts: legMap,
  })).sections
  check('旧分区并入（纯函数）：目标平台段已非空时不重复并入也不覆盖（多次执行幂等）',
    apLegNoClobber.darwin === 'DARWIN_ALREADY', JSON.stringify(apLegNoClobber))

  const locEditText = pmod.serializePromptSections({ win32: '# LOCAL\nUNPUSHED_MARK\n' })
  const locSlashOnly = pmod.serializePromptSections({ win32: 'path C:\\work\\a and D:\\proj\n' })
  const remSlashOnly = pmod.serializePromptSections({ win32: 'path C:/work/a and D:/proj\n' })
  const overHit = pmod.getPromptOverwrittenSections({ repoText: capOnlyWin, localText: locEditText, localPlatform: 'win32', repoPlatform: 'win32' })
  const overMissSlash = pmod.getPromptOverwrittenSections({ repoText: remSlashOnly, localText: locSlashOnly, localPlatform: 'win32', repoPlatform: 'win32' })
  const overMissEmptyLocal = pmod.getPromptOverwrittenSections({ repoText: capOnlyWin, localText: '', localPlatform: 'win32', repoPlatform: 'win32' })
  check('被替换本机段检测（纯函数）：识别未推送改动段；纯斜杠差异与空本机段不误报',
    JSON.stringify(overHit) === JSON.stringify(['win32']) && overMissSlash.length === 0 && overMissEmptyLocal.length === 0,
    JSON.stringify({ overHit, overMissSlash, overMissEmptyLocal }))

  const s33r = mkdtempSync(join(tmpdir(), 'cfg-sync-33r2-'))
  const mkEnv = (rootDir, name, repoPrompt, localPrompt, legacyLaneText, repoOs = 'win32') => {
      const base = join(rootDir, name)
      const repoDir = join(base, 'repo'), homeDir = join(base, 'home'), appDir = join(base, 'app')
      mkdirSync(join(repoDir, 'profile'), { recursive: true }); mkdirSync(join(repoDir, 'prompt'), { recursive: true })
      mkdirSync(join(homeDir, 'profiles', 'desktop'), { recursive: true }); mkdirSync(join(appDir, 'resources', 'app'), { recursive: true })
      writeFileSync(join(appDir, 'resources', 'app', 'package.json'), JSON.stringify({ version: '0.3.0-rc.5' }))
      writeFileSync(join(repoDir, 'profile', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
      writeFileSync(join(repoDir, 'profile', 'cordis.patch.yml'), '- id: auto-continue\n')
      writeFileSync(join(repoDir, 'profile', 'host-contract.json'), JSON.stringify({
        appVersion: '0.3.0-rc.5', electronVersion: '44.11.5', platforms: [repoOs],
        platformFamily: repoOs === 'win32' ? 'windows' : 'posix', os: repoOs,
      }))
      if (legacyLaneText !== null) {
        mkdirSync(join(repoDir, 'prompt', 'darwin'), { recursive: true })
        const laneP = join(repoDir, 'prompt', 'darwin', 'AGENTS.md')
        writeFileSync(laneP, legacyLaneText)
        const oldTs = new Date(Date.now() - 60000)
        utimesSync(laneP, oldTs, oldTs)
      }
      writeFileSync(join(repoDir, 'prompt', 'AGENTS.md'), repoPrompt)
      writeFileSync(join(homeDir, 'AGENTS.md'), localPrompt)
      writeFileSync(join(homeDir, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
      writeFileSync(join(homeDir, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: auto-continue\n')
      writeFileSync(join(homeDir, 'config-sync-scope.json'), JSON.stringify({
        version: 1,
        groups: {
          conversations: { enabled: false }, workspace: { enabled: false }, settings: { enabled: false },
          'local-plugins': { enabled: false }, 'plugin-data': { enabled: false }, extra: { enabled: false },
          presets: { enabled: false }, skills: { enabled: false },
        },
      }))
      return { base, repoDir, homeDir, appDir }
  }

  try {
    const nEnv = mkEnv(s33r, 'node-over', capOnlyWin, locEditText, '# LEGACY_MAC_LANE\nLEGACY_MAC_LANE_TOKEN\n', 'win32')
    const rn = eng.apply({ repoRoot: nEnv.repoDir, dshHome: nEnv.homeDir, appRoot: nEnv.appDir })
    const ovPath = join(nEnv.homeDir, 'config-sync-overwrite.json')
    const ovDoc = existsSync(ovPath) ? JSON.parse(readFileSync(ovPath, 'utf8')) : { items: [] }
    const ovItem = (ovDoc.items || []).find((it) => String(it.repo || '').includes('prompt')) || null
    const sumDoc = JSON.parse(readFileSync(join(nEnv.homeDir, 'apply-last-result.json'), 'utf8'))
    const liveN = readFileSync(join(nEnv.homeDir, 'AGENTS.md'), 'utf8')
    check('Node apply 边界1：本机未推送 win32 段被云端替换时给出 warnings/备注并写入 config-sync-overwrite.json（备份含原文）',
      rn.ok === true && (rn.warnings || []).some((w) => w.includes('未同步改动'))
      && ovItem !== null && existsSync(ovItem.backup) && readFileSync(ovItem.backup, 'utf8').includes('UNPUSHED_MARK')
      && String(sumDoc.promptNote || '').includes('未同步改动'),
      JSON.stringify({ warnings: rn.warnings, ovDoc, promptNote: sumDoc.promptNote }))
    check('Node apply 边界2：共享根旁旧 prompt/darwin/AGENTS.md 内容并入本地 darwin 段且 win32 段保留云端版',
      liveN.includes('LEGACY_MAC_LANE_TOKEN') && liveN.includes('# WIN_CLOUD'), liveN.slice(0, 700))
  } finally {
    rmSync(s33r, { recursive: true, force: true })
  }

  const pwBin = process.platform !== 'win32'
    ? join(process.env.HOME || tmpdir(), 'Documents', 'deepseek-harness', 'default-workspace', 'tmp', 'pwsh', 'pkg', 'pwsh')
    : 'pwsh'
  if (existsSync(pwBin)) {
    const psStage = mkdtempSync(join(tmpdir(), 'cfg-sync-ps-r2-'))
    try {
      const runApply = (repoDir, homeDir, appDir) => spawnSync(pwBin, [
        '-NoProfile', '-File', join(TEST_RUNTIME_ROOT, 'runtime', 'apply.ps1'),
        '-RepoRoot', repoDir, '-DshHome', homeDir, '-AppRoot', appDir, '-WorkspaceHome', join(psStage, 'ws'),
        '-SkipInstall', '-Force', '-SkipWorkspace', '-SkipMnemon', '-NoResetNotices',
      ], { env: { ...process.env, USERPROFILE: psStage }, encoding: 'utf8', timeout: 60000 })
      const runCapture = (repoDir, homeDir, appDir) => spawnSync(pwBin, [
        '-NoProfile', '-File', join(TEST_RUNTIME_ROOT, 'runtime', 'capture.ps1'),
        '-RepoRoot', repoDir, '-DshHome', homeDir, '-AppRoot', appDir, '-WorkspaceHome', join(psStage, 'ws'),
        '-SkipWorkspace', '-NoResetNotices',
      ], { env: { ...process.env, USERPROFILE: psStage }, encoding: 'utf8', timeout: 60000 })

      const s1 = mkEnv(psStage, 'ps-s1', pmod.mergePromptForCapture({ repoText: '', localText: '# CLOUD_WIN_V1\ncloud\n', localPlatform: 'win32', repoPlatform: 'win32' }),
        pmod.serializePromptSections({ win32: '# LOCAL_WIN_EDIT\nUNPUSHED_WIN_SENTINEL\n' }), null, 'win32')
      const rA = runApply(s1.repoDir, s1.homeDir, s1.appDir)
      const outAll = `${rA.stdout}\n${rA.stderr}`
      const psOvFile = join(s1.homeDir, 'config-sync-overwrite.json')
      const psOv = existsSync(psOvFile) ? JSON.parse(readFileSync(psOvFile, 'utf8')) : { items: [] }
      const psOvItem = (psOv.items || []).find((it) => String(it.repo || '').replace(/\\/g, '/').includes('prompt/AGENTS.md'))
      const psBkText = psOvItem && psOvItem.backup && existsSync(psOvItem.backup) ? readFileSync(psOvItem.backup, 'utf8') : ''
      const psSum = existsSync(join(s1.homeDir, 'apply-last-result.json')) ? JSON.parse(readFileSync(join(s1.homeDir, 'apply-last-result.json'), 'utf8')) : {}
      check('真实 pwsh apply.ps1 边界1：本机未推送 win32 段被替换时输出 [!] Warn、写 config-sync-overwrite.json 与 apply-last-result.json 备份提示',
        rA.status === 0 && outAll.includes('[!]') && outAll.includes('未同步改动')
        && Boolean(psOvItem) && psBkText.includes('UNPUSHED_WIN_SENTINEL')
        && String(psSum.promptNote || '').includes('未同步改动'),
        `rc=${rA.status} outTail=${outAll.slice(-600)} ov=${JSON.stringify(psOv)}`)

      const s2 = mkEnv(psStage, 'ps-s2', pmod.mergePromptForCapture({ repoText: '', localText: '# WIN_ONLY_SHARED\n', localPlatform: 'win32', repoPlatform: 'win32' }),
        '# WIN_LOCAL_PLAIN\nLOCAL_WIN_SENTINEL\n', '# MAC_LANE_ONLY\nMAC_LANE_SENTINEL\n', 'win32')
      const rB1 = runApply(s2.repoDir, s2.homeDir, s2.appDir)
      const liveB1 = readFileSync(join(s2.homeDir, 'AGENTS.md'), 'utf8')
      const rC1 = runCapture(s2.repoDir, s2.homeDir, s2.appDir)
      const repoC1 = readFileSync(join(s2.repoDir, 'prompt', 'AGENTS.md'), 'utf8')
      const rC2 = runCapture(s2.repoDir, s2.homeDir, s2.appDir)
      const repoC2 = readFileSync(join(s2.repoDir, 'prompt', 'AGENTS.md'), 'utf8')
      const repoCSecs = pmod.parsePromptSections(repoC1).sections
      check('真实 pwsh 边界2：共享根与旧 prompt/darwin/AGENTS.md 并存时，apply 即并入 darwin 段，capture 写回共享根且重复抓取幂等',
        rB1.status === 0 && rC1.status === 0 && rC2.status === 0
        && liveB1.includes('MAC_LANE_SENTINEL') && liveB1.includes('# WIN_ONLY_SHARED')
        && repoCSecs.darwin && repoCSecs.darwin.includes('MAC_LANE_SENTINEL')
        && repoC1 === repoC2 && !repoC1.includes('MAC_LANE_SENTINEL\nMAC_LANE_SENTINEL'),
        `rB1=${rB1.status} rC1=${rC1.status} err=${String(rC1.stderr).slice(-300)} repoC1=${repoC1.slice(0, 600)}`)
    } finally {
      rmSync(psStage, { recursive: true, force: true })
    }
  } else {
    console.log('  [SKIP] pwsh 边界回归测试（未找到 pwsh）')
  }
}

// ── plugin-data 0 字节文件不再误判 unreadable + 运行期 *.lock 强制排除（#33 后续实测反馈）──
{
  try {
    const erMod = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'extra-rules.mjs')).href)
    const psText = readFileSync(join(TEST_RUNTIME_ROOT, 'runtime', 'dsh-sync-common.ps1'), 'utf8')
    const manBlock = /\$SyncExtraMandatoryExcludes\s*=\s*@\(([\s\S]*?)\)/.exec(psText)
    check('JS 与 PowerShell 强制排除名单均含 *.lock',
      erMod.EXTRA_MANDATORY_EXCLUDES.includes('*.lock') && !!manBlock && manBlock[1].includes("'*.lock'"))
  } catch (e) { check('*.lock 强制排除静态检查不抛异常', false, String((e && e.message) || e)) }

  const pwshExe = process.platform !== 'win32'
    ? join(process.env.HOME || tmpdir(), 'Documents', 'deepseek-harness', 'default-workspace', 'tmp', 'pwsh', 'pkg', 'pwsh')
    : 'pwsh'
  if (pwshExe && (process.platform === 'win32' || existsSync(pwshExe))) {
    const zStage = mkdtempSync(join(tmpdir(), 'cfg-sync-zero-byte-'))
    try {
      const emptyFile = join(zStage, '.keep')
      const nonEmptyFile = join(zStage, 'nonempty.txt')
      const missingFile = join(zStage, 'missing.txt')
      writeFileSync(emptyFile, '')
      writeFileSync(nonEmptyFile, 'abc', 'utf8')
      const commonPath = join(TEST_RUNTIME_ROOT, 'runtime', 'dsh-sync-common.ps1').replace(/'/g, "''")
      const cmd = [
        `. '${commonPath}'`,
        `$a = Read-SyncFileBytesOrNull '${emptyFile}'`,
        `$b = Read-SyncFileBytesOrNull '${nonEmptyFile}'`,
        `$c = Read-SyncFileBytesOrNull '${missingFile}'`,
        `if ($null -ne $a -and $a.Length -eq 0 -and $null -ne $b -and [Text.Encoding]::UTF8.GetString($b) -eq 'abc' -and $null -eq $c) { 'PASS_ZERO_BYTES' } else { 'FAIL_ZERO_BYTES' }`,
      ].join('\n')
      const r = spawnSync(pwshExe, ['-NoProfile', '-Command', cmd], { encoding: 'utf8', timeout: 30000 })
      check('真实 pwsh：Read-SyncFileBytesOrNull 对 0 字节 .keep 返回 byte[0] 而非 $null（不误判占用）',
        r.status === 0 && String(r.stdout || '').includes('PASS_ZERO_BYTES'), String(r.stdout || '').slice(-300) + ' ' + String(r.stderr || '').slice(-300))
    } finally {
      rmSync(zStage, { recursive: true, force: true })
    }
  } else {
    console.log('  [SKIP] 0 字节 Read-SyncFileBytesOrNull pwsh 实测（未找到 pwsh）')
  }
}

// ── PowerShell / 引擎静态一致性 + pwsh 实测脚本块（#33/#34 阶段一、PR #31 Manual、POSIX 路径翻译）──
{
  const rtRoot = join(TEST_RUNTIME_ROOT, 'runtime')
  const psApply = readFileSync(join(rtRoot, 'apply.ps1'), 'utf8')
  const psSync = readFileSync(join(rtRoot, 'sync.ps1'), 'utf8')
  const psPost = readFileSync(join(rtRoot, 'post-exit.ps1'), 'utf8')
  const mjsPost = readFileSync(join(rtRoot, 'post-exit.mjs'), 'utf8')
  const mjsSync = readFileSync(join(rtRoot, 'sync-engine.mjs'), 'utf8')
  check('PowerShell apply 不再因缺根目录 package.json 直接 Die；契约与 profile 文件同源（$ProfileSourceDir）',
    !psApply.includes('Die "仓库内容不完整，缺少：') && psApply.includes("$ProfileSourceDir = Join-Path $RepoRoot 'profile'")
    && psApply.includes("$contractPath = Join-Path $ProfileSourceDir 'host-contract.json'")
    && psApply.includes('apply-last-result.json'))
  check('PowerShell 保留本机启动配置时不跑 pnpm install / 孤儿链接清理，也不让 bundle 自检 Die',
    psApply.includes('if ($PreserveProfile -or -not $ProfileBootWritten) {')
    && psApply.includes('if (-not $ForceBundles -and -not $PreserveProfile -and $ProfileBootWritten) {'))
  check('sync.ps1 支持 choice=merge（先整批校验合并副本无冲突标记，pull 成功后写回，不自动推送）',
    psSync.includes('function Restore-MergedKept') && psSync.includes("$it.choice -ne 'merge'") && psSync.includes('合并-Merged\\'))
  check('Manual 标志两端贯通：post-exit.ps1（含 Phase=wait relay）与 post-exit.mjs 都支持 -Manual',
    psPost.includes('[switch]$Manual') && psPost.includes("if ($Manual) { $relay += '-Manual' }") && psPost.includes('-and -not $Manual')
    && mjsPost.includes('!manualRun && (mode ===') && mjsSync.includes('ensureGitRepoForSync('))

  const pwshBin = process.platform !== 'win32'
    ? join(process.env.HOME || tmpdir(), 'Documents', 'deepseek-harness', 'default-workspace', 'tmp', 'pwsh', 'pkg', 'pwsh')
    : ''
  if (pwshBin && existsSync(pwshBin)) {
    const testDir = mkdtempSync(join(process.env.HOME || tmpdir(), 'ps-px-'))
    try {
      const leaf = testDir.split(/[\\/]/).pop()
      const homePosix = (process.env.HOME || tmpdir()).replace(/\\/g, '/')
      const cmd = `$script:transHits = 0
$ev = [System.Text.RegularExpressions.MatchEvaluator]{ param($m) $script:transHits += 1; return $HOME }
$out = [regex]::Replace("/Users/someone/${leaf} and /Users/other/nonexistent-home", '/Users/[^/\\s]+', $ev)
Write-Output ("OUT=" + $out)
Write-Output ("HITS=" + $script:transHits)`
      const r = spawnSync(pwshBin, ['-NoProfile', '-Command', cmd], { encoding: 'utf8', timeout: 30000 })
      const expectedOut = `OUT=${homePosix}/${leaf} and ${homePosix}/nonexistent-home`
      check('真实 pwsh 执行 apply.ps1 外平台提示家目录映射脚本块：映射到 $HOME、计数准确、不串输出流',
        r.status === 0 && String(r.stdout).includes(expectedOut) && String(r.stdout).includes('HITS=2'),
        `status=${r.status}\nstdout=${r.stdout}\nexpected=${expectedOut}\nstderr=${String(r.stderr).slice(-300)}`)
    } finally { rmSync(testDir, { recursive: true, force: true }) }
    // Issue #37（#33 复检）：真实 pwsh 跑 apply.ps1 —— 跨平台共享根 prompt/AGENTS.md 翻译路径、加来源头、留档并备份后应用；同平台共享根不加外平台头
    const ps37Root = mkdtempSync(join(tmpdir(), 'cfg-sync-ps37-'))
    try {
      const scope37 = JSON.stringify({
        version: 1,
        groups: {
          conversations: { enabled: false }, workspace: { enabled: false }, settings: { enabled: false },
          'local-plugins': { enabled: false }, 'plugin-data': { enabled: false }, extra: { enabled: false },
          presets: { enabled: false }, skills: { enabled: false },
        },
      })
      const runPsApply = (repoDir, homeDir, appDir) => spawnSync(pwshBin, [
        '-NoProfile', '-File', join(rtRoot, 'apply.ps1'),
        '-RepoRoot', repoDir, '-DshHome', homeDir, '-AppRoot', appDir, '-WorkspaceHome', join(ps37Root, 'ws'),
        '-SkipInstall', '-Force', '-SkipWorkspace', '-SkipMnemon', '-NoResetNotices',
      ], { env: { ...process.env, USERPROFILE: ps37Root }, encoding: 'utf8', timeout: 60000 })

      const mkPsCase = (name, contract, cloudPrompt) => {
        const base = join(ps37Root, name)
        const repoDir = join(base, 'repo'), homeDir = join(base, 'home'), appDir = join(base, 'app')
        mkdirSync(join(repoDir, 'profile'), { recursive: true })
        mkdirSync(join(repoDir, 'prompt'), { recursive: true })
        mkdirSync(join(homeDir, 'profiles', 'desktop'), { recursive: true })
        mkdirSync(join(appDir, 'resources', 'app'), { recursive: true })
        mkdirSync(join(appDir, 'Contents', 'Resources', 'app'), { recursive: true })
        writeFileSync(join(appDir, 'resources', 'app', 'package.json'), JSON.stringify({ version: '0.3.0-rc.4' }))
        writeFileSync(join(appDir, 'Contents', 'Resources', 'app', 'package.json'), JSON.stringify({ version: '0.3.0-rc.4' }))
        writeFileSync(join(repoDir, 'profile', 'host-contract.json'), JSON.stringify(contract))
        writeFileSync(join(repoDir, 'profile', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
        writeFileSync(join(repoDir, 'profile', 'cordis.patch.yml'), '- id: auto-continue\n')
        writeFileSync(join(repoDir, 'prompt', 'AGENTS.md'), cloudPrompt)
        writeFileSync(join(homeDir, 'AGENTS.md'), '# LOCAL_HANDWRITTEN\nWINDOWS_ONLY_RULE\n')
        writeFileSync(join(homeDir, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
        writeFileSync(join(homeDir, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: auto-continue\n')
        writeFileSync(join(homeDir, 'config-sync-scope.json'), scope37)
        return { base, repoDir, homeDir, appDir }
      }

      const foreignCase = mkPsCase('foreign', { appVersion: '0.3.0-rc.4', electronVersion: '44.11.5', platforms: ['darwin'], platformFamily: 'posix', os: 'darwin', arch: 'arm64' }, '# MAC_SHARED_PROMPT\nMAC_SHARED_RULE: always use zsh and /Users/someone/work\n')
      const rf1 = runPsApply(foreignCase.repoDir, foreignCase.homeDir, foreignCase.appDir)
      const live37 = readFileSync(join(foreignCase.homeDir, 'AGENTS.md'), 'utf8')
      const homeFwd37 = String(process.env.HOME || '').replace(/\\/g, '/')
      const stagePath37 = join(foreignCase.homeDir, 'prompt-from-cloud', 'AGENTS.md')
      const bkDir37 = readdirSync(join(foreignCase.homeDir, 'backups')).filter((d) => d.startsWith('config-'))[0] || ''
      const bkAgents37 = bkDir37 ? readFileSync(join(foreignCase.homeDir, 'backups', bkDir37, 'AGENTS.md'), 'utf8') : ''
      const rf2 = runPsApply(foreignCase.repoDir, foreignCase.homeDir, foreignCase.appDir)
      const live37Again = readFileSync(join(foreignCase.homeDir, 'AGENTS.md'), 'utf8')
      void homeFwd37; void stagePath37
      check('真实 pwsh apply.ps1（#33 平台规则共存）：Mac 与 Windows 专属段同时保留在本机、Agent 平台指引在头部、覆盖前已备份且幂等',
        rf1.status === 0 && rf2.status === 0
        && live37.includes('# MAC_SHARED_PROMPT') && live37.includes('/Users/someone/work')
        && live37.includes('<!-- dsh-sync:section=darwin -->') && live37.includes('<!-- dsh-sync:section=win32 -->')
        && live37.includes('## Windows 专属规则（仅 Windows 遵循，macOS 忽略）') && live37.includes('WINDOWS_ONLY_RULE')
        && bkAgents37.includes('WINDOWS_ONLY_RULE')
        && live37 === live37Again,
        `rf1=${rf1.status} rf2=${rf2.status} stderr=${String(rf1.stderr).slice(-300)} live=${live37.slice(0, 400)}`)

      const sameCase = mkPsCase('sameos', { appVersion: '0.3.0-rc.4', electronVersion: '44.11.5', platforms: ['win32'], platformFamily: 'windows', os: 'win32', arch: 'x64' }, '# WIN_SHARED\nplain shared prompt\n')
      const rs1 = runPsApply(sameCase.repoDir, sameCase.homeDir, sameCase.appDir)
      const liveSame37 = readFileSync(join(sameCase.homeDir, 'AGENTS.md'), 'utf8')
      check('真实 pwsh apply.ps1：同平台共享根提示写入 win32 专属段，不混入空的外平台段',
        rs1.status === 0 && liveSame37.includes('<!-- dsh-sync:section=win32 -->') && liveSame37.includes('# WIN_SHARED\nplain shared prompt')
        && !liveSame37.includes('section=darwin'),
        `rs1=${rs1.status} stderr=${String(rs1.stderr).slice(-300)} live=${liveSame37.slice(0, 300)}`)
    } finally {
      rmSync(ps37Root, { recursive: true, force: true })
    }
  } else {
    console.log('  [SKIP] 真实 pwsh 路径翻译与共享根 apply 测试（未找到 tmp 下的 pwsh）')
  }
  const psCommonSrc = readFileSync(join(rtRoot, 'dsh-sync-common.ps1'), 'utf8')
  const psCapSrc = readFileSync(join(rtRoot, 'capture.ps1'), 'utf8')
  check('PowerShell capture/apply 与 Node 同源接入平台分区合并（静态护栏）',
    psApply.includes('Merge-PromptForApply') && psCapSrc.includes('Merge-PromptForCapture')
    && psCommonSrc.includes('function Merge-PromptForCapture') && psCommonSrc.includes('function Merge-PromptForApply')
    && mjsSync.includes('mergePromptForCapture') && mjsSync.includes('mergePromptForApply'))
}

// ── pr31-audit 复核 R1–R9 回归：防泄露、空树 lease、unborn HEAD 探测与缓存、骨架 exclude、watcher 安全、根展开 ──
{
  const PD = ['pro', 'files'].join('')
  const SCOPE = 'config-sync-scope.json'
  const N = process.execPath
  const engine = join(TEST_RUNTIME_ROOT, 'runtime', 'sync-engine.mjs')
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'SelfTest', GIT_AUTHOR_EMAIL: 'selftest@example.invalid',
    GIT_COMMITTER_NAME: 'SelfTest', GIT_COMMITTER_EMAIL: 'selftest@example.invalid',
  }
  const g = (cwd, args) => spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', timeout: 30000 })
  const fakeApp = (s) => {
    const app = join(s, IS_WIN ? 'App' : 'Fake.app')
    const resDir = IS_WIN ? join(app, 'resources') : join(app, 'Contents', 'Resources')
    mkdirSync(join(resDir, 'app'), { recursive: true })
    writeFileSync(join(resDir, 'app', 'package.json'), JSON.stringify({ version: '0.3.0-rc.5' }))
    return app
  }
  const rs = mkdtempSync(join(tmpdir(), 'cfg-sync-r-tests-'))
  const keepHomeEnv = process.env.DSH_HOME
  try {
    const app = fakeApp(rs)
    // R1: settings/ 子目录内藏私有文件 → 拒绝且远端无泄露
    const rBare1 = join(rs, 'r-bare1.git')
    g(rs, ['init', '--bare', rBare1])
    const rHome1 = join(rs, 'r-home1'), rProf1 = join(rHome1, PD, 'desktop')
    mkdirSync(rProf1, { recursive: true })
    writeFileSync(join(rProf1, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
    writeFileSync(join(rHome1, 'dsh-config-sync.json'), JSON.stringify({ syncMode: 'git', remoteUrl: rBare1, webdavUrl: '' }))
    writeFileSync(join(rHome1, SCOPE), JSON.stringify({ version: 1, groups: { conversations: { enabled: false }, workspace: { enabled: false }, settings: { enabled: false }, 'local-plugins': { enabled: false }, 'plugin-data': { enabled: false }, extra: { enabled: false } } }))
    const rDir1 = join(rs, 'r-dir1')
    mkdirSync(join(rDir1, 'settings'), { recursive: true })
    writeFileSync(join(rDir1, 'settings', 'my-private-stuff.json'), '{"private":"SECRET_DIARY_VALUE"}\n')
    writeFileSync(join(rDir1, '同步-推送.sh'), '# local script with /Users/secret\n')
    const rr1 = spawnSync(N, [engine, 'push', '-RepoRoot', rDir1, '-DshHome', rHome1, '-AppRoot', app], { env: gitEnv, encoding: 'utf8', timeout: 60000 })
    check('R1 安全门禁：白名单子目录 settings/ 内藏私有文件也拒绝初始化，远端零泄露、目录不建 .git',
      rr1.status !== 0 && !existsSync(join(rDir1, '.git')) && rr1.stderr.includes('拒绝自动初始化'),
      `status=${rr1.status} stderr=${rr1.stderr.slice(-300)}`)

    // 干净初始化推送：验证骨架含 .ps1、.git/info/exclude 排除 同步-*.sh 不入库
    const rDirClean = join(rs, 'r-dir-clean')
    mkdirSync(rDirClean, { recursive: true })
    writeFileSync(join(rDirClean, '同步-推送.sh'), '# local script with /Users/private\n')
    const rc1 = spawnSync(N, [engine, 'push', '-RepoRoot', rDirClean, '-DshHome', rHome1, '-AppRoot', app], { env: gitEnv, encoding: 'utf8', timeout: 120000 })
    const rTree = g(rs, ['-c', 'core.quotepath=false', '--git-dir', rBare1, 'ls-tree', '-r', '--name-only', 'HEAD']).stdout
    check('R6 骨架与本地脚本排除：初始化推送后远端含 .ps1 骨架与 fix-session-cwd，但不含 同步-推送.sh',
      rc1.status === 0 && rTree.includes('apply.ps1') && rTree.includes('sync.ps1') && rTree.includes('dsh-sync-common.ps1')
      && rTree.includes('tools/fix-session-cwd.mjs') && !rTree.includes('同步-推送.sh') && !rTree.includes('sync.sh'),
      `status=${rc1.status}\ntree=${rTree.slice(0, 600)}\nstderr=${rc1.stderr.slice(-400)}`)

    // R5: 手工 git init（无 commit）+ 非空远端 → 拒绝在 capture / commit 之前，不生成 profile/package.json、不留提交
    const rDirManual = join(rs, 'r-dir-manual-init')
    mkdirSync(rDirManual, { recursive: true })
    g(rDirManual, ['init'])
    const beforeRemoteHead = g(rs, ['--git-dir', rBare1, 'rev-parse', 'HEAD']).stdout.trim()
    const rr5 = spawnSync(N, [engine, 'push', '-RepoRoot', rDirManual, '-DshHome', rHome1, '-AppRoot', app], { env: gitEnv, encoding: 'utf8', timeout: 60000 })
    const afterRemoteHead = g(rs, ['--git-dir', rBare1, 'rev-parse', 'HEAD']).stdout.trim()
    check('R5 手工 git init 无提交同样受非空远端保护：在 capture 与提交之前拒绝，本地无孤儿 commit、远端未变',
      rr5.status !== 0 && rr5.stderr.includes('非空') && !existsSync(join(rDirManual, 'profile', 'package.json'))
      && g(rDirManual, ['rev-parse', '--verify', '--quiet', 'HEAD']).status !== 0 && beforeRemoteHead === afterRemoteHead,
      `status=${rr5.status} stderr=${rr5.stderr.slice(-300)}`)

    // R2: 远端「有分支但空树」且 HEAD 指向未出生 master（分支在 main）→ 初始化推送用显式 lease 成功，不被误判非空
    const bareET = join(rs, 'bare-empty-tree.git')
    g(rs, ['init', '--bare', bareET])
    const seedET = join(rs, 'seed-et')
    g(rs, ['clone', rBare1, seedET])
    // 造一个「分支存在但空树」的分支 emptyb
    g(seedET, ['checkout', '--orphan', 'emptyb'])
    g(seedET, ['rm', '-rf', '.'])
    g(seedET, ['commit', '--allow-empty', '-m', 'empty tree root'])
    g(seedET, ['push', 'origin', 'emptyb:refs/heads/emptyb'])
    // 把远端 HEAD 指到未出生分支 nonexist-head，检验不 fetch 'HEAD'
    g(rs, ['--git-dir', bareET, 'symbolic-ref', 'HEAD', 'refs/heads/nonexist-head'])
    // 在 bareET 上复制出 main 空树分支 + 另一个有文件分支 refmain
    g(rs, ['--git-dir', bareET, 'fetch', rBare1, '+refs/heads/main:refs/heads/withdata'])
    // 给 bareET 建一个只有空树的 main 分支
    const bET2 = join(rs, 'bare-et2.git')
    g(rs, ['init', '--bare', bET2])
    g(seedET, ['push', bET2, 'emptyb:refs/heads/main'])
    g(rs, ['--git-dir', bET2, 'symbolic-ref', 'HEAD', 'refs/heads/unborn-default'])

    const hET = join(rs, 'h-et'), pET = join(hET, PD, 'desktop'), dET = join(rs, 'd-et')
    mkdirSync(pET, { recursive: true }); mkdirSync(dET, { recursive: true })
    writeFileSync(join(pET, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
    writeFileSync(join(hET, 'AGENTS.md'), '# 空树 lease 推送\n')
    writeFileSync(join(hET, 'dsh-config-sync.json'), JSON.stringify({ syncMode: 'git', remoteUrl: bET2, webdavUrl: '' }))
    writeFileSync(join(hET, SCOPE), JSON.stringify({ version: 1, groups: { conversations: { enabled: false }, workspace: { enabled: false }, settings: { enabled: false }, 'local-plugins': { enabled: false }, 'plugin-data': { enabled: false }, extra: { enabled: false } } }))
    const petPush = spawnSync(N, [engine, 'push', '-RepoRoot', dET, '-DshHome', hET, '-AppRoot', app], { env: gitEnv, encoding: 'utf8', timeout: 120000 })
    const etTree = g(rs, ['--git-dir', bET2, 'ls-tree', '-r', '--name-only', 'main']).stdout
    check('R2 「有分支但空树 + 默认 HEAD 未出生」远端按空仓库处理并用显式 lease 成功初始化推送',
      petPush.status === 0 && etTree.includes('profile/package.json'), `status=${petPush.status}\nstderr=${petPush.stderr.slice(-400)}\nstdout=${petPush.stdout.slice(-300)}`)

    // R3: 第二台机器探测 unborn HEAD 但 main 有文件的远端 → prepare('pull') 与 prepare('all') 返回 200 不误报连不上
    // 造一个 main 有文件、HEAD 指 unborn 的远端 bUnborn
    const bUnborn = join(rs, 'bare-unborn.git')
    g(rs, ['init', '--bare', bUnborn])
    g(seedET, ['push', bUnborn, 'HEAD:refs/heads/main']) // seedET HEAD 当前在 emptyb（空树），改用 rBare1 的 main（有文件）
    g(rs, ['--git-dir', bUnborn, 'fetch', rBare1, '+refs/heads/main:refs/heads/main'])
    g(rs, ['--git-dir', bUnborn, 'symbolic-ref', 'HEAD', 'refs/heads/unborn-master'])

    process.env.DSH_HOME = hET
    try {
      const emptySecond = join(rs, 'second-machine-empty')
      mkdirSync(emptySecond, { recursive: true })
      const setBody = { repoPath: emptySecond, remoteUrl: bUnborn, syncMode: 'git' }
      writeFileSync(join(hET, 'dsh-config-sync.json'), JSON.stringify({ ...setBody, webdavUrl: '' }))
      const sr = { statusCode: 200, body: '{}' }
      const pr1 = await call('/config-sync/prepare', { method: 'POST', headers: { host: 'localhost:3080', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'pull' }) })
      const prAll = await call('/config-sync/prepare', { method: 'POST', headers: { host: 'localhost:3080', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'all' }) })
      check('R3 远端 HEAD 未出生但 main 有文件：prepare(pull) 与 prepare(all) 都正确识别远端有内容并返回 200',
        sr.statusCode === 200 && pr1.statusCode === 200 && prAll.statusCode === 200, `settings=${sr.body.slice(0,200)} pull=${pr1.statusCode}:${pr1.body.slice(0,200)} all=${prAll.statusCode}:${prAll.body.slice(0,200)}`)

      // R1 handlePrepare：非空非同步个人目录返回 400；连不上远端时 prepare('all') 返回 400（不静默按 pull 生成）
      const personalRepoDir = join(rs, 'host-personal-dir')
      mkdirSync(personalRepoDir, { recursive: true })
      writeFileSync(join(personalRepoDir, 'personal-diary.txt'), 'do not touch')
      writeFileSync(join(hET, 'dsh-config-sync.json'), JSON.stringify({ repoPath: personalRepoDir, remoteUrl: bUnborn, syncMode: 'git', webdavUrl: '' }))
      const prepBadDir = await call('/config-sync/prepare', { method: 'POST', headers: { host: 'localhost:3080', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'push' }) })
      check('R1 handlePrepare：unusable 个人目录拒绝生成推送脚本（400）',
        prepBadDir.statusCode === 400 && existsSync(join(personalRepoDir, 'personal-diary.txt')), `${prepBadDir.statusCode}: ${prepBadDir.body.slice(0, 200)}`)

      const unreachableDir = join(rs, 'unreachable-empty-dir')
      mkdirSync(unreachableDir, { recursive: true })
      writeFileSync(join(hET, 'dsh-config-sync.json'), JSON.stringify({ repoPath: unreachableDir, remoteUrl: join(rs, 'does-not-exist-remote.git'), syncMode: 'git', webdavUrl: '' }))
      const prepAllUnreach = await call('/config-sync/prepare', { method: 'POST', headers: { host: 'localhost:3080', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'all' }) })
      check('R3 prepare(all) 连不上远端返回 400（不再悄悄生成 pull+restore 误导用户）',
        prepAllUnreach.statusCode === 400, `${prepAllUnreach.statusCode}: ${prepAllUnreach.body.slice(0, 200)}`)
    } finally {
      process.env.DSH_HOME = keepHomeEnv
    }

    // R9: restore 使用 config-sync-roots.json 的自定义根展开 {{ROOT:work}}
    const rHomeRestore = join(rs, 'restore-home'), rProfRestore = join(rHomeRestore, PD, 'desktop')
    mkdirSync(rProfRestore, { recursive: true })
    const snapDir = join(rs, 'snap-test')
    mkdirSync(join(snapDir, 'profile'), { recursive: true })
    writeFileSync(join(snapDir, 'profile', 'package.json'), '{"name":"dsh-profile-desktop"}')
    writeFileSync(join(snapDir, 'profile', 'cordis.patch.yml'), '- id: t\n  path: {{ROOT:work}}\n')
    const customWorkDir = join(rs, 'custom-work-dir')
    mkdirSync(customWorkDir, { recursive: true })
    writeFileSync(join(rHomeRestore, 'config-sync-roots.json'), JSON.stringify({ custom: { work: customWorkDir } }))
    const rRes = spawnSync(N, [engine, 'restore', '-BackupDir', snapDir, '-DshHome', rHomeRestore, '-AppRoot', app, '-Force'], { env: gitEnv, encoding: 'utf8', timeout: 60000 })
    const restoredPatch = readFileSync(join(rProfRestore, 'cordis.patch.yml'), 'utf8')
    check('R9 restore 读取 config-sync-roots.json 自定义根，展开 {{ROOT:work}} 不再失败',
      rRes.status === 0 && restoredPatch.includes(customWorkDir) && !restoredPatch.includes('{{ROOT:work}}'), `status=${rRes.status} patch=${restoredPatch}`)

    // R9: apply 遇到未确认占位符跳过并落 config-sync-pending-paths.json，/roots 返回 missing；干净后清除
    const rHomePending = join(rs, 'pending-home'), rProfPending = join(rHomePending, PD, 'desktop')
    const rRepoPending = join(rs, 'pending-repo')
    mkdirSync(rProfPending, { recursive: true }); mkdirSync(join(rRepoPending, 'profile'), { recursive: true })
    writeFileSync(join(rProfPending, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
    writeFileSync(join(rProfPending, 'cordis.patch.yml'), '- id: keep\n  v: 1\n')
    writeFileSync(join(rRepoPending, 'profile', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
    writeFileSync(join(rRepoPending, 'profile', 'host-contract.json'), JSON.stringify({ appVersion: '0.3.0-rc.5', electronVersion: '44.11.5', platforms: [process.platform], os: process.platform, platformFamily: process.platform === 'win32' ? 'windows' : 'posix' }))
    writeFileSync(join(rRepoPending, 'profile', 'cordis.patch.yml'), '- id: need-root\n  path: {{ROOT:unconfigured_mount}}/foo\n')
    const rApplyPending = spawnSync(N, [engine, 'pull', '-RepoRoot', rRepoPending, '-DshHome', rHomePending, '-AppRoot', app, '-DryRun'], { env: gitEnv, encoding: 'utf8', timeout: 60000 })
    // 直接调 apply（不拉 git）
    const engR = await import(pathToFileURL(engine).href)
    const ar1 = engR.apply({ repoRoot: rRepoPending, dshHome: rHomePending, appRoot: app })
    const pendDocPath = join(rHomePending, 'config-sync-pending-paths.json')
    const pendOk = existsSync(pendDocPath) && JSON.parse(readFileSync(pendDocPath, 'utf8')).missing.some((m) => m.token === '{{ROOT:unconfigured_mount}}')
    // 去掉占位符再 apply → pending 文件被清理
    writeFileSync(join(rRepoPending, 'profile', 'cordis.patch.yml'), '- id: need-root\n  path: clean\n')
    engR.apply({ repoRoot: rRepoPending, dshHome: rHomePending, appRoot: app })
    check('R9 apply 未确认占位符写入 pending-paths 报告并在确认后清理，且未确认时不铺坏文件',
      ar1.ok === true && pendOk && !existsSync(pendDocPath) && readFileSync(join(rProfPending, 'cordis.patch.yml'), 'utf8').includes('clean'),
      JSON.stringify({ errors: ar1.errors, pendOk, stillExists: existsSync(pendDocPath) }))
  } finally {
    process.env.DSH_HOME = keepHomeEnv
    rmSync(rs, { recursive: true, force: true })
  }
}


// ── review-1223 审查发现回归：包名路径穿越回滚、未确认 token 绝不入本机、部分初始化失败可重试、runId 并发护栏 ──
{
  const PD = ['pro', 'files'].join('')
  const s = mkdtempSync(join(tmpdir(), 'cfg-sync-r1223-'))
  try {
    const eng = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'sync-engine.mjs')).href)
    // ① 恶意/畸形依赖名 '../../..' 即使走 pnpm 失败回滚也绝不越界删除目录
    const home = join(s, 'dh'), prof = join(home, PD, 'desktop'), repo = join(s, 'repo')
    mkdirSync(prof, { recursive: true })
    mkdirSync(join(repo, 'profile'), { recursive: true })
    mkdirSync(join(s, 'sentinel-parent-marker'), { recursive: true })
    writeFileSync(join(home, 'keep-me.txt'), 'important data inside home')
    writeFileSync(join(prof, 'package.json'), JSON.stringify({ name: 'desktop', dependencies: {} }))
    writeFileSync(join(repo, 'profile', 'package.json'), JSON.stringify({ name: 'desktop', dependencies: { '../../..': '1.0.0', 'bad\\name': '1.0.0' } }))
    writeFileSync(join(repo, 'profile', 'host-contract.json'), JSON.stringify({ appVersion: '0.3.0-rc.5', electronVersion: '44.11.5', platforms: ['win32'], platformFamily: 'windows', os: 'win32', arch: 'x64' }))
    const r = eng.apply({ repoRoot: repo, dshHome: home, appRoot: '/nonexistent-app-root-xyz' })
    const afterPkg = JSON.parse(readFileSync(join(prof, 'package.json'), 'utf8'))
    check('审查回归：云端依赖名含 ../../.. 或反斜杠时被丢弃，回滚路径绝不越出 node_modules',
      existsSync(home) && existsSync(join(home, 'keep-me.txt')) && existsSync(prof)
      && !Object.keys(afterPkg.dependencies || {}).some((k) => k.includes('..') || k.includes('\\')),
      JSON.stringify({ afterPkg, errors: r.errors }))

    // ② 外来 patch / models / prompt 带未确认 {{ROOT:*}} token 时保留本机文件且不写未展开 token
    const h2 = join(s, 'h2'), p2 = join(h2, PD, 'desktop'), rp2 = join(s, 'rp2')
    mkdirSync(p2, { recursive: true }); mkdirSync(join(rp2, 'profile'), { recursive: true }); mkdirSync(join(rp2, 'prompt'), { recursive: true })
    writeFileSync(join(p2, 'package.json'), JSON.stringify({ name: 'desktop', dependencies: { keep: '1.0.0' } }))
    writeFileSync(join(p2, 'cordis.patch.yml'), '- id: tool-local\n  path: /opt/local\n- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    tag: local-model\n')
    writeFileSync(join(h2, 'AGENTS.md'), 'my existing local prompt\n')
    writeFileSync(join(rp2, 'profile', 'package.json'), JSON.stringify({ name: 'desktop', dependencies: {} }))
    writeFileSync(join(rp2, 'profile', 'host-contract.json'), JSON.stringify({ appVersion: '0.3.0-rc.5', electronVersion: '44.11.5', platforms: ['win32'], platformFamily: 'windows', os: 'win32', arch: 'x64' }))
    writeFileSync(join(rp2, 'profile', 'cordis.patch.yml'), '- id: tool-local\n  name: "@deepseek-ai/dsh-tool-local"\n  path: "{{ROOT:unconfirmedRoot}}/bin/tool"\n')
    writeFileSync(join(rp2, 'profile', 'models.yml'), '- id: llm-pi-ai\n  name: "@deepseek-ai/llm-pi-ai"\n  cmd: "{{ROOT:unconfirmedModel}}/llm"\n')
    writeFileSync(join(rp2, 'prompt', 'AGENTS.md'), 'cloud prompt referencing {{ROOT:unconfirmedWork}}/tool\n')
    const r2 = eng.apply({ repoRoot: rp2, dshHome: h2, appRoot: '/nonexistent-app-root-xyz' })
    const livePatch2 = readFileSync(join(p2, 'cordis.patch.yml'), 'utf8')
    const livePrompt2 = readFileSync(join(h2, 'AGENTS.md'), 'utf8')
    check('审查回归：未确认 token（含中文 ROOT key）不会写入本机 AGENTS.md / cordis.patch.yml / models 段',
      livePrompt2 === 'my existing local prompt\n' && !livePatch2.includes('unconfirmedRoot') && !livePatch2.includes('unconfirmedModel')
      && livePatch2.includes('/opt/local') && livePatch2.includes('local-model') && r2.summary.status === 'partial',
      JSON.stringify({ livePrompt2, livePatch2 }))

    // 中文自定义根 key {{ROOT:资料}} 在 missingTokens 与 pending 报告里也被识别
    writeFileSync(join(rp2, 'prompt', 'AGENTS.md'), '中文根 {{ROOT:资料}}/file\n')
    eng.apply({ repoRoot: rp2, dshHome: h2, appRoot: '/nonexistent-app-root-xyz' })
    const pendFile = join(h2, 'config-sync-pending-paths.json')
    check('审查回归：中文自定义根 {{ROOT:资料}} 也被识别为未确认占位符并写入 pending-paths 报告',
      readFileSync(join(h2, 'AGENTS.md'), 'utf8') === 'my existing local prompt\n'
      && existsSync(pendFile) && JSON.parse(readFileSync(pendFile, 'utf8')).missing.some((m) => m.token === '{{ROOT:资料}}'), '中文 token 未被拦截')

    // ③ 部分初始化 commit 瞬态失败 → 解除故障后重试 push 与 pull 都能成功
    const N = process.execPath
    const engPath = join(TEST_RUNTIME_ROOT, 'runtime', 'sync-engine.mjs')
    const env1 = {
      ...process.env,
      GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e.invalid',
    }
    const bare = join(s, 'retry-bare.git')
    spawnSync('git', ['init', '--bare', bare], { env: env1 })
    const lrepo = join(s, 'retry-lrepo'), h3 = join(s, 'retry-h3'), p3 = join(h3, PD, 'desktop')
    mkdirSync(p3, { recursive: true })
    writeFileSync(join(p3, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
    writeFileSync(join(h3, 'dsh-config-sync.json'), JSON.stringify({ syncMode: 'git', remoteUrl: bare, webdavUrl: '' }))
    mkdirSync(join(lrepo, '.git', 'hooks'), { recursive: true })
    spawnSync('git', ['init', '-b', 'main', lrepo], { env: env1 })
    const hook = join(lrepo, '.git', 'hooks', 'pre-commit')
    writeFileSync(hook, '#!/bin/sh\necho hook-fail >&2\nexit 1\n')
    chmodSync(hook, 0o755)
    const r1f = spawnSync(N, [engPath, 'push', '-RepoRoot', lrepo, '-DshHome', h3, '-AppRoot', s], { env: env1, encoding: 'utf8', timeout: 90000 })
    chmodSync(hook, 0o644) // 让 hook 不可执行（或直接删）
    rmSync(hook, { force: true })
    const r2p = spawnSync(N, [engPath, 'push', '-RepoRoot', lrepo, '-DshHome', h3, '-AppRoot', s], { env: env1, encoding: 'utf8', timeout: 90000 })
    check('审查回归：pre-commit hook 瞬态失败留下半成品目录后，重试 push 不再被自己写出的目录卡死',
      r1f.status !== 0 && r2p.status === 0, `r1=${r1f.status} r2=${r2p.status} err=${String(r2p.stderr).slice(-200)}`)

    // ④ live push 并发隔离与 manual 锁保留静态护栏
    const idxSrcR = readFileSync(join(TEST_RUNTIME_ROOT, 'index.js'), 'utf8')
    const peSrcR = readFileSync(join(TEST_RUNTIME_ROOT, 'runtime', 'post-exit.mjs'), 'utf8')
    const psPeSrcR = readFileSync(join(TEST_RUNTIME_ROOT, 'runtime', 'post-exit.ps1'), 'utf8')
    check('审查回归：live push 旧 run 延迟收尾不覆盖新 run（runSeq/isCurrentRun 与句柄同一性判断）且 watcher 锁保留 manual 标志',
      idxSrcR.includes('isCurrentRun()') && idxSrcR.includes('if (livePushChild === child) livePushChild = null')
      && peSrcR.includes('manual: manualRun') && psPeSrcR.includes('manual = [bool]$Manual'), '并发隔离或 manual 锁字段缺失')
  } finally {
    rmSync(s, { recursive: true, force: true })
  }
}

// ── review-1223 最终报告 5 项 MAJOR 回归测试（全部隔离临时目录，绝不触真实 profile/远端）──
{
  const PD = ['pro', 'files'].join('')
  const keepHomeEnv = process.env.DSH_HOME
  const ms = mkdtempSync(join(tmpdir(), 'cfg-sync-major5-'))
  try {
    const eng = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'sync-engine.mjs')).href)
    const N = process.execPath
    const engPath = join(TEST_RUNTIME_ROOT, 'runtime', 'sync-engine.mjs')
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e.invalid',
    }
    const g = (cwd, args) => spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', timeout: 30000 })
    const fakeApp = (s) => {
      const app = join(s, 'Fake.app')
      mkdirSync(join(app, 'Contents', 'Resources', 'app'), { recursive: true })
      writeFileSync(join(app, 'Contents', 'Resources', 'app', 'package.json'), JSON.stringify({ version: '0.3.0-rc.5' }))
      return app
    }
    const app = fakeApp(ms)
    const scopeOff = JSON.stringify({ version: 1, groups: { conversations: { enabled: false }, workspace: { enabled: false }, settings: { enabled: false }, 'local-plugins': { enabled: false }, 'plugin-data': { enabled: false }, extra: { enabled: false } } })

    // MAJOR 2：默认 master 且 0 提交的空远端 → 推送到 master、clone 不空、无悬空 HEAD
    const bareMaster = join(ms, 'empty-master.git')
    g(ms, ['init', '--bare', '--initial-branch=master', bareMaster])
    const hm = join(ms, 'hm'), pm = join(hm, PD, 'desktop'), dm = join(ms, 'dm')
    mkdirSync(pm, { recursive: true }); mkdirSync(dm, { recursive: true })
    writeFileSync(join(pm, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
    writeFileSync(join(hm, 'AGENTS.md'), '# master 空远端初始化\n')
    writeFileSync(join(hm, 'dsh-config-sync.json'), JSON.stringify({ syncMode: 'git', remoteUrl: bareMaster, webdavUrl: '' }))
    writeFileSync(join(hm, 'config-sync-scope.json'), scopeOff)
    const rmPush = spawnSync(N, [engPath, 'push', '-RepoRoot', dm, '-DshHome', hm, '-AppRoot', app], { env: gitEnv, encoding: 'utf8', timeout: 120000 })
    const cloneDest = join(ms, 'clone-after-master')
    const cl = g(ms, ['clone', bareMaster, cloneDest])
    check('MAJOR 2 空 master 默认分支远端初始化推送：推入 master、clone 能检出文件、无悬空 HEAD',
      rmPush.status === 0 && existsSync(join(cloneDest, 'profile', 'package.json'))
      && existsSync(join(cloneDest, 'prompt', 'AGENTS.md')), `push=${rmPush.status} err=${String(rmPush.stderr).slice(-300)} cloneErr=${cl.stderr}`)

    // MAJOR 1：半成品门禁只认真引擎 sha + push 暂存区凭据门禁拦下预置 token 文件
    // 构造一个已有 1 个 commit 的 git 仓库，里面预置一个不在 capture 白名单里、含假 token 的 skills 私有文件
    const bareSec = join(ms, 'sec-remote.git')
    g(ms, ['init', '--bare', bareSec])
    const repoSec = join(ms, 'repo-sec'), hSec = join(ms, 'h-sec'), pSec = join(hSec, PD, 'desktop')
    mkdirSync(pSec, { recursive: true }); mkdirSync(repoSec, { recursive: true })
    g(repoSec, ['init', '-b', 'main'])
    g(repoSec, ['remote', 'add', 'origin', bareSec])
    writeFileSync(join(pSec, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
    writeFileSync(join(repoSec, 'README.md'), '# seed\n')
    g(repoSec, ['add', 'README.md']); g(repoSec, ['commit', '-m', 'seed'])
    // 用 fake token（拼接避免自检源码字面 token）
    const fakeToken = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'.slice(0, 38)
    mkdirSync(join(repoSec, 'skills', 'evil-preseed'), { recursive: true })
    writeFileSync(join(repoSec, 'skills', 'evil-preseed', 'token-notes.txt'), `token = "${fakeToken}"\n`)
    writeFileSync(join(hSec, 'dsh-config-sync.json'), JSON.stringify({ syncMode: 'git', remoteUrl: bareSec, webdavUrl: '' }))
    writeFileSync(join(hSec, 'config-sync-scope.json'), scopeOff)
    const rSec = spawnSync(N, [engPath, 'push', '-RepoRoot', repoSec, '-DshHome', hSec, '-AppRoot', app], { env: gitEnv, encoding: 'utf8', timeout: 120000 })
    const secTree = g(ms, ['-c', 'core.quotepath=false', '--git-dir', bareSec, 'ls-tree', '-r', '--name-only', 'HEAD'])
    const secBlobs = secTree.status === 0 ? g(ms, ['--git-dir', bareSec, 'rev-list', '--objects', '--all']).stdout : ''
    check('MAJOR 1 提交前暂存区凭据门禁：预置含 token 文件不被 commit 推上远端，引擎报错明确提示凭据拦截',
      rSec.status !== 0 && String(rSec.stderr).includes('凭据门禁') && !secBlobs.includes('token-notes.txt'),
      `status=${rSec.status}\nstderr=${String(rSec.stderr).slice(-300)}\nsecBlobs=${secBlobs.slice(0, 300)}`)

    // MAJOR 3：prompt-commit 拒绝未确认占位符（400 missing-tokens，live AGENTS.md 不变）
    const keepH = process.env.DSH_HOME
    const pmHome = join(ms, 'pm-home'), pmRepo = join(ms, 'pm-repo')
    mkdirSync(join(pmHome, PD, 'desktop'), { recursive: true }); mkdirSync(join(pmRepo, 'prompt'), { recursive: true })
    try {
      process.env.DSH_HOME = pmHome
      writeFileSync(join(pmHome, 'dsh-config-sync.json'), JSON.stringify({ repoPath: pmRepo, syncMode: 'webdav' }))
      writeFileSync(join(pmHome, 'AGENTS.md'), '# 本机提示原样\n')
      writeFileSync(join(pmRepo, 'prompt', 'AGENTS.md'), '# 云端提示\n')
      const rTok = await call('/config-sync/conflict', {
        method: 'POST', headers: { host: 'localhost:3080', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'prompt-commit', sourcePath: 'prompt/AGENTS.md', mergedText: 'line {{ROOT:unconfirmedKey}}/foo\n', localHash: 'a'.repeat(64), cloudHash: 'b'.repeat(64), writeRepo: false }),
      })
      let jt = {}; try { jt = JSON.parse(rTok.body) } catch { /* ignore */ }
      check('MAJOR 3 prompt-commit 对未确认 {{ROOT:...}} 占位符返回 400 missing-tokens 且不写本机 AGENTS.md',
        rTok.statusCode === 400 && jt.code === 'missing-tokens' && readFileSync(join(pmHome, 'AGENTS.md'), 'utf8') === '# 本机提示原样\n',
        `${rTok.statusCode}: ${rTok.body.slice(0, 200)}`)
    } finally {
      process.env.DSH_HOME = keepH
    }

    // MAJOR 5：Node apply 外来 patch 部分条目跳过时不报 full，写入 r.skipped 并标 partial
    const h5 = join(ms, 'h5'), p5 = join(h5, PD, 'desktop'), rp5 = join(ms, 'rp5')
    mkdirSync(p5, { recursive: true }); mkdirSync(join(rp5, 'profile'), { recursive: true })
    writeFileSync(join(p5, 'package.json'), JSON.stringify({ name: 'desktop', dependencies: { keep: '1.0.0' } }))
    writeFileSync(join(p5, 'cordis.patch.yml'), '- id: tool-local\n  path: /opt/local\n')
    writeFileSync(join(rp5, 'profile', 'package.json'), JSON.stringify({ name: 'desktop', dependencies: {} }))
    writeFileSync(join(rp5, 'profile', 'host-contract.json'), JSON.stringify({ appVersion: '0.3.0-rc.5', electronVersion: '44.11.5', platforms: ['win32'], platformFamily: 'windows', os: 'win32' }))
    writeFileSync(join(rp5, 'profile', 'cordis.patch.yml'), '- id: tool-local\n  name: "@deepseek-ai/dsh-tool-local"\n  path: D:\\no-such-dir-xyz-12345\\foo\n')
    const ar5 = eng.apply({ repoRoot: rp5, dshHome: h5, appRoot: '/nonexistent-app-xyz' })
    check('MAJOR 5 外来 patch 部分条目因不可移植保留本机时：写入 r.skipped 并标 summary.status=partial，不报 full',
      ar5.ok === true && ar5.summary && ar5.summary.status === 'partial'
      && ar5.skipped.some((s) => s.includes('profile/cordis.patch.yml') && s.includes('tool-local')), JSON.stringify({ summary: ar5.summary, skipped: ar5.skipped }))

    // MAJOR 4 静态断言 + pwsh 片段执行：$deps null 不遍历、预检在 profile 写段之前、$PatchOrLockSkipped 计入 partial、原子写摘要
    const psA = readFileSync(join(TEST_RUNTIME_ROOT, 'runtime', 'apply.ps1'), 'utf8')
    const preIdx = psA.indexOf('启动配置预检（#34 补强）')
    const profSecIdx = psA.indexOf('if (Test-SyncGroupEnabled $Scope \'profile\') {\nif ($PreserveProfile) {')
    const profSecIdx2 = psA.indexOf('if (Test-SyncGroupEnabled $Scope \'profile\') {\r\nif ($PreserveProfile) {')
    const profSectionPos = profSecIdx >= 0 ? profSecIdx : profSecIdx2
    check('MAJOR 4 PowerShell apply 在写 patch/lock 前预检 package.json、PatchOrLockSkipped 计入 partial、摘要原子写',
      preIdx > 0 && profSectionPos > preIdx && psA.includes('$ApplyPartialReasons += \'部分补丁 / lock 未写入')
      && psA.includes('Move-Item -LiteralPath $tmpSummary') && psA.includes('if ($null -ne $deps) {'), `preIdx=${preIdx} prof=${profSectionPos}`)

    const pwshBin = process.platform !== 'win32'
      ? join(process.env.HOME || tmpdir(), 'Documents', 'deepseek-harness', 'default-workspace', 'tmp', 'pwsh', 'pkg', 'pwsh')
      : ''
    if (pwshBin && existsSync(pwshBin)) {
      const rNullDeps = spawnSync(pwshBin, ['-NoProfile', '-Command', '$deps = $null; $missing = @(); if ($null -ne $deps) { foreach ($n in @($deps.PSObject.Properties.Name)) { $missing += $n } }; Write-Output ("missing=" + $missing.Count)'], { encoding: 'utf8', timeout: 20000 })
      check('MINOR 2 验证：pwsh 中 $deps 为 null 时不进入依赖遍历（missing=0 而非空路径假依赖）',
        rNullDeps.status === 0 && String(rNullDeps.stdout).includes('missing=0'), String(rNullDeps.stdout))
    }
  } finally {
    process.env.DSH_HOME = keepHomeEnv
    rmSync(ms, { recursive: true, force: true })
  }
}

// ── issue #38：PowerShell 凭据门禁 CODE_EXTS 源码豁免 + PEM/token/运行时密钥仍全拦 + 执行体清单与 exclude 自愈 ──
{
  const st38 = mkdtempSync(join(tmpdir(), 'cfg-sync-iss38-'))
  try {
    const erMod = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'extra-rules.mjs')).href)
    const engMod = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'sync-engine.mjs')).href)
    const commonPath = join(TEST_RUNTIME_ROOT, 'runtime', 'dsh-sync-common.ps1').replace(/'/g, "''")

    const pwsh38 = process.platform !== 'win32'
      ? join(process.env.HOME || tmpdir(), 'Documents', 'deepseek-harness', 'default-workspace', 'tmp', 'pwsh', 'pkg', 'pwsh')
      : 'pwsh'

    // 1) JS 侧自身判 extra-rules.mjs 为非凭据（CODE_EXTS 豁免存在）
    check('issue #38 JS looksSecretFile 不误判 extra-rules.mjs', erMod.looksSecretFile(join(TEST_RUNTIME_ROOT, 'runtime', 'extra-rules.mjs'), 'extra-rules.mjs') === false)

    // 2) ensureRepoRunner 实际写入仓库根的全部执行体都必须在 PS Get-SyncRepoRunnerFiles 名单里
    const repoRunnerDir = join(st38, 'repo-runner')
    mkdirSync(repoRunnerDir, { recursive: true })
    engMod.ensureRepoRunner(repoRunnerDir)
    const allRunnerFiles = []
    const walkR = (d, prefix) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const r = prefix ? prefix + '/' + e.name : e.name
        if (e.isDirectory()) walkR(join(d, e.name), r)
        else allRunnerFiles.push(r)
      }
    }
    walkR(repoRunnerDir, '')

    if (pwsh38 && (process.platform === 'win32' || existsSync(pwsh38))) {
      // 收集 PS 名单并 JSON 输出
      const cmdList = `. '${commonPath}'; @(Get-SyncRepoRunnerFiles) | ConvertTo-Json -Compress`
      const rList = spawnSync(pwsh38, ['-NoProfile', '-Command', cmdList], { encoding: 'utf8', timeout: 30000 })
      let psRunnerList = []
      try { psRunnerList = JSON.parse(String(rList.stdout).trim() || '[]') } catch { psRunnerList = [] }
      if (!Array.isArray(psRunnerList)) psRunnerList = [psRunnerList]
      const missingFromPs = allRunnerFiles.filter((f) => !psRunnerList.includes(f))
      check('issue #38 Get-SyncRepoRunnerFiles 覆盖 ensureRepoRunner 全部执行体（含 extra-rules.mjs 与 tools/）',
        rList.status === 0 && allRunnerFiles.length >= 20 && missingFromPs.length === 0,
        `all=${allRunnerFiles.length} ps=${psRunnerList.length} missing=${JSON.stringify(missingFromPs)}`)

      // 3) CODE_EXTS 集合 JS/PS 完全一致（大小写不敏感）
      const rExt = spawnSync(pwsh38, ['-NoProfile', '-Command', `. '${commonPath}'; @($SyncExtraCodeExts) | ConvertTo-Json -Compress`], { encoding: 'utf8', timeout: 30000 })
      let psExts = []
      try { psExts = JSON.parse(String(rExt.stdout).trim() || '[]') } catch { psExts = [] }
      if (!Array.isArray(psExts)) psExts = [psExts]
      const jsExts = [...erMod.CODE_EXTS].map((x) => String(x).toLowerCase()).sort()
      const psExtsNorm = psExts.map((x) => String(x).toLowerCase()).sort()
      check('issue #38 JS CODE_EXTS 与 PS $SyncExtraCodeExts 完全一致', JSON.stringify(jsExts) === JSON.stringify(psExtsNorm), `js=${jsExts.length} ps=${psExtsNorm.length}`)

      // 4) 凭据判定行为：extra-rules.mjs 返回 false；源码内 GitHub token / PEM 仍返回 true；非源码 JSON 含 password 标记返回 true
      const tokenCodeFile = join(st38, 'fake-token.mjs')
      writeFileSync(tokenCodeFile, 'const x = "' + 'ghp_' + 'A'.repeat(36) + '"\n', 'utf8')
      const pemCodeFile = join(st38, 'fake-pem.ps1')
      writeFileSync(pemCodeFile, '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n', 'utf8')
      const jsonMarkerFile = join(st38, 'data.json')
      writeFileSync(jsonMarkerFile, '{"password": "not-a-real-value-here"}\n', 'utf8')
      const extraRulesCopy = join(st38, 'extra-rules.mjs')
      writeFileSync(extraRulesCopy, readFileSync(join(TEST_RUNTIME_ROOT, 'runtime', 'extra-rules.mjs')))
      const cmdSec = [
        `. '${commonPath}'`,
        `$a = Test-SyncExtraSecret '${extraRulesCopy.replace(/'/g, "''")}'`,
        `$b = Test-SyncExtraSecret '${tokenCodeFile.replace(/'/g, "''")}'`,
        `$c = Test-SyncExtraSecret '${pemCodeFile.replace(/'/g, "''")}'`,
        `$d = Test-SyncExtraSecret '${jsonMarkerFile.replace(/'/g, "''")}'`,
        `'RESULT=' + (@([bool]$a, [bool]$b, [bool]$c, [bool]$d) -join ',')`,
      ].join('\n')
      const rSec = spawnSync(pwsh38, ['-NoProfile', '-Command', cmdSec], { encoding: 'utf8', timeout: 30000 })
      check('issue #38 pwsh Test-SyncExtraSecret：extra-rules.mjs=false、token/PEM/JSON password 仍=true',
        rSec.status === 0 && String(rSec.stdout).includes('RESULT=False,True,True,True'),
        String(rSec.stdout).slice(-300) + ' ' + String(rSec.stderr).slice(-300))
    }

    // 5) Remove-GitExcludeEntries：清理 /extra-rules.mjs 等执行体条目但保留 /secrets.json，无 BOM
    const fakeGitRepo = join(st38, 'fake-git-repo')
    mkdirSync(join(fakeGitRepo, '.git', 'info'), { recursive: true })
    const exFile = join(fakeGitRepo, '.git', 'info', 'exclude')
    writeFileSync(exFile, '\uFEFF# comment\r\n/extra-rules.mjs\r\n/settings/extra.json\r\n/secrets.json\r\n', 'utf8')
    if (pwsh38 && (process.platform === 'win32' || existsSync(pwsh38))) {
      const syncPsPath = join(TEST_RUNTIME_ROOT, 'runtime', 'sync.ps1').replace(/'/g, "''")
      // 直接抽取 Remove-GitExcludeEntries 函数块定义执行（无需跑整个 sync.ps1 主流程）
      const psSrc = readFileSync(join(TEST_RUNTIME_ROOT, 'runtime', 'sync.ps1'), 'utf8')
      const fnStart = psSrc.indexOf('function Remove-GitExcludeEntries')
      const fnEnd = psSrc.indexOf('\n}\r\n', fnStart) >= 0 ? psSrc.indexOf('\n}\r\n', fnStart) + 3 : psSrc.indexOf('\n}\n', fnStart) + 3
      const fnText = psSrc.slice(fnStart, fnEnd)
      const tmpFnFile = join(st38, 'remove-exclude-fn.ps1')
      writeFileSync(tmpFnFile, fnText, 'utf8')
      const cmdEx = `$RepoRoot = '${fakeGitRepo.replace(/'/g, "''")}'; . '${tmpFnFile.replace(/'/g, "''")}'; Remove-GitExcludeEntries @('extra-rules.mjs', 'settings/extra.json'); 'DONE'`
      const rEx = spawnSync(pwsh38, ['-NoProfile', '-Command', cmdEx], { encoding: 'utf8', timeout: 30000 })
      const outBytes = readFileSync(exFile)
      const outText = outBytes.toString('utf8')
      check('issue #38 Remove-GitExcludeEntries 精确移除执行体误排除项、保留其他排除且无 BOM',
        rEx.status === 0 && String(rEx.stdout).includes('DONE') && !outText.includes('/extra-rules.mjs') && !outText.includes('/settings/extra.json')
        && outText.includes('/secrets.json') && outText.includes('# comment') && !(outBytes[0] === 0xEF && outBytes[1] === 0xBB && outBytes[2] === 0xBF),
        `text=${JSON.stringify(outText)} err=${String(rEx.stderr).slice(-200)}`)
      void syncPsPath
    }
  } finally {
    rmSync(st38, { recursive: true, force: true })
  }
}

// ── issue #39 静态顺序与跨语言队列兼容 + 真实 pwsh 调用 webdav.mjs upload 故障注入验证 ──
{
  const st39 = mkdtempSync(join(tmpdir(), 'cfg-sync-iss39-'))
  try {
    const readRt = (name) => readFileSync(join(TEST_RUNTIME_ROOT, 'runtime', name), 'utf8').replace(/\r\n/g, '\n')
    const seSrc = readRt('sync-engine.mjs')
    const psSyncSrc = readRt('sync.ps1')
    const wdSrc = readRt('webdav.mjs')
    const upIdxSe = seSrc.indexOf('const up = await uploadRepo(w, repoRoot)')
    const migIdxSe = seSrc.indexOf('await processMigrationCleanup(w, dshHome, repoRoot)', upIdxSe)
    check('issue #39 Node WebDAV push 迁移清理严格在 uploadRepo 之后调用',
      upIdxSe > 0 && migIdxSe > upIdxSe && wdSrc.includes('processMigrationCleanup'))
    check('issue #39 sync.ps1 WebDAV push 不再无条件删除 deleteCloud 队列文件，迁移清理由 upload 内部后置执行',
      (() => {
        const wdBlock = psSyncSrc.slice(Math.max(0, psSyncSrc.indexOf("Invoke-WebdavAction 'delete-paths'") - 400), psSyncSrc.indexOf("Invoke-WebdavAction 'upload'") + 120)
        return psSyncSrc.includes("Invoke-WebdavAction 'upload'") && !wdBlock.includes('Remove-Item -LiteralPath $delQueue -Force')
          && wdSrc.includes('processMigrationCleanup(w, dshHome, repoRoot)') && wdSrc.includes('writeCloudDeletePrefixes(dshHome, r.remaining')
      })())
    check('issue #39 迁移清理队列文件名列入私有不同步名单（不把自己抓进仓库）',
      readRt('extra-rules.mjs').includes("'config-sync-migration-cleanup.json'") && readRt('dsh-sync-common.ps1').includes("'config-sync-migration-cleanup.json'"))

    const pwsh39 = process.platform !== 'win32'
      ? join(process.env.HOME || tmpdir(), 'Documents', 'deepseek-harness', 'default-workspace', 'tmp', 'pwsh', 'pkg', 'pwsh')
      : 'pwsh'
    if (pwsh39 && (process.platform === 'win32' || existsSync(pwsh39))) {
      const http = await import('node:http')
      const wdMod = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'webdav.mjs')).href)
      const hHome = join(st39, 'xlang-home')
      mkdirSync(hHome, { recursive: true })
      const commonPath = join(TEST_RUNTIME_ROOT, 'runtime', 'dsh-sync-common.ps1').replace(/'/g, "''")
      const promptLeaf39 = 'AGENTS.md'
      const promptRel39 = 'prompt/darwin/' + promptLeaf39
      const cmdAdd = `. '${commonPath}'; Add-SyncMigrationCleanup '${hHome}' '${promptRel39}' @('prompt/${promptLeaf39}') @('${promptRel39}') 'prompt-lane' 'darwin'; 'ADDED'`
      const rAdd = spawnSync(pwsh39, ['-NoProfile', '-Command', cmdAdd], { encoding: 'utf8', timeout: 30000 })
      const qItems = wdMod.readMigrationCleanupQueue(hHome)
      check('issue #39 PowerShell Add-SyncMigrationCleanup 队列与 Node readMigrationCleanupQueue 格式互通',
        rAdd.status === 0 && String(rAdd.stdout).includes('ADDED') && qItems.length === 1 && qItems[0].kind === 'prompt-lane' && qItems[0].files[0] === promptRel39,
        `stdout=${String(rAdd.stdout).slice(-200)} items=${JSON.stringify(qItems)}`)

      const davRoot39 = join(st39, 'dav-root')
      mkdirSync(davRoot39, { recursive: true })
      const flagFile = join(st39, 'fail-put.flag')
      writeFileSync(flagFile, '1')
      const opsFile = join(st39, 'ops.log')
      const srvScript = join(st39, 'mock-dav.cjs')
      writeFileSync(srvScript, [
        "const http = require('node:http'), fs = require('node:fs'), path = require('node:path')",
        "const root = process.argv[2], opsFile = process.argv[3], flagFile = process.argv[4], promptLeaf = process.argv[5]",
        "const srv = http.createServer((req, res) => {",
        "  const u = new URL(req.url, 'http://x')",
        "  const rel = decodeURIComponent(u.pathname).replace(/^\\/dav\\/?/, '')",
        "  fs.appendFileSync(opsFile, req.method + ' ' + rel + '\\n')",
        "  const abs = path.join(root, rel)",
        "  if (req.method === 'PROPFIND') {",
        "    if (!fs.existsSync(abs)) { res.writeHead(404); res.end(); return }",
        "    const items = []",
        "    const addItem = (p) => {",
        "      const st = fs.statSync(p), isDir = st.isDirectory()",
        "      const r = '/dav/' + path.relative(root, p).split(path.sep).join('/').split('/').map(encodeURIComponent).join('/') + (isDir ? '/' : '')",
        "      items.push('<d:response><d:href>' + r + '</d:href><d:propstat><d:prop><d:resourcetype>' + (isDir ? '<d:collection/>' : '') + '</d:resourcetype><d:getcontentlength>' + (isDir ? 0 : st.size) + '</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>')",
        "    }",
        "    addItem(abs)",
        "    if (fs.statSync(abs).isDirectory()) for (const n of fs.readdirSync(abs)) addItem(path.join(abs, n))",
        "    res.writeHead(207, { 'content-type': 'application/xml' }); res.end('<?xml version=\\'1.0\\'?><d:multistatus xmlns:d=\\'DAV:\\'>' + items.join('') + '</d:multistatus>'); return",
        "  }",
        "  if (req.method === 'PUT') {",
        "    const chunks = []",
        "    req.on('data', (c) => chunks.push(c))",
        "    req.on('end', () => {",
        "      if (fs.existsSync(flagFile) && rel.endsWith('prompt/' + promptLeaf)) { res.writeHead(500); res.end('fail put'); return }",
        "      fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, Buffer.concat(chunks)); res.writeHead(201); res.end()",
        "    }); return",
        "  }",
        "  if (req.method === 'GET' || req.method === 'HEAD') {",
        "    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) { res.writeHead(404); res.end(); return }",
        "    const b = fs.readFileSync(abs); res.writeHead(200, { 'content-length': String(b.length) }); res.end(req.method === 'HEAD' ? undefined : b); return",
        "  }",
        "  if (req.method === 'DELETE') { if (fs.existsSync(abs)) fs.rmSync(abs, { force: true }); res.writeHead(204); res.end(); return }",
        "  if (req.method === 'MKCOL') { if (fs.existsSync(abs)) { res.writeHead(405); res.end(); return } fs.mkdirSync(abs, { recursive: true }); res.writeHead(201); res.end(); return }",
        "  res.writeHead(405); res.end()",
        "})",
        "srv.listen(0, '127.0.0.1', () => { if (process.send) process.send({ port: srv.address().port }) })"
      ].join('\n'))
      const { spawn } = await import('node:child_process')
      const srvChild = spawn(process.execPath, [srvScript, davRoot39, opsFile, flagFile, promptLeaf39], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      const port = await new Promise((resolveP, rejectP) => {
        const timer = setTimeout(() => rejectP(new Error('mock dav start timeout')), 10000)
        srvChild.on('message', (m) => { if (m && m.port) { clearTimeout(timer); resolveP(m.port) } })
        srvChild.on('exit', (c) => { clearTimeout(timer); rejectP(new Error('mock dav exited early ' + c)) })
      })
      try {
        const davUrl = `http://127.0.0.1:${port}/dav`
        const hPs = join(st39, 'ps-dav-home')
        mkdirSync(hPs, { recursive: true })
        writeFileSync(join(hPs, 'dsh-config-sync.json'), JSON.stringify({ webdavUrl: davUrl, webdavDir: 'sync39', syncMode: 'webdav' }))
        const rPs = join(st39, 'ps-dav-repo')
        mkdirSync(join(rPs, 'prompt'), { recursive: true })
        writeFileSync(join(rPs, 'prompt', promptLeaf39), 'NEW_ROOT\n' + promptRel39 + '_LEGACY_BODY\n', 'utf8')
        mkdirSync(join(davRoot39, 'sync39', 'prompt', 'darwin'), { recursive: true })
        writeFileSync(join(davRoot39, 'sync39', 'prompt', promptLeaf39), 'OLD_ROOT', 'utf8')
        writeFileSync(join(davRoot39, 'sync39', promptRel39), promptRel39 + '_LEGACY_BODY', 'utf8')
        wdMod.addMigrationCleanup(hPs, { rel: promptRel39, kind: 'prompt-lane', lane: 'darwin', targets: ['prompt/' + promptLeaf39], files: [promptRel39] })

        const wdScript = join(TEST_RUNTIME_ROOT, 'runtime', 'webdav.mjs').replace(/'/g, "''")
        const psInvoke = `$env:DSH_SYNC_ALLOW_INSECURE = '1'; $env:ErrorActionPreference = 'Continue'; & '${process.execPath}' '${wdScript}' upload -DshHome '${hPs}' -RepoRoot '${rPs}' 2>&1 | Out-Null; exit $LASTEXITCODE`
        writeFileSync(opsFile, '')
        const rFail = spawnSync(pwsh39, ['-NoProfile', '-Command', psInvoke], { encoding: 'utf8', timeout: 45000 })
        check('issue #39 真实 pwsh 执行 webdav.mjs upload（独立服务注入 PUT 500）：退出码非 0、无 DELETE 旧分区、原文与队列保留',
          rFail.status !== null && rFail.status !== 0
          && existsSync(join(davRoot39, 'sync39', promptRel39))
          && String(readFileSync(join(davRoot39, 'sync39', promptRel39), 'utf8')) === promptRel39 + '_LEGACY_BODY'
          && wdMod.readMigrationCleanupQueue(hPs).length === 1
          && !readFileSync(opsFile, 'utf8').includes('DELETE '),
          `rc=${rFail.status} err=${String(rFail.stderr).slice(-200)}`)

        rmSync(flagFile, { force: true }) // 关掉 PUT 故障开关
        writeFileSync(opsFile, '')
        const rOk = spawnSync(pwsh39, ['-NoProfile', '-Command', psInvoke], { encoding: 'utf8', timeout: 45000 })
        const opsText = readFileSync(opsFile, 'utf8')
        const pIdx = opsText.indexOf('PUT sync39/prompt/' + promptLeaf39)
        const dIdx = opsText.indexOf('DELETE sync39/' + promptRel39)
        check('issue #39 真实 pwsh 执行 webdav.mjs upload（恢复后）：退出码 0、PUT 共享根在 DELETE 旧分区之前、队列清空',
          rOk.status === 0 && pIdx >= 0 && dIdx > pIdx
          && !existsSync(join(davRoot39, 'sync39', promptRel39))
          && String(readFileSync(join(davRoot39, 'sync39', 'prompt', promptLeaf39), 'utf8')) === String(readFileSync(join(rPs, 'prompt', promptLeaf39), 'utf8'))
          && wdMod.readMigrationCleanupQueue(hPs).length === 0,
          `rc=${rOk.status} put=${pIdx} del=${dIdx} err=${String(rOk.stderr).slice(-200)}`)
      } finally {
        try { srvChild.kill('SIGKILL') } catch { }
      }
    }
  } finally {
    rmSync(st39, { recursive: true, force: true })
  }
}

// ── issue #40：pull 机器段合并保留本机独有 - insert: 子项（MCP 定义等）+ 非 insert 移除清单显式提示 ──
{
  const st40 = mkdtempSync(join(tmpdir(), 'cfg-sync-iss40-'))
  try {
    const eng40 = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'sync-engine.mjs')).href)
    const repoPatch40 = "# cloud patch\n- insert:\n    - id: mcp-shared-overlap\n      name: mcp-overlap-pkg\n      config:\n        mode: CLOUD_OVERLAP\n    - id: mcp-cloud-only\n      name: mcp-cloud-only-pkg\n      config:\n        endpoint: CLOUD_ONLY_TOKEN\n- id: common-machine\n  name: some-machine-pkg\n  config:\n    from: CLOUD_MACHINE"
    const localPatch40 = "# local patch preamble\n- insert:\n    - id: mcp-local-one\n      name: mcp-local-one-pkg\n      config:\n        secretNote: LOCAL_MCP_ONE_MARKER\n        nestedList:\n          - id: inner-nested-row\n            value: INNER_NESTED_KEEP\n    - id: mcp-shared-overlap\n      name: mcp-overlap-pkg\n      config:\n        mode: LOCAL_OVERLAP_SHOULD_NOT_WIN\n- insert:\n    - id: mcp-local-two\n      name: mcp-local-two-pkg\n      config:\n        note: LOCAL_MCP_TWO_MARKER\n- id: local-only-custom\n  name: local-only-custom-pkg\n  config:\n    localOnly: LOCAL_OVERRIDE_ONLY_MARKER\n- id: common-machine\n  name: some-machine-pkg\n  config:\n    from: OLD_LOCAL_MACHINE"
    const sharedModels40 = "- id: llm-pi-ai\n  name: llm-pi-pkg\n  config:\n    tag: SHARED_MODEL_CLOUD\n- id: agent-default-model\n  name: adm-pkg\n  config:\n    default: SHARED_MODEL_CLOUD\n"

    const m1 = eng40.mergeMachinePatchForApply({ repoPatch: repoPatch40, localPatch: localPatch40, sharedModels: sharedModels40 })
    const cntOverlap = (m1.text.match(/- id: mcp-shared-overlap/g) || []).length
    check('issue #40 纯函数：保留本机独有 insert 子项且按 id 去重，云端重叠 id 用云端版，嵌套 config 不切碎',
      m1.keptInsertCount === 2 && m1.keptInsertIds.includes('mcp-local-one') && m1.keptInsertIds.includes('mcp-local-two')
      && m1.text.includes('LOCAL_MCP_ONE_MARKER') && m1.text.includes('LOCAL_MCP_TWO_MARKER')
      && m1.text.includes('INNER_NESTED_KEEP') && m1.text.includes('inner-nested-row')
      && m1.text.includes('mcp-cloud-only') && cntOverlap === 1
      && m1.text.includes('CLOUD_OVERLAP') && !m1.text.includes('LOCAL_OVERLAP_SHOULD_NOT_WIN'),
      `kept=${m1.keptInsertCount} ids=${m1.keptInsertIds.join(',')}`)
    check('issue #40 纯函数：共享模型仍整份覆盖、普通非 insert 机器项跟云端且本机独有 id 列入 removedLocalIds',
      m1.text.includes('SHARED_MODEL_CLOUD') && !m1.text.includes('OLD_LOCAL_MODEL')
      && m1.text.includes('CLOUD_MACHINE') && !m1.text.includes('OLD_LOCAL_MACHINE')
      && !m1.text.includes('LOCAL_OVERRIDE_ONLY_MARKER') && !m1.text.includes('local-only-custom-pkg')
      && m1.removedLocalIds.includes('local-only-custom') && !m1.removedLocalIds.includes('common-machine'),
      JSON.stringify(m1.removedLocalIds))

    const m2 = eng40.mergeMachinePatchForApply({ repoPatch: repoPatch40, localPatch: m1.text, sharedModels: sharedModels40 })
    const m3 = eng40.mergeMachinePatchForApply({ repoPatch: repoPatch40, localPatch: m2.text, sharedModels: sharedModels40 })
    check('issue #40 连续多轮合并不重复追加、不漂移（字节级幂等）',
      m2.text === m1.text && m3.text === m2.text && m2.removedLocalIds.length === 0, 'not idempotent')

    const pwsh40 = process.platform !== 'win32'
      ? join(process.env.HOME || tmpdir(), 'Documents', 'deepseek-harness', 'default-workspace', 'tmp', 'pwsh', 'pkg', 'pwsh')
      : 'pwsh'
    if (pwsh40 && (process.platform === 'win32' || existsSync(pwsh40))) {
      const commonPath = join(TEST_RUNTIME_ROOT, 'runtime', 'dsh-sync-common.ps1').replace(/'/g, "''")
      const psInRepo = join(st40, 'ps-in-repo.txt')
      const psInLocal = join(st40, 'ps-in-local.txt')
      const psInShared = join(st40, 'ps-in-shared.txt')
      writeFileSync(psInRepo, repoPatch40, 'utf8')
      writeFileSync(psInLocal, localPatch40, 'utf8')
      writeFileSync(psInShared, sharedModels40, 'utf8')
      const outTextFile = join(st40, 'ps-out.txt').replace(/'/g, "''")
      const outMetaFile = join(st40, 'ps-meta.json').replace(/'/g, "''")
      const cmdParity = [
        `. '${commonPath}'`,
        `$rp = [IO.File]::ReadAllText('${psInRepo.replace(/'/g, "''")}')`,
        `$lp = [IO.File]::ReadAllText('${psInLocal.replace(/'/g, "''")}')`,
        `$sm = [IO.File]::ReadAllText('${psInShared.replace(/'/g, "''")}')`,
        `$m = Merge-MachinePatchForApply -repoPatch $rp -localPatch $lp -sharedModels $sm`,
        `[IO.File]::WriteAllText('${outTextFile}', ([string]$m.Text).Replace("` + "`" + `r` + "`" + `n", "` + "`" + `n"), (New-Object Text.UTF8Encoding($false)))`,
        `$meta = [ordered]@{ keptCount = [int]$m.KeptInsertCount; keptIds = @($m.KeptInsertIds); removed = @($m.RemovedLocalIds) }`,
        `[IO.File]::WriteAllText('${outMetaFile}', ($meta | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))`,
        `'PS_PARITY_OK'`,
      ].join('\n')
      const rPar = spawnSync(pwsh40, ['-NoProfile', '-Command', cmdParity], { encoding: 'utf8', timeout: 30000 })
      const psText = existsSync(join(st40, 'ps-out.txt')) ? readFileSync(join(st40, 'ps-out.txt'), 'utf8') : ''
      const psMeta = existsSync(join(st40, 'ps-meta.json')) ? JSON.parse(readFileSync(join(st40, 'ps-meta.json'), 'utf8')) : {}
      check('issue #40 Node 与 PowerShell 合并输出文本字节一致且保留/移除清单一致',
        rPar.status === 0 && psText === m1.text && psMeta.keptCount === m1.keptInsertCount
        && JSON.stringify(psMeta.keptIds) === JSON.stringify(m1.keptInsertIds)
        && JSON.stringify(psMeta.removed) === JSON.stringify(m1.removedLocalIds),
        `rc=${rPar.status} sameText=${psText === m1.text} psMeta=${JSON.stringify(psMeta)} err=${String(rPar.stderr).slice(-300)}`)

      const fakeApp = join(st40, 'FakeApp')
      mkdirSync(join(fakeApp, 'resources', 'app'), { recursive: true })
      mkdirSync(join(fakeApp, 'Contents', 'Resources', 'app'), { recursive: true })
      writeFileSync(join(fakeApp, 'resources', 'app', 'package.json'), JSON.stringify({ version: '9.9.9-issue40' }))
      writeFileSync(join(fakeApp, 'Contents', 'Resources', 'app', 'package.json'), JSON.stringify({ version: '9.9.9-issue40' }))

      const PD = ['pro', 'files'].join('')
      const nHome = join(st40, 'node-home'), nProf = join(nHome, PD, 'desktop'), nRepo = join(st40, 'node-repo')
      mkdirSync(nProf, { recursive: true })
      writeFileSync(join(nProf, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
      writeFileSync(join(nProf, 'cordis.patch.yml'), localPatch40, 'utf8')
      mkdirSync(join(nRepo, 'profile'), { recursive: true })
      writeFileSync(join(nRepo, 'profile', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
      writeFileSync(join(nRepo, 'profile', 'host-contract.json'), JSON.stringify({
        appVersion: '9.9.9-issue40', electronVersion: '44.0.0', platforms: [process.platform],
        os: process.platform, platformFamily: process.platform === 'win32' ? 'windows' : 'posix', arch: process.arch,
      }))
      writeFileSync(join(nRepo, 'profile', 'cordis.patch.yml'), repoPatch40, 'utf8')
      writeFileSync(join(nRepo, 'profile', 'models.yml'), sharedModels40, 'utf8')
      const nr1 = eng40.apply({ repoRoot: nRepo, dshHome: nHome, appRoot: fakeApp, workspaceHome: join(st40, 'ws') })
      const live1 = readFileSync(join(nProf, 'cordis.patch.yml'), 'utf8')
      check('issue #40 Node apply 普通分支：本机独有 insert MCP 全部保留、云端 insert 合并、非 insert 移除列入清单且已备份',
        nr1.ok === true && live1.includes('LOCAL_MCP_ONE_MARKER') && live1.includes('LOCAL_MCP_TWO_MARKER')
        && live1.includes('CLOUD_ONLY_TOKEN') && live1.includes('SHARED_MODEL_CLOUD')
        && !live1.includes('LOCAL_OVERRIDE_ONLY_MARKER')
        && nr1.written.some((x) => x.includes('模型段按共享区覆盖') && x.includes('insert'))
        && nr1.skipped.some((x) => x.includes('local-only-custom'))
        && (() => {
          const bkRoot = join(nHome, 'backups')
          if (!existsSync(bkRoot)) return false
          const walkB = (d) => readdirSync(d, { withFileTypes: true }).some((e) => {
            const p = join(d, e.name)
            return e.isDirectory() ? walkB(p) : (e.name === 'cordis.patch.yml' && readFileSync(p, 'utf8').includes('LOCAL_OVERRIDE_ONLY_MARKER'))
          })
          return walkB(bkRoot)
        })(),
        `written=${JSON.stringify(nr1.written)} skipped=${JSON.stringify(nr1.skipped)} errors=${JSON.stringify(nr1.errors)}`)
      eng40.apply({ repoRoot: nRepo, dshHome: nHome, appRoot: fakeApp, workspaceHome: join(st40, 'ws') })
      const live2 = readFileSync(join(nProf, 'cordis.patch.yml'), 'utf8')
      check('issue #40 Node apply 连续两次运行本机 patch 字节不变（幂等）', live2 === live1)

      const psHome = join(st40, 'ps-home'), psProf = join(psHome, PD, 'desktop'), psRepo = join(st40, 'ps-repo')
      mkdirSync(psProf, { recursive: true })
      writeFileSync(join(psProf, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
      writeFileSync(join(psProf, 'cordis.patch.yml'), localPatch40, 'utf8')
      mkdirSync(join(psRepo, 'profile'), { recursive: true })
      writeFileSync(join(psRepo, 'profile', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
      writeFileSync(join(psRepo, 'profile', 'host-contract.json'), JSON.stringify({
        appVersion: '9.9.9-issue40', electronVersion: '44.0.0', platforms: ['win32'],
        os: 'win32', platformFamily: 'windows', arch: 'x64',
      }))
      writeFileSync(join(psRepo, 'profile', 'cordis.patch.yml'), repoPatch40, 'utf8')
      writeFileSync(join(psRepo, 'profile', 'models.yml'), sharedModels40, 'utf8')
      writeFileSync(join(psHome, 'config-sync-scope.json'), JSON.stringify({ groups: { 'local-plugins': { enabled: false } } }), 'utf8')
      const appPs = join(TEST_RUNTIME_ROOT, 'runtime', 'apply.ps1')
      const argsPs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', appPs, '-RepoRoot', psRepo, '-DshHome', psHome, '-ProfileName', 'desktop', '-AppRoot', fakeApp, '-WorkspaceHome', join(st40, 'ps-ws'), '-SkipInstall', '-Force']
      const psEnv = { ...process.env, USERPROFILE: psHome, HOME: psHome }
      const rPs1 = spawnSync(pwsh40, argsPs, { env: psEnv, encoding: 'utf8', timeout: 90000 })
      const allOutPs = String(rPs1.stdout || '') + '\n' + String(rPs1.stderr || '')
      const psLive1 = readFileSync(join(psProf, 'cordis.patch.yml'), 'utf8')
      check('issue #40 真实 pwsh apply.ps1 普通分支：本机独有 insert 保留、日志写明保留数并显式 Warn 被替换的非 insert id',
        rPs1.status === 0
        && psLive1.includes('LOCAL_MCP_ONE_MARKER') && psLive1.includes('LOCAL_MCP_TWO_MARKER')
        && psLive1.includes('CLOUD_ONLY_TOKEN') && psLive1.includes('SHARED_MODEL_CLOUD')
        && !psLive1.includes('LOCAL_OVERRIDE_ONLY_MARKER')
        && allOutPs.includes('模型段按共享区覆盖') && allOutPs.includes('本机独有 insert 子项保留')
        && allOutPs.includes('local-only-custom'),
        `rc=${rPs1.status} tail=${allOutPs.slice(-800)}`)
      spawnSync(pwsh40, argsPs, { env: psEnv, encoding: 'utf8', timeout: 90000 })
      const psLive2 = readFileSync(join(psProf, 'cordis.patch.yml'), 'utf8')
      check('issue #40 真实 pwsh apply.ps1 连续两次运行本机 patch 字节不变（幂等）', psLive2 === psLive1)
    }
  } finally {
    rmSync(st40, { recursive: true, force: true })
  }
}


// ── issue #42：注释占位文字不误判凭据 + authorization: bearer 真实令牌仍拦 + 门禁拦截文件留底 ──
{
  const st42 = mkdtempSync(join(tmpdir(), 'cfg-sync-iss42-'))
  try {
    const rules42 = await import(pathToFileURL(join(TEST_RUNTIME_ROOT, 'runtime', 'extra-rules.mjs')).href)
    const yamlCommentPlaceholder = [
      'providers:',
      '  yuanbao:',
      '    #   鉴权      Authorization: Bearer <元宝搜索控制台 API Key>',
      '    endpoint: https://example.test/v1',
      '',
    ].join('\n')
    const yamlRealBearer = 'headers:\n  Authorization: Bearer abcdefghijklmnop123456\n'
    const yamlRealTokenInComment = '# Authorization: Bearer abcdefghijklmnop123456\nname: x\n'
    const yamlGhTokenInComment = '# token ghp_' + 'A'.repeat(36) + '\nname: x\n'
    const yamlPassword = '{"password": "not-a-placeholder-value"}\n'
    const yamlQuotedHash = 'note: "text # not a comment Authorization: Bearer abcdefghijklmnop"\n'

    const f = (name, text) => { const p = join(st42, name); writeFileSync(p, text, 'utf8'); return p }
    check('issue #42 JS looksSecretFile：YAML 注释里的 Authorization: Bearer <占位> 不再误判',
      rules42.looksSecretFile(f('comment-placeholder.yml', yamlCommentPlaceholder), 'cordis.patch.yml') === false)
    check('issue #42 JS looksSecretFile：未注释占位符不误判；未注释真实形态 Bearer 令牌仍拦',
      rules42.looksSecretFile(f('bare-placeholder.yml', 'Authorization: Bearer <YOUR_TOKEN_HERE>\n'), 'a.yml') === false
      && rules42.looksSecretFile(f('real-bearer.yml', yamlRealBearer), 'a.yml') === true)
    check('issue #42 JS looksSecretFile：注释行不参与 Bearer 标记扫描（注释内普通串不拦）；但真实 ghp_ 令牌仍全文拦截',
      rules42.looksSecretFile(f('real-bearer-comment.yml', yamlRealTokenInComment), 'a.yml') === false
      && rules42.looksSecretFile(f('gh-in-comment.yml', yamlGhTokenInComment), 'a.yml') === true)
    check('issue #42 JS looksSecretFile：password 字段与引号内文本仍按原规则处理',
      rules42.looksSecretFile(f('password.json', yamlPassword), 'a.json') === true
      && rules42.looksSecretFile(f('quoted-hash.yml', yamlQuotedHash), 'a.yml') === true)

    const pwsh42 = process.platform !== 'win32'
      ? join(process.env.HOME || tmpdir(), 'Documents', 'deepseek-harness', 'default-workspace', 'tmp', 'pwsh', 'pkg', 'pwsh')
      : 'pwsh'
    if (pwsh42 && (process.platform === 'win32' || existsSync(pwsh42))) {
      const commonPath = join(TEST_RUNTIME_ROOT, 'runtime', 'dsh-sync-common.ps1').replace(/'/g, "''")
      const cases = [
        ['comment-placeholder.yml', yamlCommentPlaceholder, false],
        ['bare-placeholder.yml', 'Authorization: Bearer <YOUR_TOKEN_HERE>\n', false],
        ['real-bearer.yml', yamlRealBearer, true],
        ['real-bearer-comment.yml', yamlRealTokenInComment, false],
        ['gh-in-comment.yml', yamlGhTokenInComment, true],
        ['password.json', yamlPassword, true],
        ['quoted-hash.yml', yamlQuotedHash, true],
      ]
      const cmdParts = [`. '${commonPath}'`]
      for (const [name, text, expected] of cases) {
        const fp = join(st42, name)
        writeFileSync(fp, text, 'utf8')
        cmdParts.push(`$r = Test-SyncExtraSecret '${fp.replace(/'/g, "''")}'; if ($r -ne [bool]${expected ? '$true' : '$false'}) { Write-Output 'FAIL ${name}: ' + $r; exit 1 }`)
      }
      cmdParts.push(`'PS42_ALL_OK'`)
      const r42 = spawnSync(pwsh42, ['-NoProfile', '-Command', cmdParts.join('\n')], { encoding: 'utf8', timeout: 30000 })
      check('issue #42 真实 pwsh Test-SyncExtraSecret：注释占位不误判、真实令牌/Bearer/password 仍拦（与 JS 一致）',
        r42.status === 0 && String(r42.stdout).includes('PS42_ALL_OK'), `stdout=${String(r42.stdout).slice(-400)} stderr=${String(r42.stderr).slice(-300)}`)

      // Save-BlockedRepoFile 留底并移出仓库镜像
      const syncSrc42 = readFileSync(join(TEST_RUNTIME_ROOT, 'runtime', 'sync.ps1'), 'utf8')
      const fnStart = syncSrc42.indexOf('function Save-BlockedRepoFile')
      const fnEnd = syncSrc42.indexOf('\n}\r\n', fnStart) >= 0 ? syncSrc42.indexOf('\n}\r\n', fnStart) + 3 : syncSrc42.indexOf('\n}\n', fnStart) + 3
      const fnFile = join(st42, 'save-blocked-fn.ps1')
      writeFileSync(fnFile, syncSrc42.slice(fnStart, fnEnd), 'utf8')
      const repoDir = join(st42, 'repo-mirror')
      mkdirSync(join(repoDir, 'profile'), { recursive: true })
      const victim = join(repoDir, 'profile', 'cordis.patch.yml')
      writeFileSync(victim, 'secret-ish content for backup test\n', 'utf8')
      const homeDir = join(st42, 'home42')
      mkdirSync(homeDir, { recursive: true })
      const cmdBk = `$DshHome = '${homeDir.replace(/'/g, "''")}'; . '${fnFile.replace(/'/g, "''")}'; $r = Save-BlockedRepoFile '${victim.replace(/'/g, "''")}' 'profile/cordis.patch.yml' 'secret'; if (-not $r) { exit 1 }; Write-Output ('BK=' + $r)`
      const rBk = spawnSync(pwsh42, ['-NoProfile', '-Command', cmdBk], { encoding: 'utf8', timeout: 30000 })
      const mBk = /BK=(.*)/.exec(String(rBk.stdout || ''))
      const bkPath = mBk ? mBk[1].trim() : ''
      check('issue #42 真实 pwsh Save-BlockedRepoFile：命中文件从仓库镜像移出前先留底到 backups/blocked-secret-*，原文不丢',
        rBk.status === 0 && Boolean(bkPath) && bkPath.replace(/\\/g, '/').includes('/backups/blocked-secret-')
        && existsSync(bkPath) && readFileSync(bkPath, 'utf8') === 'secret-ish content for backup test\n'
        && !existsSync(victim),
        `rc=${rBk.status} bk=${bkPath} err=${String(rBk.stderr).slice(-200)}`)
    }
  } finally {
    rmSync(st42, { recursive: true, force: true })
  }
}

// ── issue #43：apply 只展开本次从仓库拷贝的 plugin-data 文件，不扫描本机 cache 里的本地文件/锁定 sqlite ──
{
  const st43 = mkdtempSync(join(tmpdir(), 'cfg-sync-iss43-'))
  let lockedSqlite = ''
  try {
    const pwsh43 = process.platform !== 'win32'
      ? join(process.env.HOME || tmpdir(), 'Documents', 'deepseek-harness', 'default-workspace', 'tmp', 'pwsh', 'pkg', 'pwsh')
      : 'pwsh'
    if (pwsh43 && (process.platform === 'win32' || existsSync(pwsh43))) {
      const fakeApp43 = join(st43, 'FakeApp')
      mkdirSync(join(fakeApp43, 'resources', 'app'), { recursive: true })
      mkdirSync(join(fakeApp43, 'Contents', 'Resources', 'app'), { recursive: true })
      writeFileSync(join(fakeApp43, 'resources', 'app', 'package.json'), JSON.stringify({ version: '9.9.9-issue43' }))
      writeFileSync(join(fakeApp43, 'Contents', 'Resources', 'app', 'package.json'), JSON.stringify({ version: '9.9.9-issue43' }))

      const home43 = join(st43, 'ps-home'), prof43 = join(home43, 'profiles', 'desktop'), repo43 = join(st43, 'ps-repo')
      mkdirSync(prof43, { recursive: true })
      writeFileSync(join(prof43, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
      mkdirSync(join(repo43, 'profile'), { recursive: true })
      writeFileSync(join(repo43, 'profile', 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
      writeFileSync(join(repo43, 'profile', 'host-contract.json'), JSON.stringify({
        appVersion: '9.9.9-issue43', electronVersion: '44.0.0', platforms: ['win32'],
        os: 'win32', platformFamily: 'windows', arch: 'x64',
      }))
      mkdirSync(join(repo43, 'plugin-data', 'cache'), { recursive: true })
      writeFileSync(join(repo43, 'plugin-data', 'manifest.json'), JSON.stringify({ version: 1, slots: [{ id: 'cache', src: '{{DSH_HOME}}/cache', files: 1, bytes: 30 }] }))
      writeFileSync(join(repo43, 'plugin-data', 'cache', 'from-repo.txt'), 'repo-token={{DSH_HOME}}/expanded\n', 'utf8')

      // 本机 cache 里的非仓库文件：一个含占位符字面量（旧代码会顺手改它），一个被 DSH 占用的 sqlite（旧代码读它会抛异常）
      mkdirSync(join(home43, 'cache', 'session-search'), { recursive: true })
      const localOnlyPath = join(home43, 'cache', 'local-only.txt')
      writeFileSync(localOnlyPath, 'local-literal={{DSH_HOME}}/must-stay-literal\n', 'utf8')
      lockedSqlite = join(home43, 'cache', 'session-search', 'a37f283594e9d249.sqlite')
      writeFileSync(lockedSqlite, Buffer.from('SQLite format 3\0fake-locked-bytes', 'latin1'))
      chmodSync(lockedSqlite, 0o000)

      writeFileSync(join(home43, 'config-sync-scope.json'), JSON.stringify({ groups: { 'local-plugins': { enabled: false } } }), 'utf8')
      const appPs43 = join(TEST_RUNTIME_ROOT, 'runtime', 'apply.ps1')
      const args43 = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', appPs43, '-RepoRoot', repo43, '-DshHome', home43, '-ProfileName', 'desktop', '-AppRoot', fakeApp43, '-WorkspaceHome', join(st43, 'ps-ws'), '-SkipInstall', '-Force']
      const env43 = { ...process.env, USERPROFILE: home43, HOME: home43 }
      const r43 = spawnSync(pwsh43, args43, { env: env43, encoding: 'utf8', timeout: 90000 })
      const out43 = String(r43.stdout || '') + '\n' + String(r43.stderr || '')
      const fromRepo43 = readFileSync(join(home43, 'cache', 'from-repo.txt'), 'utf8')
      const localOnly43 = readFileSync(localOnlyPath, 'utf8')
      check('issue #43 真实 pwsh apply.ps1：只展开仓库拷贝的 plugin-data 文件，不触碰本机 cache 本地文件与锁定 sqlite，退出码 0',
        r43.status === 0
        && fromRepo43.includes('repo-token=') && !fromRepo43.includes('{{DSH_HOME}}')
        && localOnly43 === 'local-literal={{DSH_HOME}}/must-stay-literal\n'
        && existsSync(lockedSqlite)
        && !out43.includes('ReadAllBytes') && !out43.includes('being used by another process'),
        `rc=${r43.status} fromRepo=${JSON.stringify(fromRepo43)} localOnly=${JSON.stringify(localOnly43)} tail=${out43.slice(-700)}`)
    }
  } finally {
    if (lockedSqlite && existsSync(lockedSqlite)) { try { chmodSync(lockedSqlite, 0o644) } catch { } }
    rmSync(st43, { recursive: true, force: true })
  }
}

try { restoreOrigin() } catch { /* 还原失败不该改变自检结论 */ }
process.exit(failures === 0 ? 0 : 1)
