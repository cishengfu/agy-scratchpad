import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deleteNote, listNotes } from './store.mjs';

/**
 * 解析哈基秘书（agy-memory）数据目录路径，优先读取环境变量 AGY_MEMORY_HOME。
 * 仅用于只读探测记忆遗忘墓碑，绝不向哈基秘书目录写入任何文件。
 * @returns {string}
 */
export function getMemoryDataDir() {
  const override = process.env.AGY_MEMORY_HOME?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.agy-memory');
}

/**
 * 容错读取单个 JSONL 文件中的有效对象行。
 * @param {string} filePath
 * @returns {Array<object>}
 */
function readJsonlSafe(filePath) {
  if (!fs.existsSync(filePath)) return [];
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rows.push(parsed);
      }
    } catch {
      // 跳过损坏行，不影响同步流程
    }
  }
  return rows;
}

/**
 * 只读扫描哈基秘书老式 memories.jsonl 与多设备分片 memories/*.jsonl，
 * 按时间戳和文件顺序重放 forget/unforget 墓碑事件，返回各记忆 ID 的最新遗忘状态。
 * @param {string} [memoryDataDir]
 * @returns {Map<string, { id: string, forgotten: boolean, summary: string }>}
 */
export function readMemoryForgetStateMap(memoryDataDir = getMemoryDataDir()) {
  const stateMap = new Map();
  if (!memoryDataDir || !fs.existsSync(memoryDataDir)) {
    return stateMap;
  }

  const files = [];
  const legacyFile = path.join(memoryDataDir, 'memories.jsonl');
  if (fs.existsSync(legacyFile)) {
    files.push(legacyFile);
  }

  const shardsDir = path.join(memoryDataDir, 'memories');
  if (fs.existsSync(shardsDir)) {
    try {
      const shardFiles = fs
        .readdirSync(shardsDir, { withFileTypes: true })
        .filter(
          (d) =>
            d.isFile() &&
            d.name.toLowerCase().endsWith('.jsonl') &&
            !d.name.toLowerCase().endsWith('.tmp') &&
            !d.name.toLowerCase().endsWith('.bak')
        )
        .map((d) => d.name)
        .sort((a, b) => a.localeCompare(b));
      for (const name of shardFiles) {
        files.push(path.join(shardsDir, name));
      }
    } catch {
      // 忽略分片目录读取异常
    }
  }

  const events = [];
  let seq = 0;

  for (const fp of files) {
    const rows = readJsonlSafe(fp);
    for (const row of rows) {
      if ((row.type === 'forget' || row.type === 'unforget') && typeof row.targetId === 'string' && row.targetId) {
        events.push({ ...row, seq: seq++ });
      } else if (typeof row.id === 'string' && row.id) {
        stateMap.set(row.id, {
          id: row.id,
          forgotten: Boolean(row.forgotten),
          summary: typeof row.summary === 'string' ? row.summary : '',
        });
      }
    }
  }

  events.sort((a, b) => {
    const ta = Date.parse(a.ts || '') || 0;
    const tb = Date.parse(b.ts || '') || 0;
    if (ta !== tb) return ta - tb;
    return a.seq - b.seq;
  });

  for (const ev of events) {
    const target = stateMap.get(ev.targetId);
    if (!target) continue;
    if (ev.type === 'forget') {
      target.forgotten = true;
    } else if (ev.type === 'unforget') {
      target.forgotten = false;
    }
  }

  return stateMap;
}

/**
 * 同步清理关联记忆已被哈基秘书遗忘的灵感随笔。
 * 零开销快速路径：若无任何带 linkedMemoryId 的随笔，直接返回空结果而不读取哈基秘书目录。
 * 防误删红线：仅当在哈基秘书账本中明确命中该记忆 ID 且最终 forgotten === true 时才删除随笔。
 * @param {string} scratchpadDataDir
 * @param {string} [memoryDataDir]
 * @returns {{ pruned: Array<{ id: string, title: string, linkedMemoryId: string }> }}
 */
export function syncForgottenLinkedNotes(scratchpadDataDir, memoryDataDir = getMemoryDataDir()) {
  const all = listNotes(scratchpadDataDir, { includeShadow: true });
  const linkedNotes = all.notes.filter((n) => Boolean(n.linkedMemoryId));
  if (linkedNotes.length === 0) {
    return { pruned: [] };
  }

  const stateMap = readMemoryForgetStateMap(memoryDataDir);
  if (stateMap.size === 0) {
    return { pruned: [] };
  }

  const pruned = [];
  for (const note of linkedNotes) {
    const memState = stateMap.get(note.linkedMemoryId);
    if (memState && memState.forgotten === true) {
      const removed = deleteNote(scratchpadDataDir, note.id);
      if (removed) {
        pruned.push({
          id: note.id,
          title: note.title,
          linkedMemoryId: note.linkedMemoryId,
        });
      }
    }
  }

  return { pruned };
}
