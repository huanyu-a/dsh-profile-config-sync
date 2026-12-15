// 首次推送（本机仓库为空、远端为空）在 Node 引擎上必须能自己 git init + origin + capture + push。
// 不依赖网络：远端是临时 bare 仓库；DSH_HOME 是隔离的临时目录。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const engine = join(here, '..', 'runtime', 'sync-engine.mjs')
let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) console.log(`ok  ${name}`)
  else { failed += 1; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`) }
}

function makeCase() {
  const base = mkdtempSync(join(tmpdir(), 'dcs-init-selftest-'))
  const home = join(base, 'home')
  const repo = join(base, 'repo')
  const remote = join(base, 'remote.git')
  mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
  mkdirSync(repo, { recursive: true })
  writeFileSync(join(home, 'profiles', 'desktop', 'package.json'),
    JSON.stringify({ name: 'dsh-profile-desktop', version: '0.0.0', dsh: { profile: { bundles: [] } } }) + '\n', 'utf8')
  writeFileSync(join(home, 'dsh-config-sync.json'),
    JSON.stringify({ repoPath: repo, remoteUrl: remote, sshKey: '' }) + '\n', 'utf8')
  // 只留 profile 组（必需组），避免测试捞到主机的真实 skills / sessions。
  const groups = {}
  for (const g of ['conversations', 'extra', 'local-plugins', 'mnemon', 'plugin-data', 'presets', 'prompt', 'settings', 'skills', 'storages-record', 'workspace']) groups[g] = { enabled: false }
  writeFileSync(join(home, 'config-sync-scope.json'), JSON.stringify({ deleteCloud: false, groups }) + '\n', 'utf8')
  const git = (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf8' })
  git(['init', '--bare', '--quiet', remote])
  return { base, home, repo, remote, git }
}

const c = makeCase()
try {
  const r = spawnSync(process.execPath, [engine, 'push', '-RepoRoot', c.repo, '-DshHome', c.home], { encoding: 'utf8', timeout: 120000 })
  check('init push exits 0', r.status === 0, (r.stderr || r.stdout || '').slice(-400))
  const out = r.stdout || ''
  for (const marker of ['== 初始化仓库', '== 抓取配置', '== 提交', '== 推送到远端']) {
    check(`progress marker: ${marker}`, out.includes(marker), out.slice(-300))
  }
  check('local repo now has .git', existsSync(join(c.repo, '.git')))
  const origin = c.git(['remote', 'get-url', 'origin'], c.repo).stdout.trim()
  check('origin points to cloud repo', origin === c.remote, origin)
  const heads = c.git(['ls-remote', '--heads', c.remote], c.base).stdout
  check('remote got a pushed branch', /refs\/heads\//.test(heads), heads)
  check('capture wrote profile package', existsSync(join(c.repo, 'profile')) && readFileSync(join(c.repo, 'profile', process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux', 'package.json'), 'utf8').includes('dsh-profile-desktop'))
} finally { rmSync(c.base, { recursive: true, force: true }) }

// 云端已有内容时不能把空本机当 init 覆盖掉
const c2 = makeCase()
try {
  c2.git(['init', '--bare', '--quiet', c2.remote + '-unused'])
  // rebuild remote with content
  rmSync(c2.remote, { recursive: true, force: true })
  const work = join(c2.base, 'seed')
  mkdirSync(work)
  c2.git(['init', '-q'], work)
  c2.git(['config', 'user.email', 'test@example.com'], work)
  c2.git(['config', 'user.name', 'test'], work)
  writeFileSync(join(work, 'README.md'), 'already has content\n', 'utf8')
  c2.git(['add', '.'], work)
  c2.git(['commit', '-q', '-m', 'seed'], work)
  c2.git(['init', '--bare', '-q', c2.remote + '-fresh'], c2.base)
  c2.git(['push', '-q', c2.remote + '-fresh', 'HEAD:main'], work)
  writeFileSync(join(c2.home, 'dsh-config-sync.json'), JSON.stringify({ repoPath: c2.repo, remoteUrl: c2.remote + '-fresh', sshKey: '' }) + '\n', 'utf8')
  const r2 = spawnSync(process.execPath, [engine, 'push', '-RepoRoot', c2.repo, '-DshHome', c2.home], { encoding: 'utf8', timeout: 120000 })
  check('non-empty cloud is refused', r2.status !== 0 && /云端仓库已经有内容/.test(r2.stderr || ''), (r2.stderr || '').slice(-300))
  check('empty local repo stays un-initialized', !existsSync(join(c2.repo, '.git')))
} finally { rmSync(c2.base, { recursive: true, force: true }) }

if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1) }
console.log('\ninit-push selftest: all checks passed')
