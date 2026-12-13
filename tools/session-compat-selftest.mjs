// Run with Node.js >= 22.15. All session files and backups are synthetic.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { applyConversations, captureConversations, sessionDirName } from '../runtime/conversations.mjs';
import { decide, reconcileSessionLog } from '../runtime/tools/session-log-guard.mjs';

const stage = mkdtempSync(join(resolve(process.argv[2] || tmpdir()), 'cfg-sync-session-'));
const put = (file, data) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, data); return file; };
const header = (id, version, cwd) => ({ type: 'session', version, id, createdAt: 1, delegationDepth: 0,
  ...(version >= 2 ? { isSeeded: false } : {}), ...(cwd ? { cwd } : {}) });
const event = (seq, text = `event-${seq}`) => ({ type: 'user/message', seq, time: seq + 2,
  data: { message: { role: 'user', content: [{ type: 'text', text }] } } });
const jsonl = (...rows) => Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
const frame = (...rows) => zlib.zstdCompressSync(jsonl(...rows), {
  params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
});
const gitTree = (dir) => readdirSync(dir, { recursive: true }).map(String);
const backupHas = (dir, buf) => gitTree(dir).some((entry) => {
  try { return readFileSync(join(dir, entry)).equals(buf); } catch { return false; }
});

try {
  const A = join(stage, 'A'), B = join(stage, 'B'), repo = join(stage, 'repo');
  const cwdA = join(A, 'project 🚀~'), cwdB = join(B, 'work=~🚀');
  const reg = (home, path) => put(join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 }, global: { workspaceIds: ['project'] },
    tables: { workspaces: { project: { path } } },
  }));
  reg(A, cwdA); reg(B, cwdB);
  assert.equal(sessionDirName('/a//🚀~/b'), '--a-~D83D~DE80~007E-b--');
  assert.equal(sessionDirName('D:\\Workspace\\Project'), '--D-Workspace-Project--');
  assert.equal(sessionDirName('/' + 'a'.repeat(300)).length, 255);
  const local = (home, cwd, id, name) => join(home, 'sessions', sessionDirName(cwd), id, name);
  const remote = (id, name) => join(repo, 'conversations', 'sessions', '--ws-project--', id, name);
  const cap = () => captureConversations({ repoRoot: repo, dshHome: A });
  const app = (opts = {}) => applyConversations({ repoRoot: repo, dshHome: B, ...opts });

  // Older generations that used packed seq ranges remain recognizable and copy byte-for-byte.
  const legacyName = 'session.jsonl';
  const legacy = jsonl(header('legacy', 0, cwdA), {
    type: 'text-chunks', seq0: 0, time0: 1, data: { turn: 0, step: 0, index: 0, texts: ['a', 'b'], dt: [1] },
  }, event(2));
  put(local(A, cwdA, 'legacy', legacyName), legacy);

  const logName = 'session.v4.jsonl.zstd';
  const aHeader = header('compressed', 4, cwdA);
  const first = frame(aHeader, event(0)), tail = frame(event(1), event(2));
  const initial = Buffer.concat([first, tail]);
  const sourceLog = put(local(A, cwdA, 'compressed', logName), initial);
  const historic = jsonl(header('remote-only', 3, cwdA), event(0));
  put(remote('remote-only', 'session.v3.jsonl'), historic);
  put(join(A, 'sessions', '.segments', 'sessions.sqlite'), 'local SQLite');
  put(join(A, 'sessions', '.segments', 'sessions.sqlite-wal'), 'local journal');
  put(local(A, cwdA, 'compressed', 'local.db-shm'), 'local sidecar');
  put(local(A, cwdA, 'compressed', 'session.lock'), 'local runtime marker');
  put(join(A, 'attachments', 'my-attachment.db'), 'ordinary attachment');
  put(join(A, 'storages', 'session_projcache', 'sessions', 'fixture.json'), '{}');
  assert.deepEqual(cap().errors, []);
  assert.deepEqual(readFileSync(remote('remote-only', 'session.v3.jsonl')), historic);
  assert.deepEqual(readFileSync(remote('legacy', legacyName)), legacy);
  assert.deepEqual(readFileSync(remote('compressed', logName)), initial);
  assert.equal(cap().files, 0);
  assert.equal(gitTree(join(repo, 'conversations', 'sessions')).some((p) => /\.segments|db-shm|session\.lock/.test(p)), false);

  // Same seq with a different event is a real conflict, regardless of which side is longer.
  const divergent = Buffer.concat([first, frame(event(1, 'different event'), event(2), event(3))]);
  put(sourceLog, divergent);
  const failedCapture = cap();
  assert.equal(failedCapture.ok, false);
  assert.match(failedCapture.errors.join('\n'), /同一 seq/);
  assert.deepEqual(readFileSync(sourceLog), divergent);
  assert.deepEqual(readFileSync(remote('compressed', logName)), initial);

  const extended = Buffer.concat([initial, frame(event(3))]);
  put(sourceLog, extended);
  assert.deepEqual(cap().errors, []);
  assert.deepEqual(readFileSync(remote('compressed', logName)), extended);
  assert.ok(backupHas(join(A, 'backups'), initial));
  put(sourceLog, first);
  assert.deepEqual(cap().errors, []);
  assert.deepEqual(readFileSync(remote('compressed', logName)), extended);
  assert.equal(gitTree(repo).some((name) => /backups|\.sync-session-/.test(name)), false);

  // Apply patches only header cwd (including a header sharing a frame with events).
  const bFile = local(B, cwdB, 'compressed', logName);
  const beforeApply = frame(header('compressed', 4, cwdB), event(0));
  put(bFile, beforeApply);
  put(remote('compressed', 'peer.sqlite3-shm'), 'never restore');
  put(join(repo, 'conversations', 'sessions', '.segments', 'sessions.sqlite-wal'), 'never restore');
  put(join(B, 'storages', 'session_projcache', 'sessions', 'fixture.json'), '{"local":true}');
  const dry = app({ dryRun: true });
  assert.deepEqual(dry.errors, []);
  assert.ok(dry.copied > 0);
  assert.deepEqual(readFileSync(bFile), beforeApply);
  assert.equal(existsSync(join(B, 'backups')), false);
  assert.deepEqual(app().errors, []);
  const actual = readFileSync(bFile);
  // zstdDecompressSync returns only the first frame on some Node builds and all
  // concatenated frames on others; parse just the first line, and assert the
  // untouched tail bytes separately below.
  const actualHeader = JSON.parse(zlib.zstdDecompressSync(actual).toString('utf8').split('\n')[0]);
  assert.equal(actualHeader.id, 'compressed');
  assert.equal(actualHeader.cwd, cwdB);
  const unchangedTail = extended.subarray(first.length);
  assert.deepEqual(actual.subarray(-unchangedTail.length), unchangedTail);
  assert.ok(backupHas(join(B, 'backups'), beforeApply));
  assert.equal(readFileSync(join(B, 'storages', 'session_projcache', 'sessions', 'fixture.json'), 'utf8'), '{"local":true}');
  assert.equal(readFileSync(join(B, 'attachments', 'my-attachment.db'), 'utf8'), 'ordinary attachment');
  assert.equal(existsSync(local(B, cwdB, 'compressed', 'peer.sqlite3-shm')), false);
  assert.equal(existsSync(join(B, 'sessions', '.segments')), false);
  assert.equal(app().copied, 0);

  // Refuse unknown generations and invalid zstd framing even for new targets.
  const unknown = jsonl(header('unknown', 5, cwdA), event(0));
  put(remote('unknown', 'session.v5.jsonl'), unknown);
  put(remote('torn', logName), Buffer.concat([frame(header('torn', 4, cwdA)), tail.subarray(0, -1)]));
  const failedApply = app();
  assert.equal(failedApply.ok, false);
  assert.match(failedApply.errors.join('\n'), /未知或无效的会话日志头部/);
  assert.match(failedApply.errors.join('\n'), /截断/);
  assert.equal(existsSync(local(B, cwdB, 'unknown', 'session.v5.jsonl')), false);
  assert.equal(existsSync(local(B, cwdB, 'torn', logName)), false);

  // Plain text receives the same comparison; no fallback overwrite on invalid destination.
  const x = put(join(stage, 'other-source', 'session.v4.jsonl'), jsonl(header('plain', 4), event(0), event(1)));
  const y = put(join(stage, 'other-target', 'session.v4.jsonl'), jsonl(header('plain', 4), event(0, 'not the same')));
  const old = readFileSync(y);
  assert.equal(decide(x, y).relation, 'seq_conflict');
  assert.equal(reconcileSessionLog(x, y).ok, false);
  assert.deepEqual(readFileSync(y), old);
  put(y, '{"broken":true}\n');
  assert.equal(reconcileSessionLog(x, y, { backupDir: join(stage, 'unused') }).relation, 'dst_unreadable');
  assert.equal(readFileSync(y, 'utf8'), '{"broken":true}\n');

  // Existing PowerShell-style batch interface refuses conflicts and accepts a
  // normal prefix. Only a CLI child with synthetic inputs is started.
  const batchDst = put(join(stage, 'batch', 'session.v4.jsonl'), jsonl(header('plain', 4), event(0)));
  const batch = put(join(stage, 'jobs.json'), JSON.stringify({ backupDir: join(stage, 'batch-backup'),
    jobs: [{ src: x, dst: batchDst, writeTo: batchDst }, { src: x, dst: y, writeTo: y }] }));
  const out = join(stage, 'batch-out.json');
  const script = fileURLToPath(new URL('../runtime/tools/session-log-guard.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, 'batch', batch, out], { encoding: 'utf8', env: process.env, timeout: 15_000 });
  assert.equal(run.status, 1, String(run.stderr));
  const report = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(report.take, 1);
  assert.equal(report.failed, 1);
  assert.deepEqual(readFileSync(batchDst), readFileSync(x));
  console.log('PASS: session capture/apply, JSONL/Zstd lineage, backups, cwd, SQLite/cache isolation, CLI parity');
} finally {
  rmSync(stage, { recursive: true, force: true });
}
