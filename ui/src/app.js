import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from './mcp-bridge.js';

const ARCHIVE_PAGE_SIZE = 20;

const STATUS_TABS = [
  { id: 'all', label: '全部' },
  { id: 'pending', label: '待启动' },
  { id: 'discussing', label: '讨论中' },
  { id: 'done', label: '已转化' },
  { id: 'archived', label: '已归档' },
];

const STATUS_LABELS = {
  pending: '待启动',
  discussing: '讨论中',
  done: '已转化',
  archived: '已归档',
};

const DEFAULT_TITLES = new Set(['新随笔', '未命名随笔']);

const state = {
  notes: [],
  counts: { all: 0, pending: 0, discussing: 0, done: 0, archived: 0, shadow: 0 },
  workspaces: [],
  statusFilter: 'pending',
  query: '',
  selectedId: '',
  shadowExpanded: false,
  editingNoteIds: new Set(),
  newlyCreatedEditIds: new Set(),
  confirmDelete: null,
  loading: true,
  saveStates: new Map(),
  error: '',
  canSendMessage: false,
  hydratedFromToolResult: false,
  wsDropdownOpen: false,
  wsDropdownShowAll: false,
  contextMenu: null,
  toast: '',
  toastTimer: null,
  saveTimer: null,
  fallbackTimer: null,
  lastRevision: '',
  autoSyncInFlight: false,
  autoSyncTimer: null,
  focusSyncTimer: null,
  archivedOmitted: false,
  archivedHasMore: false,
  archivedTotal: 0,
  archivedLoading: false,
  archivedLoadedQuery: '',
  archivedStale: false,
  searchTimer: null,
};

const app = new App({ name: 'agy-scratchpad', version: '0.2.6' }, {});

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatShortTime(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) {
    return `${s.slice(5, 10)} ${s.slice(11, 16)}`;
  }
  return s.slice(0, 16);
}

function extractPayload(res) {
  if (!res) return null;
  if (res.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent;
  }
  const text = res.content?.[0]?.text;
  if (typeof text === 'string' && text.trim().startsWith('{')) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  return null;
}

function showToast(msg) {
  state.toast = msg;
  if (state.toastTimer) clearTimeout(state.toastTimer);
  renderToast();
  state.toastTimer = setTimeout(() => {
    state.toast = '';
    renderToast();
  }, 2400);
}

function applyHostCtx(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function matchesSearchQuery(note, tokens) {
  if (tokens.length === 0) return true;
  const hay = [note.title, note.body, note.workspace, ...(note.tags || [])].join('\n').toLowerCase();
  for (const tok of tokens) {
    if (!hay.includes(tok)) return false;
  }
  return true;
}

function getQueryTokens() {
  const q = state.query.trim().toLowerCase();
  return q ? q.split(/\s+/).filter(Boolean) : [];
}

function getFilteredRegularNotes() {
  const tokens = getQueryTokens();
  return state.notes.filter((n) => {
    if (n.shadowPinned) return false;
    if (state.statusFilter !== 'all' && n.status !== state.statusFilter) return false;
    return matchesSearchQuery(n, tokens);
  });
}

function getFilteredShadowNotes() {
  const tokens = getQueryTokens();
  return state.notes.filter((n) => Boolean(n.shadowPinned) && matchesSearchQuery(n, tokens));
}

function getSelectedNote() {
  return state.notes.find((n) => n.id === state.selectedId) || null;
}

function isNoteEditing(id) {
  return Boolean(id && state.editingNoteIds.has(id));
}

async function finishEditingNote(id) {
  if (!id) return;
  await flushPendingSave();
  state.editingNoteIds.delete(id);
  state.newlyCreatedEditIds.delete(id);
  if (id === state.selectedId) {
    renderEditor();
  }
}

function getTitleInputValue(title) {
  const clean = typeof title === 'string' ? title.trim() : '';
  return !clean || DEFAULT_TITLES.has(clean) ? '' : title;
}

function collectWorkspaces() {
  const wsSet = new Set();
  for (const ws of state.workspaces) {
    if (typeof ws === 'string' && ws.trim()) wsSet.add(ws.trim());
  }
  for (const note of state.notes) {
    if (typeof note.workspace === 'string' && note.workspace.trim()) {
      wsSet.add(note.workspace.trim());
    }
  }
  return Array.from(wsSet).sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

function sortNotesInPlace() {
  state.notes.sort((a, b) => {
    if (Boolean(a.shadowPinned) !== Boolean(b.shadowPinned)) return a.shadowPinned ? 1 : -1;
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return String(b.updatedAt).localeCompare(String(a.updatedAt));
  });
}

function parseTagsInput(raw) {
  return String(raw ?? '')
    .split(/[,，、]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function getLoadedArchivedCount() {
  return state.notes.filter((n) => !n.shadowPinned && n.status === 'archived').length;
}

function needsArchivedLoad() {
  const total = getArchivedCount();
  if (total <= 0) return false;
  if (state.archivedStale) return true;
  if (!state.archivedOmitted && !state.archivedHasMore) return false;
  return getLoadedArchivedCount() < total;
}

/**
 * 极轻量且转义安全的 Markdown 渲染器（零外部依赖）。
 * @param {string} md
 * @returns {string}
 */
function renderMarkdownSafe(md) {
  const lines = String(md ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inCode = false;
  let codeBuf = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
  };

  const inline = (text) => {
    let s = escapeHtml(text);
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    return s;
  };

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      closeList();
      if (!inCode) {
        inCode = true;
        codeBuf = [];
      } else {
        inCode = false;
        out.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      continue;
    }
    if (/^---+$/.test(trimmed)) {
      closeList();
      out.push('<hr />');
      continue;
    }
    const hMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      closeList();
      const lvl = hMatch[1].length;
      out.push(`<h${lvl}>${inline(hMatch[2])}</h${lvl}>`);
      continue;
    }
    if (trimmed.startsWith('> ')) {
      closeList();
      out.push(`<blockquote>${inline(trimmed.slice(2))}</blockquote>`);
      continue;
    }
    const liMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (liMatch) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      out.push(`<li>${inline(liMatch[1])}</li>`);
      continue;
    }
    closeList();
    out.push(`<p>${inline(trimmed)}</p>`);
  }
  closeList();
  if (inCode) {
    out.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
  }
  return out.join('') || '<p style="color:var(--fg-3)">（暂无内容）</p>';
}

const dirtyFields = new Map();
const displayedValues = new WeakMap();

let saveTask = null;
let readEpoch = 0;
let busyAction = false;

function editorFocused() {
  const active = document.activeElement;
  return (
    active &&
    document.getElementById('editor-pane')?.contains(active) &&
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)
  );
}

function applySnapshot(snap, protectFocus = false) {
  if (!Array.isArray(snap?.notes)) return;
  const local = new Map(state.notes.map((n) => [n.id, n]));
  const keep = new Set(dirtyFields.keys());
  if (protectFocus && editorFocused() && state.selectedId) keep.add(state.selectedId);
  const incoming = new Map(snap.notes.map((n) => [n.id, n]));

  // 若主快照省略了 archived 条目，保留本地已分页加载的归档随笔，避免轮询清空归档视图
  const incomingArchivedCount = Number.isSafeInteger(snap.counts?.archived) ? snap.counts.archived : getArchivedCount();
  if (snap.archivedOmitted && incomingArchivedCount > 0) {
    for (const [id, note] of local) {
      if (!note.shadowPinned && note.status === 'archived' && !incoming.has(id)) {
        incoming.set(id, note);
      }
    }
    if (
      (state.counts.archived !== undefined && snap.counts?.archived !== state.counts.archived) ||
      (state.lastRevision && snap.revision && state.lastRevision !== snap.revision)
    ) {
      state.archivedStale = true;
    }
  }

  let skippedCurrent = false;
  for (const [id, note] of local) {
    if (keep.has(id)) {
      if (JSON.stringify(incoming.get(id)) !== JSON.stringify(note)) skippedCurrent = true;
      incoming.set(id, note);
    } else if (incoming.get(id)?.updatedAt !== note.updatedAt) {
      state.saveStates.delete(id);
    }
  }
  state.notes = [...incoming.values()];
  sortNotesInPlace();
  if (snap.counts) state.counts = snap.counts;
  if (Array.isArray(snap.workspaces)) state.workspaces = snap.workspaces;
  if (snap.archivedOmitted) {
    state.archivedTotal = Number.isSafeInteger(snap.archivedTotal) ? snap.archivedTotal : getArchivedCount();
    const loadedArch = getLoadedArchivedCount();
    state.archivedHasMore = loadedArch < state.archivedTotal;
    state.archivedOmitted = state.archivedHasMore;
  } else {
    state.archivedOmitted = false;
    state.archivedHasMore = Boolean(snap.archivedHasMore);
    state.archivedTotal = Number.isSafeInteger(snap.archivedTotal) ? snap.archivedTotal : getArchivedCount();
    state.archivedStale = false;
  }
  state.lastRevision = skippedCurrent ? '' : snap.revision || '';
  state.loading = false;
  state.error = '';
  reconcileStatusFilter();
  const previousId = state.selectedId;
  if (!getSelectedNote()) {
    state.selectedId = getFilteredRegularNotes()[0]?.id || state.notes.find((n) => !n.shadowPinned)?.id || '';
    state.confirmDelete = null;
    state.wsDropdownOpen = false;
  }
  if (getSelectedNote()?.shadowPinned) state.shadowExpanded = true;
  if (state.selectedId === previousId && keep.has(previousId) && local.has(previousId)) {
    renderTopbarSub();
    renderStatusTabs();
    renderNoteList();
  } else {
    renderAll();
  }
}

async function loadArchivedPage(offset = 0, append = false) {
  if (state.archivedLoading) return;
  state.archivedLoading = true;
  renderNoteList();
  const q = state.query.trim();
  try {
    const args = {
      status: 'archived',
      offset,
      limit: ARCHIVE_PAGE_SIZE,
      ...(q ? { query: q } : {}),
    };
    const payload = await callUi('scratchpad_ui_list', args);
    const keep = new Set(dirtyFields.keys());
    if (editorFocused() && state.selectedId) keep.add(state.selectedId);
    const nextNotes = append
      ? [...state.notes]
      : state.notes.filter((n) => n.shadowPinned || n.status !== 'archived' || keep.has(n.id));
    const existingIds = new Set(nextNotes.map((n) => n.id));
    for (const item of payload.notes || []) {
      if (keep.has(item.id)) continue;
      if (existingIds.has(item.id)) {
        const idx = nextNotes.findIndex((n) => n.id === item.id);
        if (idx >= 0) nextNotes[idx] = item;
      } else {
        nextNotes.push(item);
        existingIds.add(item.id);
      }
    }
    state.notes = nextNotes;
    sortNotesInPlace();
    if (payload.counts) state.counts = payload.counts;
    if (Array.isArray(payload.workspaces)) state.workspaces = payload.workspaces;
    state.archivedTotal = Number.isSafeInteger(payload.archivedTotal)
      ? payload.archivedTotal
      : Number.isSafeInteger(payload.total)
        ? payload.total
        : getArchivedCount();
    state.archivedHasMore = Boolean(payload.archivedHasMore ?? payload.hasMore);
    state.archivedOmitted = state.archivedHasMore;
    state.archivedLoadedQuery = q;
    state.archivedStale = false;
    reconcileStatusFilter();
    if (!getSelectedNote() && state.statusFilter === 'archived') {
      state.selectedId = getFilteredRegularNotes()[0]?.id || '';
    }
    notifyPrunedLinked(payload.prunedLinked);
  } catch (err) {
    showToast(err?.message || '加载已归档随笔失败，请重试。');
  } finally {
    state.archivedLoading = false;
    renderTopbarSub();
    renderStatusTabs();
    renderNoteList();
    renderEditor();
  }
}

function invalidateSnapshot() {
  readEpoch++;
  state.lastRevision = '';
}

function notifyPrunedLinked(prunedLinked) {
  if (Array.isArray(prunedLinked) && prunedLinked.length > 0) {
    showToast(`已同步清理 ${prunedLinked.length} 条哈基秘书已遗忘的关联随笔`);
  }
}

async function callUi(name, args) {
  let res;
  try {
    res = await app.callServerTool({ name, arguments: args });
  } catch (err) {
    throw new Error(err?.message || '宿主连接失败，请重试。');
  }
  if (res?.isError) {
    const serverMsg = res.content?.[0]?.text;
    throw new Error(serverMsg || '操作未获确认，请重试。');
  }
  const payload = extractPayload(res);
  if (!payload) throw new Error('未收到有效回复，请重试。');
  return payload;
}

async function fetchList(showLoading = false, retryLeft = 1) {
  const ticket = ++readEpoch;
  if (showLoading) {
    state.error = '';
    if (!state.notes.length) state.loading = true;
    renderAll();
  }
  try {
    const payload = await callUi('scratchpad_ui_list', {});
    if (ticket !== readEpoch) return;
    applySnapshot(payload, true);
    notifyPrunedLinked(payload.prunedLinked);
  } catch (err) {
    if (ticket !== readEpoch) return;
    if (retryLeft > 0) {
      setTimeout(() => {
        if (ticket === readEpoch) fetchList(false, retryLeft - 1);
      }, 500);
      return;
    }
    state.loading = false;
    if (state.notes.length) {
      showToast(err?.message || '刷新失败，可继续编辑当前随笔。');
    } else {
      state.error = err?.message || '读取随笔列表失败，请重试。';
      renderAll();
    }
  }
}

async function syncIfChanged(reason = 'poll') {
  if (state.loading || state.autoSyncInFlight || busyAction) return;
  if (reason === 'poll' && document.visibilityState !== 'visible') return;
  state.autoSyncInFlight = true;
  const ticket = ++readEpoch;
  try {
    const payload = await callUi('scratchpad_ui_list', state.lastRevision ? { ifNoneMatch: state.lastRevision } : {});
    if (ticket !== readEpoch || payload.unchanged) return;
    const previousIds = new Set(state.notes.map((n) => n.id));
    const added = (payload.notes || []).filter((n) => !previousIds.has(n.id)).length;
    applySnapshot(payload, true);
    if (added && previousIds.size) showToast(`已同步 ${added} 条新随笔`);
    notifyPrunedLinked(payload.prunedLinked);
  } catch {
    // 自动轮询失败不打扰用户当前输入
  } finally {
    state.autoSyncInFlight = false;
  }
}

function clearSaveTimer() {
  if (state.saveTimer !== null) clearTimeout(state.saveTimer);
  state.saveTimer = null;
}

async function drainSaves() {
  let ok = true;
  while (dirtyFields.size) {
    // 已失败的稿件等本卡再编辑、主动重试或关闭前刷盘，切卡不重发。
    const id = [...dirtyFields.keys()].find(key => state.saveStates.get(key)?.phase !== 'failed');
    if (!id) break;
    const note = state.notes.find((n) => n.id === id);
    if (!note) {
      dirtyFields.delete(id);
      state.saveStates.delete(id);
      continue;
    }
    const edits = dirtyFields.get(id);
    const sent = { ...edits.values };
    const expectedFields = { ...edits.original };
    setSaveState(id, 'saving');
    invalidateSnapshot();
    try {
      const payload = await callUi('scratchpad_ui_save', { id, ...sent, expectedFields });
      if (payload.note?.id !== id) throw new Error('保存未获确认。');
      for (const [key, value] of Object.entries(sent)) {
        const input = id === state.selectedId && document.getElementById('note-' + key);
        if (input) displayedValues.set(input, payload.note[key]);
        if (edits.values[key] === value) {
          delete edits.values[key];
          delete edits.original[key];
        } else {
          edits.original[key] = payload.note[key];
        }
      }
      Object.assign(note, payload.note, edits.values);
      const saved = !Object.keys(edits.values).length;
      if (saved) {
        dirtyFields.delete(id);
        setSaveState(id, 'saved', payload.note.updatedAt);
      }
      if (sent.shadowPinned && note.shadowPinned) state.shadowExpanded = true;
      if (payload.counts) state.counts = payload.counts;
      if (payload.workspaces) state.workspaces = payload.workspaces;
      reconcileStatusFilter();
      invalidateSnapshot();
      sortNotesInPlace();
      renderTopbarSub();
      renderStatusTabs();
      renderNoteList();
    } catch (err) {
      invalidateSnapshot();
      ok = false;
      if (Object.hasOwn(sent, 'pinned')) {
        // 未确认的置顶不进入本地卡片，也不跟随后续正文一起重发。
        for (const key of ['pinned', 'shadowPinned']) {
          delete edits.values[key];
          delete edits.original[key];
        }
        if (!Object.keys(edits.values).length) {
          dirtyFields.delete(id);
          state.saveStates.delete(id);
          if (id === state.selectedId) renderSaveState(note);
        }
      } else {
        setSaveState(id, 'failed');
      }
      renderNoteList();
      showToast(err?.message || '保存失败，草稿已保留。');
    }
  }
  return ok;
}

function flushPendingSave() {
  clearSaveTimer();
  if (!saveTask && !dirtyFields.size) return Promise.resolve(true);
  if (!saveTask) {
    saveTask = drainSaves().finally(() => {
      saveTask = null;
    });
  }
  return saveTask;
}

function queueSave(note, key, previousValue, immediate = false) {
  const edits = dirtyFields.get(note.id) || { values: {}, original: {} };
  edits.values[key] = note[key];
  if (!Object.hasOwn(edits.original, key)) edits.original[key] = previousValue;
  dirtyFields.set(note.id, edits);
  setSaveState(note.id, 'pending');
  renderNoteList();
  clearSaveTimer();
  if (immediate) return flushPendingSave();
  state.saveTimer = setTimeout(flushPendingSave, 400);
}

function scheduleSave(immediate = false, key) {
  const note = getSelectedNote();
  if (!note) return;
  const el = document.getElementById('note-' + key);
  if (!el) return;
  const value =
    key === 'tags'
      ? parseTagsInput(el.value)
      : key === 'title'
        ? el.value.trim() || '新随笔'
        : key === 'workspace'
          ? el.value.trim()
          : el.value;
  const previous = displayedValues.has(el) ? displayedValues.get(el) : note[key];
  note[key] = value;
  return queueSave(note, key, previous, immediate);
}

function pinState(note) {
  return { pinned: Boolean(note.pinned), shadowPinned: Boolean(note.shadowPinned) };
}

async function changeFlags(id, action, previous) {
  closeContextMenu();
  if (busyAction) return;
  const shown = state.notes.find((n) => n.id === id);
  if (!shown) return;
  const original = previous || pinState(shown);
  busyAction = true;
  try {
    await flushPendingSave();
    const note = state.notes.find((n) => n.id === id);
    if (!note) return;
    if (action === 'unlink') {
      const link = note.linkedMemoryId;
      note.linkedMemoryId = '';
      await queueSave(note, 'linkedMemoryId', link, true);
      if (!dirtyFields.has(id)) showToast('已解除与哈基秘书记忆的关联');
    } else {
      if (dirtyFields.has(id)) return showToast('请先保存或另存这张卡的草稿。');
      const values = {
        pinned: action === 'pin' && !original.pinned,
        shadowPinned: action === 'shadow' && !original.shadowPinned,
      };
      dirtyFields.set(id, { values, original });
      if (await flushPendingSave() && action === 'shadow') {
        showToast(note.shadowPinned ? '已设为影子置顶' : '已取消影子置顶');
      }
    }
    if (id === state.selectedId) renderEditor();
  } finally {
    busyAction = false;
  }
}

const unlinkMemoryFromNote = (id) => changeFlags(id, 'unlink');
const togglePinNote = (id, previous) => changeFlags(id, 'pin', previous);
const toggleShadowPinNote = (id, previous) => changeFlags(id, 'shadow', previous);

async function handleCreateNote(draft = null) {
  if (busyAction) return;
  const draftState = draft && state.saveStates.get(draft.id);
  if (draft && !draftState?.failed) return;
  if (!draft) await flushPendingSave();
  if (busyAction) return;
  busyAction = true;
  invalidateSnapshot();
  try {
    // 仅主动另存。保留影子隐私及用户字段，不带原 ID 或已遗忘的关联。
    const payload = await callUi('scratchpad_ui_save', draft ? {
      title: draft.title, body: draft.body, workspace: draft.workspace, tags: draft.tags,
      source: 'user', status: draft.status, ...pinState(draft),
    } : {
      title: '新随笔',
      body: '',
      source: 'user',
      status: ['pending', 'discussing'].includes(state.statusFilter) ? state.statusFilter : 'pending',
    });
    if (!payload.note?.id || payload.note.id === draft?.id) throw new Error('未收到保存回执。');
    // 只有这一版已另存才释放原卡草稿。回执等待期间的新输入仍留在原卡。
    if (draft && draftState.phase === 'failed' && state.saveStates.get(draft.id) === draftState) {
      Object.assign(draft, dirtyFields.get(draft.id).original);
      dirtyFields.delete(draft.id);
      state.saveStates.delete(draft.id);
    }
    state.notes.unshift(payload.note);
    sortNotesInPlace();
    if (payload.counts) state.counts = payload.counts;
    if (payload.workspaces) state.workspaces = payload.workspaces;
    state.selectedId = payload.note.id;
    if (payload.note.shadowPinned) state.shadowExpanded = true;
    state.loading = false;
    state.error = '';
    state.editingNoteIds.add(payload.note.id);
    state.newlyCreatedEditIds.add(payload.note.id);
    state.confirmDelete = null;
    state.wsDropdownOpen = false;
    closeContextMenu();
    if (['done', 'archived'].includes(state.statusFilter)) state.statusFilter = 'all';
    renderAll();
    document.getElementById('note-title')?.focus();
    document.getElementById('note-title')?.select();
    if (draft) showToast(dirtyFields.has(draft.id) ? '已另存新卡，之后的修改仍在原卡。' : '草稿已另存新卡。');
  } catch (err) {
    showToast(err?.message || '新建随笔失败，请重试。');
  } finally {
    invalidateSnapshot();
    busyAction = false;
  }
}

async function handleDeleteNote(id) {
  if (busyAction) return;
  const confirmation = state.confirmDelete;
  const flushed = await flushPendingSave();
  if (busyAction || state.selectedId !== id || state.confirmDelete !== confirmation) return;
  const version = getSelectedNote()?.updatedAt;
  state.confirmDelete = null;
  if (flushed !== true || dirtyFields.has(id)) {
    renderEditor();
    return showToast('这张卡还有未保存的修改，已取消删除。');
  }
  if (!version || (confirmation?.id === id && confirmation.updatedAt !== version)) {
    renderEditor();
    return showToast('随笔版本已变化，请刷新后重新确认。');
  }
  if (confirmation?.id !== id) {
    state.confirmDelete = { id, updatedAt: version };
    renderEditor();
    return;
  }
  busyAction = true;
  invalidateSnapshot();
  const pane = document.getElementById('editor-pane');
  pane.inert = true;
  try {
    const payload = await callUi('scratchpad_ui_delete', { id, expectedUpdatedAt: confirmation.updatedAt });
    if (payload.id !== id || payload.deleted !== true) throw new Error('删除未获确认。');
    state.saveStates.delete(id);
    state.editingNoteIds.delete(id);
    state.newlyCreatedEditIds.delete(id);
    state.notes = state.notes.filter((n) => n.id !== id);
    if (payload.counts) state.counts = payload.counts;
    reconcileStatusFilter();
    state.selectedId = getFilteredRegularNotes()[0]?.id || '';
    showToast('已删除随笔');
  } catch (err) {
    showToast(err?.message || '删除失败，随笔仍保留在面板。');
  } finally {
    pane.inert = false;
    invalidateSnapshot();
    busyAction = false;
    renderAll();
  }
}

async function copyNoteMarkdown(note) {
  const lines = [`# ${note.title || '未命名随笔'}`];
  const meta = [];
  if (note.workspace) meta.push(`项目：${note.workspace}`);
  if (note.tags?.length) meta.push(`标签：${note.tags.map((t) => `#${t}`).join(' ')}`);
  if (meta.length) lines.push(`> ${meta.join(' ｜ ')}`);
  if (note.body) lines.push(note.body);
  const text = lines.join('\n\n') + '\n';

  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
    document.body.removeChild(ta);
  }
  showToast(copied ? '已复制 Markdown 到剪贴板' : '复制受限，请手动全选正文复制');
}

async function sendToConversation(note) {
  if (!state.canSendMessage) return;
  await flushPendingSave();
  const msg = `我们接着推进这条哈基随笔（${note.id}）：\n\n标题：${note.title}\n${note.body || '（暂无补充正文）'}`;
  try {
    await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: msg }],
    });
    showToast('已发送到当前对话');
  } catch {
    showToast('发送失败，请重试。');
  }
}

function mountShell() {
  const root = document.getElementById('app');
  root.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand">
          <div class="brand-title-row">
            <h1 class="brand-title">哈基随笔 · AGY Scratchpad</h1>
          </div>
          <div class="brand-sub-row">
            <span class="brand-sub">零 Hook 跨工作区灵感暂存与延后待办</span>
            <span class="brand-meta-sep" aria-hidden="true">·</span>
            <span class="brand-meta" id="brand-sub">加载中...</span>
          </div>
        </div>
        <div class="top-actions">
          <button type="button" class="btn" id="btn-refresh">刷新</button>
          <button type="button" class="btn btn-primary" id="btn-new">+ 新建随笔</button>
        </div>
      </header>
      <div class="workspace-grid">
        <aside class="sidebar">
          <div class="sidebar-controls">
            <input type="search" id="search-input" class="search-input" placeholder="搜索标题、正文、项目或标签..." />
            <div class="status-tabs" id="status-tabs"></div>
            <button type="button" class="btn btn-danger" id="btn-failed-drafts" hidden></button>
          </div>
          <div class="note-list" id="note-list"></div>
        </aside>
        <main class="editor-pane" id="editor-pane"></main>
      </div>
    </div>
    <div id="context-menu-root"></div>
    <div id="toast-root"></div>
  `;

  document.getElementById('btn-new').addEventListener('click', () => handleCreateNote());
  document.getElementById('btn-failed-drafts').addEventListener('click', () => {
    const ids = failedDraftIds();
    if (ids.length) return selectCard(ids[(ids.indexOf(state.selectedId) + 1) % ids.length]);
  });
  document.getElementById('btn-refresh').addEventListener('click', async () => {
    if (busyAction) return;
    await flushPendingSave();
    fetchList(true);
  });
  document.getElementById('search-input').addEventListener('input', (e) => {
    state.query = e.target.value;
    renderNoteList();
    if (state.statusFilter === 'archived' && (state.archivedOmitted || state.archivedHasMore || state.archivedLoadedQuery)) {
      if (state.searchTimer) clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(() => {
        state.searchTimer = null;
        if (state.statusFilter === 'archived') loadArchivedPage(0, false);
      }, 280);
    }
  });

  document.getElementById('note-list').addEventListener('scroll', () => {
    if (state.contextMenu) closeContextMenu();
  });

  document.addEventListener('click', (e) => {
    if (state.contextMenu && !e.target.closest('.context-menu')) {
      closeContextMenu();
    }
    if (state.wsDropdownOpen && !e.target.closest('#workspace-picker')) {
      state.wsDropdownOpen = false;
      renderWorkspaceDropdown();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (state.contextMenu) closeContextMenu();
      if (state.wsDropdownOpen) {
        state.wsDropdownOpen = false;
        renderWorkspaceDropdown();
      }
    }
  });

  window.addEventListener('resize', () => {
    if (state.contextMenu) closeContextMenu();
  });
}

function setSaveState(id, phase, updatedAt) {
  const failed = phase === 'failed' || (phase !== 'saved' && Boolean(state.saveStates.get(id)?.failed));
  state.saveStates.set(id, { phase, failed, updatedAt });
  if (id === state.selectedId) renderSaveState(getSelectedNote());
}

function renderSaveState(note) {
  const hint = document.getElementById('save-hint');
  if (!hint || !note) return;
  const status = state.saveStates.get(note.id);
  const time = formatShortTime(note.updatedAt);
  const labels = { pending: '待保存...', saving: '保存中...', failed: '保存失败（草稿已保留）' };
  hint.textContent = labels[status?.phase] ||
    (status?.phase === 'saved' && status.updatedAt === note.updatedAt ? `已自动保存 ${time}` : `更新于 ${time}`);
  hint.className = status?.failed ? 'save-hint save-error' : 'save-hint';
  document.getElementById('save-recovery').hidden = !status?.failed;
}

function retryDraft(id) {
  if (state.saveStates.get(id)?.phase !== 'failed') return;
  setSaveState(id, 'pending');
  return flushPendingSave();
}

function flushBeforeClose() {
  for (const id of failedDraftIds()) {
    if (state.saveStates.get(id).phase === 'failed') setSaveState(id, 'pending');
  }
  return flushPendingSave();
}

function renderTopbarSub() {
  const el = document.getElementById('brand-sub');
  if (!el) return;
  const shadowPart = state.counts.shadow > 0 ? ` · 影子 ${state.counts.shadow} 条` : '';
  el.textContent = `共 ${state.counts.all || 0} 条 · 待启动 ${state.counts.pending || 0} 条${shadowPart}`;
}

function getArchivedCount() {
  return Number.isSafeInteger(state.counts.archived) ? state.counts.archived : 0;
}

function getVisibleStatusTabs() {
  const archivedCount = getArchivedCount();
  return STATUS_TABS.filter((t) => t.id !== 'archived' || archivedCount > 0);
}

function reconcileStatusFilter() {
  if (state.loading) return;
  if (state.statusFilter === 'archived' && getArchivedCount() === 0) {
    state.statusFilter = 'pending';
  }
}

function renderStatusTabs() {
  const el = document.getElementById('status-tabs');
  if (!el) return;
  reconcileStatusFilter();
  el.innerHTML = getVisibleStatusTabs().map((t) => {
    const active = state.statusFilter === t.id ? 'active' : '';
    const count = Number.isSafeInteger(state.counts[t.id]) ? state.counts[t.id] : 0;
    return `<button type="button" class="status-tab ${active}" data-status="${t.id}">${t.label} ${count}</button>`;
  }).join('');

  el.querySelectorAll('.status-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.statusFilter = btn.dataset.status || 'all';
      renderStatusTabs();
      renderNoteList();
      if (
        state.statusFilter === 'archived' &&
        (needsArchivedLoad() || (state.archivedLoadedQuery && state.query.trim() !== state.archivedLoadedQuery))
      ) {
        loadArchivedPage(0, false);
      }
    });
  });
}

function buildNoteCardHtml(n, isShadowCard = false) {
  const active = n.id === state.selectedId ? 'active' : '';
  const pinnedClass = isShadowCard ? 'is-shadow' : n.pinned ? 'is-pinned' : '';
  const preview = (n.body || '').replace(/\s+/g, ' ').trim() || '（空白随笔）';
  const wsBadge = n.workspace ? `<span class="badge badge-ws">${escapeHtml(n.workspace)}</span>` : '';
  const linkBadge = n.linkedMemoryId
    ? `<span class="badge badge-link" title="已与哈基秘书记忆 ${escapeHtml(n.linkedMemoryId)} 联动（哈基秘书遗忘后将自动同步删除）">🔗 哈基秘书</span>`
    : '';
  const supersededTip = n.linkedMemorySuperseded
    ? `关联记忆 ${n.linkedMemoryId} 已被新记忆 ${n.linkedMemorySupersededBy || ''} 替代${n.linkedMemorySupersededSummary ? '：' + n.linkedMemorySupersededSummary : ''}（只读提示，未自动改写随笔）`
    : '';
  const supersededBadge =
    n.linkedMemoryId && n.linkedMemorySuperseded
      ? `<span class="badge badge-superseded" title="${escapeHtml(supersededTip)}">关联记忆已更新</span>`
      : '';
  const sourceBadge = n.source === 'ai' ? '<span>AI整理</span>' : '<span>手写</span>';

  const headRight = isShadowCard
    ? ''
    : `<span class="badge badge-${escapeHtml(n.status)}">${escapeHtml(STATUS_LABELS[n.status] || n.status)}</span>`;

  const actionBtn = isShadowCard
    ? `<button type="button" class="card-pin-btn shadow-pinned" data-shadow-id="${escapeHtml(n.id)}" title="影子置顶中（常驻小抄 · 不计待办 · 对 AI 隐身），点击取消影子置顶" aria-label="取消影子置顶">👻</button>`
    : `<button type="button" class="card-pin-btn ${n.pinned ? 'pinned' : ''}" data-pin-id="${escapeHtml(n.id)}" title="${n.pinned ? '取消置顶' : '置顶此随笔'}" aria-label="${n.pinned ? '取消置顶' : '置顶此随笔'}">📌</button>`;

  return `
    <div class="note-card ${active} ${pinnedClass}" role="button" tabindex="0" data-id="${escapeHtml(n.id)}">
      <div class="note-card-head">
        <span class="note-card-title">${escapeHtml(n.title || '新随笔')}</span>
        ${state.saveStates.get(n.id)?.failed ? '<span class="badge badge-save-failed">保存失败</span>' : ''}
        ${headRight}
      </div>
      <div class="note-card-preview">${escapeHtml(preview)}</div>
      <div class="note-card-meta">
        <div class="note-card-meta-left">
          ${wsBadge}
          ${linkBadge}
          ${supersededBadge}
          ${sourceBadge}
          <span>${escapeHtml(formatShortTime(n.updatedAt))}</span>
        </div>
        ${actionBtn}
      </div>
    </div>
  `;
}

function failedDraftIds() {
  return [...dirtyFields.keys()].filter(id => state.saveStates.get(id)?.failed);
}

function renderNoteList() {
  const el = document.getElementById('note-list');
  if (!el) return;

  // 搜索、归档筛选或折叠影子抽屉时，仍可逐张找回失败稿。
  const locate = document.getElementById('btn-failed-drafts');
  const count = failedDraftIds().length;
  locate.hidden = !count;
  locate.textContent = `${count} 张卡保存失败 · ${count > 1 ? '查看下一张' : '查看草稿'}`;

  if (state.loading) {
    el.innerHTML = '<div class="empty-state">加载随笔中...</div>';
    return;
  }

  const allShadows = state.notes.filter((n) => Boolean(n.shadowPinned));
  const visibleShadows = getFilteredShadowNotes();
  const visibleRegular = getFilteredRegularNotes();
  const hasQuery = Boolean(state.query.trim());

  const showShadowDrawer = allShadows.length > 0 && (!hasQuery || visibleShadows.length > 0);
  const isShadowExpanded = state.shadowExpanded || (hasQuery && visibleShadows.length > 0);

  const showArchiveHint =
    (state.statusFilter === 'archived' && (state.archivedLoading || state.archivedHasMore || needsArchivedLoad())) ||
    (state.statusFilter === 'all' && needsArchivedLoad());

  if (!showShadowDrawer && visibleRegular.length === 0 && !showArchiveHint) {
    el.innerHTML =
      '<div class="empty-state">暂无匹配随笔<br/>点击右上角「+ 新建随笔」或直接在对话中让我帮你总结记入。</div>';
    return;
  }

  const parts = [];
  if (showShadowDrawer) {
    const countText = hasQuery ? `${visibleShadows.length}/${allShadows.length}` : `${allShadows.length}`;
    const shadowCardsHtml = isShadowExpanded
      ? `<div class="shadow-drawer-list">${visibleShadows.map((n) => buildNoteCardHtml(n, true)).join('')}</div>`
      : '';
    parts.push(`
      <section class="shadow-drawer ${isShadowExpanded ? 'expanded' : ''}" aria-label="影子置顶常驻小抄">
        <button
          type="button"
          class="shadow-drawer-header"
          id="btn-shadow-toggle"
          aria-expanded="${isShadowExpanded ? 'true' : 'false'}"
          title="影子置顶：跨状态常驻的个人小抄，不计入待办计数，且 AI 列表检索默认跳过以省 token"
        >
          <span class="shadow-drawer-left">
            <span class="shadow-arrow">${isShadowExpanded ? '▾' : '▸'}</span>
            <span>👻</span>
            <span>影子置顶</span>
            <span class="shadow-count">${countText}</span>
          </span>
          <span class="shadow-hint-tag">常驻小抄</span>
        </button>
        ${shadowCardsHtml}
      </section>
    `);
  }

  if (visibleRegular.length > 0) {
    parts.push(visibleRegular.map((n) => buildNoteCardHtml(n, false)).join(''));
  } else if (state.statusFilter === 'archived' && state.archivedLoading) {
    parts.push('<div class="empty-state empty-state-compact">正在按需加载已归档随笔...</div>');
  } else {
    const emptyText =
      hasQuery || state.statusFilter !== 'all' ? '当前筛选下暂无常规随笔' : '暂无常规随笔，可点击右上角「+ 新建随笔」';
    parts.push(`<div class="empty-state empty-state-compact">${emptyText}</div>`);
  }

  if (state.statusFilter === 'archived' && (state.archivedHasMore || needsArchivedLoad())) {
    const loadedCount = getLoadedArchivedCount();
    const totalCount = state.archivedTotal || getArchivedCount();
    const label = state.archivedLoading
      ? '加载中...'
      : loadedCount === 0
        ? `按需加载已归档（共 ${totalCount} 条）`
        : `加载更多已归档（已加载 ${loadedCount} / ${totalCount}）`;
    parts.push(`
      <div class="archive-pager">
        <button type="button" class="btn archive-load-more" id="btn-load-more-archived" ${state.archivedLoading ? 'disabled' : ''}>${escapeHtml(label)}</button>
      </div>
    `);
  } else if (state.statusFilter === 'all' && needsArchivedLoad()) {
    const unloaded = Math.max(0, getArchivedCount() - getLoadedArchivedCount());
    if (unloaded > 0) {
      parts.push(`
        <div class="archive-pager">
          <button type="button" class="btn archive-load-more" id="btn-load-more-archived" ${state.archivedLoading ? 'disabled' : ''}>
            ${state.archivedLoading ? '加载中...' : `展开已归档随笔（另有 ${unloaded} 条未加载）`}
          </button>
        </div>
      `);
    }
  }

  el.innerHTML = parts.join('');

  const loadMoreBtn = document.getElementById('btn-load-more-archived');
  if (loadMoreBtn) {
    loadMoreBtn.addEventListener('click', () => {
      const nextOffset = getLoadedArchivedCount();
      loadArchivedPage(nextOffset, nextOffset > 0);
    });
  }

  const shadowToggleBtn = document.getElementById('btn-shadow-toggle');
  if (shadowToggleBtn) {
    shadowToggleBtn.addEventListener('click', () => {
      state.shadowExpanded = !isShadowExpanded;
      renderNoteList();
    });
  }

  el.querySelectorAll('.note-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.card-pin-btn')) return;
      selectCard(card.dataset.id || '');
    });

    card.addEventListener('keydown', (e) => {
      if (e.target !== card) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectCard(card.dataset.id || '');
      }
    });

    card.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      state.contextMenu = {
        noteId: card.dataset.id || '',
        x: e.clientX,
        y: e.clientY,
      };
      renderContextMenu();
    });
  });

  el.querySelectorAll('.card-pin-btn[data-pin-id]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const pinId = btn.dataset.pinId || '';
      if (pinId) togglePinNote(pinId);
    });
  });

  el.querySelectorAll('.card-pin-btn[data-shadow-id]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const shadowId = btn.dataset.shadowId || '';
      if (shadowId) toggleShadowPinNote(shadowId);
    });
  });
}

async function selectCard(nextId, toggleEdit = false) {
  if (!nextId || (!toggleEdit && nextId === state.selectedId) || busyAction) return;
  const prevId = state.selectedId;
  await flushPendingSave();
  if (busyAction || !state.notes.some(n => n.id === nextId)) return;
  if (nextId !== prevId && state.newlyCreatedEditIds.has(prevId)) {
    state.editingNoteIds.delete(prevId);
    state.newlyCreatedEditIds.delete(prevId);
  }
  if (toggleEdit) {
    if (isNoteEditing(nextId)) {
      state.editingNoteIds.delete(nextId);
      state.newlyCreatedEditIds.delete(nextId);
    } else {
      state.editingNoteIds.add(nextId);
    }
  }
  state.selectedId = nextId;
  state.confirmDelete = null;
  state.wsDropdownOpen = false;
  renderNoteList();
  renderEditor();
}

function closeContextMenu() {
  if (!state.contextMenu) return;
  state.contextMenu = null;
  renderContextMenu();
}

function renderContextMenu() {
  const root = document.getElementById('context-menu-root');
  if (!root) return;
  if (!state.contextMenu) {
    root.innerHTML = '';
    return;
  }

  const target = state.notes.find((n) => n.id === state.contextMenu.noteId);
  if (!target) {
    state.contextMenu = null;
    root.innerHTML = '';
    return;
  }

  const targetEditing = isNoteEditing(target.id);
  const original = pinState(target);
  const recovery = state.saveStates.get(target.id)?.failed ? `
      <button type="button" class="context-menu-item" role="menuitem" data-action="retry">重试保存</button>
      <button type="button" class="context-menu-item" role="menuitem" data-action="save-as">另存新卡</button>` : '';
  const pinLabel = target.shadowPinned ? '改为普通置顶' : target.pinned ? '取消置顶' : '置顶随笔';
  const shadowTitle = target.shadowPinned ? '取消影子置顶' : '设为影子置顶';
  const shadowDesc = target.shadowPinned ? '恢复至常规列表与原状态计数' : '常驻折叠小抄 · 不计待办 · 对 AI 隐身';

  root.innerHTML = `
    <div class="context-menu" id="note-context-menu" role="menu" style="left:${state.contextMenu.x}px;top:${state.contextMenu.y}px;">
      <button type="button" class="context-menu-item" role="menuitem" data-action="pin">
        <span>📌</span>
        <span>${pinLabel}</span>
      </button>
      <button type="button" class="context-menu-item context-menu-item-stacked" role="menuitem" data-action="shadow-pin">
        <span>👻</span>
        <span class="context-menu-text">
          <span>${shadowTitle}</span>
          <span class="context-menu-desc">${shadowDesc}</span>
        </span>
      </button>
      <button type="button" class="context-menu-item" role="menuitem" data-action="preview">
        <span>${targetEditing ? '👁' : '✏️'}</span>
        <span>${targetEditing ? '完成编辑（转预览）' : '进入编辑'}</span>
      </button>
      <button type="button" class="context-menu-item" role="menuitem" data-action="copy">
        <span>📋</span>
        <span>复制 Markdown</span>
      </button>
      ${recovery}
    </div>
  `;

  const menuEl = document.getElementById('note-context-menu');
  if (menuEl) {
    const rect = menuEl.getBoundingClientRect();
    const maxX = Math.max(8, window.innerWidth - rect.width - 8);
    const maxY = Math.max(8, window.innerHeight - rect.height - 8);
    const left = Math.min(Math.max(8, state.contextMenu.x), maxX);
    const top = Math.min(Math.max(8, state.contextMenu.y), maxY);
    menuEl.style.left = `${left}px`;
    menuEl.style.top = `${top}px`;

    menuEl.querySelectorAll('.context-menu-item').forEach((item) => {
      item.addEventListener('click', async () => {
        const action = item.dataset.action;
        const targetId = target.id;
        closeContextMenu();
        if (action === 'pin') {
          await togglePinNote(targetId, original);
        } else if (action === 'shadow-pin') {
          await toggleShadowPinNote(targetId, original);
        } else if (action === 'preview') {
          await selectCard(targetId, true);
        } else if (action === 'retry') {
          await retryDraft(targetId);
        } else if (action === 'save-as') {
          if (state.saveStates.get(targetId)?.failed) await handleCreateNote(target);
        } else if (action === 'copy') {
          if (targetId === state.selectedId && !state.saveStates.get(targetId)?.failed) await flushPendingSave();
          const latest = state.notes.find((n) => n.id === targetId);
          if (latest) await copyNoteMarkdown(latest);
        }
      });
    });
  }
}

function renderWorkspaceDropdown() {
  const dropdown = document.getElementById('workspace-dropdown');
  const wsInput = document.getElementById('note-workspace');
  if (!dropdown || !wsInput) return;

  if (!state.wsDropdownOpen) {
    dropdown.hidden = true;
    dropdown.innerHTML = '';
    return;
  }

  const allWorkspaces = collectWorkspaces();
  const rawVal = wsInput.value.trim();
  const q = rawVal.toLowerCase();
  const filtered =
    state.wsDropdownShowAll || !q ? allWorkspaces : allWorkspaces.filter((w) => w.toLowerCase().includes(q));

  const exactMatch = rawVal && allWorkspaces.some((w) => w.toLowerCase() === q);
  const itemsHtml = [];

  if (rawVal && !exactMatch) {
    itemsHtml.push(
      `<button type="button" class="workspace-option" data-ws="${escapeHtml(rawVal)}"><span>使用项目 “${escapeHtml(rawVal)}”</span></button>`
    );
  }

  for (const ws of filtered) {
    const isCurrent = ws === rawVal;
    itemsHtml.push(
      `<button type="button" class="workspace-option ${isCurrent ? 'active' : ''}" data-ws="${escapeHtml(ws)}"><span>${escapeHtml(ws)}</span>${isCurrent ? '<span>✓</span>' : ''}</button>`
    );
  }

  if (rawVal) {
    itemsHtml.push(
      `<button type="button" class="workspace-option workspace-option-clear" data-ws=""><span>清除所属项目（留空）</span></button>`
    );
  }

  if (itemsHtml.length === 0) {
    dropdown.innerHTML = '<div class="workspace-empty">暂无可选项目，直接输入即可新增</div>';
  } else {
    dropdown.innerHTML = itemsHtml.join('');
    dropdown.querySelectorAll('.workspace-option').forEach((opt) => {
      opt.addEventListener('mousedown', (e) => {
        e.preventDefault();
        wsInput.value = opt.dataset.ws || '';
        state.wsDropdownOpen = false;
        state.wsDropdownShowAll = false;
        renderWorkspaceDropdown();
        scheduleSave(true, 'workspace');
      });
    });
  }

  dropdown.hidden = false;
}

function renderEditor() {
  const el = document.getElementById('editor-pane');
  if (!el) return;

  if (state.error) {
    el.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">加载异常</div>
        <div>${escapeHtml(state.error)}</div>
        <div style="margin-top:12px;">
          <button type="button" class="btn btn-primary" id="btn-retry-load">重新加载</button>
        </div>
      </div>
    `;
    const retryBtn = document.getElementById('btn-retry-load');
    if (retryBtn) {
      retryBtn.addEventListener('click', () => fetchList(true, 0));
    }
    return;
  }

  const note = getSelectedNote();
  if (!note) {
    el.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">还没有哈基随笔</div>
        <div>点击右上角「+ 新建随笔」，或者在对话中说一句“帮我总结记进哈基随笔”，暂时做不了的想法就不会丢啦。</div>
      </div>
    `;
    return;
  }

  const editing = isNoteEditing(note.id);
  const isConfirming = state.confirmDelete?.id === note.id;
  const sendBtn = state.canSendMessage ? '<button type="button" class="btn" id="btn-send">发到当前对话</button>' : '';
  const linkPillHtml = note.linkedMemoryId
    ? `
        <span class="link-pill" title="已绑定哈基秘书记忆 ${escapeHtml(note.linkedMemoryId)}：推进时可互相印证，哈基秘书遗忘后将自动同步删除本条">
          <span>🔗 ${escapeHtml(note.linkedMemoryId)}</span>
          <button type="button" class="link-unlink-btn" id="btn-unlink-memory" title="仅解除与哈基秘书的关联（保留本条随笔）" aria-label="解除记忆关联">×</button>
        </span>
      `
    : '';
  const supersededEditorTip = note.linkedMemorySuperseded
    ? `关联记忆 ${note.linkedMemoryId} 已被新记忆 ${note.linkedMemorySupersededBy || ''} 替代${note.linkedMemorySupersededSummary ? '：' + note.linkedMemorySupersededSummary : ''}（只读提示，未自动改写随笔）`
    : '';
  const supersededPillHtml =
    note.linkedMemoryId && note.linkedMemorySuperseded
      ? `<span class="superseded-pill" title="${escapeHtml(supersededEditorTip)}">关联记忆已更新</span>`
      : '';
  const statusControlHtml = note.shadowPinned
    ? `
        <span class="shadow-pill" title="影子置顶：跨状态常驻折叠小抄，不计入待办进度，且 AI 列表检索默认跳过">👻 影子置顶 · 不计待办 · AI 隐身</span>
        <button type="button" class="btn" id="btn-unshadow" title="取消影子置顶并恢复原状态">取消影子置顶</button>
      `
    : `
        <select id="note-status" class="select-sm" aria-label="随笔状态">
          <option value="pending" ${note.status === 'pending' ? 'selected' : ''}>待启动</option>
          <option value="discussing" ${note.status === 'discussing' ? 'selected' : ''}>讨论中</option>
          <option value="done" ${note.status === 'done' ? 'selected' : ''}>已转化</option>
          <option value="archived" ${note.status === 'archived' ? 'selected' : ''}>已归档</option>
        </select>
      `;

  const headerHtml = editing
    ? `
        <div class="editor-header">
          <input type="text" id="note-title" class="title-input" value="${escapeHtml(getTitleInputValue(note.title))}" placeholder="输入随笔标题（未填时左侧显示“新随笔”）..." />
          <div class="meta-row">
            <div class="workspace-picker" id="workspace-picker">
              <input type="text" id="note-workspace" class="meta-input" autocomplete="off" value="${escapeHtml(note.workspace || '')}" placeholder="所属项目（点击选择或手输）" />
              <button type="button" class="workspace-toggle-btn" id="btn-workspace-toggle" title="展开可选项目" aria-label="展开可选项目">▾</button>
              <div class="workspace-dropdown" id="workspace-dropdown" hidden></div>
            </div>
            <input type="text" id="note-tags" class="meta-input" value="${escapeHtml((note.tags || []).join(', '))}" placeholder="标签，用逗号分隔（可选）" />
          </div>
        </div>
      `
    : `
        <div class="editor-header preview-header">
          <h2 class="preview-title">${escapeHtml(note.title || '新随笔')}</h2>
          ${
            note.workspace || (note.tags && note.tags.length > 0)
              ? `<div class="preview-meta-row">${note.workspace ? `<span class="badge badge-ws">${escapeHtml(note.workspace)}</span>` : ''}${(note.tags || []).map((tg) => `<span class="badge">#${escapeHtml(tg)}</span>`).join('')}</div>`
              : ''
          }
        </div>
      `;

  const bodyHtml = editing
    ? `<textarea id="note-body" class="body-textarea" placeholder="写下想法、延后原因、待确认问题或参考线索（支持 Markdown，输入自动实时保存，Ctrl+Enter 完成编辑）..."></textarea>`
    : `<div class="md-preview">${note.body?.trim() ? renderMarkdownSafe(note.body) : '<p class="md-empty-hint">（暂无正文，点击上方「编辑」开始记录）</p>'}</div>`;

  el.innerHTML = `
    <div class="editor-toolbar">
      <div class="toolbar-group">
        ${statusControlHtml}
        ${linkPillHtml}
        ${supersededPillHtml}
        <button type="button" class="btn ${editing ? 'btn-active' : 'btn-primary'}" id="btn-edit-mode" title="${editing ? '保存并切换为 Markdown 预览 (Ctrl+Enter)' : '进入编辑模式修改内容'}">${editing ? '完成编辑' : '编辑'}</button>
        <button type="button" class="btn" id="btn-copy">复制 Markdown</button>
        ${sendBtn}
      </div>
      <div class="toolbar-group">
        <span class="save-hint" id="save-hint" role="status"></span>
        <button type="button" class="btn ${isConfirming ? 'btn-danger-solid' : 'btn-danger'}" id="btn-delete">${isConfirming ? '确认删除?' : '删除'}</button>
      </div>
    </div>
    <div class="save-recovery" id="save-recovery" hidden>
      <span>草稿仅留在本面板，关闭后可能丢失。</span>
      <button type="button" class="btn" id="btn-retry-save">重试</button>
      <button type="button" class="btn" id="btn-copy-draft">复制</button>
      <button type="button" class="btn" id="btn-save-as" title="保留影子状态，不沿用记忆关联">另存新卡</button>
    </div>
    ${headerHtml}
    <div class="editor-body-wrap">
      ${bodyHtml}
    </div>
  `;

  renderSaveState(note);
  document.getElementById('btn-retry-save').addEventListener('click', () => retryDraft(note.id));
  document.getElementById('btn-copy-draft').addEventListener('click', () => copyNoteMarkdown(note));
  document.getElementById('btn-save-as').addEventListener('click', () => handleCreateNote(note));
  if (editing) document.getElementById('note-body').value = note.body || '';
  const statusSelectEl = document.getElementById('note-status');
  for (const key of ['title', 'body', 'workspace', 'tags', 'status']) {
    const input = document.getElementById('note-' + key);
    if (input) displayedValues.set(input, note[key]);
  }
  if (statusSelectEl) {
    statusSelectEl.addEventListener('change', (e) => {
      scheduleSave(true, 'status');
    });
  }

  const unshadowBtn = document.getElementById('btn-unshadow');
  if (unshadowBtn) {
    const original = pinState(note);
    unshadowBtn.addEventListener('click', () => toggleShadowPinNote(note.id, original));
  }

  const unlinkBtn = document.getElementById('btn-unlink-memory');
  if (unlinkBtn) {
    unlinkBtn.addEventListener('click', () => {
      const current = getSelectedNote();
      if (current) unlinkMemoryFromNote(current.id);
    });
  }

  document.getElementById('btn-edit-mode').addEventListener('click', async () => {
    const current = getSelectedNote();
    if (!current) return;
    if (isNoteEditing(current.id)) {
      await finishEditingNote(current.id);
    } else {
      await flushPendingSave();
      state.editingNoteIds.add(current.id);
      renderEditor();
      const focusId = !getTitleInputValue(current.title) ? 'note-title' : 'note-body';
      document.getElementById(focusId)?.focus();
    }
  });

  document.getElementById('btn-copy').addEventListener('click', async () => {
    await flushPendingSave();
    const current = getSelectedNote();
    if (current) copyNoteMarkdown(current);
  });

  const sendEl = document.getElementById('btn-send');
  if (sendEl) {
    sendEl.addEventListener('click', () => {
      const current = getSelectedNote();
      if (current) sendToConversation(current);
    });
  }

  document.getElementById('btn-delete').addEventListener('click', () => {
    const current = getSelectedNote();
    if (current) handleDeleteNote(current.id);
  });

  const wsInput = document.getElementById('note-workspace');
  const wsToggleBtn = document.getElementById('btn-workspace-toggle');
  if (wsInput && wsToggleBtn) {
    wsInput.addEventListener('focus', () => {
      state.wsDropdownOpen = true;
      state.wsDropdownShowAll = true;
      renderWorkspaceDropdown();
    });
    wsInput.addEventListener('click', () => {
      state.wsDropdownOpen = true;
      state.wsDropdownShowAll = true;
      renderWorkspaceDropdown();
    });
    wsInput.addEventListener('input', () => {
      state.wsDropdownOpen = true;
      state.wsDropdownShowAll = false;
      renderWorkspaceDropdown();
      scheduleSave(false, 'workspace');
    });
    wsInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.wsDropdownOpen) {
        state.wsDropdownOpen = false;
        renderWorkspaceDropdown();
      }
    });
    wsInput.addEventListener('blur', () => {
      flushPendingSave();
    });

    wsToggleBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
    });
    wsToggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.wsDropdownOpen = !state.wsDropdownOpen;
      state.wsDropdownShowAll = true;
      renderWorkspaceDropdown();
      if (state.wsDropdownOpen) wsInput.focus();
    });
  }

  for (const fieldId of ['note-title', 'note-tags', 'note-body']) {
    const inputEl = document.getElementById(fieldId);
    if (!inputEl) continue;
    inputEl.addEventListener('input', () => scheduleSave(false, fieldId.slice('note-'.length)));
    inputEl.addEventListener('blur', () => {
      flushPendingSave();
    });
    inputEl.addEventListener('keydown', async (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        const current = getSelectedNote();
        if (current) await finishEditingNote(current.id);
      }
    });
  }
}

function renderToast() {
  const el = document.getElementById('toast-root');
  if (!el) return;
  el.innerHTML = state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : '';
}

function renderAll() {
  renderTopbarSub();
  renderStatusTabs();
  renderNoteList();
  renderEditor();
  renderToast();
}

async function bootstrap() {
  mountShell();
  renderAll();

  app.ontoolinput = ({ arguments: args }) => {
    if (!args || typeof args !== 'object') return;
    if (dirtyFields.size || saveTask || busyAction || editorFocused()) return;
    if (args.status && STATUS_TABS.some((t) => t.id === args.status)) {
      state.statusFilter = args.status;
    }
    if (typeof args.query === 'string') {
      state.query = args.query.trim();
      const searchEl = document.getElementById('search-input');
      if (searchEl) searchEl.value = state.query;
    }
    if (typeof args.noteId === 'string' && args.noteId.trim()) {
      state.selectedId = args.noteId.trim();
    }
    renderAll();
  };

  app.ontoolresult = (result) => {
    const payload = extractPayload(result);
    if (!payload) return;
    if (state.fallbackTimer) {
      clearTimeout(state.fallbackTimer);
      state.fallbackTimer = null;
    }
    const safeToNavigate = !dirtyFields.size && !saveTask && !busyAction && !editorFocused();
    if (safeToNavigate && payload.initialStatus && STATUS_TABS.some((t) => t.id === payload.initialStatus)) {
      state.statusFilter = payload.initialStatus;
    }
    if (safeToNavigate && typeof payload.initialQuery === 'string') {
      state.query = payload.initialQuery;
      const searchEl = document.getElementById('search-input');
      if (searchEl) searchEl.value = state.query;
    }
    if (safeToNavigate && typeof payload.initialNoteId === 'string' && payload.initialNoteId) {
      state.selectedId = payload.initialNoteId;
    }
    const warm = result?._meta?.['agy-scratchpad/initialSnapshot'] || payload.initialSnapshot;
    const first = !state.hydratedFromToolResult && !state.notes.length && !readEpoch;
    state.hydratedFromToolResult = true;
    if (first && safeToNavigate && warm) {
      ++readEpoch;
      applySnapshot(warm);
      notifyPrunedLinked(warm.prunedLinked || payload.prunedLinked);
      if (state.statusFilter === 'archived' && needsArchivedLoad()) {
        loadArchivedPage(0, false);
      }
      return;
    }
    fetchList(false);
  };

  app.ontoolcancelled = () => {
    state.loading = false;
    showToast('操作已取消');
    renderAll();
  };

  const stopAutoSync = () => {
    if (state.autoSyncTimer) {
      clearInterval(state.autoSyncTimer);
      state.autoSyncTimer = null;
    }
    if (state.focusSyncTimer) {
      clearTimeout(state.focusSyncTimer);
      state.focusSyncTimer = null;
    }
    if (state.searchTimer) {
      clearTimeout(state.searchTimer);
      state.searchTimer = null;
    }
  };
  const scheduleFocusSync = () => {
    if (state.focusSyncTimer) clearTimeout(state.focusSyncTimer);
    state.focusSyncTimer = setTimeout(() => {
      state.focusSyncTimer = null;
      syncIfChanged('focus');
    }, 300);
  };

  app.onhostcontextchanged = (ctx) => {
    applyHostCtx(ctx);
  };

  app.onteardown = async () => {
    try {
      await flushBeforeClose();
    } catch {
      // 单条保存失败不阻断面板关闭
    }
    stopAutoSync();
    return dirtyFields.size ? { saved: false } : {};
  };

  try {
    await app.connect();
    applyHostCtx(app.getHostContext());
    const caps = app.getHostCapabilities();
    state.canSendMessage = Boolean(caps?.message);
    if (!state.hydratedFromToolResult) {
      state.fallbackTimer = setTimeout(() => {
        state.fallbackTimer = null;
        if (!state.hydratedFromToolResult) {
          fetchList(false, 1);
        }
      }, 300);
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') scheduleFocusSync();
      else if (!busyAction && dirtyFields.size) flushPendingSave();
    });
    window.addEventListener('focus', scheduleFocusSync);
    window.addEventListener('beforeunload', () => {
      if ((dirtyFields.size > 0 || saveTask) && !busyAction) {
        flushBeforeClose();
      }
    });
    state.autoSyncTimer = setInterval(() => {
      if (document.visibilityState === 'visible') syncIfChanged('poll');
    }, 3000);
  } catch {
    state.loading = false;
    state.error = '连接 Antigravity 宿主失败，请重试';
    renderAll();
  }
}

bootstrap();
