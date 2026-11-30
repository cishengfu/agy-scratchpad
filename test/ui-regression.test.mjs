import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
  .replace(/^import\s*\{[^}]+\}\s*from '@modelcontextprotocol\/ext-apps';/, '');
const tick = () => new Promise(resolve => setImmediate(resolve));
const snapshot = (notes, revision) => ({ notes, revision, counts: { all: notes.length, pending: notes.length }, workspaces: [] });
function note(id, body) {
  return { id, title: id, body, status: 'pending', tags: [], source: 'user', workspace: '',
    linkedMemoryId: '', pinned: false, shadowPinned: false, createdAt: '2000-01-02', updatedAt: '2000-01-02' };
}

async function panel(notes, call) {
  const nodes = new Map();
  const timers = new Map();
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
    return { ...events(), id, tagName: tag.toUpperCase(), value: '', dataset: {}, style: {}, cards: [],
      contains(node) { return node?.parentId === this.id; },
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
        this.cards = [...html.matchAll(/class="note-card [^"]*"[^>]*?data-id="([^"]+)"/g)].map(m => {
          const card = element('', 'div');
          card.dataset.id = m[1];
          return card;
        });
      },
      querySelectorAll(selector) { return selector === '.note-card' ? this.cards : []; },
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
    clearTimeout: id => timers.delete(id), clearInterval: id => timers.delete(id) });
  await tick();
  app.ontoolresult({ structuredContent: { initialNoteId: notes[0].id },
    _meta: { 'agy-scratchpad/initialSnapshot': snapshot(structuredClone(notes), 'R0') } });
  return {
    nodes, document, window, app,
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
  };
}

test('input while save is pending is serialized; a delayed poll cannot restore old text or hide another note', async () => {
  const original = note('one', 'old');
  const writes = [];
  const reads = [];
  const ui = await panel([original], req => new Promise(resolve => {
    (req.name === 'scratchpad_ui_list' ? reads : writes).push({ req, resolve });
  }));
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
  ui.type('note-body', 'keep this draft');
  await ui.fireTimer(400);
  assert.equal(ui.nodes.get('save-hint').textContent, '保存失败（草稿已保留）');
  assert.match(ui.nodes.get('toast-root').html, /关联记忆已遗忘/);

  // 轮询不能覆盖尚未保存成功的草稿
  ui.document.activeElement = null;
  await ui.fireTimer(3000, true);
  assert.ok(ui.nodes.get('note-list').html.includes('keep this draft'));

  // 单条保存失败绝不锁死切换其他卡片、切预览、新建随笔或关闭面板
  await ui.select('two');
  assert.equal(ui.nodes.get('note-title').value, 'two');
  assert.match(ui.nodes.get('editor-pane').html, /second/);
  await ui.nodes.get('btn-preview').fire('click');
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
  ui.type('note-body', 'unsaved one');
  await ui.fireTimer(400);
  await ui.select('two');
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
  await ui.nodes.get('btn-preview').fire('click');
  const html = ui.nodes.get('editor-pane').html;
  assert.match(html, /<strong>&lt;sample&gt;<\/strong>/);
  assert.ok(!html.includes('href='));
});
