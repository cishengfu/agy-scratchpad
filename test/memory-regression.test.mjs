import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  getMemoryLedgerFingerprint,
  readMemoryForgetStateMap,
  readMemoryLinkState,
  syncForgottenLinkedNotes,
} from '../lib/memory-link.mjs';
import { createNote, getNote, updateNote } from '../lib/store.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scratchpad-memory-audit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scratch = path.join(root, 'scratch');
  const memory = path.join(root, 'memory');
  const shards = path.join(memory, 'memories');
  fs.mkdirSync(shards, { recursive: true });
  return { root, scratch, memory, shards, base: path.join(memory, 'memories.jsonl') };
}

function rows(file, ...records) {
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

const stamp = '2026-01-10T09:00:00Z';
const event = (type, targetId, ts = stamp) => ({ type, targetId, ts });

test('exact-ID replay preserves a prefix neighbour, an unresolved same-time restore and an unseen target', t => {
  const { scratch, memory, base, shards } = fixture(t);
  const ids = ['mem-short', 'mem-short-long', 'mem-tie', 'mem-ordered', 'mem-without-base'];
  const notes = ids.map((id) => createNote(scratch, {
    linkedMemoryId: id, title: 'fixture', shadowPinned: id === 'mem-short',
  }));
  rows(base, ...ids.slice(0, -1).map(id => ({ id, forgotten: false })));
  rows(path.join(shards, 'device-a.jsonl'), event('forget', ids[0]), event('unforget', ids[2]),
    event('unforget', ids[3]), event('forget', ids[3]), event('forget', ids[4]));
  rows(path.join(shards, 'device-z.jsonl'), event('forget', ids[2]));
  const { pruned } = syncForgottenLinkedNotes(scratch, memory);
  assert.deepEqual(pruned.map(n => n.id).sort(), [notes[0].id, notes[3].id].sort());
  const privateNotice = pruned.find(n => n.id === notes[0].id);
  assert.equal(privateNotice.shadowPinned, true);
  assert.deepEqual(Object.keys(privateNotice).sort(), ['id', 'linkedMemoryId', 'title']);
  for (const i of [1, 2, 4]) assert.ok(getNote(scratch, notes[i].id));
});

test('a corrupt, incomplete or unreadable ledger cannot authorize a partial deletion', t => {
  const { scratch, memory, base, shards } = fixture(t);
  const id = 'mem-test';
  const note = createNote(scratch, { linkedMemoryId: id, title: 'keep' });
  rows(base, { id, forgotten: true });
  const shard = path.join(shards, 'device.jsonl');
  function retained() {
    const result = syncForgottenLinkedNotes(scratch, memory);
    assert.deepEqual(result.pruned, []);
    assert.equal(result.incomplete, true);
    assert.equal(getNote(scratch, note.id).title, 'keep');
  }
  fs.writeFileSync(shard, '{"type":"unforget","targetId":');
  retained();
  rows(shard, event('unforget', id, 'invalid-time'));
  retained();
  rows(shard, event('forget', id, '2026-02-30T00:00:00Z'));
  retained();
  rows(shard, event('forget', id));
  rows(base, { id, forgotten: 'false' });
  retained();
  rows(base, { id, forgotten: true });
  const readdir = fs.readdirSync;
  const fault = t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === shards) throw Object.assign(new Error('mocked unavailable shard'), { code: 'EACCES' });
    return readdir(dir, ...args);
  });
  retained();
  fault.mock.restore();
  assert.equal(syncForgottenLinkedNotes(scratch, memory).pruned[0].id, note.id);
});

test('R4-11 遗忘清理区分锁内重读报忙与完成，重试仅删除仍关联的随笔', t => {
  const { scratch, memory, base } = fixture(t);
  rows(base, { id: 'linked', forgotten: true });
  const { id } = createNote(scratch, { linkedMemoryId: 'linked' });
  const target = path.join(scratch, 'notes', id + '.md');
  const read = fs.readFileSync;
  let busyOnScan = true;
  let blocked = false;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === target && busyOnScan) {
      busyOnScan = false;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    if (file === target && !blocked && fs.existsSync(path.join(scratch, '.scratchpad.lock'))) {
      blocked = true;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return read(file, ...args);
  });
  const scan = syncForgottenLinkedNotes(scratch, memory);
  assert.equal(busyOnScan, false);
  assert.deepEqual(scan, { pruned: [], incomplete: true });
  const first = syncForgottenLinkedNotes(scratch, memory);
  assert.equal(blocked, true);
  assert.equal(first.incomplete, true);
  assert.deepEqual(first.pruned, []);
  assert.ok(getNote(scratch, id));
  const next = syncForgottenLinkedNotes(scratch, memory);
  assert.equal(next.incomplete, false);
  assert.deepEqual(next.pruned.map(n => n.id), [id]);
  assert.equal(getNote(scratch, id), null);
});

test('基础记录不是遗忘事件；恢复事件优先，基线分歧、越界分片均不能授权清理', t => {
  const { scratch, memory, base, shards, root } = fixture(t);
  const linked = ['restored', 'disputed', 'encoded'].map(id => createNote(scratch, { linkedMemoryId: id }));
  rows(base, { id: 'restored', forgotten: true, ts: '2026-04-01T00:00:00Z' },
    { id: 'disputed', forgotten: false, ts: '2026-01-01T00:00:00Z' },
    { id: 'encoded', forgotten: true });
  const digest = 'mem-private-' + createHash('sha256').update('encoded').digest('hex');
  rows(path.join(shards, 'one.jsonl'), event('unforget', 'restored'),
    { ...event('unforget', digest), targetIdEncoding: 'sha256' },
    { id: 'disputed', forgotten: true, ts: '2026-04-01T00:00:00Z' });
  assert.deepEqual(syncForgottenLinkedNotes(scratch, memory).pruned, []);
  for (const note of linked) assert.ok(getNote(scratch, note.id));
  const foreign = path.join(root, 'outside');
  fs.mkdirSync(foreign);
  rows(path.join(foreign, 'one.jsonl'), event('forget', 'restored'));
  fs.renameSync(shards, path.join(memory, 'archived'));
  fs.symlinkSync(foreign, shards, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(syncForgottenLinkedNotes(scratch, memory).pruned, []);
  assert.ok(getNote(scratch, linked[0].id));
});

test('Junction memory root and hardlinked ledger work cleanly (cloud-sync compatible)', t => {
  const { root, scratch, memory, base } = fixture(t);
  const id = 'mem-cloud';
  const note = createNote(scratch, { linkedMemoryId: id, title: 'cloud linked' });
  const ledgerSource = path.join(root, 'cloud-ledger.jsonl');
  rows(ledgerSource, { id, forgotten: true });
  fs.linkSync(ledgerSource, base);

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const junctionRoot = path.join(root, 'linked-memory-root');
  fs.symlinkSync(memory, junctionRoot, linkType);

  assert.equal(readMemoryForgetStateMap(junctionRoot).get(id)?.forgotten, true);
  const { pruned } = syncForgottenLinkedNotes(scratch, junctionRoot);
  assert.equal(pruned.length, 1);
  assert.equal(pruned[0].id, note.id);
  assert.equal(getNote(scratch, note.id), null);
});

test('a note relinked or an unforget shard published during a scan survives that cleanup', t => {
  const { scratch, memory, base, shards } = fixture(t);
  const id = 'mem-old';
  const note = createNote(scratch, { linkedMemoryId: id });
  rows(base, { id, forgotten: true });
  const readdir = fs.readdirSync;
  let rebound = false;
  const rebind = t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === shards && !rebound) {
      rebound = true;
      updateNote(scratch, note.id, { linkedMemoryId: 'mem-new' });
    }
    return readdir(dir, ...args);
  });
  assert.deepEqual(syncForgottenLinkedNotes(scratch, memory).pruned, []);
  assert.equal(getNote(scratch, note.id).linkedMemoryId, 'mem-new');
  rebind.mock.restore();
  updateNote(scratch, note.id, { linkedMemoryId: id });
  let inventories = 0;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === shards && ++inventories === 2) {
      rows(path.join(shards, 'restored.jsonl'), event('unforget', id));
    }
    return readdir(dir, ...args);
  });
  assert.deepEqual(syncForgottenLinkedNotes(scratch, memory).pruned, []);
  assert.deepEqual(syncForgottenLinkedNotes(scratch, memory).pruned, []);
  assert.ok(getNote(scratch, note.id));
});

test('supersedes 链式追溯忽略已遗忘替代者、免疫环引用，且账本指纹仅随文件变化更新', t => {
  const { memory, base, shards } = fixture(t);
  assert.equal(getMemoryLedgerFingerprint(memory), 'empty');
  rows(
    base,
    { id: 'mem-a', summary: 'V1', ts: '2026-12-01T00:00:00Z', forgotten: false },
    { id: 'mem-b', summary: 'V2', ts: '2026-12-02T00:00:00Z', supersedes: 'mem-a', forgotten: false },
    { id: 'mem-c', summary: 'V3', ts: '2026-12-03T00:00:00Z', supersedes: 'mem-b', forgotten: false },
    { id: 'mem-d', summary: '保留旧版', ts: '2026-12-01T00:00:00Z', forgotten: false },
    { id: 'mem-e', summary: '已遗忘的新版', ts: '2026-12-04T00:00:00Z', supersedes: 'mem-d', forgotten: true },
    { id: 'mem-loop-1', summary: '环1', ts: '2026-12-01T00:00:00Z', supersedes: 'mem-loop-2', forgotten: false },
    { id: 'mem-loop-2', summary: '环2', ts: '2026-12-02T00:00:00Z', supersedes: 'mem-loop-1', forgotten: false }
  );
  const fp1 = getMemoryLedgerFingerprint(memory);
  assert.match(fp1, /^[a-f0-9]{16}$/);
  assert.equal(getMemoryLedgerFingerprint(memory), fp1);

  const linkState = readMemoryLinkState(memory);
  assert.deepEqual(linkState.supersededBy.get('mem-a'), { id: 'mem-c', summary: 'V3' });
  assert.deepEqual(linkState.supersededBy.get('mem-b'), { id: 'mem-c', summary: 'V3' });
  assert.equal(linkState.supersededBy.get('mem-c'), undefined);
  assert.equal(linkState.supersededBy.get('mem-d'), undefined, '已被遗忘的替代记忆不应触发提示');
  assert.ok(linkState.supersededBy.get('mem-loop-1'));

  rows(path.join(shards, 'd1.jsonl'), { id: 'mem-f', summary: '新增分片', ts: '2026-12-05T00:00:00Z', forgotten: false });
  assert.notEqual(getMemoryLedgerFingerprint(memory), fp1);
});
