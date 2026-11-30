import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import {
  atomicWriteFile,
  createNote,
  deleteNote,
  discoverAntigravityProjects,
  ensureStore,
  getDataDir,
  getNote,
  getNotesRevision,
  listNotes,
  readUtf8File,
  updateNote,
  withNotesLock,
} from '../lib/store.mjs';

const moduleUrl = new URL('../lib/store.mjs', import.meta.url).href;
function temp(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'scratch-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('existing IDs, malformed UTF-8 and hand-edited frontmatter preserve notes safely', t => {
  const dir = temp(t);
  createNote(dir, { id: 'first', body: 'first body' });
  createNote(dir, { id: 'second', body: 'second body' });
  assert.throws(() => createNote(dir, { id: 'second', body: 'replacement' }));

  const first = path.join(dir, 'notes', 'first.md');
  const second = path.join(dir, 'notes', 'second.md');
  const before = fs.readFileSync(second);

  // 手改漏掉闭合 --- 或错改 id/大小写 shadowpinned 不得让随笔从列表消失，且隐私只严不松
  fs.writeFileSync(first, '---\nid: "wrong"\nshadowPinned: true\nprivate draft');
  assert.equal(getNote(dir, 'first').id, 'first');
  assert.match(getNote(dir, 'first').body, /private draft/);

  fs.writeFileSync(first, '---\nid: "renamed"\nShadowPinned: true\nshadowPinned: false\n---\nprivate draft');
  const parsed = getNote(dir, 'first');
  assert.equal(parsed.id, 'first');
  assert.equal(parsed.shadowPinned, true);
  assert.equal(listNotes(dir, { includeShadow: false }).notes.some((n) => n.id === 'first'), false);

  // 坏 UTF-8 二进制文件跳过且保留原件，不影响其他随笔
  const badBytes = Buffer.from([0xff, 0xfe, 0xfa]);
  fs.writeFileSync(first, badBytes);
  assert.throws(() => updateNote(dir, 'first', { body: 'changed' }));
  assert.deepEqual(listNotes(dir).notes.map((note) => note.id), ['second']);
  assert.deepEqual(fs.readFileSync(first), badBytes);
  assert.deepEqual(fs.readFileSync(second), before);
});

test('metadata edits preserve hand-edited fields, comments and the existing body', t => {
  const dir = temp(t);
  ensureStore(dir);
  const file = path.join(dir, 'notes', 'legacy.md');
  const tail = '\r\ncontents  \r\n\r\n\r\n';
  fs.writeFileSync(file, '---\r\nid: legacy\r\n# my field\r\ncustom: "keep"\r\n---\r\n' + tail);
  const note = updateNote(dir, 'legacy', { pinned: true });
  assert.equal(note.pinned, true);
  const edited = fs.readFileSync(file, 'utf8');
  assert.ok(edited.includes('# my field\r\ncustom: "keep"\r\n'));
  assert.ok(edited.endsWith('---\r\n' + tail));
  assert.equal(getNote(dir, 'legacy').body, 'contents  ');
});

test('手改的隐私声明在未闭合头部与行尾注释下依然有效', t => {
  const root = temp(t);
  createNote(root, { id: 'private' });
  const file = path.join(root, 'notes', 'private.md');
  for (const tail of ['---\n私人便笺', '私人便笺']) {
    fs.writeFileSync(file, "---\n'ShAdOwPiNnEd': true # 我的标记\n" + tail);
    assert.equal(getNote(root, 'private').shadowPinned, true);
    assert.deepEqual(listNotes(root, { includeShadow: false }).notes, []);
    assert.match(getNote(root, 'private').body, /私人便笺/);
  }
  fs.writeFileSync(file, '---\nShadowPinned: true\nshadowPinned: false\n---\n便笺');
  updateNote(root, 'private', { shadowPinned: false });
  assert.equal(getNote(root, 'private').shadowPinned, false);
});

test('子目录越界时在读写前返回中文错误，根目录自身可使用 Junction', t => {
  const root = temp(t);
  const data = path.join(root, 'data');
  const neighbor = path.join(root, 'other');
  fs.mkdirSync(data);
  fs.mkdirSync(neighbor);
  fs.symlinkSync(neighbor, path.join(data, 'notes'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => ensureStore(data), /子目录/);
  assert.deepEqual(fs.readdirSync(neighbor), []);
});

test('活进程解锁遇一次共享冲突可自动归还，后继持有者不受影响', async t => {
  const root = temp(t);
  const lock = path.join(root, '.scratchpad.lock');
  const rename = fs.renameSync;
  let blocked = true;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === lock && blocked) {
      blocked = false;
      throw Object.assign(new Error('simulated busy'), { code: 'EBUSY' });
    }
    return rename(from, to);
  });
  assert.equal(withNotesLock(root, () => 7), 7);
  assert.ok(fs.existsSync(lock));
  for (let i = 0; fs.existsSync(lock) && i < 50; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(!fs.existsSync(lock));
  assert.equal(withNotesLock(root, () => 8), 8);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('Junction data/projects dirs and hardlinked notes work cleanly; relative overrides and symlinked note files are rejected', t => {
  const root = temp(t);
  const targetData = path.join(root, 'cloud-synced-data');
  const targetProjects = path.join(root, 'cloud-projects');
  fs.mkdirSync(targetData);
  fs.mkdirSync(targetProjects);
  fs.writeFileSync(path.join(targetProjects, 'real.json'), '{"name":"synced-project"}');

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const linkedData = path.join(root, 'linked-data');
  const linkedProjects = path.join(root, 'linked-projects');
  fs.symlinkSync(targetData, linkedData, linkType);
  fs.symlinkSync(targetProjects, linkedProjects, linkType);

  assert.deepEqual(discoverAntigravityProjects(linkedProjects), ['synced-project']);
  const created = createNote(linkedData, { id: 'sample', title: 'cloud note', body: 'ok' });
  assert.equal(created.title, 'cloud note');

  // 硬链接普通笔记文件（nlink > 1）允许读取
  const hardlinkedFile = path.join(linkedData, 'notes', 'hardlinked.md');
  fs.linkSync(path.join(linkedData, 'notes', 'sample.md'), hardlinkedFile);
  assert.equal(getNote(linkedData, 'hardlinked').title, 'cloud note');

  // 单条笔记本身为符号链接文件时仍拒绝读取/删除
  const outsideFile = path.join(root, 'outside.md');
  fs.writeFileSync(outsideFile, '---\ntitle: outside\n---\nsecret');
  const symlinkedNote = path.join(linkedData, 'notes', 'symnote.md');
  try {
    fs.symlinkSync(outsideFile, symlinkedNote, 'file');
    assert.throws(() => getNote(linkedData, 'symnote'));
    assert.throws(() => deleteNote(linkedData, 'symnote'));
  } catch (err) {
    // Windows 未开开发者模式可能无权建文件级 symlink，跳过该子断言但保留 Junction 与硬链接实测
    if (err.code !== 'EPERM') throw err;
  }

  const previous = process.env.AGY_SCRATCHPAD_HOME;
  try {
    process.env.AGY_SCRATCHPAD_HOME = 'depends-on-working-directory';
    assert.throws(() => getDataDir());
    if (process.platform === 'win32') {
      process.env.AGY_SCRATCHPAD_HOME = '//?/' + targetData.replaceAll('\\', '/');
      assert.throws(() => getDataDir());
      assert.throws(() => ensureStore(process.env.AGY_SCRATCHPAD_HOME));
    }
  } finally {
    if (previous === undefined) delete process.env.AGY_SCRATCHPAD_HOME;
    else process.env.AGY_SCRATCHPAD_HOME = previous;
  }
});

test('a same-size replacement changes the revision; transient read errors cannot become an empty snapshot', t => {
  const dir = temp(t);
  const n = createNote(dir, { id: 'sample', body: 'one' });
  const file = path.join(dir, 'notes', n.id + '.md');
  const before = getNotesRevision(dir);
  const time = fs.statSync(file).mtime;
  const replacement = path.join(dir, 'notes', '.fixture');
  fs.writeFileSync(replacement, fs.readFileSync(file, 'utf8').replace('one\n', 'two\n'));
  fs.utimesSync(replacement, time, time);
  fs.renameSync(replacement, file);
  assert.notEqual(before, getNotesRevision(dir));
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (String(target) === file) throw Object.assign(new Error('temporary sharing conflict'), { code: 'EBUSY' });
    return read(target, ...args);
  });
  assert.throws(() => listNotes(dir), /稍后/);
});

test('two writers append to the same note without losing either update', async t => {
  const dir = temp(t);
  createNote(dir, { id: 'shared', body: 'seed' });
  // 模拟上次启动留下的旧格式锁；两个写者从同一采集屏障开始。
  const previousLock = path.join(dir, '.scratchpad.lock');
  fs.mkdirSync(previousLock);
  fs.writeFileSync(path.join(previousLock, 'owner.json'), JSON.stringify({ pid: process.pid, started: 0 }));
  const shared = new SharedArrayBuffer(4);
  const program = new URL('data:text/javascript,' + encodeURIComponent(`
    import { workerData } from 'node:worker_threads';
    const { updateNote } = await import(workerData.moduleUrl);
    const ready = new Int32Array(workerData.shared);
    Atomics.add(ready, 0, 1); Atomics.notify(ready, 0);
    if (Atomics.load(ready, 0) < 2) Atomics.wait(ready, 0, 1, 5000);
    for (let i = 0; i < 8; i++) updateNote(workerData.dir, 'shared', { appendBody: workerData.label + i });
  `));
  await Promise.all(['A', 'B'].map(label => new Promise((resolve, reject) => {
    const worker = new Worker(program, { workerData: { moduleUrl, shared, dir, label } });
    worker.once('error', reject);
    worker.once('exit', code => code ? reject(new Error('worker exit ' + code)) : resolve());
  })));
  const parts = getNote(dir, 'shared').body.split('\n\n');
  assert.equal(parts.length, 17);
  for (const label of ['A', 'B']) for (let i = 0; i < 8; i++) assert.ok(parts.includes(label + i));
});

test('failed atomicWriteFile preserves original bytes and cleans temporary file', t => {
  const dir = temp(t);
  const target = path.join(dir, 'keep.md');
  fs.writeFileSync(target, 'original', 'utf8');
  t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('simulated rename failure'), { code: 'EIO' });
  });
  assert.throws(() => atomicWriteFile(target, 'replacement'), /simulated rename failure/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(dir), ['keep.md']);
});

test('exit before publishing a rewrite preserves data and the next writer can proceed', t => {
  const dir = temp(t);
  createNote(dir, { id: 'saved', body: 'committed' });
  const program = `
    import fs from 'node:fs'; import path from 'node:path';
    import { updateNote } from ${JSON.stringify(moduleUrl)};
    const target = path.join(process.env.AGY_SCRATCHPAD_HOME, 'notes', 'saved.md');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => { if (to === target) process.exit(73); return rename(from, to); };
    updateNote(process.env.AGY_SCRATCHPAD_HOME, 'saved', { body: 'interrupted' });
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    timeout: 7000, encoding: 'utf8', env: { ...process.env, AGY_SCRATCHPAD_HOME: dir, NODE_OPTIONS: '' },
  });
  assert.ifError(child.error);
  assert.equal(child.status, 73, child.stderr);
  assert.equal(getNote(dir, 'saved').body, 'committed');
  assert.equal(updateNote(dir, 'saved', { appendBody: 'recovered' }).body, 'committed\n\nrecovered');
  assert.equal(fs.existsSync(path.join(dir, '.scratchpad.lock')), false);
});

test('readUtf8File decodes UTF-8 and rejects invalid byte sequences cleanly', t => {
  const dir = temp(t);
  const validFile = path.join(dir, 'valid.txt');
  const badFile = path.join(dir, 'bad.txt');
  fs.writeFileSync(validFile, 'ok-content', 'utf8');
  fs.writeFileSync(badFile, Buffer.from([0xff, 0xfe, 0xfa]));

  assert.equal(readUtf8File(validFile), 'ok-content');
  assert.throws(() => readUtf8File(badFile), /文件不是完整 UTF-8 文本，已保留原件。/);
});

test('store.mjs does not spawn powershell.exe or ps for PID checks', () => {
  const src = fs.readFileSync(new URL('../lib/store.mjs', import.meta.url), 'utf8');
  assert.equal(src.includes('powershell'), false);
  assert.equal(src.includes('/bin/ps'), false);
});
