import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VALID_STATUSES = ['pending', 'discussing', 'done', 'archived'];
export const VALID_SOURCES = ['user', 'ai'];

const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;

/**
 * 解析随笔数据根目录，优先读取环境变量 AGY_SCRATCHPAD_HOME。
 * @returns {string}
 */
export function getDataDir() {
  const override = process.env.AGY_SCRATCHPAD_HOME?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.agy-scratchpad');
}

/**
 * 解析 Antigravity 项目配置目录，优先读取环境变量 AGY_PROJECTS_DIR。
 * @returns {string}
 */
export function getAntigravityProjectsDir() {
  const override = process.env.AGY_PROJECTS_DIR?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.gemini', 'config', 'projects');
}

function extractFolderBaseName(uri) {
  if (typeof uri !== 'string' || !uri.trim()) return '';
  try {
    const parsed = new URL(uri);
    const decodedPath = decodeURIComponent(parsed.pathname).replace(/[\\/]+$/, '');
    const parts = decodedPath.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || '';
  } catch {
    return '';
  }
}

/**
 * 合并多组工作区项目名称，过滤空白并去重排序。
 * @param {...(string[]|undefined)} lists
 * @returns {string[]}
 */
export function mergeWorkspaces(...lists) {
  const wsSet = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const clean = item.trim();
      if (clean) wsSet.add(clean);
    }
  }
  return Array.from(wsSet).sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

/**
 * 探测 Antigravity 本地已注册的真实工作区项目（自动跳过内部 sidecar）。
 * @param {string} [projectsDir]
 * @returns {string[]}
 */
export function discoverAntigravityProjects(projectsDir = getAntigravityProjectsDir()) {
  if (!projectsDir || !fs.existsSync(projectsDir)) return [];
  let entries;
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const found = new Set();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const raw = fs.readFileSync(path.join(projectsDir, entry.name), 'utf8').replace(/^\uFEFF/, '');
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || data.sidecar) continue;

      let name = typeof data.name === 'string' ? data.name.trim() : '';
      if (!name && Array.isArray(data.projectResources?.resources)) {
        for (const res of data.projectResources.resources) {
          const uri = res?.folderUri || res?.gitFolder?.folderUri;
          const base = extractFolderBaseName(uri);
          if (base) {
            name = base;
            break;
          }
        }
      }
      if (name) found.add(name);
    } catch {
      // 单个损坏文件跳过，防止影响项目列表探测
    }
  }

  return Array.from(found).sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

/**
 * 获取随笔目录路径。
 * @param {string} dataDir
 * @returns {string}
 */
export function getNotesDir(dataDir) {
  return path.join(dataDir, 'notes');
}

/**
 * 幂等初始化随笔数据目录。
 * @param {string} [dataDir]
 * @returns {string}
 */
export function ensureStore(dataDir = getDataDir()) {
  fs.mkdirSync(getNotesDir(dataDir), { recursive: true });
  return dataDir;
}

/**
 * 原子写入文件（先写同目录临时文件再重命名覆盖）。
 * @param {string} filePath
 * @param {string} content
 */
export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // 清理临时文件失败忽略
    }
    throw err;
  }
}

/**
 * 生成带日期前缀的安全随机随笔 ID。
 * @param {Date} [now]
 * @returns {string}
 */
export function generateNoteId(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const suffix = crypto.randomBytes(3).toString('hex');
  return `note-${y}${m}${d}-${suffix}`;
}

/**
 * 格式化本地 ISO 时间戳（保留时区偏移）。
 * @param {Date} [date]
 * @returns {string}
 */
export function formatLocalIso(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const hh = pad(Math.floor(absMin / 60));
  const mm = pad(absMin % 60);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${hh}:${mm}`
  );
}

/**
 * 校验随笔 ID 是否安全（防路径穿越）。
 * @param {string} id
 * @returns {string}
 */
export function assertSafeNoteId(id) {
  const clean = typeof id === 'string' ? id.trim() : '';
  if (!clean || !SAFE_ID_RE.test(clean)) {
    throw new Error(`无效的随笔 ID：${String(id ?? '')}（仅允许字母、数字、下划线和连字符）`);
  }
  return clean;
}

/**
 * 规范化标签列表。
 * @param {unknown} rawTags
 * @returns {string[]}
 */
function normalizeTags(rawTags) {
  const list = Array.isArray(rawTags)
    ? rawTags
    : typeof rawTags === 'string'
      ? rawTags.split(/[,，]/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const t = String(item ?? '').trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/**
 * 规范化状态枚举。
 * @param {unknown} rawStatus
 * @returns {'pending'|'discussing'|'done'|'archived'}
 */
function normalizeStatus(rawStatus) {
  const s = typeof rawStatus === 'string' ? rawStatus.trim() : '';
  return VALID_STATUSES.includes(s) ? s : 'pending';
}

/**
 * 规范化来源枚举。
 * @param {unknown} rawSource
 * @returns {'user'|'ai'}
 */
function normalizeSource(rawSource) {
  const s = typeof rawSource === 'string' ? rawSource.trim() : '';
  return VALID_SOURCES.includes(s) ? s : 'user';
}

/**
 * 统一解析普通置顶与影子置顶的互斥状态（shadowPinned 优先级更高，且两者互斥）。
 * @param {boolean} shadowInput
 * @param {boolean} pinnedInput
 * @param {{ shadowExplicit?: boolean, pinnedExplicit?: boolean }} [flags]
 * @returns {{ shadowPinned: boolean, pinned: boolean }}
 */
function resolvePinState(shadowInput, pinnedInput, flags = {}) {
  let shadowPinned = Boolean(shadowInput);
  let pinned = Boolean(pinnedInput);
  if (flags.shadowExplicit && shadowPinned) {
    pinned = false;
  } else if (flags.pinnedExplicit && pinned) {
    shadowPinned = false;
  }
  if (shadowPinned) {
    pinned = false;
  }
  return { shadowPinned, pinned };
}

/**
 * 统一随笔排序比较函数：常规随笔在前（置顶优先），影子置顶在后，同组按更新时间倒序。
 * @param {object} a
 * @param {object} b
 * @returns {number}
 */
export function compareNotes(a, b) {
  if (Boolean(a.shadowPinned) !== Boolean(b.shadowPinned)) {
    return a.shadowPinned ? 1 : -1;
  }
  if (Boolean(a.pinned) !== Boolean(b.pinned)) {
    return a.pinned ? -1 : 1;
  }
  return String(b.updatedAt).localeCompare(String(a.updatedAt));
}

/**
 * 规范化关联的哈基秘书记忆 ID（允许空字符串；非法字符回退空字符串防注入）。
 * @param {unknown} rawId
 * @returns {string}
 */
export function normalizeLinkedMemoryId(rawId) {
  if (typeof rawId !== 'string') return '';
  const clean = rawId.trim();
  if (!clean) return '';
  if (clean.length > 64 || !/^[a-zA-Z0-9._-]+$/.test(clean)) return '';
  return clean;
}

/**
 * 获取单条随笔文件路径。
 * @param {string} dataDir
 * @param {string} id
 * @returns {string}
 */
function getNoteFilePath(dataDir, id) {
  const safeId = assertSafeNoteId(id);
  return path.join(getNotesDir(dataDir), `${safeId}.md`);
}

/**
 * 将随笔对象序列化为单行 JSON-YAML Frontmatter + Markdown 正文。
 * @param {object} note
 * @returns {string}
 */
export function serializeNote(note) {
  const now = formatLocalIso();
  const safeId = assertSafeNoteId(note.id);
  const title = String(note.title ?? '').replace(/[\r\n]+/g, ' ').trim() || '未命名随笔';
  const status = normalizeStatus(note.status);
  const { shadowPinned, pinned } = resolvePinState(note.shadowPinned, note.pinned);
  const linkedMemoryId = normalizeLinkedMemoryId(note.linkedMemoryId);
  const workspace = typeof note.workspace === 'string' ? note.workspace.replace(/[\r\n]+/g, ' ').trim() : '';
  const tags = normalizeTags(note.tags);
  const source = normalizeSource(note.source);
  const createdAt = typeof note.createdAt === 'string' && note.createdAt.trim() ? note.createdAt.trim() : now;
  const updatedAt = typeof note.updatedAt === 'string' && note.updatedAt.trim() ? note.updatedAt.trim() : createdAt;
  const body = String(note.body ?? '').replace(/\r\n/g, '\n');

  const lines = [
    '---',
    `id: ${JSON.stringify(safeId)}`,
    `title: ${JSON.stringify(title)}`,
    `status: ${JSON.stringify(status)}`,
    `pinned: ${JSON.stringify(pinned)}`,
    `shadowPinned: ${JSON.stringify(shadowPinned)}`,
    `linkedMemoryId: ${JSON.stringify(linkedMemoryId)}`,
    `workspace: ${JSON.stringify(workspace)}`,
    `tags: ${JSON.stringify(tags)}`,
    `source: ${JSON.stringify(source)}`,
    `createdAt: ${JSON.stringify(createdAt)}`,
    `updatedAt: ${JSON.stringify(updatedAt)}`,
    '---',
    '',
  ];
  if (body) {
    lines.push(body.endsWith('\n') ? body.slice(0, -1) : body);
  }
  return lines.join('\n') + '\n';
}

/**
 * 解析随笔 Markdown 文件，兼容 UTF-8 BOM 与手工编辑字段。
 * @param {string} raw
 * @param {string} [fallbackId]
 * @returns {object}
 */
export function parseNoteMarkdown(raw, fallbackId = '') {
  const cleaned = String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');

  const meta = {};
  let body = cleaned;

  if (cleaned.startsWith('---\n') || cleaned === '---') {
    const endIdx = cleaned.indexOf('\n---', 3);
    if (endIdx !== -1) {
      const front = cleaned.slice(4, endIdx);
      let after = cleaned.slice(endIdx + 4);
      if (after.startsWith('\n')) after = after.slice(1);
      if (after.startsWith('\n')) after = after.slice(1);
      body = after.replace(/\n+$/, '');

      for (const line of front.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx <= 0) continue;
        const key = trimmed.slice(0, colonIdx).trim();
        const rawVal = trimmed.slice(colonIdx + 1).trim();
        if (!rawVal) {
          meta[key] = '';
          continue;
        }
        try {
          meta[key] = JSON.parse(rawVal);
        } catch {
          if (rawVal === 'true') meta[key] = true;
          else if (rawVal === 'false') meta[key] = false;
          else meta[key] = rawVal.replace(/^['"]|['"]$/g, '');
        }
      }
    }
  } else {
    body = cleaned.replace(/\n+$/, '');
  }

  const now = formatLocalIso();
  const id = typeof meta.id === 'string' && SAFE_ID_RE.test(meta.id.trim())
    ? meta.id.trim()
    : fallbackId || generateNoteId();

  const { shadowPinned, pinned } = resolvePinState(meta.shadowPinned, meta.pinned);

  return {
    id,
    title: typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : '未命名随笔',
    status: normalizeStatus(meta.status),
    pinned,
    shadowPinned,
    linkedMemoryId: normalizeLinkedMemoryId(meta.linkedMemoryId),
    workspace: typeof meta.workspace === 'string' ? meta.workspace.trim() : '',
    tags: normalizeTags(meta.tags),
    source: normalizeSource(meta.source),
    createdAt: typeof meta.createdAt === 'string' && meta.createdAt.trim() ? meta.createdAt.trim() : now,
    updatedAt: typeof meta.updatedAt === 'string' && meta.updatedAt.trim() ? meta.updatedAt.trim() : now,
    body,
  };
}

/**
 * 读取全部随笔文件并按常规/影子分层、置顶优先、更新时间倒序排列。
 * @param {string} dataDir
 * @returns {object[]}
 */
function readAllNotes(dataDir) {
  ensureStore(dataDir);
  const notesDir = getNotesDir(dataDir);
  const entries = fs.readdirSync(notesDir, { withFileTypes: true });
  const notes = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const baseId = entry.name.slice(0, -3);
    if (!SAFE_ID_RE.test(baseId)) continue;
    try {
      const raw = fs.readFileSync(path.join(notesDir, entry.name), 'utf8');
      notes.push(parseNoteMarkdown(raw, baseId));
    } catch {
      // 跳过损坏文件防止影响整体列表
    }
  }
  notes.sort(compareNotes);
  return notes;
}

/**
 * 计算各状态统计与出现过的工作区集合（影子置顶彻底脱离常规待办计数）。
 * @param {object[]} allNotes
 */
function buildMetaStats(allNotes) {
  const counts = {
    all: 0,
    pending: 0,
    discussing: 0,
    done: 0,
    archived: 0,
    shadow: 0,
  };
  const wsSet = new Set();
  for (const note of allNotes) {
    if (note.shadowPinned) {
      counts.shadow += 1;
    } else {
      counts.all += 1;
      if (counts[note.status] !== undefined) {
        counts[note.status] += 1;
      }
    }
    if (note.workspace) {
      wsSet.add(note.workspace);
    }
  }
  return {
    counts,
    workspaces: Array.from(wsSet).sort((a, b) => a.localeCompare(b, 'zh-CN')),
  };
}

/**
 * 列出并过滤随笔。
 * @param {string} [dataDir]
 * @param {{ status?: string, query?: string, workspace?: string, linkedMemoryId?: string, limit?: number, includeShadow?: boolean }} [opts]
 */
export function listNotes(dataDir = getDataDir(), opts = {}) {
  const allNotes = readAllNotes(dataDir);
  const { counts, workspaces } = buildMetaStats(allNotes);

  const includeShadow = opts.includeShadow !== false;
  const statusFilter = typeof opts.status === 'string' && VALID_STATUSES.includes(opts.status.trim())
    ? opts.status.trim()
    : '';
  const wsFilter = typeof opts.workspace === 'string' ? opts.workspace.trim() : '';
  const memFilter = normalizeLinkedMemoryId(opts.linkedMemoryId);
  const rawQuery = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';
  const tokens = rawQuery ? rawQuery.split(/\s+/).filter(Boolean) : [];

  let filtered = allNotes.filter((note) => {
    if (!includeShadow && note.shadowPinned) return false;
    if (statusFilter && (note.shadowPinned || note.status !== statusFilter)) return false;
    if (wsFilter && note.workspace !== wsFilter) return false;
    if (memFilter && (!note.linkedMemoryId || (!note.linkedMemoryId.startsWith(memFilter) && note.linkedMemoryId !== memFilter))) {
      return false;
    }
    if (tokens.length > 0) {
      const haystack = [
        note.title,
        note.body,
        note.workspace,
        note.linkedMemoryId,
        ...(note.tags || []),
      ]
        .join('\n')
        .toLowerCase();
      for (const tok of tokens) {
        if (!haystack.includes(tok)) return false;
      }
    }
    return true;
  });

  if (typeof opts.limit === 'number' && opts.limit > 0) {
    filtered = filtered.slice(0, Math.floor(opts.limit));
  }

  return {
    notes: filtered,
    counts,
    workspaces,
    dataDir,
  };
}

/**
 * 读取单条随笔。
 * @param {string} dataDir
 * @param {string} id
 * @returns {object|null}
 */
export function getNote(dataDir, id) {
  ensureStore(dataDir);
  const filePath = getNoteFilePath(dataDir, id);
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  return parseNoteMarkdown(raw, assertSafeNoteId(id));
}

/**
 * 创建新随笔并原子写入。
 * @param {string} dataDir
 * @param {object} input
 */
export function createNote(dataDir = getDataDir(), input = {}) {
  ensureStore(dataDir);
  const now = formatLocalIso();
  const id = input.id ? assertSafeNoteId(input.id) : generateNoteId();
  const { shadowPinned, pinned } = resolvePinState(input.shadowPinned, input.pinned, {
    shadowExplicit: input.shadowPinned !== undefined,
    pinnedExplicit: input.pinned !== undefined,
  });
  const note = {
    id,
    title: String(input.title ?? '').trim() || '未命名随笔',
    status: normalizeStatus(input.status),
    pinned,
    shadowPinned,
    linkedMemoryId: normalizeLinkedMemoryId(input.linkedMemoryId),
    workspace: typeof input.workspace === 'string' ? input.workspace.trim() : '',
    tags: normalizeTags(input.tags),
    source: normalizeSource(input.source || 'user'),
    createdAt: now,
    updatedAt: now,
    body: String(input.body ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, ''),
  };
  atomicWriteFile(getNoteFilePath(dataDir, id), serializeNote(note));
  return note;
}

/**
 * 更新已有随笔（支持 appendBody 追加段落）。
 * @param {string} dataDir
 * @param {string} id
 * @param {object} patch
 */
export function updateNote(dataDir = getDataDir(), id, patch = {}) {
  const existing = getNote(dataDir, id);
  if (!existing) {
    throw new Error(`未找到随笔：${id}`);
  }

  let nextBody = patch.body !== undefined
    ? String(patch.body ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '')
    : existing.body;

  if (typeof patch.appendBody === 'string' && patch.appendBody.trim()) {
    const addition = patch.appendBody.replace(/\r\n/g, '\n').trim();
    nextBody = nextBody ? `${nextBody}\n\n${addition}` : addition;
  }

  const { shadowPinned, pinned } = resolvePinState(
    patch.shadowPinned !== undefined ? patch.shadowPinned : existing.shadowPinned,
    patch.pinned !== undefined ? patch.pinned : existing.pinned,
    {
      shadowExplicit: patch.shadowPinned !== undefined,
      pinnedExplicit: patch.pinned !== undefined,
    }
  );

  const updated = {
    ...existing,
    title: patch.title !== undefined
      ? (String(patch.title ?? '').trim() || '未命名随笔')
      : existing.title,
    status: patch.status !== undefined ? normalizeStatus(patch.status) : existing.status,
    pinned,
    shadowPinned,
    linkedMemoryId: patch.linkedMemoryId !== undefined
      ? normalizeLinkedMemoryId(patch.linkedMemoryId)
      : normalizeLinkedMemoryId(existing.linkedMemoryId),
    workspace: patch.workspace !== undefined ? String(patch.workspace ?? '').trim() : existing.workspace,
    tags: patch.tags !== undefined ? normalizeTags(patch.tags) : existing.tags,
    source: patch.source !== undefined ? normalizeSource(patch.source) : existing.source,
    createdAt: existing.createdAt,
    updatedAt: formatLocalIso(),
    body: nextBody,
  };

  atomicWriteFile(getNoteFilePath(dataDir, existing.id), serializeNote(updated));
  return updated;
}

/**
 * 删除随笔。
 * @param {string} dataDir
 * @param {string} id
 * @returns {boolean}
 */
export function deleteNote(dataDir = getDataDir(), id) {
  ensureStore(dataDir);
  const filePath = getNoteFilePath(dataDir, id);
  if (!fs.existsSync(filePath)) return false;
  fs.unlinkSync(filePath);
  return true;
}

/**
 * 将随笔格式化为纯阅读/复制用 Markdown。
 * @param {object} note
 * @returns {string}
 */
export function formatNoteAsMarkdown(note) {
  const parts = [`# ${note.title || '未命名随笔'}`];
  const metaParts = [];
  if (note.workspace) metaParts.push(`项目：${note.workspace}`);
  if (note.tags?.length) metaParts.push(`标签：${note.tags.map((t) => `#${t}`).join(' ')}`);
  if (metaParts.length > 0) parts.push(`> ${metaParts.join(' ｜ ')}`);
  if (note.body) parts.push(note.body);
  return parts.join('\n\n') + '\n';
}
