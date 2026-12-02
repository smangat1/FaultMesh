'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createLiveReview } = require('./live-review.cjs');

test('live replay validates page cursors, rejects unsafe file requests, and isolates project switches', async () => {
  const children = [];
  const events = [];
  const invocations = [];
  const review = createLiveReview({
    command: 'faultmesh',
    spawn: (_command, args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.kill = (signal) => proc.emit('close', null, signal);
      children.push({ proc, args });
      return proc;
    },
    send: (event) => events.push(event),
    runJsonCommand: async (args) => { invocations.push(args); return { before: 'captured' }; },
  });
  const emit = (child, session_id, after, sequence) => {
    const text = JSON.stringify({
      schema_version: 'replay-record-page-1.0', session_id, after, changes: {},
      records: [{session_id, sequence, id: 'record-name'}],
    }) + '\n';
    child.stdout.emit('data', Buffer.from(text.slice(0, 10)));
    child.stdout.emit('data', Buffer.from(text.slice(10)));
  };
  review.start('project-one');
  const [first] = children;
  assert.deepEqual(first.args.slice(0, 5), [
    'replay-records', 'project-one', '--follow', '--after', '0',
  ]);
  emit(first.proc, 'project-one', 0, 1);
  await assert.rejects(review.readFile('project-one', 1, '../private'), /invalid/);
  assert.deepEqual(await review.readFile('project-one', 1, 'a/main.py'), { before: 'captured' });
  assert.deepEqual(invocations[0], ['replay-live-file', '--', 'project-one', '1', 'a/main.py']);
  review.start('project-two');
  emit(first.proc, 'project-one', 1, 2);
  assert.deepEqual(events.map(e => [e.type, e.recording]), [
    ['reset', 'project-one'], ['page', 'project-one'], ['reset', 'project-two'],
  ]);
  await assert.rejects(review.readFile('project-one', 1, 'a/main.py'), /invalid/);
  review.dispose();
});

test('earlier pages are bounded, recording scoped and do not advance the live cursor', async () => {
  const invocations = [];
  let reader;
  const events = [];
  const review = createLiveReview({
    command: 'faultmesh',
    spawn: () => {
      reader = new EventEmitter();
      reader.stdout = new EventEmitter();
      reader.kill = () => {};
      return reader;
    },
    send: (event) => events.push(event),
    runJsonCommand: async (args) => {
      invocations.push(args);
      return { schema_version: 'replay-record-page-1.0', session_id: 'one', after: 7,
        records: [{ session_id: 'one', id: 'e8', sequence: 8 }], changes: {} };
    },
  });
  const emit = (after) => reader.stdout.emit('data', Buffer.from(JSON.stringify({
    schema_version: 'replay-record-page-1.0', session_id: 'one', after, changes: {},
    records: [{ session_id: 'one', id: `e${after + 1}`, sequence: after + 1 }],
  }) + '\n'));
  review.start('one');
  emit(9);
  await assert.rejects(review.readEarlier('other', 9, 1), /invalid/);
  await assert.rejects(review.readEarlier('one', 15, 1), /invalid/);
  await assert.rejects(review.readEarlier('one', 9, 200), /invalid/);
  const result = await review.readEarlier('one', 9, 1);
  assert.deepEqual(result.records.map(r => r.sequence), [8]);
  assert.deepEqual(invocations[0], ['replay-records', '--before', '9', '--limit', '1', '--', 'one']);
  emit(10);
  assert.deepEqual(events.filter(e => e.type === 'page').map(e => e.records[0].sequence), [10, 11]);
  review.dispose();
});

test('switching a prompt supersedes its old page reads without aborting the original-text slot', async () => {
  let reader;
  const reads = [];
  const review = createLiveReview({
    command: 'faultmesh',
    spawn: () => {
      reader = new EventEmitter();
      reader.stdout = new EventEmitter();
      reader.kill = () => {};
      return reader;
    },
    send: () => {},
    runJsonCommand: (args, { signal }) => new Promise((resolve) => {
      const sequence = Number(args[2]) - 1;
      reads.push({ signal, resolve: () => resolve({
        schema_version: 'replay-record-page-1.0', session_id: 'one', after: sequence - 1,
        records: [{ session_id: 'one', id: `e${sequence}`, sequence }], changes: {},
      }) });
    }),
  });
  review.start('one');
  reader.stdout.emit('data', Buffer.from(JSON.stringify({
    schema_version: 'replay-record-page-1.0', session_id: 'one', after: 9,
    records: [{ session_id: 'one', id: 'e10', sequence: 10 }], changes: {},
  }) + '\n'));
  const original = review.readEarlier('one', 5, 1);
  const stale = review.readEarlier('one', 9, 48);
  const current = review.readEarlier('one', 7, 48);
  assert.deepEqual(reads.map(({ signal }) => signal.aborted), [false, true, false]);
  const rejected = assert.rejects(stale, /unavailable/);
  for (const read of reads) read.resolve();
  await rejected;
  assert.equal((await original).records[0].sequence, 4);
  assert.equal((await current).records[0].sequence, 6);
  review.dispose();
});
