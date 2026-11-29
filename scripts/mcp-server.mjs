#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  VALID_STATUSES,
  createNote,
  deleteNote,
  discoverAntigravityProjects,
  ensureStore,
  getDataDir,
  getNote,
  listNotes,
  mergeWorkspaces,
  updateNote,
} from '../lib/store.mjs';
import { syncForgottenLinkedNotes } from '../lib/memory-link.mjs';

const APP_URI = 'ui://agy-scratchpad/app.html';
const APP_MIME = 'text/html;profile=mcp-app';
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
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return pkg.version || '0.1.0';
  } catch {
    return '0.1.0';
  }
})();

/**
 * 读取单文件自包含 MCP App HTML（支持 AGY_SCRATCHPAD_APP_HTML 覆盖便于热调试）。
 * @returns {string}
 */
function readAppHtml() {
  const overridePath = process.env.AGY_SCRATCHPAD_APP_HTML?.trim();
  const targetPath = overridePath ? path.resolve(overridePath) : DEFAULT_APP_HTML_PATH;
  if (!fs.existsSync(targetPath)) {
    throw new Error(`未找到哈基随笔面板 HTML：${targetPath}（请先运行 npm run build:ui）`);
  }
  return fs.readFileSync(targetPath, 'utf8');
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

/**
 * 向 stdout 写出一行 JSON-RPC 响应。
 * @param {string|number} id
 * @param {unknown} result
 */
function sendResult(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

/**
 * 向 stdout 写出一行 JSON-RPC 错误。
 * @param {string|number} id
 * @param {number} code
 * @param {string} message
 */
function sendError(id, code, message) {
  process.stdout.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: { code, message },
    }) + '\n'
  );
}

/**
 * 构造纯文本工具返回。
 * @param {string} text
 * @param {boolean} [isError]
 */
function textResult(text, isError = false) {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * 构造 MCP App 结构化返回。
 * @param {string} text
 * @param {object} structuredContent
 */
function appResult(text, structuredContent) {
  return {
    content: [{ type: 'text', text }],
    structuredContent,
  };
}

/**
 * 处理单次工具调用。
 * @param {string} name
 * @param {object} args
 */
function handleToolCall(name, args = {}) {
  const dataDir = getDataDir();
  ensureStore(dataDir);

  if (name === 'scratchpad_open') {
    const { pruned } = syncForgottenLinkedNotes(dataDir);
    // 面板端自行按 initialStatus/initialQuery 过滤，确保跨 Tab 常驻的影子折叠条始终有全量数据
    const snap = listNotes(dataDir, {
      includeShadow: true,
    });
    snap.workspaces = mergeWorkspaces(snap.workspaces, discoverAntigravityProjects());
    const initialQuery = typeof args.query === 'string' ? args.query.trim() : '';
    const initialNoteId = typeof args.noteId === 'string' ? args.noteId.trim() : '';
    let initialStatus = 'pending';
    if (args.status === 'all' || VALID_STATUSES.includes(args.status)) {
      initialStatus = args.status;
    } else if (initialNoteId) {
      const targetNote = snap.notes.find((n) => n.id === initialNoteId);
      if (targetNote && !targetNote.shadowPinned && VALID_STATUSES.includes(targetNote.status)) {
        initialStatus = targetNote.status;
      }
    }
    const snapBytes = Buffer.byteLength(JSON.stringify(snap), 'utf8');
    const structured = {
      initialStatus,
      initialQuery,
      initialNoteId,
      counts: snap.counts,
      ...(pruned.length > 0 ? { prunedLinked: pruned } : {}),
      ...(snapBytes <= 200 * 1024 ? { initialSnapshot: snap } : {}),
    };
    const shadowPart = snap.counts.shadow > 0 ? `｜影子 ${snap.counts.shadow} 条` : '';
    const prunedPart = pruned.length > 0 ? `｜已同步清理 ${pruned.length} 条已遗忘关联随笔` : '';
    return appResult(
      `已打开哈基随笔面板（共 ${snap.counts.all} 条｜待启动 ${snap.counts.pending} 条｜讨论中 ${snap.counts.discussing} 条${shadowPart}${prunedPart}）`,
      structured
    );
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
    const tagStr = note.tags.length ? `｜标签：${note.tags.join(', ')}` : '';
    const wsStr = note.workspace ? `｜项目：${note.workspace}` : '';
    const linkStr = note.linkedMemoryId ? `｜关联记忆：${note.linkedMemoryId}` : '';
    const statusDesc = note.shadowPinned ? '影子置顶 · 不计待办' : `状态：${STATUS_LABELS[note.status] || note.status}`;
    return textResult(
      `已记入哈基随笔 ${note.id}：【${note.title}】（${statusDesc}${wsStr}${tagStr}${linkStr}）`
    );
  }

  if (name === 'scratchpad_list') {
    const { pruned } = syncForgottenLinkedNotes(dataDir);
    const prunedNotice = pruned.length > 0
      ? `\n（已自动同步删除 ${pruned.length} 条哈基秘书已遗忘的关联随笔：${pruned.map((p) => p.title).join('、')}）`
      : '';

    if (typeof args.id === 'string' && args.id.trim()) {
      const note = getNote(dataDir, args.id.trim());
      if (!note) {
        return textResult(`未找到随笔：${args.id}${prunedNotice}`, true);
      }
      const statusText = note.shadowPinned
        ? '影子置顶（不计待办）'
        : `${STATUS_LABELS[note.status] || note.status}${note.pinned ? '｜已置顶' : ''}`;
      const header = [
        `[${note.id}] ${note.title}`,
        `状态：${statusText}${note.workspace ? `｜项目：${note.workspace}` : ''}${note.linkedMemoryId ? `｜关联记忆：${note.linkedMemoryId}` : ''}`,
        note.tags.length ? `标签：${note.tags.join(', ')}` : '',
        `更新于：${note.updatedAt}`,
      ]
        .filter(Boolean)
        .join('\n');
      return textResult(`${header}\n\n${note.body || '（暂无正文）'}${prunedNotice}`);
    }

    const includeShadow = Boolean(args.includeShadow);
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
      return textResult(`${header}\n（暂无匹配随笔）${prunedNotice}`);
    }
    const lines = res.notes.map((n) => {
      const pin = n.shadowPinned ? '[影子置顶]' : n.pinned ? '[置顶]' : '';
      const ws = n.workspace ? `[${n.workspace}]` : '';
      const link = n.linkedMemoryId ? `[🔗${n.linkedMemoryId}]` : '';
      const preview = (n.body || '').replace(/\s+/g, ' ').trim().slice(0, 72);
      const statusBadge = n.shadowPinned ? '' : `[${STATUS_LABELS[n.status] || n.status}]`;
      return `- ${pin}[${n.id}]${statusBadge}${ws}${link} ${n.title}${preview ? ` — ${preview}` : ''}`;
    });
    return textResult(`${header}\n${lines.join('\n')}${prunedNotice}`);
  }

  if (name === 'scratchpad_update') {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) {
      return textResult('缺少必填参数 id', true);
    }
    if (args.delete === true) {
      const removed = deleteNote(dataDir, id);
      return removed
        ? textResult(`已删除哈基随笔：${id}`)
        : textResult(`未找到要删除的随笔：${id}`, true);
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
    const statusDesc = updated.shadowPinned ? '影子置顶 · 不计待办' : `状态：${STATUS_LABELS[updated.status] || updated.status}`;
    const linkStr = updated.linkedMemoryId ? `｜关联记忆：${updated.linkedMemoryId}` : '';
    return textResult(
      `已更新哈基随笔 ${updated.id}：【${updated.title}】（${statusDesc}${linkStr}）`
    );
  }

  if (name === 'scratchpad_ui_list') {
    const { pruned } = syncForgottenLinkedNotes(dataDir);
    const snap = listNotes(dataDir, {
      status: args.status,
      query: args.query,
      workspace: args.workspace,
      includeShadow: true,
    });
    snap.workspaces = mergeWorkspaces(snap.workspaces, discoverAntigravityProjects());
    if (pruned.length > 0) {
      snap.prunedLinked = pruned;
    }
    return appResult(JSON.stringify(snap), snap);
  }

  if (name === 'scratchpad_ui_save') {
    const hasId = typeof args.id === 'string' && args.id.trim();
    const note = hasId
      ? updateNote(dataDir, args.id.trim(), {
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.body !== undefined ? { body: args.body } : {}),
          ...(args.status !== undefined ? { status: args.status } : {}),
          ...(args.workspace !== undefined ? { workspace: args.workspace } : {}),
          ...(args.tags !== undefined ? { tags: args.tags } : {}),
          ...(args.pinned !== undefined ? { pinned: args.pinned } : {}),
          ...(args.shadowPinned !== undefined ? { shadowPinned: args.shadowPinned } : {}),
          ...(args.linkedMemoryId !== undefined ? { linkedMemoryId: args.linkedMemoryId } : {}),
          ...(args.source !== undefined ? { source: args.source } : {}),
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
    const meta = listNotes(dataDir, { includeShadow: true });
    const workspaces = mergeWorkspaces(meta.workspaces, discoverAntigravityProjects());
    const payload = { note, counts: meta.counts, workspaces };
    return appResult(JSON.stringify(payload), payload);
  }

  if (name === 'scratchpad_ui_delete') {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    const deleted = id ? deleteNote(dataDir, id) : false;
    const meta = listNotes(dataDir, { includeShadow: true });
    const workspaces = mergeWorkspaces(meta.workspaces, discoverAntigravityProjects());
    const payload = { deleted, id, counts: meta.counts, workspaces };
    return appResult(JSON.stringify(payload), payload);
  }

  return textResult(`未知工具：${name}`, true);
}

/**
 * 处理单条 JSON-RPC 请求或通知。
 * @param {object} msg
 */
function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // JSON-RPC notification 不回包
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
      const result = handleToolCall(params?.name, params?.arguments || {});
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
        return sendError(id, -32602, `未知资源 URI：${uri || ''}`);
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

    return sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (method === 'tools/call') {
      return sendResult(id, textResult(`执行失败：${err?.message || err}`, true));
    }
    return sendError(id, -32603, err?.message || String(err));
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handleMessage(JSON.parse(trimmed));
  } catch (err) {
    process.stderr.write(`[agy-scratchpad:mcp] JSON 解析失败: ${err?.message || err}\n`);
  }
});
