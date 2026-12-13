// 会话日志跨机同步护栏。两个引擎共用：Node 直接调用，PowerShell 走 CLI batch。
// 只有已验证的同源日志才能自动覆盖：同一 seq 的内容不同、格式未知、文件不可读
// 或并集仍有断档时，一律保留两侧原件。对账不负责 DSH 的逻辑事件迁移。
// CLI: decide <src> <dst> [outJson] | merge <a> <b> <out> | check <a> [b] | batch <jobs> [outJson]
// 退出码：0 可继续，1 需人工处理，2 用法/IO 错误。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { isUtf8 } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const MAGIC = 0xFD2FB528;
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
// 这是日志格式代际，不是 DSH 宿主版本号。新版若引入未识别的格式，保留原档。
const LAST_KNOWN_FORMAT = 4;
const packedTypes = new Set(['text-chunks', 'reasoning-chunks', 'tool-call-chunks']);
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = (v) => Number.isSafeInteger(v) && v >= 0 && !Object.is(v, -0);

// 按 Zstd 帧结构读完整边界，不能只搜索魔数：正文里也可出现魔数，
// 且 Node 的单次解压只消费第一帧，不能借它判断整段是否完整。
function decodeFrames(buf) {
  const frames = [];
  let at = 0;
  const need = (n) => {
    if (at + n > buf.length) throw new Error(`zstd 帧在字节 ${at} 处截断`);
  };
  while (at < buf.length) {
    const start = at;
    need(5);
    if (buf.readUInt32LE(at) !== MAGIC) throw new Error(`无效的 zstd 帧头（字节 ${at}）`);
    const descriptor = buf[at + 4];
    at += 5;
    if (descriptor & 0x18) throw new Error('zstd 帧头含保留位');
    const sizeFlag = descriptor >>> 6;
    const single = Boolean(descriptor & 0x20);
    const dictBytes = [0, 1, 2, 4][descriptor & 3];
    const headerBytes = (single ? 0 : 1) + dictBytes + (sizeFlag ? 1 << sizeFlag : (single ? 1 : 0));
    need(headerBytes);
    at += headerBytes;
    let last;
    do {
      need(3);
      const block = buf.readUIntLE(at, 3);
      at += 3;
      last = Boolean(block & 1);
      const kind = (block >>> 1) & 3;
      if (kind === 3) throw new Error('zstd 块含保留类型');
      const payloadBytes = kind === 1 ? 1 : block >>> 3;
      need(payloadBytes);
      at += payloadBytes;
    } while (!last);
    if (descriptor & 4) { need(4); at += 4; }
    frames.push({ end: at, text: zlib.zstdDecompressSync(buf.subarray(start, at), { maxOutputLength: MAX_FRAME_BYTES }) });
  }
  return frames;
}

function parseRows(buf, file) {
  const compressed = buf.length >= 4 && buf.readUInt32LE(0) === MAGIC;
  if ((/\.zstd$/i.test(file) && !compressed) || (/\.jsonl$/i.test(file) && compressed)) {
    throw new Error('日志后缀与实际编码不一致');
  }
  const frames = compressed ? decodeFrames(buf) : [];
  const text = compressed ? Buffer.concat(frames.map((f) => f.text)) : buf;
  if (!isUtf8(text) || text[text.length - 1] !== 0x0A) throw new Error('会话日志不是完整的 UTF-8 JSONL');
  const lines = text.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  lines.pop(); // 最末换行，不是一个记录。
  const header = JSON.parse(lines[0] || 'null');
  if (!isRecord(header) || header.type !== 'session' || typeof header.id !== 'string' || !header.id
    || !isCount(header.version) || header.version > LAST_KNOWN_FORMAT
    || (header.cwd !== undefined && typeof header.cwd !== 'string')) {
    throw new Error('未知或无效的会话日志头部');
  }
  const generation = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/.exec(path.basename(file));
  if (generation && Number(generation[1] || 0) !== header.version) throw new Error('日志文件代际与头部版本不一致');
  const rows = [];
  let tail = -1;
  for (let i = 1; i < lines.length; i++) {
    const value = JSON.parse(lines[i]);
    if (!isRecord(value) || typeof value.type !== 'string') throw new Error(`事件行 ${i} 格式未知`);
    let seq = value.seq;
    let end = seq;
    if (header.version < 2 && packedTypes.has(value.type)) {
      const parts = value.type === 'tool-call-chunks' ? value.data?.args : value.data?.texts;
      seq = value.seq0;
      if (!Array.isArray(parts) || !parts.length || !parts.every((v) => typeof v === 'string')) {
        throw new Error(`旧版打包事件行 ${i} 格式未知`);
      }
      end = seq + parts.length - 1;
    }
    if (!isCount(seq) || !isCount(end) || seq <= tail) throw new Error(`事件行 ${i} 的 seq 无效、倒序或重复`);
    rows.push({ seq, end, text: lines[i], value });
    tail = end;
  }
  return { bytes: buf.length, buf, header, rows, frames, compressed };
}

function readArtifact(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (!stat.isFile()) throw new Error('日志路径不是普通文件');
  return { buf: fs.readFileSync(file), mode: stat.mode & 0o777 };
}

function gapsOf(rows) {
  const gaps = [];
  let next = 0;
  for (const { seq, end } of rows) {
    if (seq !== next) gaps.push({ expected: next, got: seq });
    next = end + 1;
  }
  return gaps;
}

export function seqTailOf(log) {
  const row = log.rows.at(-1);
  return row ? row.end ?? row.seq : null;
}

export function summarize(log) {
  const gaps = gapsOf(log.rows);
  return { bytes: log.bytes, frames: log.frames.length, rows: log.rows.length,
    seqFirst: log.rows[0]?.seq ?? null, seqTail: seqTailOf(log), gaps: gaps.length,
    gapSample: gaps.slice(0, 3), cwd: log.header.cwd };
}

function comparableHeader(header) {
  const { cwd, ...identity } = header;
  return identity;
}

function unionOf(src, dst) {
  const rows = [], conflicts = [];
  let a = 0, b = 0, onlySrc = 0, onlyDst = 0;
  while (a < src.length || b < dst.length) {
    const s = src[a], d = dst[b];
    if (!d || (s && s.end < d.seq)) { rows.push(s); onlySrc++; a++; }
    else if (!s || d.end < s.seq) { rows.push(d); onlyDst++; b++; }
    else if (s.seq === d.seq && s.end === d.end) {
      if (s.text !== d.text && !isDeepStrictEqual(s.value, d.value)) conflicts.push(s.seq);
      rows.push(d);
      a++;
      b++;
    } else {
      // 打包旧事件与其它物理行重叠，不能仅凭 seq 范围猜两者语义相同。
      conflicts.push(Math.max(s.seq, d.seq));
      if (s.end <= d.end) a++;
      if (d.end <= s.end) b++;
    }
  }
  return { rows, conflicts, onlySrc, onlyDst };
}

const encodeFrame = (text) => zlib.zstdCompressSync(text, {
  params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
});

function encodeUnion(log, rows, header) {
  const lines = [JSON.stringify(header), ...rows.map((r) => r.text)];
  if (!log.compressed) return Buffer.from(lines.join('\n') + '\n', 'utf8');
  return Buffer.concat(lines.map((line) => encodeFrame(Buffer.from(line + '\n', 'utf8'))));
}

function rewriteFirstHeader(log, header) {
  // 保持首帧内的其余记录、以及所有后续帧原始字节；未知帧形状不降级为全文件重压。
  const first = log.compressed ? log.frames[0]?.text : log.buf;
  const end = first?.indexOf(0x0A) ?? -1;
  if (end < 0) throw new Error('首帧不含完整头部，无法安全改写 cwd');
  const next = Buffer.concat([Buffer.from(JSON.stringify(header) + '\n', 'utf8'), first.subarray(end + 1)]);
  return log.compressed ? Buffer.concat([encodeFrame(next), log.buf.subarray(log.frames[0].end)]) : next;
}

function plan(src, dst, srcFile, dstFile, targetCwd = '', mergeOnly = false) {
  const result = { src: srcFile, dst: dstFile };
  const reject = (relation, detail) => ({ ...result, ok: false, action: 'keep_dst', relation, detail });
  const accept = (action, relation, detail, value) => ({ ...result, ok: true, action, relation, detail, value });
  if (!src) return reject('src_missing', '源文件已不存在，拒绝覆盖');
  // 两份完全一样且无需改写时不碰它，也不解压大日志。
  if (dst && !targetCwd && !mergeOnly && src.buf.equals(dst.buf)) return accept('keep_dst', 'identical', '两边字节完全相同');
  let s, d;
  try { s = parseRows(src.buf, srcFile); }
  catch (e) { return reject('src_unreadable', `源无法解析（${e.message}），保留原件`); }
  result.srcInfo = summarize(s);
  if (!mergeOnly && result.srcInfo.gaps) return reject('src_corrupt', '源日志 seq 有断档，保留原件');
  if (dst) {
    try { d = parseRows(dst.buf, dstFile); }
    catch (e) { return reject('dst_unreadable', `目标无法解析（${e.message}），保留原件`); }
    result.dstInfo = summarize(d);
    if (s.compressed !== d.compressed || !isDeepStrictEqual(comparableHeader(s.header), comparableHeader(d.header))) {
      return reject('header_conflict', '两边日志的代际、编码或会话身份不同，保留原件');
    }
  }
  if (!d && mergeOnly) return reject('dst_missing', '目标文件已不存在');
  if (!d) {
    const header = targetCwd && s.header.cwd !== targetCwd ? { ...s.header, cwd: targetCwd } : null;
    return accept('take_src', 'dst_missing', '目标不存在且源格式可识别', header ? rewriteFirstHeader(s, header) : src.buf);
  }
  const merged = unionOf(s.rows, d.rows);
  if (merged.conflicts.length) {
    result.forkDetail = { conflictingSeq: merged.conflicts.slice(0, 10) };
    return reject('seq_conflict', `同一 seq 的事件内容不同或事件范围重叠（${merged.conflicts.length} 处），两边原件均不改动`);
  }
  const holes = gapsOf(merged.rows);
  if (holes.length) return reject('seq_gap', `两边并集仍有 ${holes.length} 处 seq 空洞，保留原件`);
  const winner = merged.onlySrc ? s : d;
  const header = targetCwd ? { ...winner.header, cwd: targetCwd } : winner.header;
  if (mergeOnly || (merged.onlySrc && (merged.onlyDst || result.srcInfo.gaps))) {
    result.mergedInfo = { rows: merged.rows.length, seqTail: seqTailOf(merged), conflictingSeq: 0 };
    return accept('merge', 'compatible_union', '无冲突并集且 seq 连续', encodeUnion(winner, merged.rows, header));
  }
  if (winner === s) {
    return accept('take_src', 'src_superset', '源完整包含目标事件', header.cwd !== s.header.cwd ? rewriteFirstHeader(s, header) : src.buf);
  }
  return accept('keep_dst', 'dst_superset', '保留相同或更完整的目标', header.cwd !== d.header.cwd ? rewriteFirstHeader(d, header) : undefined);
}

function operation(srcFile, dstFile, opts = {}) {
  const src = readArtifact(srcFile);
  const dst = readArtifact(dstFile);
  const { value, ...result } = plan(src, dst, srcFile, dstFile, opts.targetCwd, opts.mergeOnly);
  return { result, value, dst };
}

/** CLI/原有调用方可观察决策；合并临时件不写入会话或仓库。 */
export function decide(srcFile, dstFile) {
  try {
    const { result, value } = operation(srcFile, dstFile);
    if (result.ok && result.action === 'merge' && value) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sessionlog-'));
      // CLI 调用方负责删除该临时件。用独占文件名，避免并发覆盖。
      result.mergedFile = path.join(dir, 'merged.log');
      fs.writeFileSync(result.mergedFile, value, { flag: 'wx', mode: 0o600 });
    }
    return result;
  } catch (e) {
    return { ok: false, action: 'keep_dst', relation: 'guard_error', detail: `护栏判断失败：${e.message}` };
  }
}

/** 用同目录临时件替换；目标竞争、备份失败或 rename 失败时绝不退回直写。 */
function publish(file, value, expected, backupDir) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = fs.mkdtempSync(path.join(path.dirname(file), '.sync-session-'));
  let backup;
  try {
    const candidate = path.join(temp, 'log');
    fs.writeFileSync(candidate, value, { flag: 'wx', mode: expected?.mode ?? 0o600 });
    if (!expected) {
      // 独占创建，避免在对账之后新出现的文件被 rename 顶掉。
      fs.linkSync(candidate, file);
    } else {
      if (!backupDir) throw new Error('未指定覆盖前的本地备份目录');
      fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      const dir = fs.mkdtempSync(path.join(backupDir, 'log-'));
      backup = path.join(dir, path.basename(file));
      fs.writeFileSync(backup, expected.buf, { flag: 'wx', mode: 0o600 });
      if (!readArtifact(file)?.buf.equals(expected.buf)) throw new Error('目标自对账后已变化，拒绝覆盖');
      fs.renameSync(candidate, file);
    }
    return backup;
  } finally {
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* 不掩盖原结果 */ }
  }
}

/** Node/PowerShell 的写入路径统一使用同一决策。 */
export function reconcileSessionLog(srcFile, dstFile, { backupDir = '', dryRun = false, targetCwd = '' } = {}) {
  try {
    const { result, value, dst } = operation(srcFile, dstFile, { targetCwd });
    if (!result.ok || !value) return result;
    if (!['take_src', 'merge', 'keep_dst'].includes(result.action)) throw new Error('未知的护栏决策');
    if (dryRun) return { ...result, wouldWrite: true };
    const backup = publish(dstFile, value, dst, backupDir);
    return { ...result, wrote: dstFile, backup };
  } catch (e) {
    return { src: srcFile, dst: dstFile, ok: false, action: 'keep_dst', relation: 'guard_error', detail: `会话日志未写入：${e.message}` };
  }
}

export function runBatch(jobFile, outFile) {
  const spec = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  const jobs = Array.isArray(spec.jobs) ? spec.jobs : [];
  const counts = { take: 0, merge: 0, keep: 0, failed: 0 };
  const results = jobs.map((j) => {
    const r = j.writeTo === j.dst
      ? reconcileSessionLog(j.src, j.dst, { backupDir: spec.backupDir })
      : { src: j.src, dst: j.dst, ok: false, action: 'keep_dst', detail: '写入路径必须是已对账的目标' };
    if (!r.ok) counts.failed++;
    else if (r.action === 'take_src') counts.take++;
    else if (r.action === 'merge') counts.merge++;
    else counts.keep++;
    return r;
  });
  const report = { ok: counts.failed === 0, total: jobs.length, ...counts, results };
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
  return report;
}

function main([cmd, a, b, c]) {
  let result;
  if (cmd === 'decide' && a && b) {
    result = decide(a, b);
    if (c) fs.writeFileSync(c, JSON.stringify(result, null, 2), 'utf8');
  } else if (cmd === 'batch' && a) {
    result = runBatch(a, b);
  } else if (cmd === 'check' && a) {
    const inspect = (file) => {
      const bytes = readArtifact(file);
      if (!bytes) throw new Error(`文件不存在：${file}`);
      const summary = summarize(parseRows(bytes.buf, file));
      return { file, ok: summary.gaps === 0, ...summary };
    };
    const self = inspect(a), other = b ? inspect(b) : undefined;
    const compare = b ? operation(a, b).result : undefined;
    result = { ok: self.ok && (!other || other.ok) && (!compare || compare.ok), self, other, compare };
  } else if (cmd === 'merge' && a && b && c) {
    const { result: r, value } = operation(a, b, { mergeOnly: true });
    result = r;
    if (r.ok && value) {
      // 明确的救援输出只能新建，不覆盖任一原件或现有救援结果。
      fs.writeFileSync(c, value, { flag: 'wx', mode: 0o600 });
      result = { ...r, out: c, bytes: value.length };
    }
  } else {
    throw new Error('用法：session-log-guard.mjs <decide|merge|check|batch> ...');
  }
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (e) {
    console.log(JSON.stringify({ ok: false, error: e.message }));
    process.exitCode = 2;
  }
}
