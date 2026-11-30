import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNote, getNote, updateNote } from '../lib/store.mjs';

const server = fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scratchpad-rpc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'data'), memory = path.join(root, 'memory'), projects = path.join(root, 'projects');
  fs.mkdirSync(memory);
  fs.mkdirSync(projects);
  function lines(input) {
    const p = spawnSync(process.execPath, [server], {
      input, encoding: 'utf8', timeout: 10000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, NODE_OPTIONS: '', PATH: root, HOME: root, USERPROFILE: root,
        AGY_SCRATCHPAD_HOME: data, AGY_MEMORY_HOME: memory, AGY_PROJECTS_DIR: projects },
    });
    assert.ifError(p.error);
    assert.equal(p.status, 0, p.stderr);
    return { messages: p.stdout.trim().split('\n').map(line => JSON.parse(line)), stderr: p.stderr };
  }
  function call(name, args = {}) {
    const params = { name, arguments: args };
    return lines(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }) + '\n').messages[0].result;
  }
  function forget(id) {
    fs.writeFileSync(path.join(memory, 'memories.jsonl'), [
      JSON.stringify({ id, forgotten: false }),
      JSON.stringify({ type: 'forget', targetId: id, ts: '2026-11-29T09:00:00Z' }),
    ].join('\n') + '\n');
  }
  return { data, projects, call, forget, lines };
}

test('影子只在面板或明确读取中返回，默认打开、列表和墓碑通知不回显私密字段', t => {
  const f = fixture(t);
  const marker = 'private-fixture-credential';
  const note = createNote(f.data, { title: marker, body: marker, workspace: marker, tags: [marker],
    shadowPinned: true, linkedMemoryId: 'mem-private' });
  const opened = f.call('scratchpad_open');
  assert.ok(!JSON.stringify([opened.content, opened.structuredContent]).includes(marker));
  assert.equal(opened._meta['agy-scratchpad/initialSnapshot'].notes[0].body, marker);
  assert.ok(!JSON.stringify(f.call('scratchpad_list')).includes(marker));
  assert.ok(JSON.stringify(f.call('scratchpad_ui_list')).includes(marker));
  assert.ok(JSON.stringify(f.call('scratchpad_list', { id: note.id })).includes(marker));
  const invalid = f.call('scratchpad_list', { includeShadow: 'false' });
  assert.equal(invalid.isError, true);
  assert.ok(!JSON.stringify(invalid).includes(marker));
  f.forget('mem-private');
  const list = f.call('scratchpad_list');
  assert.ok(!JSON.stringify(list).includes(marker));
  assert.match(list.content[0].text, /清理|删除/);
  assert.equal(getNote(f.data, note.id), null);
});

test('独立字段更新保留未改字段，并拒绝非法参数类型与无效联动 ID', t => {
  const f = fixture(t);
  const n = createNote(f.data, { title: 'old title', body: 'base', linkedMemoryId: 'keep-link' });
  updateNote(f.data, n.id, { body: 'from another writer' });
  const ok = f.call('scratchpad_ui_save', { id: n.id, title: 'new title' });
  assert.equal(ok.structuredContent.note.body, 'from another writer');
  assert.equal(ok.structuredContent.note.title, 'new title');
  assert.equal(f.call('scratchpad_update', { id: n.id, linkedMemoryId: 'invalid id' }).isError, true);
  assert.equal(getNote(f.data, n.id).linkedMemoryId, 'keep-link');
  assert.equal(f.call('scratchpad_update', { id: n.id, body: null }).isError, true);
  assert.equal(f.call('scratchpad_update', { id: n.id, delete: 'true' }).isError, true);
  assert.equal(getNote(f.data, n.id).body, 'from another writer');
});

test('同字段发生冲突时保留磁盘版本，未冲突字段及回执丢失后的重复写入可保存', t => {
  const f = fixture(t);
  const n = createNote(f.data, { body: '原文', title: '原题' });
  updateNote(f.data, n.id, { appendBody: '已确认追加' });
  const save = patch => f.call('scratchpad_ui_save', { id: n.id, ...patch });
  const conflict = save({ body: '面板草稿', expectedFields: { body: '原文' } });
  assert.equal(conflict.isError, true);
  assert.match(conflict.content[0].text, /其他编辑/);
  assert.equal(getNote(f.data, n.id).body, '原文\n\n已确认追加');
  const titleEdit = { title: '新题', expectedFields: { title: '原题' } };
  assert.equal(save(titleEdit).structuredContent.note.title, '新题');
  assert.equal(save(titleEdit).structuredContent.note.body, '原文\n\n已确认追加');
});

test('同一查询可命中 ifNoneMatch，切换查询、项目变动和联动删除均会失效', t => {
  const f = fixture(t);
  createNote(f.data, { title: 'alpha', linkedMemoryId: 'mem-test' });
  createNote(f.data, { title: 'beta' });
  const list = args => f.call('scratchpad_ui_list', args).structuredContent;
  const a = list({ query: 'alpha' });
  assert.deepEqual(list({ query: 'alpha', ifNoneMatch: a.revision }), { revision: a.revision, unchanged: true });
  assert.deepEqual(list({ query: 'beta', ifNoneMatch: a.revision }).notes.map(n => n.title), ['beta']);
  fs.writeFileSync(path.join(f.projects, 'demo.json'), '{"name":"project-changed"}');
  const changed = list({ query: 'alpha', ifNoneMatch: a.revision });
  assert.ok(changed.workspaces.includes('project-changed'));
  f.forget('mem-test');
  const pruned = list({ query: 'alpha', ifNoneMatch: changed.revision });
  assert.equal(pruned.prunedLinked.length, 1);
  assert.deepEqual(pruned.notes, []);
});

test('坏 JSON 和超限帧的诊断不包含正文，下一次 ping 正常', t => {
  const f = fixture(t);
  const marker = 'private-test-marker';
  const frames = f.lines(' '.repeat(16 * 1024 * 1024 + 1) + '\n' + marker + '\n' +
    JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 1 }) + '\n');
  assert.deepEqual(frames.messages.map(m => m.error?.code ?? m.id), [-32600, -32700, 1]);
  assert.ok(!JSON.stringify(frames).includes(marker));
});
