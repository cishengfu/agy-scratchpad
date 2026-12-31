import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VALID_STATUSES = ['pending', 'discussing', 'done', 'archived'];
export const VALID_SOURCES = ['user', 'ai'];

const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;

export class NoteError extends Error {}

function assertSafeLocalPath(value, message = '数据目录必须是完整绝对路径。') {
  if (typeof value !== 'string' || !value.trim()) throw new NoteError(message);
  if (
    !path.isAbsolute(value) ||
    (process.platform === 'win32' &&
      (path.parse(value).root.length <= 1 || /^\\\\[?.]\\/.test(path.normalize(value))))
  ) {
    throw new NoteError(message);
  }
  return path.resolve(value);
}

function profilePath(variable, fallback) {
  const value = process.env[variable]?.trim();
  if (!value) return fallback;
  return assertSafeLocalPath(value);
}

/**
 * 以严格 UTF-8 读取本地文本文件（兼容云盘 Junction 目录与硬链接文件）。
 * @param {string} file
 * @returns {string}
 */
export function readUtf8File(file) {
  const bytes = fs.readFileSync(file);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new NoteError('文件不是完整 UTF-8 文本，已保留原件。');
  }
}

/**
 * 解析随笔数据根目录，优先读取环境变量 AGY_SCRATCHPAD_HOME。
 * @returns {string}
 */
export function getDataDir() {
  return profilePath('AGY_SCRATCHPAD_HOME', path.join(os.homedir(), '.agy-scratchpad'));
}

/**
 * 解析 Antigravity 项目配置目录，优先读取环境变量 AGY_PROJECTS_DIR。
 * @returns {string}
 */
export function getAntigravityProjectsDir() {
  return profilePath('AGY_PROJECTS_DIR', path.join(os.homedir(), '.gemini', 'config', 'projects'));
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
 * 计算 Antigravity 项目配置目录的轻量文件指纹（仅 stat .json，不读正文）。
 * @param {string} [projectsDir]
 * @returns {string}
 */
export function getProjectsRevision(projectsDir = getAntigravityProjectsDir()) {
  if (!projectsDir) return 'none';
  let entries;
  try {
    if (!fs.statSync(projectsDir, { throwIfNoEntry: false })?.isDirectory()) return 'none';
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return 'err';
  }
  const parts = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const stat = fs.statSync(path.join(projectsDir, entry.name), { bigint: true });
      parts.push(`${entry.name}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`);
    } catch (err) {
      if (err.code !== 'ENOENT') return 'err';
    }
  }
  parts.sort();
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}

/**
 * 探测 Antigravity 本地已注册的真实工作区项目（自动跳过内部 sidecar）。
 * @param {string} [projectsDir]
 * @returns {string[]}
 */
export function discoverAntigravityProjects(projectsDir = getAntigravityProjectsDir()) {
  if (!projectsDir) return [];
  let entries;
  try {
    if (!fs.statSync(projectsDir, { throwIfNoEntry: false })?.isDirectory()) return [];
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const found = new Set();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const raw = readUtf8File(path.join(projectsDir, entry.name));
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
  const safeDir = assertSafeLocalPath(dataDir);
  fs.mkdirSync(safeDir, { recursive: true });
  const notes = getNotesDir(safeDir);
  try {
    fs.mkdirSync(notes);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  const physicalRoot = fs.realpathSync(safeDir);
  const relative = path.relative(physicalRoot, fs.realpathSync(notes));
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith('..' + path.sep) ||
    path.isAbsolute(relative) ||
    !fs.statSync(notes).isDirectory()
  ) {
    throw new NoteError('随笔子目录超出数据根目录或不是目录，已停止操作。');
  }
  return safeDir;
}

const heldRoots = new Set();
const waitWord = new Int32Array(new SharedArrayBuffer(4));
const processStart = Math.round(performance.timeOrigin);
const pendingUnlocks = new Map();

function removeLockFiles(dir) {
  try {
    fs.unlinkSync(path.join(dir, 'owner.json'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  try {
    fs.rmdirSync(dir);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

function releaseNotesLock(dir, token, delay = 40) {
  const retired = dir + '.released-' + token;
  const pending = pendingUnlocks.get(dir);
  if (pending?.token === token) {
    clearTimeout(pending.timer);
    pendingUnlocks.delete(dir);
  }
  try {
    const file = path.join(dir, 'owner.json');
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || JSON.parse(readUtf8File(file)).token !== token) return;
    fs.renameSync(dir, retired);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    const timer = setTimeout(() => releaseNotesLock(dir, token, Math.min(2000, delay * 2)), delay);
    pendingUnlocks.set(dir, { token, timer: timer.unref() });
    return;
  }
  // 原路径现在可由下一位写者占用，只清理本次已搬走的目录。
  try {
    removeLockFiles(retired);
  } catch (err) {
    if (['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
      setTimeout(() => { try { removeLockFiles(retired); } catch {} }, 250).unref();
    }
  }
}

function retireStaleLock(lockDir, stat) {
  const current = fs.lstatSync(lockDir, { throwIfNoEntry: false });
  if (!current?.isDirectory() || current.ino !== stat.ino || current.birthtimeMs !== stat.birthtimeMs) return;
  const retired = lockDir + '.released-' + crypto.randomBytes(16).toString('hex');
  try {
    fs.renameSync(lockDir, retired);
  } catch (err) {
    if (['ENOENT', 'EPERM', 'EBUSY', 'EACCES'].includes(err.code)) return;
    throw err;
  }
  try {
    removeLockFiles(retired);
  } catch {
    try { fs.rmSync(retired, { recursive: true, force: true }); } catch {}
  }
}

function tryCleanStaleLock(lockDir, staleMs = 5000) {
  const stat = fs.lstatSync(lockDir, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new NoteError('随笔写锁目录异常，请检查数据目录。');
  }
  const pending = pendingUnlocks.get(lockDir);
  if (pending) {
    releaseNotesLock(lockDir, pending.token);
    return;
  }
  const ownerFile = path.join(lockDir, 'owner.json');
  let owner = null;
  const file = fs.lstatSync(ownerFile, { throwIfNoEntry: false });
  if (file && !file.isFile()) throw new NoteError('随笔写锁标记异常，请检查数据目录。');
  try {
    if (file) owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
  } catch (err) {
    if (!(err instanceof SyntaxError)) return;
  }
  const pid = Number(owner?.pid);
  const started = Number(owner?.started);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    if (Date.now() - stat.mtimeMs >= staleMs) {
      retireStaleLock(lockDir, stat);
    }
    return;
  }
  if (pid === process.pid) {
    if (started !== processStart) {
      retireStaleLock(lockDir, stat);
    }
    return;
  }
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code === 'ESRCH') {
      retireStaleLock(lockDir, stat);
    }
  }
}

/**
 * 轻量跨进程目录写锁（支持同进程重入、Worker 并发等待与崩溃死锁自动恢复）。
 * @template T
 * @param {string} dataDir
 * @param {() => T} fn
 * @returns {T}
 */
export function withNotesLock(dataDir, fn) {
  const root = path.resolve(dataDir);
  if (heldRoots.has(root)) return fn();
  fs.mkdirSync(root, { recursive: true });
  const lockDir = path.join(root, '.scratchpad.lock');
  const ownerFile = path.join(lockDir, 'owner.json');
  const deadline = performance.now() + 2500;
  const token = crypto.randomBytes(16).toString('hex');

  while (true) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    tryCleanStaleLock(lockDir);
    if (performance.now() >= deadline) {
      throw new NoteError('随笔正在写入，请稍后重试。');
    }
    Atomics.wait(waitWord, 0, 0, 10);
  }

  try {
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, started: processStart, token }), {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (err) {
    try {
      removeLockFiles(lockDir);
    } catch {
      // 忽略清理异常，保留原始失败
    }
    throw err;
  }

  heldRoots.add(root);
  try {
    return fn();
  } finally {
    heldRoots.delete(root);
    releaseNotesLock(lockDir, token);
  }
}

/**
 * 计算 notes/*.md 目录的极轻文件指纹（仅扫描文件名、大小与修改时间，不读正文）。
 * @param {string} [dataDir]
 * @returns {string}
 */
export function getNotesRevision(dataDir = getDataDir()) {
  ensureStore(dataDir);
  const notesDir = getNotesDir(dataDir);
  const entries = fs.readdirSync(notesDir, { withFileTypes: true });
  const parts = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const baseId = entry.name.slice(0, -3);
    if (!SAFE_ID_RE.test(baseId)) continue;
    try {
      const stat = fs.statSync(path.join(notesDir, entry.name), { bigint: true });
      parts.push(`${entry.name}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`);
    } catch (err) {
      if (err.code !== 'ENOENT') throw new NoteError('目录暂不可读，请稍后刷新。');
    }
  }
  parts.sort();
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}

/**
 * 原子写入文件（先写同目录临时文件并 fsync，再重命名覆盖，兼容 string 与 Buffer）。
 * @param {string} filePath
 * @param {string|Buffer} content
 */
export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  const fd = fs.openSync(tmpPath, 'wx', 0o600);
  let closed = false;
  let committed = false;
  try {
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(fd, content);
    } else {
      fs.writeFileSync(fd, String(content), 'utf8');
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    closed = true;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        committed = true;
        return;
      } catch (err) {
        if ((err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') && attempt < 2) {
          Atomics.wait(waitWord, 0, 0, 25 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  } finally {
    if (!closed) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
    if (!committed) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // 忽略临时文件清理异常，保留原始异常
      }
    }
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
  const milliseconds = String(date.getMilliseconds()).padStart(3, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${milliseconds}${sign}${hh}:${mm}`
  );
}

/**
 * 校验随笔 ID 是否安全（防路径穿越）。
 * @param {string} id
 * @returns {string}
 */
export function assertSafeNoteId(id) {
  const clean = typeof id === 'string' ? id.trim() : '';
  if (
    !clean ||
    !SAFE_ID_RE.test(clean) ||
    (process.platform === 'win32' && /^(con|nul|aux|prn|com[0-9]|lpt[0-9])$/i.test(clean))
  ) {
    throw new NoteError('无效的随笔 ID。');
  }
  return clean;
}

function normalizeTags(rawTags) {
  const list = Array.isArray(rawTags)
    ? rawTags
    : typeof rawTags === 'string'
      ? rawTags.split(/[,，、]/)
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

function normalizeStatus(rawStatus) {
  const s = typeof rawStatus === 'string' ? rawStatus.trim() : '';
  return VALID_STATUSES.includes(s) ? s : 'pending';
}

function normalizeSource(rawSource) {
  const s = typeof rawSource === 'string' ? rawSource.trim() : '';
  return VALID_SOURCES.includes(s) ? s : 'user';
}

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

function parseMetaScalar(rawValue) {
  if (!rawValue) return '';
  try {
    return JSON.parse(rawValue);
  } catch {
    if (
      (rawValue.startsWith("'") && rawValue.endsWith("'") && rawValue.length >= 2) ||
      (rawValue.startsWith('"') && rawValue.endsWith('"') && rawValue.length >= 2)
    ) {
      return rawValue.slice(1, -1);
    }
    return rawValue;
  }
}

/**
 * 解析随笔 Markdown 文件，兼容 UTF-8 BOM 与手工编辑容错（手误不丢笔记，影子标记只严不松）。
 * @param {string} raw
 * @param {string} [fallbackId]
 * @returns {object}
 */
export function parseNoteMarkdown(raw, fallbackId = '') {
  return parseDocument(raw, fallbackId, formatLocalIso()).note;
}

function parseDocument(raw, fallbackId, now) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '');
  const opening = /^(?:[ \t]*\r?\n)*[ \t]*---[ \t]*(?:\r?\n|$)/.exec(text);
  const meta = Object.create(null);
  let headerLines = [];
  let tail = text;
  let hadHeader = false;
  let shadowSeenTrue = false;

  if (opening) {
    const rest = text.slice(opening[0].length);
    const close = /^[ \t]*---[ \t]*(?:\r?\n|$)/m.exec(rest);
    // 缺少结束符时整篇仍作正文保留；可辨认的隐私声明继续生效。
    const headerText = close ? rest.slice(0, close.index) : rest;
    shadowSeenTrue = /^[ \t]*(?:shadowpinned|'shadowpinned'|"shadowpinned")[ \t]*:[ \t]*(?:true|'true'|"true")[ \t]*(?:#[^\r\n]*)?\r?$/im.test(headerText);
    if (close) {
      hadHeader = true;
      headerLines = rest.slice(0, close.index).split(/\r?\n/);
      headerLines.pop();
      tail = rest.slice(close.index + close[0].length);
      for (const line of headerLines) {
        if (!line.trim() || line.trimStart().startsWith('#')) continue;
        const match = /^\s*([\w-]+)\s*:(.*)$/.exec(line);
        if (!match) continue;
        const key = match[1];
        const parsedVal = parseMetaScalar(match[2].trim());
        // 隐私兜底：任一大小写 shadowPinned 显式写为 true 即按影子置顶处理，防手改漏暴露
        if (key.toLowerCase() === 'shadowpinned') {
          if (parsedVal === true || String(parsedVal).trim().toLowerCase() === 'true') {
            shadowSeenTrue = true;
          }
          if (!Object.hasOwn(meta, 'shadowPinned')) meta.shadowPinned = parsedVal;
          continue;
        }
        if (!Object.hasOwn(meta, key)) {
          meta[key] = parsedVal;
        }
      }
    }
  }

  const body = (hadHeader ? tail.replace(/^\r?\n/, '') : tail).replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const id =
    fallbackId ||
    (typeof meta.id === 'string' && SAFE_ID_RE.test(meta.id) ? meta.id : '') ||
    generateNoteId();

  const shadowValue = shadowSeenTrue ? true : meta.shadowPinned === true || String(meta.shadowPinned ?? '').trim().toLowerCase() === 'true';
  const pinnedValue = meta.pinned === true || String(meta.pinned ?? '').trim().toLowerCase() === 'true';
  const { shadowPinned, pinned } = resolvePinState(shadowValue, pinnedValue);

  const note = {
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
  return { note, headerLines, tail, hadHeader, eol: text.includes('\r\n') ? '\r\n' : '\n' };
}

function readDocument(dataDir, id) {
  const file = getNoteFilePath(dataDir, id);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new NoteError('随笔文件类型异常，已跳过读取。');
  }
  const raw = readUtf8File(file);
  return parseDocument(raw, id, formatLocalIso(stat.mtime));
}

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
      const doc = readDocument(dataDir, baseId);
      if (doc) notes.push(doc.note);
    } catch (err) {
      if (!(err instanceof NoteError)) {
        throw new NoteError('随笔暂时不可读，请稍后刷新。');
      }
    }
  }
  notes.sort(compareNotes);
  return notes;
}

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
 * 列出并过滤随笔（支持排除归档与 offset/limit 分页）。
 * @param {string} [dataDir]
 * @param {{ status?: string, query?: string, workspace?: string, linkedMemoryId?: string, limit?: number, offset?: number, includeShadow?: boolean, excludeArchived?: boolean }} [opts]
 */
export function listNotes(dataDir = getDataDir(), opts = {}) {
  const allNotes = readAllNotes(dataDir);
  const includeShadow = opts.includeShadow !== false;
  const { counts, workspaces } = buildMetaStats(includeShadow ? allNotes : allNotes.filter((n) => !n.shadowPinned));
  const statusFilter =
    typeof opts.status === 'string' && VALID_STATUSES.includes(opts.status.trim()) ? opts.status.trim() : '';
  const excludeArchived = Boolean(opts.excludeArchived) && statusFilter !== 'archived';
  const wsFilter = typeof opts.workspace === 'string' ? opts.workspace.trim() : '';
  const memFilter = normalizeLinkedMemoryId(opts.linkedMemoryId);
  const rawQuery = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';
  const tokens = rawQuery ? rawQuery.split(/\s+/).filter(Boolean) : [];

  let filtered = allNotes.filter((note) => {
    if (!includeShadow && note.shadowPinned) return false;
    if (excludeArchived && !note.shadowPinned && note.status === 'archived') return false;
    if (statusFilter && (note.shadowPinned || note.status !== statusFilter)) return false;
    if (wsFilter && note.workspace !== wsFilter) return false;
    if (
      memFilter &&
      (!note.linkedMemoryId || (!note.linkedMemoryId.startsWith(memFilter) && note.linkedMemoryId !== memFilter))
    ) {
      return false;
    }
    if (tokens.length > 0) {
      const haystack = [note.title, note.body, note.workspace, note.linkedMemoryId, ...(note.tags || [])]
        .join('\n')
        .toLowerCase();
      for (const tok of tokens) {
        if (!haystack.includes(tok)) return false;
      }
    }
    return true;
  });

  const total = filtered.length;
  const offset = typeof opts.offset === 'number' && Number.isFinite(opts.offset) && opts.offset > 0
    ? Math.floor(opts.offset)
    : 0;
  const limit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0
    ? Math.floor(opts.limit)
    : 0;

  if (offset > 0 || limit > 0) {
    filtered = limit > 0 ? filtered.slice(offset, offset + limit) : filtered.slice(offset);
  }
  const hasMore = offset + filtered.length < total;

  return {
    notes: filtered,
    total,
    hasMore,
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
  return readDocument(dataDir, assertSafeNoteId(id))?.note ?? null;
}

/**
 * 创建新随笔并原子写入。
 * @param {string} dataDir
 * @param {object} input
 */
export function createNote(dataDir = getDataDir(), input = {}) {
  ensureStore(dataDir);
  return withNotesLock(dataDir, () => createLocked(dataDir, input));
}

function createLocked(dataDir, input) {
  const now = formatLocalIso();
  let id = input.id ? assertSafeNoteId(input.id) : generateNoteId();
  for (let i = 0; fs.lstatSync(getNoteFilePath(dataDir, id), { throwIfNoEntry: false }); i++) {
    if (input.id || i === 8) throw new NoteError('随笔 ID 已存在，原文件已保留。');
    id = generateNoteId();
  }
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
  ensureStore(dataDir);
  return withNotesLock(dataDir, () => updateLocked(dataDir, assertSafeNoteId(id), patch));
}

function updateLocked(dataDir, id, patch) {
  const doc = readDocument(dataDir, id);
  if (!doc) throw new NoteError('未找到随笔。');
  const existing = doc.note;
  // 面板的两个置顶标志互斥，任一切换都必须匹配同一份旧状态。
  if (Object.hasOwn(patch, 'expectedPins') &&
      (patch.expectedPins?.pinned !== existing.pinned || patch.expectedPins?.shadowPinned !== existing.shadowPinned)) {
    throw new NoteError('置顶状态已变化，请刷新后重试。');
  }

  let nextBody =
    patch.body !== undefined ? String(patch.body ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '') : existing.body;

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

  // 删除版本依赖 updatedAt，同一毫秒内连续写也不能复用旧版本。
  const last = Date.parse(existing.updatedAt);
  const now = Date.now();
  const updated = {
    ...existing,
    title: patch.title !== undefined ? String(patch.title ?? '').trim() || '未命名随笔' : existing.title,
    status: patch.status !== undefined ? normalizeStatus(patch.status) : existing.status,
    pinned,
    shadowPinned,
    linkedMemoryId:
      patch.linkedMemoryId !== undefined
        ? normalizeLinkedMemoryId(patch.linkedMemoryId)
        : normalizeLinkedMemoryId(existing.linkedMemoryId),
    workspace: patch.workspace !== undefined ? String(patch.workspace ?? '').trim() : existing.workspace,
    tags: patch.tags !== undefined ? normalizeTags(patch.tags) : existing.tags,
    source: patch.source !== undefined ? normalizeSource(patch.source) : existing.source,
    createdAt: existing.createdAt,
    updatedAt: formatLocalIso(new Date(last >= now ? last + 1 : now)),
    body: nextBody,
  };

  const canonical = serializeNote(updated);
  if (!doc.hadHeader) {
    atomicWriteFile(getNoteFilePath(dataDir, id), canonical);
    return updated;
  }

  // 保留用户手写的额外 Frontmatter 字段、注释及未改动正文行尾
  const end = canonical.indexOf('\n---\n', 4);
  const header = new Map(canonical.slice(4, end).split('\n').map((line) => [line.slice(0, line.indexOf(':')), line]));
  const changingShadow = existing.shadowPinned !== updated.shadowPinned;
  const previousLines = changingShadow
    ? doc.headerLines.filter((line) => !/^\s*(?:shadowpinned|"shadowpinned"|'shadowpinned')\s*:/i.test(line))
    : doc.headerLines;
  const lines = previousLines.map((line) => {
    const name = /^\s*([\w-]+)\s*:/.exec(line)?.[1];
    if (!header.has(name)) return line;
    const replacement = header.get(name);
    header.delete(name);
    return JSON.stringify(existing[name]) === JSON.stringify(updated[name]) ? line : replacement;
  });
  const bodyChanged = existing.body !== updated.body;
  const tail = bodyChanged ? canonical.slice(end + 5).replace(/\n/g, doc.eol) : doc.tail;
  const output = ['---', ...lines, ...header.values(), '---', ''].join(doc.eol) + tail;
  atomicWriteFile(getNoteFilePath(dataDir, id), output);
  return updated;
}

/**
 * 删除随笔。
 * @param {string} dataDir
 * @param {string} id
 * @param {string} [expectedUpdatedAt] 面板确认时看到的版本
 * @returns {boolean}
 */
export function deleteNote(dataDir = getDataDir(), id, expectedUpdatedAt) {
  ensureStore(dataDir);
  return withNotesLock(dataDir, () => {
    const safeId = assertSafeNoteId(id);
    const file = getNoteFilePath(dataDir, safeId);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new NoteError('随笔文件类型异常，已取消删除。');
    }
    if (expectedUpdatedAt !== undefined && readDocument(dataDir, safeId)?.note.updatedAt !== expectedUpdatedAt) {
      throw new NoteError('随笔已被更新，已取消删除。请刷新后重新确认。');
    }
    fs.unlinkSync(file);
    return true;
  });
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
