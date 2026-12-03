'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { resolveBackend } = require('./backend.cjs');

const {
  CHANNELS,
  HISTORY_IMPORT_TIMEOUT_MS,
  SpectateStreamParser,
  attachSpectateBridge,
  validateSpectateRecord,
} = require('./spectate-main.cjs');

test('backend resolution uses an explicit executable or a virtual environment without PATH', (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faultmesh checkout '));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const makeExecutable = (...parts) => {
    const file = path.join(root, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '', { mode: 0o700 });
    return file;
  };
  const onPath = makeExecutable('path', 'faultmesh');
  const env = { PATH: path.dirname(onPath) };
  assert.throws(() => resolveBackend({ root, env }), /backend is missing/);

  const active = makeExecutable('active', 'bin', 'faultmesh');
  env.VIRTUAL_ENV = path.join(root, 'active');
  assert.equal(resolveBackend({ root, env, platform: 'darwin' }), active);
  const local = makeExecutable('.venv', 'bin', 'faultmesh');
  assert.equal(resolveBackend({ root, env, platform: 'darwin' }), local);
  const windows = makeExecutable('.venv', 'Scripts', 'faultmesh.exe');
  assert.equal(resolveBackend({ root, env, platform: 'win32' }), windows);

  env.FAULTMESH_EXECUTABLE = active;
  assert.equal(resolveBackend({ root, env }), active);
  for (const invalid of ['faultmesh', path.dirname(local), path.join(root, 'missing')]) {
    env.FAULTMESH_EXECUTABLE = invalid;
    assert.throws(() => resolveBackend({ root, env }), /FAULTMESH_EXECUTABLE/);
  }
});

function sessionStarted(sequence = 1) {
  return {
    schema_version: 'spectate-1.1',
    session_id: 'session-test',
    sequence,
    emitted_at: '2026-10-26T20:00:00Z',
    event: 'session_started',
    root_display_name: 'project',
    limits: {},
    ignore: {},
    diff_base: 'previous stable snapshot',
    tests_rerun: false,
  };
}

function sessionEnded(sequence = 2) {
  return {
    schema_version: 'spectate-1.1',
    session_id: 'session-test',
    sequence,
    emitted_at: '2026-10-26T20:00:01Z',
    event: 'session_ended',
    reason: 'test',
  };
}

test('stream parser accepts fragmented ordered records', () => {
  const records = [];
  const errors = [];
  const parser = new SpectateStreamParser({
    maxLineBytes: 4096,
    onRecord: (record) => records.push(record),
    onError: (error) => errors.push(error),
  });
  const stream = `${JSON.stringify(sessionStarted())}\n${JSON.stringify(sessionEnded())}\n`;
  parser.push(Buffer.from(stream.slice(0, 19)));
  parser.push(Buffer.from(stream.slice(19)));

  assert.deepEqual(records.map((record) => record.event), ['session_started', 'session_ended']);
  assert.equal(errors.length, 0);
});

test('stream parser rejects malformed, oversized, and out-of-order lines', () => {
  const records = [];
  const errors = [];
  const parser = new SpectateStreamParser({
    maxLineBytes: 256,
    onRecord: (record) => records.push(record),
    onError: (error) => errors.push(error.message),
  });
  parser.push(Buffer.from('{bad json}\n'));
  parser.push(Buffer.from(`${'x'.repeat(300)}\n`));
  parser.push(Buffer.from(`${JSON.stringify(sessionStarted(2))}\n`));

  assert.equal(records.length, 0);
  assert.equal(errors.length, 3);
  assert.ok(errors.some((message) => message.includes('exceeds')));
  assert.ok(errors.some((message) => message.includes('sequence 1')));
});

test('record validation rejects unknown event names and fields', () => {
  assert.throws(
    () => validateSpectateRecord({ ...sessionStarted(), event: 'model_explanation' }),
    /unknown spectate event/,
  );
  assert.throws(
    () => validateSpectateRecord({ ...sessionStarted(), renderer_path: '/tmp' }),
    /unknown fields/,
  );
});

test('record validation accepts filesystem observations without parse status', () => {
  const record = {
    schema_version: 'spectate-1.1',
    session_id: 'session-test',
    sequence: 2,
    emitted_at: '2026-12-02T00:00:01Z',
    observed_at: '2026-12-02T00:00:00Z',
    event: 'file_changed',
    event_id: 'observation-1',
    replay_record_id: 'record-1',
    path: 'nested/README',
    kind: 'created',
    previous_sha256: null,
    new_sha256: 'a'.repeat(64),
    changed_line_ranges: [],
    affected_file_ids: ['file:nested/README'],
    affected_symbol_ids: [],
    parse_ok: null,
  };
  assert.deepEqual(validateSpectateRecord(record), record);
  assert.throws(() => validateSpectateRecord({ ...record, observed_at: 'unknown' }), /timestamp/);
});

test('record validation accepts bounded relationship updates', () => {
  const record = validateSpectateRecord({
    schema_version: 'spectate-1.1',
    session_id: 'session-test',
    sequence: 2,
    emitted_at: '2026-10-26T20:00:01Z',
    event: 'relationship_update',
    edges: [],
    unresolved: [],
    external_modules: [],
    stale_paths: [],
    complete: true,
    partial_reasons: [],
  });

  assert.equal(record.event, 'relationship_update');
});

class FakeIpcMain {
  constructor() {
    this.handlers = new Map();
  }

  handle(channel, callback) {
    this.handlers.set(channel, callback);
  }

  removeHandler(channel) {
    this.handlers.delete(channel);
  }
}

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kills = [];
  child.stdin = {
    end() {
      queueMicrotask(() => child.emit('close', 0, null));
    },
  };
  child.kill = (signalName) => {
    child.kills.push(signalName);
    queueMicrotask(() => child.emit('close', null, signalName));
  };
  return child;
}

function harness(options = {}) {
  const ipcMain = new FakeIpcMain();
  const sent = [];
  const webContents = {
    mainFrame: null,
    send(channel, record) {
      sent.push([channel, record]);
    },
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faultmesh-electron-test-'));
  const indexPath = path.join(root, 'index.html');
  fs.writeFileSync(indexPath, '<!doctype html>');
  webContents.mainFrame = { url: pathToFileURL(indexPath).href };
  const window = { webContents, isDestroyed: () => false };
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  const children = [];
  const spawns = [];
  const bridge = attachSpectateBridge({
    ipcMain,
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [root] }) },
    window,
    indexPath,
    command: '/fixed/faultmesh',
    spawn: (...args) => {
      spawns.push(args);
      const child = fakeChild();
      children.push(child);
      return child;
    },
    terminationGraceMs: 10,
    projectLinksPath: path.join(root, 'replay-project-links.json'),
    findExecutable: options.findExecutable || (() => '/fixed/code'),
    platform: options.platform || 'darwin',
    onDemandTimeoutMs: options.onDemandTimeoutMs,
  });
  return { ipcMain, sent, root, window, event, children, spawns, bridge };
}

test('IPC keeps paths in main and spawns fixed command arguments', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const choose = value.ipcMain.handlers.get(CHANNELS.choose);
  const start = value.ipcMain.handlers.get(CHANNELS.start);
  const openRec = value.ipcMain.handlers.get(CHANNELS.openRecording);
  assert.deepEqual(
    new Set(value.ipcMain.handlers.keys()),
    new Set([
      CHANNELS.choose,
      CHANNELS.start,
      CHANNELS.stop,
      CHANNELS.liveFile,
      CHANNELS.earlierActivity,
      CHANNELS.savedReviews,
      CHANNELS.openSavedReview,
      CHANNELS.openRecording,
      CHANNELS.listHistory,
      CHANNELS.listPrompts,
      CHANNELS.searchHistory,
      CHANNELS.importSession,
      CHANNELS.linkSessionProject,
      CHANNELS.openSessionFile,
      CHANNELS.revertPlan,
      CHANNELS.modelStatus,
      CHANNELS.downloadModel,
      CHANNELS.cancelModelDownload,
      CHANNELS.chooseModel,
      CHANNELS.startNarration,
      CHANNELS.cancelNarration,
      CHANNELS.rerunNarration,
      CHANNELS.explainStep,
      CHANNELS.explainCode,
      CHANNELS.contextQuestion,
      CHANNELS.cancelCode,
      CHANNELS.summarizeSelection,
    ])
  );
  const project = await choose(value.event);
  assert.equal(project.displayName, path.basename(value.root));
  assert.equal('root' in project, false);
  const earlier = value.ipcMain.handlers.get(CHANNELS.earlierActivity);
  const openSaved = value.ipcMain.handlers.get(CHANNELS.openSavedReview);
  const explainCode = value.ipcMain.handlers.get(CHANNELS.explainCode);
  const selection = {
    source: 'store', recording: 'untested', sequence: 1, prompt_sequence: null, path: 'src/a.py',
    side: 'after', sha256: '5'.repeat(64), start_line: 1, start_column: 1, end_line: 1, end_column: 3,
  };
  await assert.rejects(explainCode(value.event, selection), /open the recording/);
  await assert.rejects(explainCode(value.event, { ...selection, path: '../outside.py' }), /invalid/);
  await assert.rejects(explainCode(value.event, { ...selection, prompt_sequence: 2 }), /invalid/);
  await assert.rejects(earlier(value.event, 'untested', 12, 12), /invalid/);
  assert.throws(() => openSaved(value.event, 'untested'), /select a listed recording/);
  await start(value.event);

  assert.equal(value.spawns[0][0], '/fixed/faultmesh');
  assert.deepEqual(value.spawns[0][1].slice(0, 2), ['spectate', fs.realpathSync(value.root)]);
  assert.equal(value.spawns[0][2].shell, false);
});

test('session project links persist in main without returning a local path', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const choose = value.ipcMain.handlers.get(CHANNELS.choose);
  const link = value.ipcMain.handlers.get(CHANNELS.linkSessionProject);
  const selected = await choose(value.event);

  await assert.rejects(
    () => link(value.event, 'session-1', 'wrong-handle'),
    /not the selected project/,
  );
  const result = await link(value.event, 'session-1', selected.handle);
  assert.deepEqual(result, { linked: true, displayName: path.basename(value.root) });
  assert.equal('root' in result, false);

  const stored = JSON.parse(fs.readFileSync(path.join(value.root, 'replay-project-links.json'), 'utf8'));
  assert.equal(stored['session-1'].root, fs.realpathSync(value.root));
});

test('openSessionFile resolves a linked relative file and launches a fixed editor command', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const choose = value.ipcMain.handlers.get(CHANNELS.choose);
  const link = value.ipcMain.handlers.get(CHANNELS.linkSessionProject);
  const openFile = value.ipcMain.handlers.get(CHANNELS.openSessionFile);
  const selected = await choose(value.event);
  await link(value.event, 'session-1', selected.handle);
  const sourceDir = path.join(value.root, 'src');
  const sourcePath = path.join(sourceDir, 'app.py');
  fs.mkdirSync(sourceDir);
  fs.writeFileSync(sourcePath, 'print("synthetic")\n');

  await assert.rejects(
    () => openFile(value.event, 'session-1', '../outside.py'),
    /file path leaves the linked project folder/,
  );
  await assert.rejects(
    () => openFile(value.event, 'unlinked-session', 'src/app.py'),
    /does not have a linked project folder/,
  );

  const pending = openFile(value.event, 'session-1', 'src/app.py');
  const child = value.children.at(-1);
  assert.equal(value.spawns.at(-1)[0], '/fixed/code');
  assert.deepEqual(value.spawns.at(-1)[1], [
    '--reuse-window',
    '--goto',
    fs.realpathSync(sourcePath),
  ]);
  assert.equal(value.spawns.at(-1)[2].shell, false);
  child.emit('spawn');
  assert.deepEqual(await pending, { opened: true, method: 'code' });
});

test('revertPlan uses fixed argv, linked project context, and returns bounded typed text', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const choose = value.ipcMain.handlers.get(CHANNELS.choose);
  const link = value.ipcMain.handlers.get(CHANNELS.linkSessionProject);
  const revertPlan = value.ipcMain.handlers.get(CHANNELS.revertPlan);
  const selected = await choose(value.event);
  await link(value.event, 'session-1', selected.handle);

  await assert.rejects(
    () => revertPlan(value.event, 'session-1', 'codex', 5, 2, 'history'),
    /invalid revert-plan sequence range/,
  );

  const pending = revertPlan(value.event, 'session-1', 'codex', 2, 5, 'history');
  assert.deepEqual(value.spawns.at(-1)[1], [
    'replay-revert-plan',
    'session-1',
    '--tool',
    'codex',
    '--start',
    '2',
    '--end',
    '5',
    '--source',
    'history',
    '--project-root',
    fs.realpathSync(value.root),
  ]);
  assert.equal(value.spawns.at(-1)[2].shell, false);
  const child = value.children.at(-1);
  child.stdout.emit('data', Buffer.from(JSON.stringify({
    schema_version: 'replay-revert-plan-1.0',
    session_id: 'session-1',
    start_sequence: 2,
    end_sequence: 5,
    actions: [{
      sequence: 5,
      path: 'src/app.py',
      action: 'apply_reverse_diff',
      instruction: 'Review and apply the reverse diff.',
      provenance: 'recorded_patch',
      provenance_label: 'recorded patch',
      reverse_diff: 'synthetic diff',
      restore_text: null,
    }],
    truncated: false,
    text: 'Read-only synthetic plan.\n',
  })));
  child.emit('close', 0, null);
  const result = await pending;
  assert.equal(result.text, 'Read-only synthetic plan.\n');
  assert.equal(result.actions[0].provenance, 'recorded_patch');
  assert.equal('project_root' in result, false);
});

test('IPC rejects renderer paths, wrong frames, and unknown channels', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const start = value.ipcMain.handlers.get(CHANNELS.start);
  await assert.rejects(() => start(value.event, '/renderer/supplied'), /does not accept/);
  await assert.rejects(
    () => start({ sender: value.window.webContents, senderFrame: { url: value.event.senderFrame.url } }),
    /untrusted spectate IPC sender/,
  );
  assert.equal(value.ipcMain.handlers.has('faultmesh:shell'), false);
  assert.equal(value.ipcMain.handlers.has('faultmesh:fs'), false);
});

test('stop, window disposal, and child crash leave no active child', async (context) => {
  const value = harness();
  context.after(() => fs.rmSync(value.root, { recursive: true, force: true }));
  const choose = value.ipcMain.handlers.get(CHANNELS.choose);
  const start = value.ipcMain.handlers.get(CHANNELS.start);
  const stop = value.ipcMain.handlers.get(CHANNELS.stop);
  await choose(value.event);
  await start(value.event);
  value.children[0].stdout.emit('data', Buffer.from(`${JSON.stringify(sessionStarted())}\n`));
  assert.deepEqual(await stop(value.event), { watching: false });
  assert.equal(value.children[0].kills.length, 0);

  await start(value.event);
  value.children[1].stdout.emit('data', Buffer.from(`${JSON.stringify(sessionStarted())}\n`));
  value.children[1].emit('close', 1, null);
  assert.equal(value.sent.at(-1)[1].reason, 'child_exit:1');
  value.bridge.dispose('window_closed');
  assert.equal(value.ipcMain.handlers.size, 0);
});

test('a spectate spawn error clears the failed child so watching can be retried', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  await value.ipcMain.handlers.get(CHANNELS.choose)(value.event);
  const start = value.ipcMain.handlers.get(CHANNELS.start);
  await start(value.event);
  value.children[0].emit('error', new Error('spawn failed'));
  value.children[0].emit('close', -2, null);
  await start(value.event);
  assert.equal(value.children.length, 2);
});

test('openRecording allows safe selection of recording file and returns text only', async (context) => {
  const value = harness();
  const testFile = path.join(value.root, 'recording.json');
  fs.writeFileSync(testFile, '{"schema_version":"replay-export-1.0"}', 'utf-8');
  value.bridge.dispose();
  const bridge = attachSpectateBridge({
    ipcMain: value.ipcMain,
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [testFile] }) },
    window: value.window,
    indexPath: path.join(value.root, 'index.html'),
  });
  context.after(() => {
    bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const openRec = value.ipcMain.handlers.get(CHANNELS.openRecording);
  const result = await openRec(value.event);
  assert.equal(result.name, 'recording.json');
  assert.equal(result.text, '{"schema_version":"replay-export-1.0"}');
  assert.equal('path' in result, false);
});

test('listHistory spawns replay-history-list with fixed argv, no paths, and bounded output', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const listHistory = value.ipcMain.handlers.get(CHANNELS.listHistory);
  assert.ok(listHistory);

  // Untrusted args rejection
  await assert.rejects(() => listHistory(value.event, '--extra-arg'), /does not accept renderer arguments/);

  // Successful listing
  const listPromise = listHistory(value.event);
  assert.equal(value.spawns.at(-1)[0], '/fixed/faultmesh');
  assert.deepEqual(value.spawns.at(-1)[1], ['replay-history-list']);
  assert.equal(value.spawns.at(-1)[2].shell, false);

  const mockPayload = {
    roots: [
      { tool: 'codex', status: 'ok', file_count: 12, message: null },
      { tool: 'claude_code', status: 'missing', file_count: 0, message: 'Not found' },
    ],
    sessions: [
      {
        session_id: 'sess-1',
        tool: 'codex',
        project_group_key: 'proj-group-1',
        project_display_name: 'test-project',
        started_at: '2026-10-29T10:00:00Z',
        ended_at: '2026-10-29T10:15:00Z',
        prompt_count: 3,
        first_prompt_preview: 'Fix [redacted: secret] bug 🙂',
        format_version: '1.0',
        parse_status: 'ok',
        unsupported_reason: null,
        redaction_types: ['secret'],
      },
    ],
  };

  const child = value.children.at(-1);
  const encoded = Buffer.from(JSON.stringify(mockPayload));
  const split = encoded.indexOf(Buffer.from('🙂')) + 2;
  child.stdout.emit('data', encoded.subarray(0, split));
  child.stdout.emit('data', encoded.subarray(split));
  child.emit('close', 0, null);

  const result = await listPromise;
  assert.equal(result.roots.length, 2);
  assert.equal(result.roots[0].tool, 'codex');
  assert.equal(result.roots[0].file_count, 12);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].session_id, 'sess-1');
  assert.equal(result.sessions[0].first_prompt_preview, 'Fix [redacted: secret] bug 🙂');
  assert.equal('source_file' in result.sessions[0], false);
  assert.equal('root_path' in result.roots[0], false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(value.spawns.at(-1)[1], ['replay-history-search-refresh']);
  assert.equal(value.spawns.at(-1)[2].shell, false);
});

test('listPrompts validates input and lazily spawns the fixed aggregate command', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const listPrompts = value.ipcMain.handlers.get(CHANNELS.listPrompts);
  assert.ok(listPrompts);
  await assert.rejects(() => listPrompts(value.event, '../unsafe', 'codex'), /invalid or unsafe/);

  const promise = listPrompts(value.event, 'session-one', 'codex');
  assert.deepEqual(
    value.spawns.at(-1)[1],
    ['replay-history-prompts', 'session-one', '--tool', 'codex'],
  );
  assert.equal(value.spawns.at(-1)[2].shell, false);
  const child = value.children.at(-1);
  child.stdout.emit('data', Buffer.from(JSON.stringify({
    schema_version: 'history-prompt-index-1.1',
    session_id: 'session-one',
    source_file_sha256: 'a'.repeat(64),
    cached: false,
    prompts: [{
      prompt_id: 'prompt-one',
      first_line: 'Change [redacted: token]',
      start_sequence: 2,
      end_sequence: 4,
      changed_files: ['src/app.py'],
      changed_file_count: 1,
      started_at: '2026-11-01T10:00:00Z',
      ended_at: '2026-11-01T10:01:00Z',
      test_observation: 'passed',
      grouping: 'prompt_turn',
    }],
  })));
  child.emit('close', 0, null);

  const result = await promise;
  assert.equal(result.prompts.length, 1);
  assert.equal(result.prompts[0].first_line, 'Change [redacted: token]');
  assert.deepEqual(result.prompts[0].changed_files, ['src/app.py']);
});

test('searchHistory validates input and returns bounded grouped prompt matches', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const searchHistory = value.ipcMain.handlers.get(CHANNELS.searchHistory);
  assert.ok(searchHistory);
  await assert.rejects(() => searchHistory(value.event, ''), /invalid history search query/);
  await assert.rejects(() => searchHistory(value.event, 'a', 'b'), /exactly one/);

  const promise = searchHistory(value.event, 'auth');
  assert.deepEqual(value.spawns.at(-1)[1], ['replay-history-search', 'auth']);
  assert.equal(value.spawns.at(-1)[2].shell, false);
  const child = value.children.at(-1);
  child.stdout.emit('data', Buffer.from(JSON.stringify({
    schema_version: 'history-search-1.0',
    query: 'auth',
    match_count: 1,
    indexed_session_count: 4,
    sessions: [{
      session_id: 'session-one',
      tool: 'codex',
      source: 'history',
      title: 'Authentication repair',
      project_display_name: 'web-app',
      started_at: '2026-11-01T10:00:00Z',
      ended_at: '2026-11-01T10:05:00Z',
      prompts: [{
        prompt_id: 'prompt-one',
        first_line: 'Repair auth middleware',
        start_sequence: 2,
        end_sequence: 5,
        changed_files: ['src/auth.ts'],
        changed_file_count: 1,
        started_at: '2026-11-01T10:00:00Z',
        ended_at: '2026-11-01T10:05:00Z',
        matched_in: ['session_title', 'prompt_text', 'changed_file', 'unsafe'],
      }],
    }],
  })));
  child.emit('close', 0, null);

  const result = await promise;
  assert.equal(result.match_count, 1);
  assert.equal(result.sessions[0].title, 'Authentication repair');
  assert.deepEqual(result.sessions[0].prompts[0].matched_in, [
    'session_title',
    'prompt_text',
    'changed_file',
  ]);
});

test('importSession validates inputs, spawns fixed argv, cleans up temp file, and returns export text without paths', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const importSession = value.ipcMain.handlers.get(CHANNELS.importSession);
  assert.ok(importSession);

  // Input validation tests: bad tools, path traversal, bad frame
  await assert.rejects(() => importSession(value.event), /requires \(sessionId, tool/);
  await assert.rejects(() => importSession(value.event, 'sess-1', 'unsupported_tool'), /unsupported or invalid tool/);
  await assert.rejects(() => importSession(value.event, '../traversal', 'codex'), /invalid or unsafe sessionId/);
  await assert.rejects(() => importSession(value.event, '/absolute/path', 'codex'), /invalid or unsafe sessionId/);
  await assert.rejects(
    () => importSession(value.event, 'sess-1', 'codex', 'unknown'),
    /unsupported import source/,
  );

  // Successful import test
  let tempOutFile = null;
  const originalSpawn = value.bridge;
  const importPromise = importSession(value.event, 'valid-session-123', 'codex');

  const lastSpawn = value.spawns.at(-1);
  assert.equal(lastSpawn[0], '/fixed/faultmesh');
  assert.equal(lastSpawn[1][0], 'replay-history-import');
  assert.equal(lastSpawn[1][1], 'valid-session-123');
  assert.equal(lastSpawn[1][2], '--tool');
  assert.equal(lastSpawn[1][3], 'codex');
  assert.equal(lastSpawn[1][4], '--out');
  tempOutFile = lastSpawn[1][5];
  assert.ok(tempOutFile.includes('faultmesh-import-'));
  assert.equal(lastSpawn[1].includes('--template-narration'), true);

  // Simulate writing validated replay-export document to temp file
  const mockExport = {
    schema_version: 'replay-export-1.0',
    session: { id: 'valid-session-123', created_at: '2026-10-29T10:00:00Z' },
    records: [],
    timeline: [],
  };
  fs.writeFileSync(tempOutFile, JSON.stringify(mockExport), 'utf8');

  const child = value.children.at(-1);
  child.emit('close', 0, null);

  const result = await importPromise;
  assert.equal(result.name, 'valid-session-123.json');
  assert.equal(JSON.parse(result.text).schema_version, 'replay-export-1.0');
  assert.equal(typeof result.size, 'number');
  assert.equal('path' in result, false);

  // Verify temp file was cleaned up
  assert.equal(fs.existsSync(tempOutFile), false);

  const storedPromise = importSession(value.event, 'stored-session', 'codex', 'replay_store');
  const storedSpawn = value.spawns.at(-1);
  assert.deepEqual(storedSpawn[1].slice(0, 3), ['replay-export', 'stored-session', '--out']);
  const storedOut = storedSpawn[1][3];
  fs.writeFileSync(storedOut, JSON.stringify(mockExport), 'utf8');
  value.children.at(-1).emit('close', 0, null);
  const stored = await storedPromise;
  assert.equal(stored.name, 'stored-session.json');
  assert.equal(fs.existsSync(storedOut), false);
});

test('importSession allows slow large histories and returns a synthetic 220-prompt export', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  assert.equal(HISTORY_IMPORT_TIMEOUT_MS, 120000);
  const importSession = value.ipcMain.handlers.get(CHANNELS.importSession);
  const pending = importSession(value.event, 'many-prompts', 'codex');
  const outputPath = value.spawns.at(-1)[1][5];
  const records = Array.from({ length: 220 }, (_, index) => ({
    schema_version: 'replay-store-1.0',
    id: `record-${index + 1}`,
    sequence: index + 1,
    prompt_id: `prompt-${index + 1}`,
    prompt_text: `Synthetic prompt ${index + 1}`,
  }));
  fs.writeFileSync(outputPath, JSON.stringify({
    schema_version: 'replay-export-1.0',
    session: { id: 'many-prompts', created_at: '2026-11-02T12:00:00Z' },
    records,
    timeline: records.map((record) => ({
      sequence: record.sequence,
      record_id: record.id,
    })),
  }), 'utf8');
  value.children.at(-1).emit('close', 0, null);

  const result = await pending;
  const parsed = JSON.parse(result.text);
  assert.equal(parsed.records.length, 220);
  assert.equal(new Set(parsed.records.map((record) => record.prompt_id)).size, 220);
  assert.equal(fs.existsSync(outputPath), false);
});

test('modelStatus uses fixed argv and rejects renderer arguments', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const status = value.ipcMain.handlers.get(CHANNELS.modelStatus);
  await assert.rejects(() => status(value.event, 'path'), /does not accept renderer arguments/);
  const pending = status(value.event);
  assert.deepEqual(value.spawns.at(-1)[1], ['replay-model-status']);
  value.children.at(-1).stdout.emit('data', Buffer.from(JSON.stringify({
    ready: true,
    status: 'ready',
    message: 'Ready',
    preset: 'medium-3b',
    model_filename: 'model.gguf',
  })));
  value.children.at(-1).emit('close', 0, null);
  assert.deepEqual(await pending, {
    ready: true,
    status: 'ready',
    message: 'Ready',
    preset: 'medium-3b',
    modelFilename: 'model.gguf',
  });
});

test('downloadModel validates the registry id, streams progress, and cleans up on dispose', async (context) => {
  const value = harness();
  context.after(() => fs.rmSync(value.root, { recursive: true, force: true }));
  const download = value.ipcMain.handlers.get(CHANNELS.downloadModel);
  await assert.rejects(() => download(value.event, '../model.gguf'), /supported model id/);
  assert.deepEqual(await download(value.event, 'qwen2.5-3b-instruct-q4-k-m'), { started: true });
  assert.deepEqual(value.spawns.at(-1)[1], ['replay-model-download', 'qwen2.5-3b-instruct-q4-k-m']);
  const child = value.children.at(-1);
  child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'progress', downloaded_bytes: 5, total_bytes: 10 })}\n`));
  assert.deepEqual(value.sent.at(-1), [
    CHANNELS.narrationEvent,
    { scope: 'download', event: 'progress', downloaded_bytes: 5, total_bytes: 10 },
  ]);
  value.bridge.dispose();
  assert.deepEqual(child.kills, ['SIGTERM']);
});

test('download failure identifies TLS without exposing subprocess details', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const download = value.ipcMain.handlers.get(CHANNELS.downloadModel);
  await download(value.event, 'qwen2.5-3b-instruct-q4-k-m');
  const child = value.children.at(-1);
  child.stdout.emit('data', Buffer.from('{"event":"error","code":"tls","message":"private URL"}\n'));
  child.emit('close', 2, null);
  const [channel, result] = value.sent.at(-1);
  assert.equal(channel, CHANNELS.narrationEvent);
  assert.equal(result.event, 'error');
  assert.match(result.message, /certificate/);
  assert.doesNotMatch(result.message, /private/);
  assert.deepEqual(await download(value.event, 'qwen2.5-3b-instruct-q4-k-m'), { started: true });
});

test('startNarration and rerunNarration use fixed argv and reject unsafe input', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const start = value.ipcMain.handlers.get(CHANNELS.startNarration);
  const rerun = value.ipcMain.handlers.get(CHANNELS.rerunNarration);
  await assert.rejects(() => start(value.event, '../unsafe', 'codex'), /invalid or unsafe/);
  await assert.rejects(() => start(value.event, 'session-1', 'other'), /unsupported narration tool/);
  assert.deepEqual(await start(value.event, 'session-1', 'codex'), { started: true });
  assert.deepEqual(value.spawns.at(-1)[1], ['replay-narrate-session', 'session-1', '--tool', 'codex']);
  const first = value.children.at(-1);
  first.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'baseline', export: {} })}\n`));
  first.stdout.emit('data', Buffer.from(`${JSON.stringify({
    event: 'prompt',
    done: 1,
    total: 2,
    prompt: {},
    prompt_understanding: {},
  })}\n`));
  assert.equal(value.sent.at(-1)[1].event, 'prompt');
  first.stdout.emit('data', Buffer.from(`${JSON.stringify({
    event: 'prompt-check',
    done: 1,
    total: 2,
    prompt_check: {},
  })}\n`));
  assert.equal(value.sent.at(-1)[1].event, 'prompt-check');
  first.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'chapter', done: 1, total: 2, chapter: {}, chapter_run: {} })}\n`));
  assert.equal(value.sent.at(-1)[0], CHANNELS.narrationEvent);
  assert.equal(value.sent.at(-1)[1].event, 'chapter');
  first.emit('close', 0, null);

  assert.deepEqual(await rerun(value.event, 'session-1', 'claude_code'), { started: true });
  assert.deepEqual(value.spawns.at(-1)[1], [
    'replay-narrate-session', 'session-1', '--tool', 'claude_code', '--rerun',
  ]);
});

test('cancelNarration stops the active child and returns a bounded result', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const start = value.ipcMain.handlers.get(CHANNELS.startNarration);
  const cancel = value.ipcMain.handlers.get(CHANNELS.cancelNarration);
  await start(value.event, 'session-1', 'codex');
  const child = value.children.at(-1);
  assert.deepEqual(await cancel(value.event), { cancelled: true });
  assert.deepEqual(child.kills, ['SIGTERM']);
  assert.deepEqual(await cancel(value.event), { cancelled: false });
});

test('on-demand narration uses fixed argv and rejects unsafe inputs', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const explain = value.ipcMain.handlers.get(CHANNELS.explainStep);
  const summarize = value.ipcMain.handlers.get(CHANNELS.summarizeSelection);
  await assert.rejects(() => explain(value.event, '../unsafe', 'codex', 1), /invalid or unsafe/);
  await assert.rejects(() => explain(value.event, 'session-1', 'other', 1), /unsupported narration tool/);
  await assert.rejects(() => summarize(value.event, 'session-1', 'codex', 4, 2), /invalid replay selection/);

  const explanation = explain(value.event, 'session-1', 'codex', 7);
  const explainChild = value.children.at(-1);
  assert.deepEqual(value.spawns.at(-1)[1], [
    'replay-explain-step', 'session-1', '7', '--tool', 'codex',
  ]);
  assert.equal(value.spawns.at(-1)[2].shell, false);
  explainChild.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'result', step: { sequence: 7 } })}\n`));
  explainChild.emit('close', 0, null);
  assert.deepEqual(await explanation, { step: { sequence: 7 } });

  const selection = summarize(value.event, 'session-1', 'claude_code', 2, 9);
  const summaryChild = value.children.at(-1);
  assert.deepEqual(value.spawns.at(-1)[1], [
    'replay-summarize-selection', 'session-1', '2', '9', '--tool', 'claude_code',
  ]);
  summaryChild.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'result', summary: { total_steps: 8 } })}\n`));
  summaryChild.emit('close', 0, null);
  assert.deepEqual(await selection, { summary: { total_steps: 8 } });
});

test('on-demand narration is single-flight and coalesces queued work to latest', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const explain = value.ipcMain.handlers.get(CHANNELS.explainStep);
  const summarize = value.ipcMain.handlers.get(CHANNELS.summarizeSelection);

  const first = explain(value.event, 'session-1', 'codex', 3);
  const firstChild = value.children.at(-1);
  const dropped = summarize(value.event, 'session-1', 'codex', 4, 6);
  const latest = explain(value.event, 'session-1', 'codex', 9);

  assert.equal(value.children.length, 1);
  assert.deepEqual(await dropped, { superseded: true });
  firstChild.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'result', step: { sequence: 3 } })}\n`));
  firstChild.emit('close', 0, null);
  assert.deepEqual(await first, { step: { sequence: 3 } });

  assert.equal(value.children.length, 2);
  assert.deepEqual(value.spawns.at(-1)[1], [
    'replay-explain-step', 'session-1', '9', '--tool', 'codex',
  ]);
  const latestChild = value.children.at(-1);
  latestChild.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'result', step: { sequence: 9 } })}\n`));
  latestChild.emit('close', 0, null);
  assert.deepEqual(await latest, { step: { sequence: 9 } });
});

test('chooseModel accepts only a selected GGUF and returns no path', async (context) => {
  const value = harness();
  value.bridge.dispose();
  const modelPath = path.join(value.root, 'chosen.gguf');
  fs.writeFileSync(modelPath, 'synthetic');
  const children = [];
  const spawns = [];
  const bridge = attachSpectateBridge({
    ipcMain: value.ipcMain,
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [modelPath] }) },
    window: value.window,
    indexPath: path.join(value.root, 'index.html'),
    command: '/fixed/faultmesh',
    spawn: (...args) => {
      spawns.push(args);
      const child = fakeChild();
      children.push(child);
      return child;
    },
  });
  context.after(() => {
    bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const choose = value.ipcMain.handlers.get(CHANNELS.chooseModel);
  const pending = choose(value.event);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(spawns.at(-1)[1], ['replay-model-select', fs.realpathSync(modelPath)]);
  children.at(-1).stdout.emit('data', Buffer.from(JSON.stringify({ selected: true })));
  children.at(-1).emit('close', 0, null);
  const result = await pending;
  assert.deepEqual(result, { selected: true, modelFilename: 'chosen.gguf' });
  assert.equal('path' in result, false);
});

test('importSession applies a persisted project link without exposing the path to renderer', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const choose = value.ipcMain.handlers.get(CHANNELS.choose);
  const link = value.ipcMain.handlers.get(CHANNELS.linkSessionProject);
  const importSession = value.ipcMain.handlers.get(CHANNELS.importSession);
  const selected = await choose(value.event);
  await link(value.event, 'linked-session', selected.handle);

  const imported = importSession(value.event, 'linked-session', 'codex');
  const lastSpawn = value.spawns.at(-1);
  const projectRootIndex = lastSpawn[1].indexOf('--project-root');
  assert.notEqual(projectRootIndex, -1);
  assert.equal(lastSpawn[1][projectRootIndex + 1], fs.realpathSync(value.root));
  const outIndex = lastSpawn[1].indexOf('--out');
  fs.writeFileSync(
    lastSpawn[1][outIndex + 1],
    JSON.stringify({ schema_version: 'replay-export-1.1' }),
    'utf8',
  );
  value.children.at(-1).emit('close', 0, null);

  const result = await imported;
  assert.equal('path' in result, false);
  assert.equal(JSON.parse(result.text).schema_version, 'replay-export-1.1');
});

test('selected-code progress, cancellation, timeout, and recovery retain request identity', async (context) => {
  const value = harness({ onDemandTimeoutMs: 100 });
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const importSession = value.ipcMain.handlers.get(CHANNELS.importSession);
  const imported = importSession(value.event, 'recording', 'codex', 'replay_store');
  fs.writeFileSync(value.spawns.at(-1)[1][3], JSON.stringify({
    schema_version: 'replay-export-1.0', session: { id: 'recording' }, records: [], timeline: [],
  }));
  value.children.at(-1).emit('close', 0, null);
  await imported;

  const explain = value.ipcMain.handlers.get(CHANNELS.explainCode);
  const cancel = value.ipcMain.handlers.get(CHANNELS.cancelCode);
  const selection = {
    source: 'store', recording: 'recording', sequence: 3, prompt_sequence: null,
    path: 'code.py', side: 'after', sha256: 'b'.repeat(64),
    start_line: 1, end_line: 2, start_column: 3, end_column: 2,
  };
  const firstId = '1'.repeat(36);
  const queuedId = '2'.repeat(36);
  const first = explain(value.event, selection, firstId);
  assert.deepEqual(value.spawns.at(-1)[1].slice(0, 3), ['replay-explain-code', '--progress', '--']);
  const child = value.children.at(-1);
  const queued = explain(value.event, selection, queuedId);
  assert.equal(value.children.at(-1), child);
  assert.deepEqual(value.sent.at(-1), [CHANNELS.codeProgress, { requestId: queuedId, stage: 'queued' }]);
  child.stdout.emit('data', Buffer.from('{"event":"progress","stage":"start'));
  child.stdout.emit('data', Buffer.from('ing"}\n'));
  assert.deepEqual(value.sent.at(-1), [CHANNELS.codeProgress, { requestId: firstId, stage: 'starting' }]);
  assert.equal(await cancel(value.event, firstId), true);
  assert.equal((await first).status, 'cancelled');
  assert.deepEqual(child.kills, ['SIGTERM']);
  assert.notEqual(value.children.at(-1), child);
  const hold = setTimeout(() => {}, 500);
  try {
    assert.equal((await queued).status, 'timed_out');
  } finally {
    clearTimeout(hold);
  }
  assert.equal(await cancel(value.event, queuedId), false);

  const failed = explain(value.event, selection, '3'.repeat(36));
  const failedChild = value.children.at(-1);
  failedChild.stderr.emit('data', Buffer.from('Permission denied: /private/model or secret contents'));
  failedChild.emit('close', 1, null);
  const failure = await failed;
  assert.equal(failure.status, 'failed');
  assert.match(failure.message, /file permissions/);
  assert.doesNotMatch(failure.message, /private|secret/);

  const retry = explain(value.event, selection, '4'.repeat(36));
  const retryChild = value.children.at(-1);
  retryChild.stdout.emit('data', Buffer.from('{"event":"result","code":{"status":"explained","text":"controlled test result"}}\n'));
  retryChild.emit('close', 0, null);
  assert.equal((await retry).status, 'explained');
});

test('context questions use the approved recording and a model-free command', async (context) => {
  const value = harness();
  context.after(() => {
    value.bridge.dispose();
    fs.rmSync(value.root, { recursive: true, force: true });
  });
  const question = value.ipcMain.handlers.get(CHANNELS.contextQuestion);
  const selection = {
    source: 'history', tool: 'codex', recording: 'recording', sequence: 3, prompt_sequence: 1,
    path: 'code.py', side: 'patch', sha256: 'a'.repeat(64),
    start_line: 1, end_line: 1, start_column: 3, end_column: 5,
  };
  await assert.rejects(question(value.event, selection), /open the recording/);
  const load = value.ipcMain.handlers.get(CHANNELS.importSession)(value.event, 'recording', 'codex');
  fs.writeFileSync(value.spawns.at(-1)[1][5], JSON.stringify({
    schema_version: 'replay-export-1.0', session: { id: 'recording' }, records: [], timeline: [],
  }));
  value.children.at(-1).emit('close', 0, null);
  await load;
  await assert.rejects(question(value.event, { ...selection, path: '../code.py' }), /invalid/);
  const pending = question(value.event, selection);
  assert.deepEqual(value.spawns.at(-1)[1].slice(0, 2), ['replay-context-question', '--']);
  assert.deepEqual(JSON.parse(value.spawns.at(-1)[1][2]), selection);
  value.children.at(-1).stdout.emit('data', Buffer.from('{"status":"ready","question":"Recorded excerpt"}'));
  value.children.at(-1).emit('close', 0, null);
  assert.deepEqual(await pending, { status: 'ready', question: 'Recorded excerpt' });
});
