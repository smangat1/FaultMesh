'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { spawn: spawnProcess } = require('child_process');
const { StringDecoder } = require('node:string_decoder');
const { createLiveReview } = require('./live-review.cjs');

const HISTORY_IMPORT_TIMEOUT_MS = 120000;

const CHANNELS = Object.freeze({
  choose: 'faultmesh:spectate:choose-project',
  start: 'faultmesh:spectate:start',
  stop: 'faultmesh:spectate:stop',
  openRecording: 'faultmesh:spectate:open-recording',
  event: 'faultmesh:spectate:event',
  liveReview: 'faultmesh:replay:live-review',
  liveFile: 'faultmesh:replay:live-file',
  earlierActivity: 'faultmesh:replay:earlier-activity',
  savedReviews: 'faultmesh:replay:saved-reviews',
  openSavedReview: 'faultmesh:replay:open-saved-review',
  listHistory: 'faultmesh:spectate:list-history',
  listPrompts: 'faultmesh:spectate:list-prompts',
  searchHistory: 'faultmesh:spectate:search-history',
  importSession: 'faultmesh:spectate:import-session',
  linkSessionProject: 'faultmesh:spectate:link-session-project',
  openSessionFile: 'faultmesh:spectate:open-session-file',
  revertPlan: 'faultmesh:replay:revert-plan',
  modelStatus: 'faultmesh:replay:model-status',
  downloadModel: 'faultmesh:replay:download-model',
  cancelModelDownload: 'faultmesh:replay:cancel-model-download',
  chooseModel: 'faultmesh:replay:choose-model',
  startNarration: 'faultmesh:replay:start-narration',
  cancelNarration: 'faultmesh:replay:cancel-narration',
  rerunNarration: 'faultmesh:replay:rerun-narration',
  explainStep: 'faultmesh:replay:explain-step',
  explainCode: 'faultmesh:replay:explain-code',
  contextQuestion: 'faultmesh:replay:context-question',
  cancelCode: 'faultmesh:replay:cancel-code',
  codeProgress: 'faultmesh:replay:code-progress',
  summarizeSelection: 'faultmesh:replay:summarize-selection',
  narrationEvent: 'faultmesh:replay:narration-event',
});

const EVENTS = new Set([
  'session_started',
  'initial_snapshot',
  'file_changed',
  'source',
  'diff',
  'structure_update',
  'relationship_update',
  'evidence_stale',
  'watch_error',
  'root_missing',
  'session_ended',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readProjectLinks(projectLinksPath) {
  if (!projectLinksPath || !fs.existsSync(projectLinksPath)) return {};
  const stat = fs.statSync(projectLinksPath);
  if (stat.size > 1024 * 1024) throw new Error('project link storage exceeds size limit');
  const parsed = JSON.parse(fs.readFileSync(projectLinksPath, 'utf8'));
  return isPlainObject(parsed) ? parsed : {};
}

function findExecutableOnPath(name) {
  const directories = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const directory of directories) {
    const candidate = path.join(directory, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (_) {
      // Continue through PATH entries.
    }
  }
  return null;
}

function requireKeys(record, keys) {
  for (const key of keys) {
    if (!(key in record)) throw new Error(`spectate record is missing ${key}`);
  }
}

function validateSpectateRecord(record) {
  if (!isPlainObject(record)) throw new Error('spectate line must be a JSON object');
  requireKeys(record, ['schema_version', 'session_id', 'sequence', 'emitted_at', 'event']);
  if (record.schema_version !== 'spectate-1.1') throw new Error('unsupported spectate schema');
  if (typeof record.session_id !== 'string' || record.session_id.length < 1 || record.session_id.length > 128) {
    throw new Error('invalid spectate session id');
  }
  if (!Number.isSafeInteger(record.sequence) || record.sequence < 1) {
    throw new Error('invalid spectate sequence');
  }
  if (typeof record.emitted_at !== 'string' || Number.isNaN(Date.parse(record.emitted_at))) {
    throw new Error('invalid spectate timestamp');
  }
  if (!EVENTS.has(record.event)) throw new Error('unknown spectate event');
  const required = {
    session_started: ['root_display_name', 'limits', 'ignore', 'diff_base', 'tests_rerun'],
    initial_snapshot: ['files', 'structure'],
    file_changed: [
      'path',
      'kind',
      'previous_sha256',
      'new_sha256',
      'changed_line_ranges',
      'affected_file_ids',
      'affected_symbol_ids',
      'parse_ok',
    ],
    source: ['path', 'sha256', 'text', 'complete', 'skipped_reason'],
    diff: ['path', 'base', 'base_sha256', 'new_sha256', 'hunks', 'text', 'truncated'],
    structure_update: [
      'path',
      'file',
      'symbols',
      'added_symbol_ids',
      'modified_symbol_ids',
      'removed_symbol_ids',
      'changed_node_ids',
      'kept_last_good_symbols',
      'parse_ok',
    ],
    relationship_update: [
      'edges',
      'unresolved',
      'external_modules',
      'stale_paths',
      'complete',
      'partial_reasons',
    ],
    evidence_stale: ['path', 'evidence_content_sha256', 'new_content_sha256', 'rule'],
    watch_error: ['reason', 'operation', 'recoverable', 'skipped_count'],
    root_missing: ['reason'],
    session_ended: ['reason'],
  };
  requireKeys(record, required[record.event]);
  const optional = {
    session_started: ['replay_session_id'],
    initial_snapshot: [],
    file_changed: [
      'from_path', 'to_path', 'line_count', 'parse_error', 'event_id', 'observed_at', 'replay_record_id',
    ],
    source: [],
    diff: ['skipped_reason'],
    structure_update: ['parse_error'],
    relationship_update: [],
    evidence_stale: [],
    watch_error: ['path'],
    root_missing: [],
    session_ended: [],
  };
  const allowed = new Set([
    'schema_version',
    'session_id',
    'sequence',
    'emitted_at',
    'event',
    ...required[record.event],
    ...optional[record.event],
  ]);
  if (Object.keys(record).some((key) => !allowed.has(key))) {
    throw new Error('spectate record contains unknown fields');
  }
  if ('path' in record && record.path !== null && typeof record.path !== 'string') {
    throw new Error('invalid spectate path');
  }
  if ('parse_ok' in record && record.parse_ok !== null && typeof record.parse_ok !== 'boolean') {
    throw new Error('invalid parse status');
  }
  for (const key of ['replay_session_id', 'replay_record_id', 'event_id']) {
    if (key in record && record[key] !== null && (
      typeof record[key] !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(record[key])
    )) {
      throw new Error('invalid spectate evidence identity');
    }
  }
  if ('observed_at' in record && record.observed_at !== null && (
    typeof record.observed_at !== 'string' || Number.isNaN(Date.parse(record.observed_at))
  )) {
    throw new Error('invalid observation timestamp');
  }
  if (record.event === 'file_changed') {
    if (!['created', 'modified', 'deleted', 'renamed'].includes(record.kind)) {
      throw new Error('invalid file change kind');
    }
    if (!Array.isArray(record.changed_line_ranges) || !Array.isArray(record.affected_symbol_ids)) {
      throw new Error('invalid file change arrays');
    }
  }
  if (record.event === 'source') {
    if (typeof record.complete !== 'boolean' || (record.text !== null && typeof record.text !== 'string')) {
      throw new Error('invalid source payload');
    }
  }
  if (record.event === 'diff') {
    if (record.base !== 'previous stable snapshot' || !Array.isArray(record.hunks)) {
      throw new Error('invalid diff payload');
    }
  }
  if (record.event === 'relationship_update') {
    if (
      !Array.isArray(record.edges)
      || !Array.isArray(record.unresolved)
      || !Array.isArray(record.external_modules)
      || !Array.isArray(record.stale_paths)
      || !Array.isArray(record.partial_reasons)
      || typeof record.complete !== 'boolean'
    ) {
      throw new Error('invalid relationship payload');
    }
  }
  return record;
}

class SpectateStreamParser {
  constructor({ maxLineBytes = 1024 * 1024, onRecord, onError }) {
    this.maxLineBytes = maxLineBytes;
    this.onRecord = onRecord;
    this.onError = onError;
    this.buffer = Buffer.alloc(0);
    this.discardingOversized = false;
    this.sessionId = null;
    this.lastSequence = 0;
    this.lastEvent = null;
  }

  push(chunk) {
    let incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this.discardingOversized) {
      const newline = incoming.indexOf(0x0a);
      if (newline === -1) return;
      this.discardingOversized = false;
      incoming = incoming.subarray(newline + 1);
    }
    this.buffer = Buffer.concat([this.buffer, incoming]);
    while (true) {
      const newline = this.buffer.indexOf(0x0a);
      if (newline === -1) break;
      const line = this.buffer.subarray(0, newline);
      this.buffer = this.buffer.subarray(newline + 1);
      this.parseLine(line);
    }
    if (this.buffer.length > this.maxLineBytes) {
      this.buffer = Buffer.alloc(0);
      this.discardingOversized = true;
      this.onError(new Error('spectate stdout line exceeds configured limit'));
    }
  }

  end() {
    if (this.discardingOversized) return;
    if (this.buffer.length) this.parseLine(this.buffer);
    this.buffer = Buffer.alloc(0);
  }

  parseLine(line) {
    if (line.length === 0) return;
    if (line.length > this.maxLineBytes) {
      this.onError(new Error('spectate stdout line exceeds configured limit'));
      return;
    }
    try {
      const record = validateSpectateRecord(JSON.parse(line.toString('utf8')));
      if (this.sessionId === null) {
        if (record.sequence !== 1 || record.event !== 'session_started') {
          throw new Error('spectate stream must begin with sequence 1 session_started');
        }
        this.sessionId = record.session_id;
      }
      if (record.session_id !== this.sessionId) throw new Error('spectate session id changed');
      if (record.sequence !== this.lastSequence + 1) throw new Error('spectate sequence is not contiguous');
      this.lastSequence = record.sequence;
      this.lastEvent = record.event;
      this.onRecord(record);
    } catch (error) {
      this.onError(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

function attachSpectateBridge({
  ipcMain,
  dialog,
  window,
  indexPath,
  command,
  spawn = spawnProcess,
  maxLineBytes = 1024 * 1024,
  terminationGraceMs = 750,
  onDemandTimeoutMs = 90000,
  projectLinksPath = null,
  findExecutable = findExecutableOnPath,
  platform = process.platform,
}) {
  const expectedUrl = pathToFileURL(path.resolve(indexPath)).href;
  let selectedProject = null;
  let child = null;
  let parser = null;
  let stopping = false;
  let disposed = false;
  let narrationChild = null;
  let downloadChild = null;
  let activeOnDemand = null;
  let queuedOnDemand = null;
  let pendingQuestion = null;
  let historyIndexChild = null;
  const liveReview = createLiveReview({
    spawn, command, runJsonCommand,
    send: (record) => {
      if (!disposed && !window.isDestroyed()) window.webContents.send(CHANNELS.liveReview, record);
    },
  });
  const savedReview = createLiveReview({
    spawn, command, runJsonCommand,
    send: (record) => {
      if (!disposed && !window.isDestroyed()) {
        window.webContents.send(CHANNELS.liveReview, { ...record, saved: true });
      }
    },
  });
  let savedReviewIds = new Set();
  let importedReview;

  function assertTrustedSender(event) {
    if (disposed) throw new Error('spectate bridge is closed');
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error('untrusted spectate IPC sender');
    }
    if (!event.senderFrame || event.senderFrame.url !== expectedUrl) {
      throw new Error('untrusted spectate IPC origin');
    }
  }

  function assertTrusted(event, args) {
    if (args.length !== 0) throw new Error('spectate IPC does not accept renderer arguments');
    assertTrustedSender(event);
  }

  function sendRecord(record) {
    if (!window.isDestroyed()) window.webContents.send(CHANNELS.event, record);
  }

  function sendNarrationEvent(record) {
    if (!disposed && !window.isDestroyed()) window.webContents.send(CHANNELS.narrationEvent, record);
  }

  function validSessionId(sessionId) {
    return typeof sessionId === 'string'
      && sessionId.length > 0
      && sessionId.length <= 128
      && !/[\/\\]/.test(sessionId)
      && !sessionId.includes('..');
  }

  function linkedProjectRoot(sessionId) {
    if (!projectLinksPath) return null;
    let links;
    try {
      links = readProjectLinks(projectLinksPath);
    } catch (error) {
      if (error instanceof SyntaxError || error?.code === 'ENOENT') return null;
      throw error;
    }
    const linked = links[sessionId];
    if (!isPlainObject(linked) || typeof linked.root !== 'string' || !path.isAbsolute(linked.root)) {
      return null;
    }
    try {
      const root = fs.realpathSync(linked.root);
      return fs.statSync(root).isDirectory() ? root : null;
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
      throw error;
    }
  }

  function resolveLinkedFile(sessionId, relativePath) {
    if (
      typeof relativePath !== 'string'
      || relativePath.length === 0
      || relativePath.length > 4096
      || path.isAbsolute(relativePath)
      || relativePath.includes('\0')
    ) {
      throw new Error('invalid project-relative file path');
    }
    const root = linkedProjectRoot(sessionId);
    if (!root) throw new Error('this session does not have a linked project folder');
    const candidate = path.resolve(root, ...relativePath.replace(/\\/g, '/').split('/'));
    const relation = path.relative(root, candidate);
    if (!relation || relation.startsWith('..') || path.isAbsolute(relation)) {
      throw new Error('file path leaves the linked project folder');
    }
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      throw new Error('the recorded file is not present in the linked project folder');
    }
    const realFile = fs.realpathSync(candidate);
    const realRelation = path.relative(root, realFile);
    if (realRelation.startsWith('..') || path.isAbsolute(realRelation)) {
      throw new Error('linked file resolves outside the project folder');
    }
    return realFile;
  }

  function runJsonCommand(args, { timeoutMs = 30000, maxBytes = 1024 * 1024, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('superseded replay read'));
      let stdout = '';
      let stdoutBytes = 0;
      const decoder = new StringDecoder('utf8');
      let stderr = '';
      let settled = false;
      let proc;
      const finish = (callback) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        callback();
      };
      try {
        proc = spawn(command, args, {
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(error);
        return;
      }
      const timer = setTimeout(() => {
        proc.kill('SIGTERM');
        finish(() => reject(new Error(`${args[0]} timed out`)));
      }, timeoutMs);
      const abort = () => {
        proc.kill('SIGTERM');
        finish(() => reject(new Error('superseded replay read')));
      };
      signal?.addEventListener('abort', abort, { once: true });
      timer.unref?.();
      proc.stdout.on('data', (chunk) => {
        stdoutBytes += chunk.length;
        stdout += decoder.write(chunk);
        if (stdoutBytes > maxBytes) {
          proc.kill('SIGTERM');
          finish(() => reject(new Error(`${args[0]} output exceeded limit`)));
        }
      });
      proc.stderr.on('data', (chunk) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-4096);
      });
      proc.once('error', (error) => finish(() => reject(error)));
      proc.once('close', (code) => finish(() => {
        if (code !== 0) {
          reject(new Error(`${args[0]} failed with code ${code}: ${stderr.slice(0, 1000)}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout + decoder.end()));
        } catch (error) {
          reject(new Error(`${args[0]} returned invalid JSON`));
        }
      }));
    });
  }

  function startHistoryIndexRefresh() {
    if (disposed || historyIndexChild) return;
    let proc;
    try {
      proc = spawn(command, ['replay-history-search-refresh'], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
    } catch (_) {
      return;
    }
    historyIndexChild = proc;
    const clear = () => {
      if (historyIndexChild === proc) historyIndexChild = null;
    };
    proc.once('error', clear);
    proc.once('close', clear);
  }

  function syntheticSessionEnd(reason) {
    if (!parser || parser.sessionId === null || parser.lastEvent === 'session_ended') return;
    liveReview.disconnect();
    sendRecord({
      schema_version: 'spectate-1.1',
      session_id: parser.sessionId,
      sequence: parser.lastSequence + 1,
      emitted_at: new Date().toISOString(),
      event: 'session_ended',
      reason,
    });
    parser.lastSequence += 1;
    parser.lastEvent = 'session_ended';
  }

  function terminate(active, reason, immediate = false) {
    if (!active) return Promise.resolve();
    stopping = true;
    child = null;
    if (immediate) {
      try {
        active.stdin.end();
      } catch (_) {
        // The child may already have closed its pipe.
      }
      active.kill('SIGTERM');
      syntheticSessionEnd(reason);
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let finished = false;
      let termTimer;
      let killTimer;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        syntheticSessionEnd(reason);
        resolve();
      };
      active.once('close', finish);
      termTimer = setTimeout(() => active.kill('SIGTERM'), terminationGraceMs);
      killTimer = setTimeout(() => {
        active.kill('SIGKILL');
        finish();
      }, terminationGraceMs * 2);
      termTimer.unref?.();
      killTimer.unref?.();
      try {
        active.stdin.end();
      } catch (_) {
        active.kill('SIGTERM');
      }
    });
  }

  ipcMain.handle(CHANNELS.choose, async (event, ...args) => {
    assertTrusted(event, args);
    const result = await dialog.showOpenDialog(window, {
      title: 'Choose a project to watch',
      properties: ['openDirectory', 'dontAddToRecent'],
    });
    if (result.canceled || result.filePaths.length !== 1) return null;
    const chosen = result.filePaths[0];
    const chosenStat = fs.lstatSync(chosen);
    if (chosenStat.isSymbolicLink() || !chosenStat.isDirectory()) {
      throw new Error('selected project must be a real directory');
    }
    const root = fs.realpathSync(chosen);
    if (child && selectedProject?.root !== root) await terminate(child, 'project_changed');
    selectedProject = {
      handle: crypto.randomUUID(),
      root,
      displayName: path.basename(root),
    };
    return { handle: selectedProject.handle, displayName: selectedProject.displayName };
  });

  ipcMain.handle(CHANNELS.start, async (event, ...args) => {
    assertTrusted(event, args);
    if (!selectedProject) throw new Error('choose a project before starting spectate');
    if (child) return { watching: true, displayName: selectedProject.displayName };
    stopping = false;
    let replayId = null;
    parser = new SpectateStreamParser({
      maxLineBytes,
      onRecord: (record) => {
        sendRecord(record);
        if (record.event === 'session_started') replayId = record.replay_session_id;
        if (record.event === 'initial_snapshot' && replayId) {
          liveReview.start(replayId);
          replayId = null;
        }
      },
      onError: (error) => {
        console.error('Rejected FaultMesh spectate output:', error.message);
        const active = child;
        if (active) void terminate(active, 'invalid_child_output', true);
      },
    });
    const activeParser = parser;
    const active = spawn(
      command,
      [
        'spectate',
        selectedProject.root,
        '--max-stdout-line-bytes',
        String(maxLineBytes),
        '--review-only',
      ],
      { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    child = active;
    active.stdout.on('data', (chunk) => {
      if (parser === activeParser) activeParser.push(chunk);
    });
    active.stdout.on('end', () => {
      if (parser === activeParser) activeParser.end();
    });
    active.stderr.on('data', (chunk) => {
      const message = String(chunk).slice(0, 4096).trim();
      if (message) console.error(`FaultMesh spectate: ${message}`);
    });
    active.once('error', (error) => {
      console.error('FaultMesh spectate child failed:', error.message);
      if (child === active) child = null;
      if (parser === activeParser) syntheticSessionEnd('child_process_error');
    });
    active.once('close', (code, signalName) => {
      if (child === active) child = null;
      if (parser !== activeParser) return;
      if (!stopping) syntheticSessionEnd(`child_exit:${code ?? signalName ?? 'unknown'}`);
      stopping = false;
    });
    return { watching: true, displayName: selectedProject.displayName };
  });

  ipcMain.handle(CHANNELS.liveFile, async (event, ...args) => {
    assertTrustedSender(event);
    if (args.length !== 3 && !(args.length === 4 && args[3] === true)) {
      throw new Error('expected recording, checkpoint, and file');
    }
    return (args[3] ? savedReview : liveReview).readFile(...args.slice(0, 3));
  });
  ipcMain.handle(CHANNELS.earlierActivity, async (event, ...args) => {
    assertTrustedSender(event);
    if (args.length !== 3 && !(args.length === 4 && args[3] === true)) {
      throw new Error('expected recording, history boundary, and page size');
    }
    return (args[3] ? savedReview : liveReview).readEarlier(...args.slice(0, 3));
  });
  ipcMain.handle(CHANNELS.savedReviews, async (event, ...args) => {
    assertTrusted(event, args);
    const items = await runJsonCommand(['replay-sessions', '--saved-live'], { timeoutMs: 10000 });
    if (!Array.isArray(items) || items.length > 50 || !items.every((item) =>
      item && validSessionId(item.id) && typeof item.project === 'string' && typeof item.createdAt === 'string')) {
      throw new Error('saved recordings list is unavailable');
    }
    savedReviewIds = new Set(items.map(({ id }) => id));
    return items;
  });
  ipcMain.handle(CHANNELS.openSavedReview, (event, ...args) => {
    assertTrustedSender(event);
    if (args.length !== 1 || !savedReviewIds.has(args[0])) throw new Error('select a listed recording');
    savedReview.start(args[0]);
  });

  ipcMain.handle(CHANNELS.linkSessionProject, async (event, ...args) => {
    assertTrustedSender(event);
    if (args.length !== 2) {
      throw new Error('linkSessionProject requires exactly (sessionId, projectHandle) arguments');
    }
    const [sessionId, projectHandle] = args;
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128 || /[\/\\]/.test(sessionId) || sessionId.includes('..')) {
      throw new Error('invalid or unsafe sessionId');
    }
    if (!selectedProject || typeof projectHandle !== 'string' || projectHandle !== selectedProject.handle) {
      throw new Error('project handle is not the selected project');
    }
    if (!projectLinksPath) throw new Error('project link storage is unavailable');

    let links = {};
    try {
      links = readProjectLinks(projectLinksPath);
    } catch (error) {
      if (error instanceof SyntaxError) links = {};
      else throw error;
    }

    const nextLinks = {
      ...links,
      [sessionId]: {
        root: selectedProject.root,
        displayName: selectedProject.displayName,
        linkedAt: new Date().toISOString(),
      },
    };
    fs.mkdirSync(path.dirname(projectLinksPath), { recursive: true, mode: 0o700 });
    const temporaryPath = `${projectLinksPath}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify(nextLinks), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporaryPath, projectLinksPath);
    return { linked: true, displayName: selectedProject.displayName };
  });

  ipcMain.handle(CHANNELS.openSessionFile, async (event, ...args) => {
    assertTrustedSender(event);
    if (args.length !== 2) {
      throw new Error('openSessionFile requires exactly (sessionId, relativePath) arguments');
    }
    const [sessionId, relativePath] = args;
    if (!validSessionId(sessionId)) throw new Error('invalid or unsafe sessionId');
    const target = resolveLinkedFile(sessionId, relativePath);

    const launch = (executable, launchArgs, method) => new Promise((resolve, reject) => {
      let proc;
      try {
        proc = spawn(executable, launchArgs, {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch (error) {
        reject(error);
        return;
      }
      proc.once('spawn', () => resolve({ opened: true, method }));
      proc.once('error', reject);
    });

    const code = findExecutable('code');
    if (code) {
      try {
        return await launch(code, ['--reuse-window', '--goto', target], 'code');
      } catch (_) {
        // Fall through to Finder when the discovered CLI cannot launch.
      }
    }
    if (platform === 'darwin') {
      return launch('/usr/bin/open', ['-R', target], 'finder');
    }
    throw new Error('no supported editor or file reveal command is available');
  });

  ipcMain.handle(CHANNELS.revertPlan, async (event, ...args) => {
    assertTrustedSender(event);
    if (args.length < 4 || args.length > 5) {
      throw new Error('revertPlan requires (sessionId, tool, start, end, optional source)');
    }
    const [sessionId, tool, start, end, source = 'history'] = args;
    if (!validSessionId(sessionId)) throw new Error('invalid or unsafe sessionId');
    if (tool !== 'codex' && tool !== 'claude_code') throw new Error('unsupported or invalid tool');
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
      throw new Error('invalid revert-plan sequence range');
    }
    if (source !== 'history' && source !== 'replay_store') {
      throw new Error('unsupported import source');
    }
    const commandArgs = [
      'replay-revert-plan',
      sessionId,
      '--tool',
      tool,
      '--start',
      String(start),
      '--end',
      String(end),
      '--source',
      source,
    ];
    if (source === 'history') {
      const linkedRoot = linkedProjectRoot(sessionId);
      if (linkedRoot) commandArgs.push('--project-root', linkedRoot);
    }
    const parsed = await runJsonCommand(commandArgs, {
      timeoutMs: 30000,
      maxBytes: 8 * 1024 * 1024,
    });
    if (!isPlainObject(parsed) || !Array.isArray(parsed.actions) || typeof parsed.text !== 'string') {
      throw new Error('invalid replay-revert-plan payload structure');
    }
    const actions = parsed.actions.slice(0, 500).map((action) => {
      if (!isPlainObject(action)) throw new Error('invalid replay-revert-plan action');
      return {
        sequence: Number.isSafeInteger(action.sequence) ? action.sequence : 1,
        path: String(action.path || ''),
        action: ['delete_file', 'restore_file', 'apply_reverse_diff', 'manual_review'].includes(action.action)
          ? action.action
          : 'manual_review',
        instruction: String(action.instruction || ''),
        provenance: [
          'recorded_patch',
          'reconstructed_from_current_checkout_unverified',
          'unknown',
        ].includes(action.provenance) ? action.provenance : 'unknown',
        provenance_label: String(action.provenance_label || 'unknown file state'),
        reverse_diff: action.reverse_diff === null || action.reverse_diff === undefined
          ? null
          : String(action.reverse_diff),
        restore_text: action.restore_text === null || action.restore_text === undefined
          ? null
          : String(action.restore_text),
      };
    });
    return {
      schema_version: 'replay-revert-plan-1.0',
      session_id: String(parsed.session_id || sessionId),
      start_sequence: Number.isSafeInteger(parsed.start_sequence) ? parsed.start_sequence : start,
      end_sequence: Number.isSafeInteger(parsed.end_sequence) ? parsed.end_sequence : end,
      actions,
      truncated: Boolean(parsed.truncated),
      text: parsed.text,
    };
  });

  ipcMain.handle(CHANNELS.stop, async (event, ...args) => {
    assertTrusted(event, args);
    const active = child;
    await terminate(active, 'stopped_by_user');
    return { watching: false };
  });

  ipcMain.handle(CHANNELS.openRecording, async (event, ...args) => {
    assertTrusted(event, args);
    const result = await dialog.showOpenDialog(window, {
      title: 'Open FaultMesh Recording Export',
      filters: [
        { name: 'FaultMesh Recording JSON', extensions: ['json'] },
        { name: 'All Files', extensions: ['*'] },
      ],
      properties: ['openFile', 'dontAddToRecent'],
    });
    if (result.canceled || result.filePaths.length !== 1) return null;
    const chosen = result.filePaths[0];
    const chosenStat = fs.lstatSync(chosen);
    if (!chosenStat.isFile()) throw new Error('selected recording must be a file');
    if (chosenStat.size > 64 * 1024 * 1024) {
      throw new Error('recording file exceeds 64 MB size limit');
    }
    const text = fs.readFileSync(chosen, 'utf-8');
    return {
      name: path.basename(chosen),
      size: chosenStat.size,
      text,
    };
  });

  ipcMain.handle(CHANNELS.listHistory, async (event, ...args) => {
    assertTrusted(event, args);
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stdoutBytes = 0;
      const decoder = new StringDecoder('utf8');
      let stderr = '';
      let timer = null;
      let proc = null;
      try {
        proc = spawn(command, ['replay-history-list'], {
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        return reject(err);
      }

      timer = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
        } catch (_) {}
        reject(new Error('replay-history-list timed out'));
      }, 15000);
      timer.unref?.();

      proc.stdout.on('data', (chunk) => {
        stdoutBytes += chunk.length;
        stdout += decoder.write(chunk);
        if (stdoutBytes > 64 * 1024 * 1024) {
          try {
            proc.kill('SIGTERM');
          } catch (_) {}
          clearTimeout(timer);
          reject(new Error('replay-history-list output exceeded 64 MB limit'));
        }
      });
      proc.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      proc.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      proc.once('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          return reject(new Error(`replay-history-list failed with code ${code}: ${stderr.slice(0, 1000)}`));
        }
        try {
          const parsed = JSON.parse(stdout + decoder.end());
          if (!parsed || !Array.isArray(parsed.roots) || !Array.isArray(parsed.sessions)) {
            return reject(new Error('invalid replay-history-list payload structure'));
          }
          // Sanitize: ensure no local source paths are ever leaked to renderer
          const roots = parsed.roots.map((r) => ({
            tool: String(r.tool || ''),
            status: r.status === 'ok' || r.status === 'missing' || r.status === 'unreadable' ? r.status : 'unreadable',
            file_count: Number.isSafeInteger(r.file_count) ? r.file_count : 0,
            message: r.message ? String(r.message) : null,
            active_file_count: Number.isSafeInteger(r.active_file_count) ? r.active_file_count : undefined,
            archived_file_count: Number.isSafeInteger(r.archived_file_count) ? r.archived_file_count : undefined,
            catalog_status: r.catalog_status ? String(r.catalog_status) : undefined,
            catalog_message: r.catalog_message ? String(r.catalog_message) : undefined,
          }));
          const sessions = parsed.sessions.map((s) => ({
            session_id: String(s.session_id || ''),
            tool: String(s.tool || ''),
            project_group_key: String(s.project_group_key || ''),
            project_display_name: String(s.project_display_name || ''),
            started_at: String(s.started_at || ''),
            ended_at: String(s.ended_at || ''),
            prompt_count: Number.isSafeInteger(s.prompt_count) ? s.prompt_count : null,
            first_prompt_preview: s.first_prompt_preview !== null && s.first_prompt_preview !== undefined ? String(s.first_prompt_preview) : null,
            format_version: s.format_version ? String(s.format_version) : null,
            parse_status: s.parse_status === 'ok' || s.parse_status === 'partial' || s.parse_status === 'unsupported' ? s.parse_status : 'unsupported',
            unsupported_reason: s.unsupported_reason ? String(s.unsupported_reason) : null,
            source_file_sha256: s.source_file_sha256 ? String(s.source_file_sha256) : undefined,
            redaction_types: Array.isArray(s.redaction_types) ? s.redaction_types.map(String) : [],
            history_state: s.history_state === 'archived' || s.history_state === 'active' ? s.history_state : undefined,
            project_visibility: s.project_visibility === 'system_temp' || s.project_visibility === 'normal' ? s.project_visibility : undefined,
            source_title: s.source_title !== null && s.source_title !== undefined ? String(s.source_title) : undefined,
            catalog_first_user_message_preview: s.catalog_first_user_message_preview ? String(s.catalog_first_user_message_preview) : undefined,
            catalog_preview: s.catalog_preview ? String(s.catalog_preview) : undefined,
            catalog_matched: typeof s.catalog_matched === 'boolean' ? s.catalog_matched : undefined,
            injected_context_messages: Number.isSafeInteger(s.injected_context_messages) ? s.injected_context_messages : undefined,
            project_parent_name: s.project_parent_name ? String(s.project_parent_name) : (s.parent_display_name ? String(s.parent_display_name) : undefined),
          }));
          resolve({ roots, sessions });
          setImmediate(startHistoryIndexRefresh);
        } catch (err) {
          reject(new Error(`failed to parse replay-history-list output: ${err.message}`));
        }
      });
    });
  });

  ipcMain.handle(CHANNELS.listPrompts, async (event, ...args) => {
    assertTrustedSender(event);
    if (args.length !== 2) {
      throw new Error('listPrompts requires exactly (sessionId, tool) arguments');
    }
    const [sessionId, tool] = args;
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128 || /[\/\\]/.test(sessionId) || sessionId.includes('..')) {
      throw new Error('invalid or unsafe sessionId');
    }
    if (tool !== 'codex' && tool !== 'claude_code') {
      throw new Error('unsupported or invalid tool');
    }
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stdoutBytes = 0;
      const decoder = new StringDecoder('utf8');
      let stderr = '';
      let proc;
      let timer;
      try {
        proc = spawn(command, ['replay-history-prompts', sessionId, '--tool', tool], {
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        return reject(error);
      }
      timer = setTimeout(() => {
        try { proc.kill('SIGTERM'); } catch (_) {}
        reject(new Error('replay-history-prompts timed out'));
      }, 30000);
      timer.unref?.();
      proc.stdout.on('data', (chunk) => {
        stdoutBytes += chunk.length;
        stdout += decoder.write(chunk);
        if (stdoutBytes > 8 * 1024 * 1024) {
          try { proc.kill('SIGTERM'); } catch (_) {}
          clearTimeout(timer);
          reject(new Error('replay-history-prompts output exceeded 8 MB limit'));
        }
      });
      proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
      proc.once('error', (error) => { clearTimeout(timer); reject(error); });
      proc.once('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          return reject(new Error(`replay-history-prompts failed with code ${code}: ${stderr.slice(0, 1000)}`));
        }
        try {
          const parsed = JSON.parse(stdout + decoder.end());
          if (!parsed || !Array.isArray(parsed.prompts)) {
            return reject(new Error('invalid replay-history-prompts payload structure'));
          }
          resolve({
            schema_version: 'history-prompt-index-1.1',
            session_id: String(parsed.session_id || ''),
            source_file_sha256: String(parsed.source_file_sha256 || ''),
            cached: Boolean(parsed.cached),
            prompts: parsed.prompts.map((prompt) => ({
              prompt_id: String(prompt.prompt_id || ''),
              first_line: prompt.first_line === null || prompt.first_line === undefined ? null : String(prompt.first_line),
              start_sequence: Number.isSafeInteger(prompt.start_sequence) ? prompt.start_sequence : 1,
              end_sequence: Number.isSafeInteger(prompt.end_sequence) ? prompt.end_sequence : 1,
              changed_files: Array.isArray(prompt.changed_files) ? prompt.changed_files.map(String) : [],
              changed_file_count: Number.isSafeInteger(prompt.changed_file_count) ? prompt.changed_file_count : 0,
              started_at: String(prompt.started_at || ''),
              ended_at: String(prompt.ended_at || ''),
              test_observation: ['passed', 'failed', 'not_observed'].includes(prompt.test_observation) ? prompt.test_observation : 'not_observed',
              grouping: prompt.grouping === 'prompt_turn' ? 'prompt_turn' : 'recorded_events',
            })),
          });
        } catch (error) {
          reject(new Error(`failed to parse replay-history-prompts output: ${error.message}`));
        }
      });
    });
  });

  ipcMain.handle(CHANNELS.searchHistory, async (event, ...args) => {
    assertTrustedSender(event);
    if (args.length !== 1) {
      throw new Error('searchHistory requires exactly one query argument');
    }
    const [query] = args;
    if (
      typeof query !== 'string'
      || query.trim().length === 0
      || query.trim().length > 200
      || /[\u0000-\u001f]/.test(query)
    ) {
      throw new Error('invalid history search query');
    }
    const parsed = await runJsonCommand(
      ['replay-history-search', query.trim()],
      { timeoutMs: 30000, maxBytes: 8 * 1024 * 1024 },
    );
    if (!isPlainObject(parsed) || !Array.isArray(parsed.sessions)) {
      throw new Error('invalid replay-history-search payload structure');
    }
    const sessions = parsed.sessions.slice(0, 500).map((session) => {
      if (!isPlainObject(session) || !Array.isArray(session.prompts)) {
        throw new Error('invalid replay-history-search session');
      }
      return {
        session_id: String(session.session_id || ''),
        tool: session.tool === 'claude_code' ? 'claude_code' : 'codex',
        source: session.source === 'replay_store' ? 'replay_store' : 'history',
        title: String(session.title || 'Untitled session'),
        project_display_name: String(session.project_display_name || 'Unknown project'),
        started_at: String(session.started_at || ''),
        ended_at: String(session.ended_at || ''),
        prompts: session.prompts.slice(0, 500).map((prompt) => {
          if (!isPlainObject(prompt)) throw new Error('invalid replay-history-search prompt');
          return {
            prompt_id: String(prompt.prompt_id || ''),
            first_line: prompt.first_line === null || prompt.first_line === undefined
              ? null
              : String(prompt.first_line),
            start_sequence: Number.isSafeInteger(prompt.start_sequence) ? prompt.start_sequence : 1,
            end_sequence: Number.isSafeInteger(prompt.end_sequence) ? prompt.end_sequence : 1,
            changed_files: Array.isArray(prompt.changed_files)
              ? prompt.changed_files.slice(0, 1000).map(String)
              : [],
            changed_file_count: Number.isSafeInteger(prompt.changed_file_count)
              ? prompt.changed_file_count
              : 0,
            started_at: String(prompt.started_at || ''),
            ended_at: String(prompt.ended_at || ''),
            matched_in: Array.isArray(prompt.matched_in)
              ? prompt.matched_in.filter((field) => (
                field === 'session_title' || field === 'prompt_text' || field === 'changed_file'
              ))
              : [],
          };
        }),
      };
    });
    return {
      schema_version: 'history-search-1.0',
      query: String(parsed.query || query.trim()),
      sessions,
      match_count: sessions.reduce((count, session) => count + session.prompts.length, 0),
      indexed_session_count: Number.isSafeInteger(parsed.indexed_session_count)
        ? parsed.indexed_session_count
        : 0,
    };
  });

  ipcMain.handle(CHANNELS.importSession, async (event, ...args) => {
    assertTrustedSender(event);
    if (args.length < 2 || args.length > 3) {
      throw new Error('importSession requires (sessionId, tool, optional source) arguments');
    }
    const [sessionId, tool, source = 'history'] = args;
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128 || /[\/\\]/.test(sessionId) || sessionId.includes('..')) {
      throw new Error('invalid or unsafe sessionId');
    }
    const ALLOWED_TOOLS = new Set(['codex', 'claude_code']);
    if (typeof tool !== 'string' || !ALLOWED_TOOLS.has(tool)) {
      throw new Error('unsupported or invalid tool');
    }
    if (source !== 'history' && source !== 'replay_store') {
      throw new Error('unsupported import source');
    }

    const tempOut = path.join(os.tmpdir(), `faultmesh-import-${crypto.randomUUID()}.json`);
    const cleanupTemp = () => {
      try {
        if (fs.existsSync(tempOut)) {
          fs.unlinkSync(tempOut);
        }
      } catch (_) {}
    };

    return new Promise((resolve, reject) => {
      let stderr = '';
      let timer = null;
      let proc = null;
      try {
        const commandArgs = source === 'replay_store'
          ? ['replay-export', sessionId, '--out', tempOut]
          : [
            'replay-history-import',
            sessionId,
            '--tool',
            tool,
            '--out',
            tempOut,
            '--template-narration',
          ];
        if (source === 'history') {
          const linkedRoot = linkedProjectRoot(sessionId);
          if (linkedRoot) commandArgs.push('--project-root', linkedRoot);
        }
        proc = spawn(command, commandArgs, {
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        cleanupTemp();
        return reject(err);
      }

      timer = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
        } catch (_) {}
        cleanupTemp();
        reject(new Error('replay-history-import timed out after 120 seconds'));
      }, HISTORY_IMPORT_TIMEOUT_MS);
      timer.unref?.();

      proc.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      proc.once('error', (err) => {
        clearTimeout(timer);
        cleanupTemp();
        reject(err);
      });
      proc.once('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          cleanupTemp();
          return reject(new Error(`replay-history-import failed with code ${code}: ${stderr.slice(0, 1000)}`));
        }
        try {
          if (!fs.existsSync(tempOut)) {
            cleanupTemp();
            return reject(new Error('replay-history-import did not produce output file'));
          }
          const stat = fs.statSync(tempOut);
          if (stat.size > 64 * 1024 * 1024) {
            cleanupTemp();
            return reject(new Error('imported recording exceeds 64 MB size limit'));
          }
          const text = fs.readFileSync(tempOut, 'utf-8');
          cleanupTemp();
          importedReview = { sessionId, tool, source: source === 'replay_store' ? 'store' : 'history' };
          // Return name, text, size: no local paths sent to renderer!
          resolve({
            name: `${sessionId}.json`,
            size: stat.size,
            text,
          });
        } catch (err) {
          cleanupTemp();
          reject(err);
        }
      });
    });
  });

  ipcMain.handle(CHANNELS.modelStatus, async (event, ...args) => {
    assertTrusted(event, args);
    const result = await runJsonCommand(['replay-model-status'], { timeoutMs: 5000 });
    if (!isPlainObject(result) || typeof result.ready !== 'boolean' || typeof result.message !== 'string') {
      throw new Error('invalid replay-model-status response');
    }
    return {
      ready: result.ready,
      status: String(result.status || 'setup_required'),
      message: result.message,
      preset: String(result.preset || 'medium-3b'),
      modelFilename: result.model_filename ? String(result.model_filename) : null,
    };
  });

  ipcMain.handle(CHANNELS.chooseModel, async (event, ...args) => {
    assertTrusted(event, args);
    const result = await dialog.showOpenDialog(window, {
      title: 'Choose a local GGUF model',
      filters: [{ name: 'GGUF model', extensions: ['gguf'] }],
      properties: ['openFile', 'dontAddToRecent'],
    });
    if (result.canceled || result.filePaths.length !== 1) return null;
    const selected = result.filePaths[0];
    const stat = fs.lstatSync(selected);
    if (stat.isSymbolicLink() || !stat.isFile() || path.extname(selected).toLowerCase() !== '.gguf') {
      throw new Error('selected model must be a real GGUF file');
    }
    const realModel = fs.realpathSync(selected);
    let selectedStatus;
    try {
      selectedStatus = await runJsonCommand(['replay-model-select', realModel]);
    } catch (_) {
      throw new Error('The selected local model could not be saved.');
    }
    if (!isPlainObject(selectedStatus) || selectedStatus.selected !== true) {
      throw new Error('replay-model-select returned an invalid response');
    }
    return { selected: true, modelFilename: path.basename(realModel) };
  });

  const downloadErrors = new Map([
    ['tls', 'FaultMesh could not verify the model host’s certificate. Check your system certificates or choose an existing GGUF.'],
    ['http', 'The model host refused the download. Try again or choose an existing GGUF.'],
    ['network', 'The model connection was interrupted. Choose Download again to resume.'],
    ['incomplete', 'The download ended early. Choose Download again to resume.'],
    ['storage', 'FaultMesh could not write the model. Check available space and permissions.'],
    ['integrity', 'The download did not match the verified model. Try downloading it again.'],
  ]);
  ipcMain.handle(CHANNELS.downloadModel, async (event, ...args) => {
    assertTrustedSender(event);
    if (args.length !== 1 || !['qwen2.5-3b-instruct-q4-k-m', 'qwen2.5-7b-instruct-q4-k-m'].includes(args[0])) {
      throw new Error('downloadModel requires a supported model id');
    }
    if (downloadChild) return { started: false, reason: 'already_running' };
    const active = spawn(command, ['replay-model-download', args[0]], {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    downloadChild = active;
    let terminalEvent = null;
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    active.stdout.on('data', (chunk) => {
      if (terminalEvent) return;
      buffer += decoder.write(chunk);
      if (Buffer.byteLength(buffer) > 1024 * 1024) {
        terminalEvent = { event: 'error', message: 'Download output exceeded limit.' };
        active.kill('SIGTERM');
        return;
      }
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim() || terminalEvent) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.event === 'progress'
            && Number.isSafeInteger(parsed.downloaded_bytes)
            && Number.isSafeInteger(parsed.total_bytes)) {
            sendNarrationEvent({
              scope: 'download', event: 'progress',
              downloaded_bytes: parsed.downloaded_bytes, total_bytes: parsed.total_bytes,
            });
          } else if (parsed.event === 'done' && parsed.model_id === args[0]) {
            terminalEvent = { event: 'done', model_id: parsed.model_id,
              artifacts: Number.isSafeInteger(parsed.artifacts) ? parsed.artifacts : 0 };
          } else if (parsed.event === 'error') {
            terminalEvent = { event: 'error',
              message: downloadErrors.get(parsed.code) ?? 'The model download failed. Try again or choose an existing GGUF.',
            };
          } else {
            throw new Error('invalid download event');
          }
        } catch {
          terminalEvent = { event: 'error', message: 'Invalid model download output.' };
          active.kill('SIGTERM');
        }
      }
    });
    active.stderr.on('data', () => {});
    active.once('error', () => {
      terminalEvent = { event: 'error', message: 'The model download could not start.' };
    });
    active.once('close', (code, signal) => {
      if (downloadChild === active) downloadChild = null;
      if (terminalEvent?.event === 'done' && code !== 0) terminalEvent = null;
      sendNarrationEvent({ scope: 'download', ...(terminalEvent ?? {
        event: 'error',
        message: signal === 'SIGTERM' ? 'Download cancelled. Choose Download to resume.'
          : 'The model download stopped. Try again or choose a local model.',
      }) });
    });
    return { started: true };
  });

  ipcMain.handle(CHANNELS.cancelModelDownload, (event, ...args) => {
    assertTrusted(event, args);
    return downloadChild?.kill('SIGTERM') ?? false;
  });

  function beginNarration(event, args, rerun) {
    assertTrustedSender(event);
    if (args.length !== 2) throw new Error('narration requires exactly (sessionId, tool)');
    const [sessionId, tool] = args;
    if (!validSessionId(sessionId)) throw new Error('invalid or unsafe sessionId');
    if (tool !== 'codex' && tool !== 'claude_code') throw new Error('unsupported narration tool');
    if (narrationChild || activeOnDemand) throw new Error('narration is already running');
    const commandArgs = ['replay-narrate-session', sessionId, '--tool', tool];
    if (rerun) commandArgs.push('--rerun');
    try {
      const links = readProjectLinks(projectLinksPath);
      const linked = links[sessionId];
      if (isPlainObject(linked) && typeof linked.root === 'string' && path.isAbsolute(linked.root)) {
        const linkedRoot = fs.realpathSync(linked.root);
        if (fs.statSync(linkedRoot).isDirectory()) commandArgs.push('--project-root', linkedRoot);
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && error?.code !== 'ENOENT') throw error;
    }
    const active = spawn(command, commandArgs, {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    narrationChild = active;
    let buffer = '';
    active.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer) > 64 * 1024 * 1024) {
        active.kill('SIGTERM');
        buffer = '';
        sendNarrationEvent({ scope: 'narration', event: 'error', message: 'Narration output exceeded limit.' });
        return;
      }
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (!isPlainObject(parsed)) throw new Error('unknown narration event');
          if (
            parsed.event === 'baseline'
            && isPlainObject(parsed.export)
          ) {
            sendNarrationEvent({ scope: 'narration', event: 'baseline', export: parsed.export });
          } else if (
            parsed.event === 'prompt'
            && Number.isSafeInteger(parsed.done)
            && Number.isSafeInteger(parsed.total)
            && isPlainObject(parsed.prompt)
            && isPlainObject(parsed.prompt_understanding)
          ) {
            sendNarrationEvent({
              scope: 'narration',
              event: 'prompt',
              done: parsed.done,
              total: parsed.total,
              prompt: parsed.prompt,
              prompt_understanding: parsed.prompt_understanding,
            });
          } else if (
            parsed.event === 'prompt-check'
            && Number.isSafeInteger(parsed.done)
            && Number.isSafeInteger(parsed.total)
            && isPlainObject(parsed.prompt_check)
          ) {
            sendNarrationEvent({
              scope: 'narration',
              event: 'prompt-check',
              done: parsed.done,
              total: parsed.total,
              prompt_check: parsed.prompt_check,
            });
          } else if (
            parsed.event === 'chapter'
            && Number.isSafeInteger(parsed.done)
            && Number.isSafeInteger(parsed.total)
            && isPlainObject(parsed.chapter)
            && isPlainObject(parsed.chapter_run)
          ) {
            sendNarrationEvent({
              scope: 'narration',
              event: 'chapter',
              done: parsed.done,
              total: parsed.total,
              chapter: parsed.chapter,
              chapter_run: parsed.chapter_run,
            });
          } else if (
            parsed.event === 'summary'
            && Number.isSafeInteger(parsed.done)
            && Number.isSafeInteger(parsed.total)
            && isPlainObject(parsed.summary)
          ) {
            sendNarrationEvent({
              scope: 'narration',
              event: 'summary',
              done: parsed.done,
              total: parsed.total,
              summary: parsed.summary,
            });
          } else if (parsed.event === 'done' && isPlainObject(parsed.export)) {
            sendNarrationEvent({ scope: 'narration', event: 'done', export: parsed.export });
          } else if (parsed.event === 'error') {
            sendNarrationEvent({ scope: 'narration', event: 'error', message: 'Local narration stopped.' });
          } else {
            throw new Error('unknown narration event');
          }
        } catch (_) {
          active.kill('SIGTERM');
          sendNarrationEvent({ scope: 'narration', event: 'error', message: 'Invalid narration output.' });
        }
      }
    });
    active.stderr.on('data', () => {});
    active.once('error', () => {
      if (narrationChild === active) narrationChild = null;
      sendNarrationEvent({ scope: 'narration', event: 'error', message: 'Local narration could not start.' });
    });
    active.once('close', (code) => {
      const wasActive = narrationChild === active;
      if (wasActive) narrationChild = null;
      if (code !== 0 && wasActive) {
        sendNarrationEvent({ scope: 'narration', event: 'error', message: 'Local narration stopped.' });
      }
    });
    return { started: true };
  }

  ipcMain.handle(CHANNELS.startNarration, async (event, ...args) => beginNarration(event, args, false));
  ipcMain.handle(CHANNELS.rerunNarration, async (event, ...args) => beginNarration(event, args, true));
  ipcMain.handle(CHANNELS.cancelNarration, async (event, ...args) => {
    assertTrusted(event, args);
    const active = narrationChild;
    narrationChild = null;
    if (active) active.kill('SIGTERM');
    return { cancelled: Boolean(active) };
  });

  function linkedProjectArgs(sessionId) {
    try {
      const links = readProjectLinks(projectLinksPath);
      const linked = links[sessionId];
      if (isPlainObject(linked) && typeof linked.root === 'string' && path.isAbsolute(linked.root)) {
        const linkedRoot = fs.realpathSync(linked.root);
        if (fs.statSync(linkedRoot).isDirectory()) return ['--project-root', linkedRoot];
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && error?.code !== 'ENOENT') throw error;
    }
    return [];
  }

  function runOnDemand(event, args, kind) {
    assertTrustedSender(event);
    const expected = kind === 'explain' ? 3 : 4;
    if (args.length !== expected) throw new Error('invalid on-demand narration arguments');
    const [sessionId, tool, start, end] = args;
    if (!validSessionId(sessionId)) throw new Error('invalid or unsafe sessionId');
    if (tool !== 'codex' && tool !== 'claude_code') throw new Error('unsupported narration tool');
    if (!Number.isSafeInteger(start) || start < 1) throw new Error('invalid replay sequence');
    if (kind === 'selection' && (!Number.isSafeInteger(end) || end < start)) {
      throw new Error('invalid replay selection');
    }
    const commandArgs = kind === 'explain'
      ? ['replay-explain-step', sessionId, String(start), '--tool', tool]
      : ['replay-summarize-selection', sessionId, String(start), String(end), '--tool', tool];
    if (narrationChild) throw new Error('Another local explanation is running.');
    commandArgs.push(...linkedProjectArgs(sessionId));
    return enqueueOnDemand(commandArgs, kind);
  }

  function reportStage(request, stage) {
    if (request.id && request.stage !== stage && !disposed && !window.isDestroyed()) {
      request.stage = stage;
      window.webContents.send(CHANNELS.codeProgress, { requestId: request.id, stage });
    }
  }

  function settleRequest(request, result) {
    if (request.settled) return;
    request.settled = true;
    clearTimeout(request.timeout);
    if (request.kind !== 'code' && result.message) request.reject(new Error(result.message));
    else request.resolve(result);
  }

  function endRequest(request, status, message) {
    if (queuedOnDemand === request) queuedOnDemand = null;
    if (activeOnDemand === request) request.stop?.();
    settleRequest(request, { status, message });
  }

  function enqueueOnDemand(commandArgs, kind, id) {
    if (id && (activeOnDemand?.id === id || queuedOnDemand?.id === id)) {
      throw new Error('duplicate explanation request');
    }
    return new Promise((resolve, reject) => {
      const request = { commandArgs, kind, id, resolve, reject, settled: false };
      request.timeout = setTimeout(() => {
        endRequest(request, 'timed_out', 'The local explanation timed out. Try again.');
      }, onDemandTimeoutMs);
      request.timeout.unref?.();
      if (activeOnDemand) {
        if (queuedOnDemand) settleRequest(queuedOnDemand, { superseded: true });
        queuedOnDemand = request;
        reportStage(request, 'queued');
      } else {
        startOnDemand(request);
      }
    });
  }

  function startOnDemand(request) {
    const detached = platform !== 'win32';
    let childProcess;
    try {
      childProcess = spawn(command, request.commandArgs, {
        shell: false, windowsHide: true, detached, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      settleRequest(request, { status: 'failed', message: 'The local explanation process could not start. Try again.' });
      return;
    }
    activeOnDemand = request;
    reportStage(request, 'preparing');
    let killTimer;
    const forceStop = () => {
      try {
        if (detached && childProcess.pid) process.kill(-childProcess.pid, 'SIGKILL');
        else childProcess.kill('SIGKILL');
      } catch {
        // The process group may already have exited.
      }
    };
    request.stop = () => {
      if (killTimer) return;
      childProcess.kill('SIGTERM');
      killTimer = setTimeout(forceStop, 7000);
      killTimer.unref?.();
    };
    let output = '';
    let outputBytes = 0;
    let stderr = '';
    let result;
    const decoder = new StringDecoder('utf8');
    const consume = (line) => {
      if (!line.trim()) return;
      const parsed = JSON.parse(line);
      if (request.kind === 'code' && parsed.event === 'progress'
        && ['preparing', 'starting', 'generating'].includes(parsed.stage)) {
        reportStage(request, parsed.stage);
      } else if (parsed.event === 'result') {
        result = parsed;
      } else {
        throw new Error('invalid explanation output');
      }
    };
    const fail = (message) => endRequest(request, 'failed', message);
    childProcess.stdout.on('data', (chunk) => {
      if (request.settled) return;
      outputBytes += chunk.length;
      if (outputBytes > 8 * 1024 * 1024) {
        fail('The local explanation returned too much output. Try a smaller selection.');
        return;
      }
      output += decoder.write(chunk);
      const lines = output.split('\n');
      output = lines.pop() || '';
      try {
        for (const line of lines) consume(line);
      } catch {
        fail('The explanation process returned an invalid response. Retry the request.');
      }
    });
    childProcess.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.subarray(0, 4096 - stderr.length).toString('utf8');
    });
    childProcess.once('error', () => {
      settleRequest(request, { status: 'failed', message: 'The local explanation process could not start. Try again.' });
    });
    childProcess.once('close', (code) => {
      clearTimeout(killTimer);
      if ((killTimer || code !== 0) && detached && childProcess.pid) forceStop();
      if (!request.settled) {
        try {
          if (code !== 0) {
            let message = 'The local explanation process stopped unexpectedly. Retry or check Local AI setup.';
            if (/permission denied|EACCES/i.test(stderr)) message = 'The model or inference engine could not be accessed. Check Local AI setup and file permissions.';
            else if (/out of memory|cannot allocate|failed to allocate/i.test(stderr)) message = 'The local model ran out of memory. Close other applications or choose a smaller model.';
            settleRequest(request, { status: 'failed', message });
          } else {
            consume(output + decoder.end());
            if (request.kind === 'explain' && isPlainObject(result?.step)) {
              settleRequest(request, { step: result.step });
            } else if (request.kind === 'selection' && isPlainObject(result?.summary)) {
              settleRequest(request, { summary: result.summary });
            } else if (request.kind === 'code' && isPlainObject(result?.code)
              && (result.code.status === 'explained' && typeof result.code.text === 'string'
                || ['unavailable', 'failed', 'timed_out'].includes(result.code.status) && typeof result.code.message === 'string')) {
              settleRequest(request, result.code);
            } else throw new Error('invalid explanation result');
          }
        } catch {
          settleRequest(request, { status: 'failed', message: 'The explanation process returned an invalid response. Retry the request.' });
        }
      }
      activeOnDemand = null;
      if (!disposed && queuedOnDemand) {
        const next = queuedOnDemand;
        queuedOnDemand = null;
        startOnDemand(next);
      }
    });
  }

  const validRequestId = (id) => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
  ipcMain.handle(CHANNELS.cancelCode, (event, ...args) => {
    assertTrustedSender(event);
    if (args.length !== 1 || !validRequestId(args[0])) throw new Error('invalid explanation request ID');
    const request = activeOnDemand?.id === args[0] ? activeOnDemand : queuedOnDemand;
    if (!request || request.id !== args[0] || request.settled) return false;
    reportStage(request, 'cancelling');
    endRequest(request, 'cancelled', 'Local explanation cancelled.');
    return true;
  });

  ipcMain.handle(CHANNELS.explainStep, async (event, ...args) => (
    runOnDemand(event, args, 'explain')
  ));
  function selectionMetadata(event, request) {
    assertTrustedSender(event);
    if (!isPlainObject(request)) throw new Error('invalid code selection');
    const { recording, source, tool, sequence, prompt_sequence, path: file,
      side, sha256, start_line, start_column, end_line, end_column } = request;
    if (!validSessionId(recording) || !Number.isSafeInteger(sequence) || sequence < 1
      || (prompt_sequence !== null && (!Number.isSafeInteger(prompt_sequence)
        || prompt_sequence < 1 || prompt_sequence > sequence))
      || typeof file !== 'string' || file.length > 1024 || /[\\:\u0000-\u001f]/.test(file)
      || file.split('/').some((part) => !part || part === '.' || part === '..')
      || !['before', 'after', 'patch'].includes(side) || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)
      || ![start_line, start_column, end_line, end_column].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 1048577)
      || end_line < start_line || end_line === start_line && end_column <= start_column
      || (source === 'history' ? !['codex', 'claude_code'].includes(tool)
        : source !== 'store' || tool !== undefined)) {
      throw new Error('invalid code selection');
    }
    const localStore = source === 'store' && (liveReview.ownsCheckpoint(recording, sequence)
      || savedReview.ownsCheckpoint(recording, sequence));
    const approvedImport = importedReview?.sessionId === recording && importedReview.source === source
      && (source === 'store' || importedReview.tool === tool);
    if (!localStore && !approvedImport) throw new Error('open the recording before explaining code');
    const metadata = JSON.stringify({ recording, source, tool, sequence, prompt_sequence, path: file,
      side, sha256, start_line, start_column, end_line, end_column });
    if (Buffer.byteLength(metadata) > 8192) throw new Error('code selection exceeds metadata limit');
    return metadata;
  }

  ipcMain.handle(CHANNELS.explainCode, async (event, ...args) => {
    const [request, id] = args;
    if (!(args.length === 1 || args.length === 2 && validRequestId(id))) {
      throw new Error('invalid code selection');
    }
    const metadata = selectionMetadata(event, request);
    if (narrationChild) return { status: 'unavailable', message: 'Another local explanation is running.' };
    return enqueueOnDemand(['replay-explain-code', ...(id ? ['--progress'] : []), '--', metadata], 'code', id);
  });
  ipcMain.handle(CHANNELS.contextQuestion, async (event, ...args) => {
    if (args.length !== 1) throw new Error('invalid code selection');
    const metadata = selectionMetadata(event, args[0]);
    pendingQuestion?.abort();
    const operation = new AbortController();
    pendingQuestion = operation;
    try {
      const result = await runJsonCommand(['replay-context-question', '--', metadata], {
        timeoutMs: 15000, maxBytes: 16384, signal: operation.signal,
      });
      if (result?.status === 'ready' && typeof result.question === 'string'
        && Buffer.byteLength(result.question) <= 6500) {
        return { status: 'ready', question: result.question };
      }
      if (result?.status === 'unavailable' && typeof result.message === 'string'
        && result.message.length <= 240) {
        return { status: 'unavailable', message: result.message };
      }
    } catch {
      // Keep command diagnostics and source paths out of the renderer.
    } finally {
      if (pendingQuestion === operation) pendingQuestion = null;
    }
    return { status: 'unavailable', message: 'The question could not be prepared. Try again.' };
  });
  ipcMain.handle(CHANNELS.summarizeSelection, async (event, ...args) => (
    runOnDemand(event, args, 'selection')
  ));

  return {
    channels: CHANNELS,
    dispose(reason = 'bridge_disposed', immediate = true) {
      if (disposed) return;
      disposed = true;
      const active = child;
      if (active) void terminate(active, reason, immediate);
      if (narrationChild) narrationChild.kill('SIGTERM');
      if (downloadChild) downloadChild.kill('SIGTERM');
      if (activeOnDemand) endRequest(activeOnDemand, 'cancelled', 'Local explanation cancelled.');
      pendingQuestion?.abort();
      if (historyIndexChild) historyIndexChild.kill('SIGTERM');
      liveReview.dispose();
      savedReview.dispose();
      if (queuedOnDemand) settleRequest(queuedOnDemand, { superseded: true });
      narrationChild = null;
      downloadChild = null;
      queuedOnDemand = null;
      historyIndexChild = null;
      ipcMain.removeHandler(CHANNELS.choose);
      ipcMain.removeHandler(CHANNELS.start);
      ipcMain.removeHandler(CHANNELS.stop);
      ipcMain.removeHandler(CHANNELS.liveFile);
      ipcMain.removeHandler(CHANNELS.earlierActivity);
      ipcMain.removeHandler(CHANNELS.savedReviews);
      ipcMain.removeHandler(CHANNELS.openSavedReview);
      ipcMain.removeHandler(CHANNELS.openRecording);
      ipcMain.removeHandler(CHANNELS.listHistory);
      ipcMain.removeHandler(CHANNELS.listPrompts);
      ipcMain.removeHandler(CHANNELS.searchHistory);
      ipcMain.removeHandler(CHANNELS.importSession);
      ipcMain.removeHandler(CHANNELS.linkSessionProject);
      ipcMain.removeHandler(CHANNELS.openSessionFile);
      ipcMain.removeHandler(CHANNELS.revertPlan);
      ipcMain.removeHandler(CHANNELS.modelStatus);
      ipcMain.removeHandler(CHANNELS.downloadModel);
      ipcMain.removeHandler(CHANNELS.cancelModelDownload);
      ipcMain.removeHandler(CHANNELS.cancelCode);
      ipcMain.removeHandler(CHANNELS.chooseModel);
      ipcMain.removeHandler(CHANNELS.startNarration);
      ipcMain.removeHandler(CHANNELS.cancelNarration);
      ipcMain.removeHandler(CHANNELS.rerunNarration);
      ipcMain.removeHandler(CHANNELS.explainStep);
      ipcMain.removeHandler(CHANNELS.explainCode);
      ipcMain.removeHandler(CHANNELS.contextQuestion);
      ipcMain.removeHandler(CHANNELS.summarizeSelection);
    },
  };
}

module.exports = {
  CHANNELS,
  HISTORY_IMPORT_TIMEOUT_MS,
  SpectateStreamParser,
  attachSpectateBridge,
  validateSpectateRecord,
};
