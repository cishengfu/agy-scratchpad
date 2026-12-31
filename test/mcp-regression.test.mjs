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
  function lines(input, busyFile) {
    // 仅让指定文件第一次读报忙，实际写入、删除、后续读取和 RPC 仍走生产代码。
    const preload = `
      import fs from 'node:fs';
      const read = fs.readFileSync;
      fs.readFileSync = (file, ...args) => {
        if (file === ${JSON.stringify(busyFile)}) {
          fs.readFileSync = read;
          process.stderr.write('EBUSY');
          throw Object.assign(new Error('fixture'), { code: 'EBUSY' });
        }
        return read(file, ...args);
      };`;
    const argv = busyFile ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload), server] : [server];
    const p = spawnSync(process.execPath, argv, {
      input, encoding: 'utf8', timeout: 10000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, NODE_OPTIONS: '', PATH: root, HOME: root, USERPROFILE: root,
        AGY_SCRATCHPAD_HOME: data, AGY_MEMORY_HOME: memory, AGY_PROJECTS_DIR: projects },
    });
    assert.ifError(p.error);
    assert.equal(p.status, 0, p.stderr);
    if (busyFile) assert.equal(p.stderr, 'EBUSY');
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

test('R4-08 删除只接受确认时的版本，连续更新后旧版不得删，旧调用仍可省略版本', t => {
  const f = fixture(t);
  const { id, updatedAt } = createNote(f.data, { body: '第一版' });
  t.mock.method(Date, 'now', () => Date.parse(updatedAt));
  const second = updateNote(f.data, id, { appendBody: '继续补充' });
  const third = updateNote(f.data, id, { title: '最终标题' });
  assert.equal(new Set([updatedAt, second.updatedAt, third.updatedAt]).size, 3);
  for (const expectedUpdatedAt of [updatedAt, second.updatedAt, '']) {
    const result = f.call('scratchpad_ui_delete', { id, expectedUpdatedAt });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /刷新/);
    assert.deepEqual(getNote(f.data, id), third);
  }
  assert.equal(f.call('scratchpad_ui_delete', { id, expectedUpdatedAt: 1 }).isError, true);
  assert.equal(f.call('scratchpad_ui_delete', { id, expectedUpdatedAt: third.updatedAt }).structuredContent.deleted, true);
  assert.equal(getNote(f.data, id), null);
  const legacy = createNote(f.data);
  assert.equal(f.call('scratchpad_ui_delete', { id: legacy.id }).structuredContent.deleted, true);
});

test('R4-09 过期普通置顶不能揭开影子，反向切换也核一对旧值，明确转换仍可用', t => {
  const f = fixture(t);
  const { id } = createNote(f.data, { title: '影子卡', status: 'discussing' });
  const plain = { pinned: false, shadowPinned: false };
  const shadow = { pinned: false, shadowPinned: true };
  const pin = { pinned: true, shadowPinned: false };
  const save = (next, expectedFields) => f.call('scratchpad_ui_save', { id, ...next, expectedFields });
  f.call('scratchpad_update', { id, shadowPinned: true });
  for (const base of [plain, { pinned: false }, undefined]) {
    assert.equal(save(pin, base).isError, true);
    assert.equal(getNote(f.data, id).shadowPinned, true);
    assert.equal(f.call('scratchpad_list', { id }).isError, true);
  }
  assert.equal(save(pin, shadow).structuredContent.note.pinned, true);
  assert.equal(save(shadow, plain).isError, true);
  assert.equal(getNote(f.data, id).pinned, true);
  const switched = save(shadow, pin).structuredContent.note;
  assert.deepEqual([switched.pinned, switched.shadowPinned, switched.status], [false, true, 'discussing']);
});

const frame = (id, name, args = {}) =>
  JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n';

test('R4-10 新建、修改、删除落盘后旁卡读忙，仍返回提交回执，真正的冲突仍报错', t => {
  const f = fixture(t);
  createNote(f.data, { id: 'busy', body: '不相关' });
  const busy = path.join(f.data, 'notes', 'busy.md');
  function commit(name, args) {
    const { messages } = f.lines(frame(1, name, args) + frame(2, 'scratchpad_ui_list'), busy);
    const [write, refresh] = messages.map(m => m.result);
    assert.equal(write.isError, undefined);
    assert.equal(write.structuredContent.counts, null);
    assert.equal(refresh.structuredContent.counts.all, name === 'scratchpad_ui_delete' ? 1 : 2);
    return write.structuredContent;
  }
  const { note } = commit('scratchpad_ui_save', { body: '初稿' });
  assert.ok(note.id);
  assert.deepEqual(getNote(f.data, note.id), note);
  const saved = commit('scratchpad_ui_save', { id: note.id, body: '修改稿', expectedFields: { body: '初稿' } });
  assert.equal(saved.note.body, '修改稿');
  assert.deepEqual(getNote(f.data, note.id), saved.note);
  assert.equal(f.call('scratchpad_ui_save', { id: note.id, body: '冲突稿', expectedFields: { body: '初稿' } }).isError, true);
  const removed = commit('scratchpad_ui_delete', { id: note.id, expectedUpdatedAt: saved.note.updatedAt });
  assert.equal(removed.deleted, true);
  assert.equal(removed.id, note.id);
  assert.equal(getNote(f.data, note.id), null);
});

test('R4-11 读取账本一次忙，同进程同指纹的轮询仍重试，成功后恢复 unchanged', t => {
  const f = fixture(t);
  f.forget('linked');
  const emptyRevision = f.call('scratchpad_ui_list').structuredContent.revision;
  const n = createNote(f.data, { linkedMemoryId: 'linked' });
  const ledger = path.join(path.dirname(f.data), 'memory', 'memories.jsonl');
  const open = frame(1, 'scratchpad_open');
  const warm = msg => msg.result._meta['agy-scratchpad/initialSnapshot'];
  const initial = warm(f.lines(open, ledger).messages[0]);
  assert.equal(initial.notes[0].id, n.id);
  const poll = frame(2, 'scratchpad_ui_list', { ifNoneMatch: initial.revision });
  const afterRecovery = frame(3, 'scratchpad_ui_list', { ifNoneMatch: emptyRevision });
  const [first, next, again] = f.lines(open + poll + afterRecovery, ledger).messages;
  assert.equal(warm(first).notes[0].id, n.id);
  assert.equal(warm(first).revision, initial.revision);
  assert.deepEqual(next.result.structuredContent.prunedLinked?.map(item => item.id), [n.id]);
  assert.equal(next.result.structuredContent.notes.length, 0);
  assert.deepEqual(again.result.structuredContent, { unchanged: true, revision: emptyRevision });
  assert.equal(getNote(f.data, n.id), null);
});

test('影子只在面板或明确授权读取中返回，单 ID 查询默认拦截，只读列表无删文件副作用', t => {
  const f = fixture(t);
  const marker = 'private-fixture-credential';
  const note = createNote(f.data, { title: marker, body: marker, workspace: marker, tags: [marker],
    shadowPinned: true, linkedMemoryId: 'mem-private' });
  const opened = f.call('scratchpad_open');
  assert.ok(!JSON.stringify([opened.content, opened.structuredContent]).includes(marker));
  assert.equal(opened._meta['agy-scratchpad/initialSnapshot'].notes[0].body, marker);
  assert.ok(!JSON.stringify(f.call('scratchpad_list')).includes(marker));
  assert.ok(JSON.stringify(f.call('scratchpad_ui_list')).includes(marker));
  // 单 ID 查询未传 includeShadow: true 时必须拦截且不泄露私密字段
  const blockedById = f.call('scratchpad_list', { id: note.id });
  assert.equal(blockedById.isError, true);
  assert.ok(!JSON.stringify(blockedById).includes(marker));
  // 显式传 includeShadow: true 时才允许返回
  assert.ok(JSON.stringify(f.call('scratchpad_list', { id: note.id, includeShadow: true })).includes(marker));
  const invalid = f.call('scratchpad_list', { includeShadow: 'false' });
  assert.equal(invalid.isError, true);
  assert.ok(!JSON.stringify(invalid).includes(marker));
  // 记忆遗忘后，scratchpad_list 保持纯只读不删文件；scratchpad_open 才触发同步清理且不回显影子私密字段
  f.forget('mem-private');
  const readOnlyList = f.call('scratchpad_list');
  assert.ok(!JSON.stringify(readOnlyList).includes(marker));
  assert.ok(getNote(f.data, note.id), 'scratchpad_list 必须纯只读，不得产生删文件副作用');
  const openClean = f.call('scratchpad_open');
  assert.ok(!JSON.stringify([openClean.content, openClean.structuredContent]).includes(marker));
  assert.match(openClean.content[0].text, /清理/);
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

test('安装态（仅含 plugin.json 无 package.json）initialize 精确回报 plugin.json 版本号', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scratchpad-ver-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'plugin');
  fs.mkdirSync(path.join(installed, 'scripts'), { recursive: true });
  fs.cpSync(fileURLToPath(new URL('../lib', import.meta.url)), path.join(installed, 'lib'), { recursive: true });
  fs.copyFileSync(server, path.join(installed, 'scripts', 'mcp-server.mjs'));
  fs.copyFileSync(fileURLToPath(new URL('../plugin.json', import.meta.url)), path.join(installed, 'plugin.json'));
  const expectedVer = JSON.parse(fs.readFileSync(path.join(installed, 'plugin.json'), 'utf8')).version;
  assert.equal(fs.existsSync(path.join(installed, 'package.json')), false);
  const p = spawnSync(process.execPath, [path.join(installed, 'scripts', 'mcp-server.mjs')], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n',
    encoding: 'utf8',
    timeout: 8000,
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  assert.ifError(p.error);
  assert.equal(p.status, 0, p.stderr);
  const res = JSON.parse(p.stdout.trim());
  assert.equal(res.result.serverInfo.version, expectedVer);
  assert.notEqual(res.result.serverInfo.version, '0.1.0');
});

test('无锁指纹短路：scratchpad_ui_list 命中 ifNoneMatch 与 scratchpad_list 均不触碰写锁', t => {
  const f = fixture(t);
  createNote(f.data, { title: 'lockfree-note', body: 'hello' });
  const first = f.call('scratchpad_ui_list', {}).structuredContent;
  assert.ok(first.revision);
  // 故意放置与锁目录同名的普通文件；任何企图获取 withNotesLock 的调用都会立即抛错
  const lockSentinel = path.join(f.data, '.scratchpad.lock');
  fs.writeFileSync(lockSentinel, 'sentinel-file');
  const shortCircuit = f.call('scratchpad_ui_list', { ifNoneMatch: first.revision }).structuredContent;
  assert.deepEqual(shortCircuit, { unchanged: true, revision: first.revision });
  const listRes = f.call('scratchpad_list', {});
  assert.equal(listRes.isError, undefined);
  assert.match(listRes.content[0].text, /lockfree-note/);
  // 写操作仍正确持有写锁并检测到锁异常
  const writeRes = f.call('scratchpad_add', { title: 'should-block' });
  assert.equal(writeRes.isError, true);
  fs.unlinkSync(lockSentinel);
});

test('archived 懒加载分页：首屏快照默认省略归档，按需分页拉取历史一条不丢', t => {
  const f = fixture(t);
  createNote(f.data, { title: '活跃待办1', status: 'pending', body: 'active-1' });
  createNote(f.data, { title: '活跃待办2', status: 'done', body: 'active-2' });
  for (let i = 1; i <= 25; i++) {
    createNote(f.data, {
      id: `arch-${String(i).padStart(2, '0')}`,
      title: `历史归档-${i}`,
      status: 'archived',
      body: `归档正文-${i}-` + 'x'.repeat(200),
    });
  }
  const opened = f.call('scratchpad_open', {});
  const warm = opened._meta['agy-scratchpad/initialSnapshot'];
  assert.equal(warm.counts.all, 27);
  assert.equal(warm.counts.archived, 25);
  assert.equal(warm.notes.length, 2, '首屏快照默认仅携带非归档活跃条目');
  assert.equal(warm.archivedOmitted, true);
  assert.equal(warm.archivedTotal, 25);
  assert.equal(warm.archivedHasMore, true);

  const mainList = f.call('scratchpad_ui_list', {}).structuredContent;
  assert.equal(mainList.notes.length, 2);
  assert.equal(mainList.archivedOmitted, true);

  const page1 = f.call('scratchpad_ui_list', { status: 'archived', offset: 0, limit: 10 }).structuredContent;
  assert.equal(page1.archivedPage, true);
  assert.equal(page1.notes.length, 10);
  assert.equal(page1.total, 25);
  assert.equal(page1.hasMore, true);

  const page3 = f.call('scratchpad_ui_list', { status: 'archived', offset: 20, limit: 10 }).structuredContent;
  assert.equal(page3.notes.length, 5);
  assert.equal(page3.total, 25);
  assert.equal(page3.hasMore, false);
});

test('关联记忆 supersedes 只读轻提示：返回更新标记但绝不改写随笔原文件', t => {
  const f = fixture(t);
  const note = createNote(f.data, { title: '旧规范待办', body: '保留原始正文', linkedMemoryId: 'mem-old-1' });
  const rawBefore = fs.readFileSync(path.join(f.data, 'notes', `${note.id}.md`), 'utf8');
  fs.writeFileSync(
    path.join(path.dirname(f.data), 'memory', 'memories.jsonl'),
    [
      JSON.stringify({ id: 'mem-old-1', summary: '旧版规范', ts: '2026-12-10T01:00:00Z', forgotten: false }),
      JSON.stringify({
        id: 'mem-new-2',
        summary: '新版最高画质规范',
        ts: '2026-12-11T01:00:00Z',
        supersedes: 'mem-old-1',
        forgotten: false,
      }),
    ].join('\n') + '\n'
  );
  const opened = f.call('scratchpad_open', {});
  const warmNote = opened._meta['agy-scratchpad/initialSnapshot'].notes.find((n) => n.id === note.id);
  assert.equal(warmNote.linkedMemorySuperseded, true);
  assert.equal(warmNote.linkedMemorySupersededBy, 'mem-new-2');
  assert.equal(warmNote.linkedMemorySupersededSummary, '新版最高画质规范');

  const uiNote = f.call('scratchpad_ui_list', {}).structuredContent.notes.find((n) => n.id === note.id);
  assert.equal(uiNote.linkedMemorySuperseded, true);

  const textList = f.call('scratchpad_list', {}).content[0].text;
  assert.match(textList, /记忆已更新/);
  const textById = f.call('scratchpad_list', { id: note.id }).content[0].text;
  assert.match(textById, /关联记忆已更新 → mem-new-2/);

  // 严格只读检测：磁盘上的随笔原件必须一字未改
  assert.equal(fs.readFileSync(path.join(f.data, 'notes', `${note.id}.md`), 'utf8'), rawBefore);
});
