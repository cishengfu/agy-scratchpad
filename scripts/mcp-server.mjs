#!/usr/bin/env node
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  VALID_STATUSES,
  NoteError,
  createNote,
  deleteNote,
  discoverAntigravityProjects,
  ensureStore,
  getAntigravityProjectsDir,
  getDataDir,
  getNote,
  getNotesRevision,
  getProjectsRevision,
  listNotes,
  mergeWorkspaces,
  normalizeLinkedMemoryId,
  readUtf8File,
  updateNote,
  withNotesLock,
} from '../lib/store.mjs';
import {
  getMemoryDataDir,
  getMemoryLedgerFingerprint,
  readMemoryForgetStateMap,
  readMemoryLinkState,
  syncForgottenLinkedNotes,
} from '../lib/memory-link.mjs';

const APP_URI = 'ui://agy-scratchpad/app.html';
const APP_MIME = 'text/html;profile=mcp-app';
const ARCHIVE_PAGE_SIZE = 20;
const MAX_UI_PAGE_SIZE = 100;
const DEFAULT_APP_HTML_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../ui/scratchpad.html'
);

const STATUS_LABELS = {
  pending: '待启动',
  discussing: '讨论中',
  done: '已转化',
  archived: '已归档',
};

const PKG_VERSION = (() => {
  for (const rel of ['../plugin.json', '../package.json']) {
    try {
      const meta = JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
      if (typeof meta?.version === 'string' && meta.version.trim()) {
        return meta.version.trim();
      }
    } catch {
      // 安装目录仅包含 plugin.json，源码目录兼具两者；失败时顺次兜底
    }
  }
  return '0.1.0';
})();

/**
 * 读取单文件自包含 MCP App HTML（支持 AGY_SCRATCHPAD_APP_HTML 覆盖便于热调试）。
 * @returns {string}
 */
function readAppHtml() {
  const overridePath = process.env.AGY_SCRATCHPAD_APP_HTML?.trim();
  const targetPath = overridePath ? path.resolve(overridePath) : DEFAULT_APP_HTML_PATH;
  const stat = fs.statSync(targetPath, { throwIfNoEntry: false });
  if (path.extname(targetPath).toLowerCase() !== '.html' || !stat?.isFile()) {
    throw new NoteError('请检查已构建的随笔面板 HTML。');
  }
  return readUtf8File(targetPath);
}

const SERVER_INFO = {
  name: 'agy-scratchpad',
  version: PKG_VERSION,
};

const TOOLS = [
  {
    name: 'scratchpad_open',
    title: '哈基随笔',
    description:
      '打开哈基随笔可视化侧边栏/分屏面板，浏览、搜索、手写或管理跨工作区的临时灵感与延后讨论条目。所有参数均可选。',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['all', ...VALID_STATUSES],
          description: '可选初始状态筛选：all（全部）/ pending（待启动，默认）/ discussing（讨论中）/ done（已转化）/ archived（已归档）。',
        },
        query: {
          type: 'string',
          description: '可选初始搜索关键词。',
        },
        noteId: {
          type: 'string',
          description: '可选初始选中并展开的随笔 ID。',
        },
      },
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '哈基随笔 · 暂存本' },
          { type: 'global', title: '哈基随笔' },
        ],
      },
    },
  },
  {
    name: 'scratchpad_add',
    description:
      '将当前会话中讨论到的、暂时无法立刻开工但怕忘记的灵感或待办事项，总结润色后记入「哈基随笔」。',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: '简洁明确的随笔标题（必填）。',
        },
        body: {
          type: 'string',
          description: '整理润色后的 Markdown 正文（建议包含背景、核心思路、延后原因或待确认点）。',
        },
        status: {
          type: 'string',
          enum: VALID_STATUSES,
          description: '初始状态，默认为 pending（待启动）。',
        },
        workspace: {
          type: 'string',
          description: '关联的工作区/项目短名（可选，如 project-alpha）。',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '可选标签列表。',
        },
        pinned: {
          type: 'boolean',
          description: '是否置顶显示，默认 false。',
        },
        shadowPinned: {
          type: 'boolean',
          description: '是否设为影子置顶（跨状态常驻折叠小抄，不计入待办且默认对 AI 列表检索隐身），默认 false。',
        },
        linkedMemoryId: {
          type: 'string',
          description: '可选关联的哈基秘书记忆 ID（如 mem-20261129-a1b2c3），用于条件性双写互相印证与遗忘自动同步删除。',
        },
        source: {
          type: 'string',
          enum: ['ai', 'user'],
          description: '来源标记，AI 归纳写入默认 ai。',
        },
      },
      required: ['title'],
    },
  },
  {
    name: 'scratchpad_list',
    description:
      '查询「哈基随笔」中暂存的灵感与延后待办列表（默认跳过影子置顶个人小抄以节省上下文 token）；若传入 id 则返回该条目的完整 Markdown 全文。',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: '可选随笔 ID；传入时直接返回该条完整内容。',
        },
        status: {
          type: 'string',
          enum: VALID_STATUSES,
          description: '按状态过滤：pending / discussing / done / archived。',
        },
        query: {
          type: 'string',
          description: '关键词检索（匹配标题、正文、项目与标签）。',
        },
        workspace: {
          type: 'string',
          description: '按工作区短名过滤。',
        },
        linkedMemoryId: {
          type: 'string',
          description: '可选按关联的哈基秘书记忆 ID 筛选，支持前缀。',
        },
        includeShadow: {
          type: 'boolean',
          description: '是否包含影子置顶小抄，默认 false；仅当用户明确要求查找影子小抄时设为 true。',
        },
        limit: {
          type: 'integer',
          description: '最多返回条数，默认 20。',
        },
      },
    },
  },
  {
    name: 'scratchpad_update',
    description:
      '更新已有「哈基随笔」的标题、正文、状态或标签，支持用 appendBody 在末尾追加新讨论，或设 delete=true 删除条目。',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: '要更新的随笔 ID（必填）。',
        },
        title: { type: 'string', description: '新标题。' },
        body: { type: 'string', description: '覆盖式新 Markdown 正文。' },
        appendBody: {
          type: 'string',
          description: '在原正文末尾空行追加的新 Markdown 段落。',
        },
        status: {
          type: 'string',
          enum: VALID_STATUSES,
          description: '更新状态：pending / discussing / done / archived。',
        },
        workspace: { type: 'string', description: '更新关联工作区。' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '更新标签列表。',
        },
        pinned: { type: 'boolean', description: '是否置顶。' },
        shadowPinned: { type: 'boolean', description: '是否设为影子置顶（常驻折叠小抄，不计待办且默认对 AI 隐身）。' },
        linkedMemoryId: {
          type: 'string',
          description: '更新或绑定哈基秘书记忆 ID；传空字符串解除关联。',
        },
        delete: {
          type: 'boolean',
          description: '设为 true 时永久删除该条随笔。',
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'scratchpad_ui_list',
    description: '（仅面板调用）获取哈基随笔完整列表与状态计数。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string' },
        query: { type: 'string' },
        workspace: { type: 'string' },
        includeArchived: { type: 'boolean', description: '是否包含已归档随笔，默认 false（主快照仅带活跃与影子条目）。' },
        offset: { type: 'integer', description: '分页起始偏移量，默认 0。' },
        limit: { type: 'integer', description: '单页返回条数（归档分页默认 20，最大 100）。' },
        ifNoneMatch: { type: 'string', description: '可选上次快照指纹，未变化时直接返回 unchanged。' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'scratchpad_ui_save',
    description: '（仅面板调用）创建或实时保存单条随笔。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        expectedFields: { type: 'object', description: '面板编辑开始时的字段值，用于检测并发修改。' },
        title: { type: 'string' },
        body: { type: 'string' },
        status: { type: 'string' },
        workspace: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        pinned: { type: 'boolean' },
        shadowPinned: { type: 'boolean' },
        linkedMemoryId: { type: 'string' },
        source: { type: 'string' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'scratchpad_ui_delete',
    description: '（仅面板调用）按 ID 删除随笔。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        expectedUpdatedAt: { type: 'string', description: '确认删除时看到的随笔更新时间。' },
      },
      required: ['id'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
];

function sendResult(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function sendError(id, code, message) {
  process.stdout.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: { code, message },
    }) + '\n'
  );
}

function textResult(text, isError = false) {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

function appResult(text, structuredContent) {
  return {
    content: [{ type: 'text', text }],
    structuredContent,
  };
}

function validateCall(name, args) {
  const tool = TOOLS.find((entry) => entry.name === name);
  if (!tool) throw new NoteError('未知工具。');
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new NoteError('工具参数必须是对象。');
  for (const field of tool.inputSchema.required ?? []) {
    if (!Object.hasOwn(args, field)) throw new NoteError(`缺少参数 ${field}。`);
  }
  for (const [field, schema] of Object.entries(tool.inputSchema.properties)) {
    if (!Object.hasOwn(args, field)) continue;
    const v = args[field];
    const valid =
      schema.type === 'array'
        ? Array.isArray(v) && v.every((x) => typeof x === 'string')
        : schema.type === 'integer'
          ? Number.isSafeInteger(v)
          : typeof v === schema.type;
    if (!valid || (schema.enum && !schema.enum.includes(v))) throw new NoteError(`参数 ${field} 无效。`);
  }
  if (typeof args.linkedMemoryId === 'string' && args.linkedMemoryId.trim() && !normalizeLinkedMemoryId(args.linkedMemoryId)) {
    throw new NoteError('关联记忆 ID 无效。');
  }
  if (
    name === 'scratchpad_ui_save' &&
    ((Object.hasOwn(args, 'id') && !args.id.trim()) ||
      (args.status !== undefined && !VALID_STATUSES.includes(args.status)) ||
      (args.source !== undefined && !['ai', 'user'].includes(args.source)))
  ) {
    throw new NoteError('随笔标识、状态或来源无效。');
  }
}

const projectsCache = { dir: '', rev: '', list: [] };
const memoryCache = {
  dir: '',
  fp: '',
  linkState: { notes: new Map(), supersededBy: new Map() },
  prunedDir: '',
  prunedFp: '',
  prunedNotesRev: '',
  pruneIncomplete: false,
};

function getCachedProjects() {
  const dir = getAntigravityProjectsDir();
  const rev = getProjectsRevision(dir);
  if (rev !== 'err' && projectsCache.dir === dir && projectsCache.rev === rev) {
    return projectsCache.list;
  }
  const list = discoverAntigravityProjects(dir);
  projectsCache.dir = dir;
  projectsCache.rev = rev;
  projectsCache.list = list;
  return list;
}

function getCachedMemoryLinkState() {
  const dir = getMemoryDataDir();
  const fp = getMemoryLedgerFingerprint(dir);
  if (fp === 'empty') {
    memoryCache.dir = dir;
    memoryCache.fp = fp;
    memoryCache.linkState = { notes: new Map(), supersededBy: new Map() };
    return memoryCache.linkState;
  }
  if (fp !== 'err' && memoryCache.dir === dir && memoryCache.fp === fp) {
    return memoryCache.linkState;
  }
  const linkState = readMemoryLinkState(dir);
  memoryCache.dir = dir;
  memoryCache.fp = linkState.incomplete ? '' : fp;
  memoryCache.linkState = linkState;
  return linkState;
}

function syncMemoryIfChanged(dataDir) {
  const memDir = getMemoryDataDir();
  const fp = getMemoryLedgerFingerprint(memDir);
  if (fp === 'empty') {
    memoryCache.prunedDir = memDir;
    memoryCache.prunedFp = fp;
    memoryCache.pruneIncomplete = false;
    return { pruned: [] };
  }
  const notesRev = getNotesRevision(dataDir);
  if (
    fp !== 'err' &&
    memoryCache.prunedDir === memDir &&
    memoryCache.prunedFp === fp &&
    memoryCache.prunedNotesRev === notesRev
  ) {
    return { pruned: [] };
  }
  const res = fp === 'err' ? { pruned: [], incomplete: true } : syncForgottenLinkedNotes(dataDir, memDir);
  memoryCache.pruneIncomplete = res.incomplete;
  if (res.incomplete) {
    memoryCache.prunedFp = '';
  } else {
    memoryCache.prunedDir = memDir;
    memoryCache.prunedFp = fp;
    memoryCache.prunedNotesRev = getNotesRevision(dataDir);
  }
  return res;
}

function annotateNoteWithMemory(note, supersededBy) {
  if (!note?.linkedMemoryId || !supersededBy?.size) return note;
  const replacement = supersededBy.get(note.linkedMemoryId);
  if (!replacement) return note;
  return {
    ...note,
    linkedMemorySuperseded: true,
    linkedMemorySupersededBy: replacement.id,
    linkedMemorySupersededSummary: replacement.summary || '',
  };
}

function annotateNotesWithMemory(notes, supersededBy) {
  if (!Array.isArray(notes) || !notes.length || !supersededBy?.size) return notes;
  return notes.map((note) => annotateNoteWithMemory(note, supersededBy));
}

function viewRevision(dataDir, args = {}) {
  const notesRev = getNotesRevision(dataDir);
  const projectsRev = getProjectsRevision(getAntigravityProjectsDir());
  const memoryFp = getMemoryLedgerFingerprint(getMemoryDataDir());
  const offset = Number.isSafeInteger(args.offset) && args.offset > 0 ? args.offset : 0;
  const limit = Number.isSafeInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, MAX_UI_PAGE_SIZE) : 0;
  return createHash('sha256')
    .update(
      JSON.stringify([
        notesRev,
        projectsRev,
        memoryFp,
        args.status || '',
        args.query || '',
        args.workspace || '',
        Boolean(args.includeArchived),
        offset,
        limit,
      ])
    )
    .digest('hex')
    .slice(0, 16);
}

const WRITE_TOOLS = new Set(['scratchpad_add', 'scratchpad_update', 'scratchpad_ui_save', 'scratchpad_ui_delete']);

// 写入已经提交。统计和联动提示可以等下次轮询，不能让面板重发创建或删除。
function committedUiResult(dataDir, committed) {
  let payload;
  try {
    const meta = listNotes(dataDir, { includeShadow: true, excludeArchived: true });
    payload = {
      ...committed,
      counts: meta.counts,
      workspaces: mergeWorkspaces(meta.workspaces, getCachedProjects()),
      revision: viewRevision(dataDir),
    };
    if (committed.note) payload.note = annotateNoteWithMemory(committed.note, getCachedMemoryLinkState().supersededBy);
  } catch {
    payload = { ...committed, counts: null };
  }
  return appResult(JSON.stringify(payload), payload);
}

function handleToolCall(name, args) {
  validateCall(name, args);
  const dataDir = getDataDir();
  ensureStore(dataDir);
  // 仅对写操作持有跨进程写锁；纯查询与无锁指纹轮询绝不创建锁目录
  if (WRITE_TOOLS.has(name)) {
    return withNotesLock(dataDir, () => dispatchTool(dataDir, name, args));
  }
  return dispatchTool(dataDir, name, args);
}

function dispatchTool(dataDir, name, args) {
  if (
    ['scratchpad_add', 'scratchpad_ui_save', 'scratchpad_update'].includes(name) &&
    !(name === 'scratchpad_update' && args.delete === true)
  ) {
    const link =
      args.linkedMemoryId === undefined && args.id
        ? getNote(dataDir, args.id)?.linkedMemoryId
        : normalizeLinkedMemoryId(args.linkedMemoryId);
    if (link && readMemoryForgetStateMap().get(link)?.forgotten === true) {
      throw new NoteError('关联记忆已遗忘。请解除关联或将草稿另存为新随笔。');
    }
  }

  if (name === 'scratchpad_open') {
    const { pruned } = syncMemoryIfChanged(dataDir);
    const projects = getCachedProjects();
    const { supersededBy } = getCachedMemoryLinkState();

    const initialQuery = typeof args.query === 'string' ? args.query.trim() : '';
    const initialNoteId = typeof args.noteId === 'string' ? args.noteId.trim() : '';
    let targetNote = null;
    if (initialNoteId) {
      try {
        targetNote = getNote(dataDir, initialNoteId);
      } catch {
        targetNote = null;
      }
    }

    let initialStatus = 'pending';
    if (args.status === 'all' || VALID_STATUSES.includes(args.status)) {
      initialStatus = args.status;
    } else if (targetNote && !targetNote.shadowPinned && VALID_STATUSES.includes(targetNote.status)) {
      initialStatus = targetNote.status;
    }

    // 首屏快照默认仅带活跃条目与影子，归档改为面板按需分页加载以防撞 200 KB 上限
    const activeSnap = listNotes(dataDir, { includeShadow: true, excludeArchived: true });
    let snapNotes = [...activeSnap.notes];
    let archivedLoaded = 0;
    let archivedHasMore = activeSnap.counts.archived > 0;
    let archivedOmitted = activeSnap.counts.archived > 0;

    if (initialStatus === 'archived' && activeSnap.counts.archived > 0) {
      const firstArchPage = listNotes(dataDir, {
        status: 'archived',
        includeShadow: false,
        offset: 0,
        limit: ARCHIVE_PAGE_SIZE,
      });
      snapNotes = [...snapNotes, ...firstArchPage.notes];
      if (targetNote && targetNote.status === 'archived' && !targetNote.shadowPinned && !snapNotes.some((n) => n.id === targetNote.id)) {
        snapNotes.push(targetNote);
      }
      archivedLoaded = firstArchPage.notes.length;
      archivedHasMore = firstArchPage.hasMore;
      archivedOmitted = firstArchPage.hasMore;
    }

    const snap = {
      notes: annotateNotesWithMemory(snapNotes, supersededBy),
      counts: activeSnap.counts,
      workspaces: mergeWorkspaces(activeSnap.workspaces, projects),
      dataDir,
      revision: viewRevision(dataDir, {}),
      archivedOmitted,
      archivedTotal: activeSnap.counts.archived,
      archivedLoaded,
      archivedHasMore,
      ...(pruned.length > 0 ? { prunedLinked: pruned } : {}),
    };

    const snapBytes = Buffer.byteLength(JSON.stringify(snap), 'utf8');
    const structured = {
      initialStatus,
      initialQuery,
      initialNoteId,
      counts: snap.counts,
    };
    const shadowPart = snap.counts.shadow > 0 ? `｜影子 ${snap.counts.shadow} 条` : '';
    const prunedPart = pruned.length > 0 ? `｜已同步清理 ${pruned.length} 条已遗忘关联随笔` : '';
    const result = appResult(
      `已打开哈基随笔面板（共 ${snap.counts.all} 条｜待启动 ${snap.counts.pending} 条｜讨论中 ${snap.counts.discussing} 条${shadowPart}${prunedPart}）`,
      structured
    );
    // 影子标题与正文仅通过宿主 _meta 传给面板前端，避免暴露进模型上下文
    if (snapBytes <= 200 * 1024) result._meta = { 'agy-scratchpad/initialSnapshot': snap };
    return result;
  }

  if (name === 'scratchpad_add') {
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    if (!title) {
      return textResult('缺少必填参数 title（随笔标题）', true);
    }
    const note = createNote(dataDir, {
      title,
      body: args.body || '',
      status: args.status || 'pending',
      workspace: args.workspace || '',
      tags: args.tags || [],
      pinned: Boolean(args.pinned),
      shadowPinned: Boolean(args.shadowPinned),
      linkedMemoryId: args.linkedMemoryId || '',
      source: args.source || 'ai',
    });
    if (note.shadowPinned) return textResult(`已记入哈基随笔 ${note.id}（影子置顶 · 不计待办）。`);
    const tagStr = note.tags.length ? `｜标签：${note.tags.join(', ')}` : '';
    const wsStr = note.workspace ? `｜项目：${note.workspace}` : '';
    const linkStr = note.linkedMemoryId ? `｜关联记忆：${note.linkedMemoryId}` : '';
    const statusDesc = `状态：${STATUS_LABELS[note.status] || note.status}`;
    return textResult(`已记入哈基随笔 ${note.id}：【${note.title}】（${statusDesc}${wsStr}${tagStr}${linkStr}）`);
  }

  if (name === 'scratchpad_list') {
    // 纯只读查询：严禁加写锁或触发删除副作用；单 ID 与列表共享同等影子隐私兜底
    const includeShadow = Boolean(args.includeShadow);
    const { supersededBy } = getCachedMemoryLinkState();

    if (typeof args.id === 'string' && args.id.trim()) {
      const note = getNote(dataDir, args.id.trim());
      if (!note || (note.shadowPinned && !includeShadow)) {
        return textResult('未找到随笔。', true);
      }
      const statusText = note.shadowPinned
        ? '影子置顶（不计待办）'
        : `${STATUS_LABELS[note.status] || note.status}${note.pinned ? '｜已置顶' : ''}`;
      const superseded = note.linkedMemoryId ? supersededBy.get(note.linkedMemoryId) : null;
      const supersededHint = superseded ? `（关联记忆已更新 → ${superseded.id}）` : '';
      const header = [
        `[${note.id}] ${note.title}`,
        `状态：${statusText}${note.workspace ? `｜项目：${note.workspace}` : ''}${note.linkedMemoryId ? `｜关联记忆：${note.linkedMemoryId}${supersededHint}` : ''}`,
        note.tags.length ? `标签：${note.tags.join(', ')}` : '',
        `更新于：${note.updatedAt}`,
      ]
        .filter(Boolean)
        .join('\n');
      return textResult(`${header}\n\n${note.body || '（暂无正文）'}`);
    }

    const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(args.limit, 50) : 20;
    const res = listNotes(dataDir, {
      status: args.status,
      query: args.query,
      workspace: args.workspace,
      linkedMemoryId: args.linkedMemoryId,
      includeShadow,
      limit,
    });
    const shadowNote = includeShadow && res.counts.shadow > 0 ? `（含影子置顶 ${res.counts.shadow} 条）` : '';
    const header = `哈基随笔共 ${res.counts.all} 条（待启动 ${res.counts.pending} / 讨论中 ${res.counts.discussing} / 已转化 ${res.counts.done} / 已归档 ${res.counts.archived}）${shadowNote}，本次匹配 ${res.notes.length} 条：`;
    if (res.notes.length === 0) {
      return textResult(`${header}\n（暂无匹配随笔）`);
    }
    const lines = res.notes.map((n) => {
      const pin = n.shadowPinned ? '[影子置顶]' : n.pinned ? '[置顶]' : '';
      const ws = n.workspace ? `[${n.workspace}]` : '';
      const isSuperseded = Boolean(n.linkedMemoryId && supersededBy.has(n.linkedMemoryId));
      const link = n.linkedMemoryId ? `[🔗${n.linkedMemoryId}${isSuperseded ? '·记忆已更新' : ''}]` : '';
      const preview = (n.body || '').replace(/\s+/g, ' ').trim().slice(0, 72);
      const statusBadge = n.shadowPinned ? '' : `[${STATUS_LABELS[n.status] || n.status}]`;
      return `- ${pin}[${n.id}]${statusBadge}${ws}${link} ${n.title}${preview ? ` — ${preview}` : ''}`;
    });
    return textResult(`${header}\n${lines.join('\n')}`);
  }

  if (name === 'scratchpad_update') {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) {
      return textResult('缺少必填参数 id', true);
    }
    if (args.delete === true) {
      const removed = deleteNote(dataDir, id);
      return removed ? textResult(`已删除哈基随笔：${id}`) : textResult(`未找到要删除的随笔：${id}`, true);
    }
    const updated = updateNote(dataDir, id, {
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(args.body !== undefined ? { body: args.body } : {}),
      ...(args.appendBody !== undefined ? { appendBody: args.appendBody } : {}),
      ...(args.status !== undefined ? { status: args.status } : {}),
      ...(args.workspace !== undefined ? { workspace: args.workspace } : {}),
      ...(args.tags !== undefined ? { tags: args.tags } : {}),
      ...(args.pinned !== undefined ? { pinned: args.pinned } : {}),
      ...(args.shadowPinned !== undefined ? { shadowPinned: args.shadowPinned } : {}),
      ...(args.linkedMemoryId !== undefined ? { linkedMemoryId: args.linkedMemoryId } : {}),
    });
    if (updated.shadowPinned) return textResult(`已更新哈基随笔 ${updated.id}（影子置顶 · 不计待办）。`);
    const statusDesc = `状态：${STATUS_LABELS[updated.status] || updated.status}`;
    const linkStr = updated.linkedMemoryId ? `｜关联记忆：${updated.linkedMemoryId}` : '';
    return textResult(`已更新哈基随笔 ${updated.id}：【${updated.title}】（${statusDesc}${linkStr}）`);
  }

  if (name === 'scratchpad_ui_list') {
    // 1. 无锁轻量指纹短路：仅 stat 目录/文件元数据，命中 ifNoneMatch 立刻返回（零写锁、零正文解析）
    const ifNoneMatch = typeof args.ifNoneMatch === 'string' ? args.ifNoneMatch.trim() : '';
    const fastRevision = viewRevision(dataDir, args);
    // 上次读忙或分片残缺时，即使文件指纹未变，也要再核对一次。
    if (ifNoneMatch && ifNoneMatch === fastRevision && !memoryCache.pruneIncomplete && !memoryCache.linkState.incomplete) {
      const unchanged = { unchanged: true, revision: fastRevision };
      return appResult(JSON.stringify(unchanged), unchanged);
    }

    // 2. 指纹未命中：仅在记忆账本或笔记有变动时才检查遗忘清理
    const { pruned } = syncMemoryIfChanged(dataDir);
    const projects = getCachedProjects();
    const { supersededBy } = getCachedMemoryLinkState();
    const revision = pruned.length > 0 ? viewRevision(dataDir, args) : fastRevision;

    const isArchivedQuery = args.status === 'archived';
    const hasSearchQuery = typeof args.query === 'string' && args.query.trim().length > 0;
    const offset = Number.isSafeInteger(args.offset) && args.offset > 0 ? args.offset : 0;
    const rawLimit = Number.isSafeInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, MAX_UI_PAGE_SIZE) : 0;

    if (isArchivedQuery) {
      const limit = rawLimit || ARCHIVE_PAGE_SIZE;
      const snap = listNotes(dataDir, {
        status: 'archived',
        query: args.query,
        workspace: args.workspace,
        includeShadow: false,
        offset,
        limit,
      });
      snap.notes = annotateNotesWithMemory(snap.notes, supersededBy);
      snap.workspaces = mergeWorkspaces(snap.workspaces, projects);
      snap.revision = revision;
      snap.archivedPage = true;
      snap.offset = offset;
      snap.limit = limit;
      snap.archivedTotal = snap.total;
      snap.archivedHasMore = snap.hasMore;
      if (pruned.length > 0) snap.prunedLinked = pruned;
      return appResult(JSON.stringify(snap), snap);
    }

    // 主列表默认省略 archived（除非显式 includeArchived=true 或带关键词检索）
    const excludeArchived = args.includeArchived !== true && !hasSearchQuery;
    const snap = listNotes(dataDir, {
      status: args.status,
      query: args.query,
      workspace: args.workspace,
      includeShadow: true,
      excludeArchived,
      ...(offset > 0 ? { offset } : {}),
      ...(rawLimit > 0 ? { limit: rawLimit } : {}),
    });
    snap.notes = annotateNotesWithMemory(snap.notes, supersededBy);
    snap.workspaces = mergeWorkspaces(snap.workspaces, projects);
    snap.revision = revision;
    snap.archivedOmitted = excludeArchived && snap.counts.archived > 0;
    snap.archivedTotal = snap.counts.archived;
    snap.archivedHasMore = snap.archivedOmitted;
    if (pruned.length > 0) {
      snap.prunedLinked = pruned;
    }
    return appResult(JSON.stringify(snap), snap);
  }

  if (name === 'scratchpad_ui_save') {
    const hasId = typeof args.id === 'string' && args.id.trim();
    const note = hasId
      ? withNotesLock(dataDir, () => {
          const id = args.id.trim();
          const changingPin = args.pinned !== undefined || args.shadowPinned !== undefined;
          if (Object.hasOwn(args, 'expectedFields')) {
            const base = args.expectedFields;
            if (!base || Array.isArray(base)) throw new NoteError('原始字段格式无效。');
            const current = getNote(dataDir, id);
            if (!current) throw new NoteError('未找到随笔。请先复制草稿。');
            for (const [field, value] of Object.entries(base)) {
              // 置顶在 updateLocked 中成对严格核对，不能逐字段接受部分重合。
              if (changingPin && (field === 'pinned' || field === 'shadowPinned')) continue;
              if (!Object.hasOwn(current, field) || !Object.hasOwn(args, field)) throw new NoteError('原始字段无效。');
              const actual = JSON.stringify(current[field]);
              if (actual !== JSON.stringify(value) && actual !== JSON.stringify(args[field])) {
                throw new NoteError('同一字段已被其他编辑更新。请复制当前草稿，重新打开随笔后合并。');
              }
            }
          }
          return updateNote(dataDir, id, {
            ...(changingPin ? { expectedPins: args.expectedFields } : {}),
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.body !== undefined ? { body: args.body } : {}),
            ...(args.status !== undefined ? { status: args.status } : {}),
            ...(args.workspace !== undefined ? { workspace: args.workspace } : {}),
            ...(args.tags !== undefined ? { tags: args.tags } : {}),
            ...(args.pinned !== undefined ? { pinned: args.pinned } : {}),
            ...(args.shadowPinned !== undefined ? { shadowPinned: args.shadowPinned } : {}),
            ...(args.linkedMemoryId !== undefined ? { linkedMemoryId: args.linkedMemoryId } : {}),
            ...(args.source !== undefined ? { source: args.source } : {}),
          });
        })
      : createNote(dataDir, {
          title: args.title || '未命名随笔',
          body: args.body || '',
          status: args.status || 'pending',
          workspace: args.workspace || '',
          tags: args.tags || [],
          pinned: Boolean(args.pinned),
          shadowPinned: Boolean(args.shadowPinned),
          linkedMemoryId: args.linkedMemoryId || '',
          source: args.source || 'user',
        });
    return committedUiResult(dataDir, { note });
  }

  if (name === 'scratchpad_ui_delete') {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    const deleted = id ? deleteNote(dataDir, id, args.expectedUpdatedAt) : false;
    return committedUiResult(dataDir, { deleted, id });
  }

  return textResult(`未知工具：${name}`, true);
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      return sendResult(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {}, resources: {} },
        serverInfo: SERVER_INFO,
      });
    }

    if (method === 'ping') {
      return sendResult(id, {});
    }

    if (method === 'tools/list') {
      return sendResult(id, { tools: TOOLS });
    }

    if (method === 'tools/call') {
      const result = handleToolCall(
        params?.name,
        params && Object.hasOwn(params, 'arguments') ? params.arguments : {}
      );
      return sendResult(id, result);
    }

    if (method === 'resources/list') {
      return sendResult(id, {
        resources: [
          {
            uri: APP_URI,
            name: '哈基随笔',
            description: 'Antigravity 轻量侧边栏灵感与延后待办暂存本',
            mimeType: APP_MIME,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri !== APP_URI) {
        return sendError(id, -32602, '未知资源 URI。');
      }
      return sendResult(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME,
            text: readAppHtml(),
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
    }

    return sendError(id, -32601, '未知方法。');
  } catch (err) {
    if (method === 'tools/call') {
      return sendResult(
        id,
        textResult(err instanceof NoteError ? err.message : '操作失败，请检查数据目录并重试。', true)
      );
    }
    return sendError(id, -32603, method === 'resources/read' ? '面板读取失败，请确认已构建 UI。' : '请求处理失败。');
  }
}

function dispatchLine(line) {
  if (!line.trim()) return;
  try {
    handleMessage(JSON.parse(line));
  } catch {
    sendError(null, -32700, 'JSON 格式无效。');
  }
}

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
let fragments = [];
let length = 0;
let discard = false;
process.stdin.on('data', (chunk) => {
  let start = 0;
  while (start < chunk.length) {
    const lf = chunk.indexOf(10, start);
    const end = lf < 0 ? chunk.length : lf;
    if (!discard) {
      length += end - start;
      if (length > MAX_FRAME_BYTES) {
        fragments = [];
        discard = true;
        sendError(null, -32600, '请求超过 16 MiB 限制。');
      } else if (end > start) {
        fragments.push(chunk.subarray(start, end));
      }
    }
    if (lf < 0) break;
    if (!discard) dispatchLine(Buffer.concat(fragments, length).toString('utf8'));
    fragments = [];
    length = 0;
    discard = false;
    start = lf + 1;
  }
});
process.stdin.on('end', () => {
  if (!discard && length) dispatchLine(Buffer.concat(fragments, length).toString('utf8'));
});
process.stdin.on('error', () => process.exit(1));
process.stdout.on('error', (err) => process.exit(err.code === 'EPIPE' ? 0 : 1));
