import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const entry = fs.readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
  .replace(/^import\s*\{[^}]+\}\s*from '@modelcontextprotocol\/ext-apps';/, '');

function editorHarness() {
  const controls = new Map();
  function getElementById(id) {
    if (!controls.has(id)) {
      controls.set(id, {
        value: '', innerHTML: '', addEventListener() {}, querySelectorAll: () => [],
      });
    }
    return controls.get(id);
  }
  const context = vm.createContext({
    App: class {
      connect() { return new Promise(() => {}); }
    },
    document: { getElementById, addEventListener() {} },
    window: { addEventListener() {} },
    setTimeout: () => 1,
    clearTimeout() {},
  });
  // 控件桩只接收生产代码实际写入的值，不解析 HTML，也不连接宿主。
  const model = vm.runInContext(entry + '\n;({ state, dirtyFields, applySnapshot, renderEditor, scheduleSave })', context);
  return { ...model, getElementById };
}

function note(id, body) {
  return { id, title: id, body, status: 'pending', workspace: '', tags: [], updatedAt: '' };
}

test('同步移除当前随笔并选中未保存的草稿时，编辑器切到该草稿', () => {
  const ui = editorHarness();
  const a = note('removed', '先前正在查看的随笔');
  const b = note('retained', '仍待保存的本地正文');
  ui.state.notes = [a, b];
  ui.state.selectedId = a.id;
  ui.state.editingNoteIds.add(a.id);
  ui.state.editingNoteIds.add(b.id);
  ui.dirtyFields.set(b.id, { values: { body: b.body }, original: { body: '已保存版本' } });
  ui.renderEditor();
  const pane = ui.getElementById('editor-pane');
  const oldEditor = pane.innerHTML;

  ui.applySnapshot({ notes: [note(b.id, '已保存版本')], revision: 'R2' }, true);

  assert.equal(ui.state.selectedId, b.id);
  assert.notEqual(pane.innerHTML, oldEditor, '选中对象改变后必须替换旧编辑器');
  assert.equal(ui.getElementById('note-body').value, b.body);
  ui.getElementById('note-body').value += '；补充';
  ui.scheduleSave(false, 'body');
  assert.equal(ui.dirtyFields.get(b.id).values.body, '仍待保存的本地正文；补充');
});

test('编辑输入框逐字接收含前导换行和标记字符的正文，再次输入不会吞掉首个换行', () => {
  const ui = editorHarness();
  const original = '\n\n正文 <示例> & 说明';
  const n = note('body-fixture', original);
  ui.state.notes = [n];
  ui.state.selectedId = n.id;
  ui.state.editingNoteIds.add(n.id);

  ui.renderEditor();
  const body = ui.getElementById('note-body');
  assert.equal(body.value, original);
  body.value += ' 新增';
  ui.scheduleSave(false, 'body');
  assert.equal(ui.dirtyFields.get(n.id).values.body, original + ' 新增');
});
