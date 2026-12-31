import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
  .replace(/^import\s*\{[^}]+\}\s*from\s*['"][^'"]+['"];/, '');
const tick = () => new Promise(resolve => setImmediate(resolve));
const snapshot = (notes, revision) => ({ notes, revision, counts: { all: notes.length, pending: notes.length }, workspaces: [] });
function note(id, body) {
  return { id, title: id, body, status: 'pending', tags: [], source: 'user', workspace: '',
    linkedMemoryId: '', pinned: false, shadowPinned: false, createdAt: '2000-01-02', updatedAt: '2000-01-02' };
}

async function panel(notes, call, init = {}) {
  const nodes = new Map();
  const timers = new Map();
  const copied = [];
  let timeId = 0;
  let app;
  const events = () => ({
    listeners: new Map(),
    addEventListener(name, fn) { this.listeners.set(name, fn); },
    fire(name, extra = {}) { return this.listeners.get(name)?.({ target: this, ...extra }); },
  });
  const document = { ...events(), visibilityState: 'visible', activeElement: null,
    getElementById(id) { return nodes.get(id) || null; } };
  const window = events();
  function element(id, tag) {
    return { ...events(), id, tagName: tag.toUpperCase(), value: '', dataset: {}, style: {}, cards: [], tabs: [],
      contains(node) { return node?.parentId === this.id; },
      getBoundingClientRect: () => ({ width: 160, height: 240 }),
      focus() { document.activeElement = this; }, select() {},
      set innerHTML(html) {
        this.html = html;
        for (const [key, child] of nodes) if (child.parentId === this.id) nodes.delete(key);
        for (const m of html.matchAll(/<([\w-]+)[^>]*?\bid="([^"]+)"([^>]*)>/g)) {
          const child = element(m[2], m[1]);
          child.parentId = id;
          child.value = m[3].match(/value="([^"]*)"/)?.[1] || '';
          nodes.set(m[2], child);
        }
        const menu = nodes.get('note-context-menu');
        if (id === 'context-menu-root' && menu) {
          menu.items = [...html.matchAll(/<button[^>]+data-action="([^"]+)"/g)].map(m => {
            const item = element('', 'button');
            item.dataset.action = m[1];
            return item;
          });
        }
        this.cards = [...html.matchAll(/class="note-card [^"]*"[^>]*?data-id="([^"]+)"/g)].map(m => {
          const card = element('', 'div');
          card.dataset.id = m[1];
          return card;
        });
        this.tabs = [...html.matchAll(/class="status-tab([^"]*)"[^>]*?data-status="([^"]+)"/g)].map(m => {
          const tab = element('', 'button');
          tab.className = `status-tab${m[1]}`.trim();
          tab.dataset.status = m[2];
          return tab;
        });
      },
      querySelectorAll(selector) {
        if (selector === '.note-card') return this.cards;
        if (selector === '.status-tab') return this.tabs;
        if (selector === '.context-menu-item') return this.items;
        return [];
      },
    };
  }
  nodes.set('app', element('app', 'div'));
  class App {
    constructor() { app = this; }
    async connect() {}
    getHostContext() { return {}; }
    getHostCapabilities() { return {}; }
    async callServerTool(req) { return call(structuredClone(req)); }
  }
  const set = (fn, ms) => { const id = ++timeId; timers.set(id, { fn, ms }); return id; };
  vm.runInNewContext(source, { App, document, window, setTimeout: set, setInterval: set,
    navigator: { clipboard: { writeText: async text => copied.push(text) } },
    clearTimeout: id => timers.delete(id), clearInterval: id => timers.delete(id) });
  await tick();
  app.ontoolresult({
    structuredContent: {
      initialNoteId: init.initialNoteId ?? notes[0]?.id ?? '',
      ...(init.initialStatus ? { initialStatus: init.initialStatus } : {}),
    },
    _meta: { 'agy-scratchpad/initialSnapshot': init.snapshot || snapshot(structuredClone(notes), 'R0') },
  });
  return {
    nodes, document, window, app, copied,
    async menu(id, action) {
      const card = nodes.get('note-list').cards.find(c => c.dataset.id === id);
      assert.ok(card, 'Missing card: ' + id);
      card.fire('contextmenu', { preventDefault() {}, clientX: 22, clientY: 30 });
      const item = nodes.get('note-context-menu').items.find(el => el.dataset.action === action);
      assert.ok(item, 'Missing menu action: ' + action);
      await item.fire('click');
      await tick();
    },
    type(id, value) {
      const el = nodes.get(id);
      el.focus();
      el.value = value;
      el.fire('input');
    },
    async fireTimer(ms, repeat = false) {
      const found = [...timers].find(([, timer]) => timer.ms === ms);
      assert.ok(found, `No timer ${ms}`);
      if (!repeat) timers.delete(found[0]);
      found[1].fn();
      await tick();
    },
    async select(id) {
      const card = nodes.get('note-list').cards.find(c => c.dataset.id === id);
      assert.ok(card);
      card.fire('click', { target: { closest: () => null } });
      await tick();
    },
    async selectTab(status) {
      const tab = nodes.get('status-tabs').tabs.find(t => t.dataset.status === status);
      assert.ok(tab, `No status tab ${status}`);
      tab.fire('click');
      await tick();
    },
    async toggleEdit() {
      const btn = nodes.get('btn-edit-mode');
      assert.ok(btn, 'No #btn-edit-mode');
      await btn.fire('click');
      await tick();
    },
  };
}

test('input while save is pending is serialized; a delayed poll cannot restore old text or hide another note', async () => {
  const original = note('one', 'old');
  const writes = [];
  const reads = [];
  const ui = await panel([original], req => new Promise(resolve => {
    (req.name === 'scratchpad_ui_list' ? reads : writes).push({ req, resolve });
  }));
  await ui.toggleEdit();
  ui.type('note-body', 'first');
  await ui.fireTimer(400);
  ui.type('note-body', 'second');
  await ui.fireTimer(400);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].req.arguments.id, 'one');
  assert.equal(writes[0].req.arguments.body, 'first');
  await ui.fireTimer(3000, true);
  const remoteTitle = 'other editor title';
  writes[0].resolve({ structuredContent: { note: { ...original, title: remoteTitle, body: 'first' }, revision: 'R3' } });
  await tick();
  assert.equal(writes.length, 2);
  assert.equal(writes[1].req.arguments.id, 'one');
  assert.equal(writes[1].req.arguments.body, 'second');
  const committed = { ...original, title: remoteTitle, body: 'second' };
  writes[1].resolve({ structuredContent: { note: committed, revision: 'R4' } });
  await tick();
  reads[0].resolve({ structuredContent: snapshot([original], 'R0') });
  await tick();
  assert.ok(ui.nodes.get('note-list').html.includes('second'));
  ui.document.activeElement = null;
  ui.window.fire('focus');
  await ui.fireTimer(300);
  assert.deepEqual(reads[1].req.arguments, {});
  reads[1].resolve({ structuredContent: snapshot([committed, note('three', 'new note')], 'R4') });
  await tick();
  assert.ok(ui.nodes.get('note-list').html.includes('new note'));
});

test('single-note save failure surfaces server error, keeps draft safe from poll, and never locks switching, preview, or teardown', async () => {
  const linked = { ...note('one', 'old'), linkedMemoryId: 'fixture-link' };
  const other = note('two', 'second');
  const ui = await panel([linked, other], async req => {
    if (req.name === 'scratchpad_ui_list') return { structuredContent: snapshot([other], 'R1') };
    if (req.arguments.id === 'one') return { isError: true, content: [{ type: 'text', text: '关联记忆已遗忘，请解除关联。' }] };
    return { structuredContent: { note: { ...note('new-id', ''), ...req.arguments } } };
  });
  await ui.toggleEdit();
  ui.type('note-body', 'keep this draft');
  await ui.fireTimer(400);
  assert.equal(ui.nodes.get('save-hint').textContent, '保存失败（草稿已保留）');
  assert.match(ui.nodes.get('toast-root').html, /关联记忆已遗忘/);

  // 轮询不能覆盖尚未保存成功的草稿
  ui.document.activeElement = null;
  await ui.fireTimer(3000, true);
  assert.ok(ui.nodes.get('note-list').html.includes('keep this draft'));

  // 单条保存失败绝不锁死切换其他卡片、切编辑/预览、新建随笔或关闭面板
  await ui.select('two');
  assert.match(ui.nodes.get('editor-pane').html, /second/);
  await ui.toggleEdit();
  assert.equal(ui.nodes.get('note-title').value, 'two');
  await ui.toggleEdit();
  assert.match(ui.nodes.get('editor-pane').html, /md-preview/);
  await ui.nodes.get('btn-new').fire('click');
  assert.ok(ui.nodes.get('note-title'));
  await assert.doesNotReject(() => ui.app.onteardown());
});

test('deletion failure leaves the note visible and surfaces error message', async () => {
  const first = note('one', 'reviewed version');
  const ui = await panel([first], async call => {
    if (call.name === 'scratchpad_ui_list') return { structuredContent: snapshot([first], 'R1') };
    return { isError: true, content: [{ type: 'text', text: '磁盘暂时只读' }] };
  });
  ui.nodes.get('btn-delete').fire('click');
  await tick();
  ui.nodes.get('btn-delete').fire('click');
  await tick();
  assert.ok(ui.nodes.get('note-list').html.includes(first.body));
  assert.match(ui.nodes.get('toast-root').html, /磁盘暂时只读/);
});

test('one failed draft does not starve other autosaves; only edited fields and their observed values are sent', async () => {
  const notes = [note('one', 'old'), note('two', 'keep outside edits')];
  const writes = [];
  const ui = await panel(notes, async req => {
    if (req.name !== 'scratchpad_ui_save') throw new Error('Unexpected request');
    writes.push(req.arguments);
    if (req.arguments.id === 'one') return { isError: true, content: [{ type: 'text', text: '第一张卡暂不可写' }] };
    return { structuredContent: { note: { ...notes[1], title: req.arguments.title, body: 'changed elsewhere' } } };
  });
  await ui.toggleEdit();
  ui.type('note-body', 'unsaved one');
  await ui.fireTimer(400);
  await ui.select('two');
  await ui.toggleEdit();
  ui.type('note-title', 'edited two');
  await ui.fireTimer(400);
  const last = writes.at(-1);
  assert.deepEqual(last, { id: 'two', title: 'edited two', expectedFields: { title: 'two' } });
  assert.match(ui.nodes.get('note-list').html, /unsaved one/);
  assert.match(ui.nodes.get('note-list').html, /changed elsewhere/);
});

test('同一编辑器内第二个字段以用户实际看到的值为基线', async () => {
  const original = note('one', 'original body');
  const writes = [];
  const ui = await panel([original], async req => {
    writes.push(req.arguments);
    return { structuredContent: { note: { ...original, title: '远端标题', body: '我的正文' } } };
  });
  await ui.toggleEdit();
  ui.type('note-body', '我的正文');
  await ui.fireTimer(400);
  assert.equal(ui.nodes.get('note-title').value, 'one');
  ui.type('note-title', '我的标题');
  await ui.fireTimer(400);
  assert.equal(writes[1].expectedFields.title, 'one');
});

test('note titles, workspace labels and Markdown are shown as text; Markdown links do not become active URLs', async () => {
  const n = { ...note('one', '**<sample>** [local](fixture:example)'), title: '<title>', workspace: '<space>' };
  const ui = await panel([n], () => { throw new Error('Unexpected RPC'); });
  assert.match(ui.nodes.get('note-list').html, /&lt;title&gt;/);
  assert.match(ui.nodes.get('note-list').html, /&lt;space&gt;/);
  const html = ui.nodes.get('editor-pane').html;
  assert.match(html, /class="md-preview"/);
  assert.match(html, /<strong>&lt;sample&gt;<\/strong>/);
  assert.ok(!html.includes('href='));
  await ui.toggleEdit();
  assert.ok(ui.nodes.get('note-body'));
});

test('archived tab is hidden when count is 0, shown when > 0, and falls back to pending when last archived note is removed', async () => {
  const n1 = note('one', 'pending body');
  const n2 = note('two', 'second pending');
  const ui = await panel([n1, n2], async req => {
    if (req.name === 'scratchpad_ui_save' && req.arguments.id === 'one') {
      return {
        structuredContent: {
          note: { ...n1, status: req.arguments.status },
          counts: { all: 2, pending: 1, discussing: 0, done: 0, archived: 1, shadow: 0 },
        },
      };
    }
    if (req.name === 'scratchpad_ui_delete' && req.arguments.id === 'one') {
      return {
        structuredContent: {
          id: 'one',
          deleted: true,
          counts: { all: 1, pending: 1, discussing: 0, done: 0, archived: 0, shadow: 0 },
        },
      };
    }
    throw new Error(`Unexpected RPC: ${req.name}`);
  });

  assert.equal(ui.nodes.get('status-tabs').html.includes('data-status="archived"'), false);
  assert.match(ui.nodes.get('editor-pane').html, /<option value="archived"[^>]*>已归档<\/option>/);

  const statusSelect = ui.nodes.get('note-status');
  statusSelect.value = 'archived';
  await statusSelect.fire('change');
  await tick();

  assert.ok(ui.nodes.get('status-tabs').html.includes('data-status="archived"'));
  assert.ok(ui.nodes.get('status-tabs').html.includes('已归档 1'));

  await ui.selectTab('archived');
  assert.ok(ui.nodes.get('note-list').html.includes('pending body'));
  assert.equal(ui.nodes.get('note-list').html.includes('second pending'), false);

  ui.nodes.get('btn-delete').fire('click');
  await tick();
  ui.nodes.get('btn-delete').fire('click');
  await tick();

  const tabsHtml = ui.nodes.get('status-tabs').html;
  assert.equal(tabsHtml.includes('data-status="archived"'), false);
  assert.match(tabsHtml, /class="status-tab active" data-status="pending"/);
  assert.ok(ui.nodes.get('note-list').html.includes('second pending'));
  assert.match(ui.nodes.get('editor-pane').html, /<h2 class="preview-title">two<\/h2>/);
});

test('initialStatus archived stays active when initial snapshot has archived notes', async () => {
  const archivedNote = { ...note('arch-1', 'archived body'), status: 'archived' };
  const pendingNote = note('pend-1', 'pending body');
  const ui = await panel(
    [archivedNote, pendingNote],
    () => { throw new Error('Unexpected RPC'); },
    {
      initialStatus: 'archived',
      initialNoteId: 'arch-1',
      snapshot: {
        notes: [archivedNote, pendingNote],
        revision: 'R-arch',
        counts: { all: 2, pending: 1, discussing: 0, done: 0, archived: 1, shadow: 0 },
        workspaces: [],
      },
    }
  );

  const tabsHtml = ui.nodes.get('status-tabs').html;
  assert.match(tabsHtml, /class="status-tab active" data-status="archived"/);
  assert.ok(ui.nodes.get('note-list').html.includes('archived body'));
  assert.equal(ui.nodes.get('note-list').html.includes('pending body'), false);
});

test('per-note independent Markdown preview/edit state and newly created note transition', async () => {
  const a = note('note-a', '## A 标题\n正文A');
  const b = note('note-b', '## B 标题\n正文B');
  let createdSeq = 0;
  const ui = await panel([a, b], async req => {
    if (req.name === 'scratchpad_ui_save' && !req.arguments.id) {
      createdSeq += 1;
      return {
        structuredContent: {
          note: note(`new-${createdSeq}`, ''),
          counts: { all: 2 + createdSeq, pending: 2 + createdSeq, discussing: 0, done: 0, archived: 0, shadow: 0 },
          workspaces: [],
        },
      };
    }
    if (req.name === 'scratchpad_ui_save') {
      const targetId = req.arguments.id;
      const base = targetId === 'note-a' ? a : targetId === 'note-b' ? b : note(targetId, '');
      return {
        structuredContent: {
          note: { ...base, ...req.arguments },
          counts: { all: 2 + createdSeq, pending: 2 + createdSeq, discussing: 0, done: 0, archived: 0, shadow: 0 },
          workspaces: [],
        },
      };
    }
    throw new Error(`Unexpected RPC: ${req.name}`);
  });

  // 1. 已有便签默认呈 Markdown 预览态，带独立「编辑」按钮且无输入框
  assert.match(ui.nodes.get('editor-pane').html, /class="md-preview"/);
  assert.equal(ui.nodes.get('btn-edit-mode').html, undefined);
  assert.match(ui.nodes.get('editor-pane').html, /id="btn-edit-mode"[^>]*>编辑<\/button>/);
  assert.equal(ui.nodes.get('note-body'), undefined);

  // 2. 便签 A 点「编辑」后独立保持编辑态；切到 B 时 B 保持预览态，再切回 A 时 A 仍保持编辑态
  await ui.toggleEdit();
  assert.ok(ui.nodes.get('note-body'));
  assert.match(ui.nodes.get('editor-pane').html, /id="btn-edit-mode"[^>]*>完成编辑<\/button>/);

  await ui.select('note-b');
  assert.equal(ui.nodes.get('note-body'), undefined);
  assert.match(ui.nodes.get('editor-pane').html, /class="md-preview"/);

  await ui.select('note-a');
  assert.ok(ui.nodes.get('note-body'));
  assert.match(ui.nodes.get('editor-pane').html, /id="btn-edit-mode"[^>]*>完成编辑<\/button>/);

  // 3. 新建便签进入编辑态，编辑后点「完成编辑」立刻保存并切为 Markdown 预览态
  await ui.nodes.get('btn-new').fire('click');
  await tick();
  assert.ok(ui.nodes.get('note-body'));
  ui.type('note-body', '**刚新建的笔记**');
  await ui.toggleEdit();
  assert.equal(ui.nodes.get('note-body'), undefined);
  assert.match(ui.nodes.get('editor-pane').html, /<strong>刚新建的笔记<\/strong>/);

  // 4. 新建便签未点「完成编辑」直接切到其他便签，再切回时也已自动转为 Markdown 预览态
  await ui.nodes.get('btn-new').fire('click');
  await tick();
  assert.ok(ui.nodes.get('note-body'));
  ui.type('note-body', '## 自动转预览');
  await ui.select('note-b');
  await ui.select('new-2');
  assert.equal(ui.nodes.get('note-body'), undefined);
  assert.match(ui.nodes.get('editor-pane').html, /<h2>自动转预览<\/h2>/);
});

test('审计回归: 初始拉取失败后新建随笔成功，立即清除错误遮罩并展示编辑器', async () => {
  const ui = await panel([], async (req) => {
    if (req.name === 'scratchpad_ui_list') {
      throw new Error('模拟初始列表加载失败');
    }
    if (req.name === 'scratchpad_ui_save' && !req.arguments.id) {
      return {
        structuredContent: {
          note: note('new-recovered', ''),
          counts: { all: 1, pending: 1, discussing: 0, done: 0, archived: 0, shadow: 0 },
          workspaces: [],
        },
      };
    }
    throw new Error(`Unexpected RPC: ${req.name}`);
  });
  await ui.nodes.get('btn-refresh').fire('click');
  await tick();
  await ui.fireTimer(500);
  await tick();
  assert.match(ui.nodes.get('editor-pane').html, /模拟初始列表加载失败|读取随笔列表失败/);
  await ui.nodes.get('btn-new').fire('click');
  await tick();
  assert.ok(ui.nodes.get('note-title'));
  assert.ok(ui.nodes.get('note-body'));
});

test('归档按需分页加载与关联记忆 supersedes 轻提示徽章渲染', async () => {
  const active = {
    ...note('active-1', '活跃待办'),
    linkedMemoryId: 'mem-old',
    linkedMemorySuperseded: true,
    linkedMemorySupersededBy: 'mem-new',
    linkedMemorySupersededSummary: '已升级最高画质规范',
  };
  const arch1 = { ...note('arch-1', '归档第一页内容'), status: 'archived' };
  const arch2 = { ...note('arch-2', '归档第二页内容'), status: 'archived' };
  const calls = [];
  const ui = await panel(
    [active],
    async (req) => {
      calls.push(req);
      if (req.name === 'scratchpad_ui_list' && req.arguments.status === 'archived') {
        if (req.arguments.offset === 0) {
          return {
            structuredContent: {
              notes: [arch1],
              archivedPage: true,
              archivedTotal: 2,
              archivedHasMore: true,
              total: 2,
              hasMore: true,
              counts: { all: 3, pending: 1, discussing: 0, done: 0, archived: 2, shadow: 0 },
              workspaces: [],
            },
          };
        }
        return {
          structuredContent: {
            notes: [arch2],
            archivedPage: true,
            archivedTotal: 2,
            archivedHasMore: false,
            total: 2,
            hasMore: false,
            counts: { all: 3, pending: 1, discussing: 0, done: 0, archived: 2, shadow: 0 },
            workspaces: [],
          },
        };
      }
      throw new Error(`Unexpected RPC: ${req.name}`);
    },
    {
      snapshot: {
        notes: [active],
        revision: 'R-init',
        counts: { all: 3, pending: 1, discussing: 0, done: 0, archived: 2, shadow: 0 },
        workspaces: [],
        archivedOmitted: true,
        archivedTotal: 2,
        archivedHasMore: true,
      },
    }
  );

  // 1. 卡片与编辑器均展示温和的「关联记忆已更新」轻提示徽章
  assert.match(ui.nodes.get('note-list').html, /badge-superseded[^>]*>关联记忆已更新<\/span>/);
  assert.match(ui.nodes.get('editor-pane').html, /superseded-pill[^>]*>关联记忆已更新<\/span>/);

  // 2. 切到「已归档」Tab 自动按需拉取第一页，并展示加载更多按钮
  await ui.selectTab('archived');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].arguments.status, 'archived');
  assert.equal(calls[0].arguments.offset, 0);
  assert.ok(ui.nodes.get('note-list').html.includes('归档第一页内容'));
  assert.ok(ui.nodes.get('btn-load-more-archived'));

  // 3. 点击「加载更多」追加第二页并自动收起分页按钮
  await ui.nodes.get('btn-load-more-archived').fire('click');
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].arguments.offset, 1);
  assert.ok(ui.nodes.get('note-list').html.includes('归档第一页内容'));
  assert.ok(ui.nodes.get('note-list').html.includes('归档第二页内容'));
  assert.equal(ui.nodes.get('btn-load-more-archived'), undefined);
});

test('R4-07 失败标记跟卡，点击、右键、新建、删除回选不串提示，复制和重试使用本卡草稿', async () => {
  const a = note('a', '旧版'), b = note('b', '另一卡');
  let writable = false;
  const calls = [];
  const ui = await panel([a, b], async ({ name, arguments: args }) => {
    calls.push({ name, args });
    if (name === 'scratchpad_ui_delete') return { structuredContent: { id: args.id, deleted: true, counts: null } };
    if (args.id === 'a' && !writable) return { isError: true, content: [{ text: '写入冲突' }] };
    const base = args.id === 'a' ? a : args.id === 'b' ? b : note('new', '');
    return { structuredContent: { note: { ...base, body: args.body }, counts: null } };
  });
  const failed = () => {
    assert.match(ui.nodes.get('save-hint').textContent, /保存失败/);
    assert.equal(ui.nodes.get('save-recovery').hidden, false);
    assert.match(ui.nodes.get('note-list').html, /badge-save-failed/);
  };
  await ui.toggleEdit();
  ui.type('note-body', '只在 A 的增量');
  await ui.fireTimer(400);
  await ui.fireTimer(2400);
  failed();
  await ui.select('b');
  await ui.toggleEdit();
  ui.type('note-body', 'B 保存成功');
  await ui.fireTimer(400);
  assert.match(ui.nodes.get('save-hint').textContent, /已自动保存/);
  assert.equal(ui.nodes.get('save-recovery').hidden, true);
  await ui.menu('a', 'preview');
  failed();
  assert.match(ui.nodes.get('editor-pane').html, /只在 A 的增量/);
  await ui.nodes.get('btn-copy-draft').fire('click');
  assert.deepEqual(ui.copied, ['# a\n\n只在 A 的增量\n']);
  await ui.nodes.get('btn-new').fire('click');
  assert.doesNotMatch(ui.nodes.get('save-hint').textContent, /失败|待保存/);
  await ui.nodes.get('btn-delete').fire('click');
  await tick();
  await ui.nodes.get('btn-delete').fire('click');
  await tick();
  assert.equal(calls.at(-1).name, 'scratchpad_ui_delete');
  failed();
  await ui.select('b');
  assert.match(ui.nodes.get('save-hint').textContent, /已自动保存/);
  await ui.select('a');
  failed();
  writable = true;
  await ui.nodes.get('btn-retry-save').fire('click');
  await tick();
  assert.deepEqual(calls.at(-1).args, { id: 'a', body: '只在 A 的增量', expectedFields: { body: '旧版' } });
  assert.equal(ui.nodes.get('save-recovery').hidden, true);
  assert.match(ui.nodes.get('save-hint').textContent, /已自动保存/);
  assert.doesNotMatch(ui.nodes.get('note-list').html, /badge-save-failed/);
});

test('R4-07 失败影子稿另存须主动操作，保留影子与用户字段，不继承已遗忘关联，另存失败仍可补救', async () => {
  const a = { ...note('shadow', '原文'), shadowPinned: true, linkedMemoryId: 'gone', tags: ['甲'], workspace: '虚构项目' };
  const created = [];
  const ui = await panel([a], async ({ arguments: args }) => {
    if (!args.id) {
      created.push(args);
      if (created.length > 1) return { structuredContent: { note: { ...note('copy', ''), ...args } } };
    }
    return { isError: true, content: [{ text: '写入失败' }] };
  });
  await ui.toggleEdit();
  ui.type('note-title', '手写标题');
  ui.type('note-body', '保留这一段');
  await ui.fireTimer(400);
  assert.equal(created.length, 0);
  await ui.nodes.get('btn-save-as').fire('click');
  await tick();
  assert.equal(ui.nodes.get('note-body').value, '保留这一段');
  assert.equal(ui.nodes.get('save-recovery').hidden, false);
  await ui.menu('shadow', 'save-as');
  assert.equal(created.length, 2);
  for (const args of created) {
    assert.equal(args.id, undefined);
    assert.ok(!args.linkedMemoryId);
    assert.equal(args.shadowPinned, true);
    assert.equal(args.pinned, false);
    assert.equal(args.title, '手写标题');
    assert.equal(args.body, '保留这一段');
    assert.equal(args.workspace, '虚构项目');
    assert.deepEqual(args.tags, ['甲']);
  }
  assert.equal(ui.nodes.get('note-body').value, '保留这一段');
  assert.equal(ui.nodes.get('save-recovery').hidden, true);
  assert.match(ui.nodes.get('note-list').html, /data-id="copy"/);
  assert.doesNotMatch(ui.nodes.get('note-list').html, /badge-save-failed/);
  const result = await ui.app.onteardown();
  assert.notEqual(result.saved, false, '已另存的这版草稿不能在关闭时再次写回原卡');
});

test('R4-07 被筛选隐藏的失败稿仍能找回，另存回执不能吞掉发送之后的新输入', async () => {
  const a = note('a', '旧稿'), b = note('b', '另一个条目');
  let finish;
  const ui = await panel([a, b], ({ arguments: args }) => {
    if (args.id) return { isError: true, content: [{ text: '冲突' }] };
    return new Promise(resolve => { finish = () => resolve({ structuredContent: { note: { ...note('copy', ''), ...args } } }); });
  });
  await ui.toggleEdit();
  ui.type('note-body', '第一段');
  await ui.fireTimer(400);
  await ui.select('b');
  ui.type('search-input', '另一个条目');
  assert.doesNotMatch(ui.nodes.get('note-list').html, /第一段/);
  const locate = ui.nodes.get('btn-failed-drafts');
  assert.equal(locate.hidden, false);
  await locate.fire('click');
  await tick();
  assert.equal(ui.nodes.get('note-body').value, '第一段');
  const pending = ui.nodes.get('btn-save-as').fire('click');
  await tick();
  ui.type('note-body', '第一段＋第二段');
  finish();
  await pending;
  assert.equal(ui.nodes.get('note-body').value, '第一段');
  await locate.fire('click');
  await tick();
  assert.equal(ui.nodes.get('note-body').value, '第一段＋第二段');
  assert.equal(ui.nodes.get('save-recovery').hidden, false);
});

test('R4-08 确认中发生草稿冲突不发删，保留编辑输入，关闭不假报保存成功', async () => {
  const a = note('a', '原文');
  const requests = [];
  const ui = await panel([a], async req => {
    requests.push(req);
    return { isError: true, content: [{ text: '同字段冲突' }] };
  });
  await ui.toggleEdit();
  ui.nodes.get('btn-delete').fire('click');
  await tick();
  assert.match(ui.nodes.get('editor-pane').html, /确认删除/);
  ui.type('note-body', '确认中新增');
  for (let i = 0; i < 3; i++) {
    ui.nodes.get('btn-delete').fire('click');
    await tick();
    assert.equal(ui.nodes.get('note-body').value, '确认中新增');
    assert.doesNotMatch(ui.nodes.get('editor-pane').html, /确认删除/);
  }
  const beforeClose = requests.length;
  assert.ok(beforeClose > 0);
  assert.equal((await ui.app.onteardown()).saved, false);
  assert.equal(requests.length, beforeClose + 1, '关闭前仍尝试一次刷盘');
  assert.ok(requests.every(req => req.name === 'scratchpad_ui_save' && req.arguments.body === '确认中新增'));
});

test('R4-08 删除使用第一次确认的版本，两次点击间轮询换版时取消，服务器拒删后须重新确认', async () => {
  const a = note('a', '初版');
  const changed = { ...a, updatedAt: '2000-01-03', body: '外部新稿' };
  const deletes = [];
  const ui = await panel([a], async ({ name, arguments: args }) => {
    if (name === 'scratchpad_ui_list') return { structuredContent: snapshot([changed], 'r2') };
    deletes.push(args);
    return { isError: true, content: [{ text: '版本冲突，请刷新' }] };
  });
  async function click() { ui.nodes.get('btn-delete').fire('click'); await tick(); }
  await click();
  await ui.fireTimer(3000, true);
  await click();
  assert.deepEqual(deletes, []);
  await click();
  await click();
  assert.deepEqual(deletes, [{ id: 'a', expectedUpdatedAt: changed.updatedAt }]);
  assert.match(ui.nodes.get('editor-pane').html, /外部新稿/);
  assert.doesNotMatch(ui.nodes.get('editor-pane').html, /确认删除/);
  assert.match(ui.nodes.get('toast-root').html, /刷新/);
});

test('R4-09 右键切换成对发送旧值，未确认不显示成功，失败不遗留待写标志', async () => {
  const a = { ...note('a', '原文'), pinned: true };
  const writes = [];
  const ui = await panel([a], req => new Promise(resolve => writes.push({ args: req.arguments, resolve })));
  const toShadow = ui.menu('a', 'shadow-pin');
  await tick();
  assert.deepEqual(writes[0].args.expectedFields, { pinned: true, shadowPinned: false });
  assert.equal(writes[0].args.shadowPinned, true);
  assert.doesNotMatch(ui.nodes.get('editor-pane').html, /shadow-pill/);
  writes[0].resolve({ isError: true, content: [{ text: '置顶状态已变化' }] });
  await toShadow;
  assert.match(ui.nodes.get('note-list').html, /is-pinned/);
  assert.doesNotMatch(ui.nodes.get('editor-pane').html, /shadow-pill/);
  const retry = ui.menu('a', 'shadow-pin');
  await tick();
  assert.deepEqual(writes[1].args, writes[0].args);
  const shadow = { ...a, shadowPinned: true, pinned: false };
  writes[1].resolve({ structuredContent: { note: shadow } });
  await retry;
  assert.match(ui.nodes.get('editor-pane').html, /shadow-pill/);
  const toPin = ui.menu('a', 'pin');
  await tick();
  assert.deepEqual(writes[2].args.expectedFields, { pinned: false, shadowPinned: true });
  assert.equal(writes[2].args.pinned, true);
  writes[2].resolve({ structuredContent: { note: a } });
  await toPin;
  assert.match(ui.nodes.get('note-list').html, /is-pinned/);
});

test('R4-09 置顶等待期间输入的正文独立保存，失败的标志不会再次发送', async () => {
  const a = note('a', '初稿');
  const writes = [];
  let rejectPin;
  const ui = await panel([a], req => {
    writes.push(req.arguments);
    if (writes.length === 1) return new Promise(resolve => {
      rejectPin = () => resolve({ isError: true, content: [{ text: '置顶冲突' }] });
    });
    return { structuredContent: { note: { ...a, body: req.arguments.body } } };
  });
  await ui.toggleEdit();
  const pending = ui.menu('a', 'pin');
  await tick();
  ui.type('note-body', '等待中继续写的内容');
  rejectPin();
  await pending;
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], { id: 'a', body: '等待中继续写的内容', expectedFields: { body: '初稿' } });
  assert.equal(ui.nodes.get('note-body').value, '等待中继续写的内容');
  assert.doesNotMatch(ui.nodes.get('note-list').html, /is-pinned/);
  assert.match(ui.nodes.get('save-hint').textContent, /已自动保存/);
});
