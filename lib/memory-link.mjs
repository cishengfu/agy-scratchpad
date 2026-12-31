import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { deleteNote, getNote, listNotes, readUtf8File, withNotesLock } from './store.mjs';

function absoluteRoot(dir) {
  return (
    typeof dir === 'string' &&
    path.isAbsolute(dir) &&
    (process.platform !== 'win32' ||
      (path.parse(dir).root.length > 1 && !/^\\\\[?.]\\/.test(path.normalize(dir))))
  );
}

/** 解析哈基秘书数据目录（严格只读；拒绝相对路径以防受宿主 cwd 影响）。 */
export function getMemoryDataDir() {
  const override = process.env.AGY_MEMORY_HOME?.trim();
  if (!override) return path.join(os.homedir(), '.agy-memory');
  return absoluteRoot(override) ? path.resolve(override) : '';
}

function inventory(dir) {
  if (!absoluteRoot(dir)) return [];
  const rootStat = fs.statSync(dir, { throwIfNoEntry: false });
  if (!rootStat?.isDirectory()) return [];
  const files = [];
  function add(file, optional = false) {
    const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!st && optional) return;
    if (!st?.isFile()) throw new Error('记忆账本文件不完整。');
    files.push({ file, stamp: `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` });
  }
  add(path.join(dir, 'memories.jsonl'), true);
  const shards = path.join(dir, 'memories');
  const shardsStat = fs.lstatSync(shards, { throwIfNoEntry: false });
  if (shardsStat) {
    if (!shardsStat.isDirectory()) throw new Error('记忆分片目录异常。');
    for (const name of fs.readdirSync(shards).sort()) {
      if (name.toLowerCase().endsWith('.jsonl')) add(path.join(shards, name));
    }
  }
  return files;
}

function stillCurrent(dir, files) {
  try {
    const now = inventory(dir);
    return (
      now.length === files.length &&
      now.every((item, i) => item.file === files[i].file && item.stamp === files[i].stamp)
    );
  } catch {
    return false;
  }
}

/**
 * 计算哈基秘书记忆账本目录的极轻只读指纹（仅 stat 文件元数据，绝不读取/解析正文）。
 * @param {string} [memoryDataDir]
 * @returns {string}
 */
export function getMemoryLedgerFingerprint(memoryDataDir = getMemoryDataDir()) {
  try {
    const files = inventory(memoryDataDir);
    if (!files.length) return 'empty';
    const raw = files.map((item) => `${item.file}|${item.stamp}`).join('\n');
    return createHash('sha256').update(raw).digest('hex').slice(0, 16);
  } catch {
    return 'err';
  }
}

function recordTime(value) {
  const match =
    typeof value === 'string' &&
    /^(\d{4}-\d\d-\d\d)[T ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/i.exec(
      value
    );
  const time = match ? Date.parse(value) : NaN;
  if (!Number.isFinite(time) || new Date(`${match[1]}T00:00:00Z`).toISOString().slice(0, 10) !== match[1]) {
    throw new Error('记忆账本时间无效。');
  }
  return time;
}

function ledgerRecord(line, notes, events) {
  const row = JSON.parse(line);
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('记忆账本行无效。');
  const event = row.type === 'forget' || row.type === 'unforget';
  if (!event && (row.targetId !== undefined || row.id === undefined)) return;
  const id = event ? row.targetId : row.id;
  if (typeof id !== 'string' || !id || id !== id.trim()) throw new Error('记忆账本 ID 无效。');
  if (!event) {
    if (row.forgotten !== undefined && typeof row.forgotten !== 'boolean') {
      throw new Error('记忆遗忘标志无效。');
    }
    const ts = row.ts !== undefined ? recordTime(row.ts) : 0;
    const prev = notes.get(id);
    const forgotten = row.forgotten === true && (prev?.forgotten ?? true);
    const supersedes =
      typeof row.supersedes === 'string' && row.supersedes.trim()
        ? row.supersedes.trim()
        : prev?.supersedes || '';
    const summary = typeof row.summary === 'string' ? row.summary : prev?.summary || '';
    notes.set(id, { id, forgotten, summary, ts: Math.max(ts, prev?.ts || 0), supersedes });
    return;
  }
  events.push({ id, encoded: row.targetIdEncoding === 'sha256', time: recordTime(row.ts), forgotten: row.type === 'forget' });
}

function readSnapshot(dir) {
  const notes = new Map();
  const latest = new Map();
  try {
    const files = inventory(dir);
    const eventsByFile = [];
    for (const { file } of files) {
      const events = [];
      for (const line of readUtf8File(file).split(/\r?\n/)) {
        if (line.trim()) ledgerRecord(line, notes, events);
      }
      eventsByFile.push(events);
    }
    const encoded = new Map();
    if (eventsByFile.some(events => events.some(event => event.encoded))) {
      for (const id of notes.keys()) encoded.set('mem-private-' + createHash('sha256').update(id).digest('hex'), id);
    }
    for (const events of eventsByFile) {
      const local = new Map();
      for (const event of events) {
        const id = event.encoded ? encoded.get(event.id) : event.id;
        if (notes.has(id) && (!local.has(id) || event.time >= local.get(id).time)) local.set(id, event);
      }
      for (const [id, observation] of local) {
        const previous = latest.get(id);
        if (!previous || observation.time > previous.time) latest.set(id, observation);
        else if (observation.time === previous.time) previous.forgotten &&= observation.forgotten;
      }
    }
    for (const note of notes.values()) {
      if (latest.has(note.id)) note.forgotten = latest.get(note.id).forgotten;
    }

    // 仅基于未遗忘的新记忆构建 supersedes 替代链（只读轻提示，绝不修改任何文件）
    const directSupersededBy = new Map();
    for (const note of notes.values()) {
      if (note.forgotten || !note.supersedes || note.supersedes === note.id) continue;
      const existing = directSupersededBy.get(note.supersedes);
      if (!existing || note.ts >= existing.ts) {
        directSupersededBy.set(note.supersedes, note);
      }
    }
    const supersededBy = new Map();
    const resolveChain = (startId) => {
      const visited = new Set([startId]);
      let cursor = startId;
      let target = null;
      while (directSupersededBy.has(cursor)) {
        const next = directSupersededBy.get(cursor);
        if (!next || next.forgotten || visited.has(next.id)) break;
        visited.add(next.id);
        target = next;
        cursor = next.id;
      }
      return target ? { id: target.id, summary: target.summary || '' } : null;
    };
    for (const oldId of directSupersededBy.keys()) {
      const resolved = resolveChain(oldId);
      if (resolved) {
        supersededBy.set(oldId, resolved);
        const oldNote = notes.get(oldId);
        if (oldNote) oldNote.supersededBy = resolved;
      }
    }

    return { notes, supersededBy, files };
  } catch {
    // 任一分片不可读或未闭合追加行均视为状态不完整，拒绝删除防误伤
    return null;
  }
}

/** 读取经过完整性校验的精确 ID 遗忘映射表（绝不新建或修改记忆目录）。 */
export function readMemoryForgetStateMap(memoryDataDir = getMemoryDataDir()) {
  const snapshot = readSnapshot(memoryDataDir);
  return snapshot && stillCurrent(memoryDataDir, snapshot.files) ? snapshot.notes : new Map();
}

/** 读取经过完整性校验的记忆联动状态（含遗忘映射与 supersedes 替代链，严格只读）。 */
export function readMemoryLinkState(memoryDataDir = getMemoryDataDir()) {
  const snapshot = readSnapshot(memoryDataDir);
  if (!snapshot || !stillCurrent(memoryDataDir, snapshot.files)) {
    return { notes: new Map(), supersededBy: new Map(), incomplete: true };
  }
  return { notes: snapshot.notes, supersededBy: snapshot.supersededBy };
}

/** 扫描并同步清理哈基秘书中已确认遗忘的关联随笔。 */
export function syncForgottenLinkedNotes(scratchpadDataDir, memoryDataDir = getMemoryDataDir()) {
  let linked;
  try {
    linked = listNotes(scratchpadDataDir, { includeShadow: true }).notes.filter((note) => note.linkedMemoryId);
  } catch {
    return { pruned: [], incomplete: true };
  }
  if (!linked.length) return { pruned: [], incomplete: false };
  const snapshot = readSnapshot(memoryDataDir);
  if (!snapshot || !stillCurrent(memoryDataDir, snapshot.files)) return { pruned: [], incomplete: true };
  const candidates = linked.filter((n) => snapshot.notes.get(n.linkedMemoryId)?.forgotten === true);
  if (!candidates.length) return { pruned: [], incomplete: false };

  return withNotesLock(scratchpadDataDir, () => {
    const pruned = [];
    let incomplete = false;
    for (const note of candidates) {
      let current;
      try {
        current = getNote(scratchpadDataDir, note.id);
      } catch {
        incomplete = true;
        continue;
      }
      if (!current || current.id !== note.id || current.linkedMemoryId !== note.linkedMemoryId) continue;
      if (!stillCurrent(memoryDataDir, snapshot.files)) return { pruned, incomplete: true };
      if (deleteNote(scratchpadDataDir, current.id)) {
        const item = { id: current.id, title: current.title, linkedMemoryId: current.linkedMemoryId };
        Object.defineProperty(item, 'shadowPinned', { value: current.shadowPinned });
        pruned.push(item);
      }
    }
    return { pruned, incomplete };
  });
}
