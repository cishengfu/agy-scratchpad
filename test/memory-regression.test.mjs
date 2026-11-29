import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readMemoryForgetStateMap, syncForgottenLinkedNotes } from '../lib/memory-link.mjs';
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
    assert.deepEqual(syncForgottenLinkedNotes(scratch, memory).pruned, []);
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
