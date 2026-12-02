'use strict';

const { StringDecoder } = require('node:string_decoder');

const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const PAGE_SIZE = 8;
const MAX_HISTORY_PAGE = 48;

function validPage(page, recording, count) {
  return page?.schema_version === 'replay-record-page-1.0' && page.session_id === recording
    && Number.isSafeInteger(page.after) && page.after >= 0
    && page.changes && typeof page.changes === 'object' && !Array.isArray(page.changes)
    && Array.isArray(page.records) && page.records.length <= count
    && page.records.every((record, index) => record?.session_id === recording
      && typeof record.id === 'string' && record.sequence === page.after + index + 1);
}

function createLiveReview({ spawn, command, send, runJsonCommand }) {
  let recording = null;
  let reader = null;
  let retry = null;
  let following = false;
  let cursor = 0;
  let generation = 0;
  let hasPage = false;
  let fileRequest = null;
  const historyRequests = new Map();

  function cancelRequests() {
    fileRequest?.abort();
    for (const request of historyRequests.values()) request.abort();
    historyRequests.clear();
  }

  function stop() {
    following = false;
    clearTimeout(retry);
    retry = null;
    if (reader) {
      const active = reader;
      reader = null;
      active.kill('SIGTERM');
    }
  }

  function status(state) {
    if (recording) send({ type: 'status', recording, state });
  }

  function connect() {
    if (!recording || !following) return;
    const args = ['replay-records', recording, '--follow', '--after', String(cursor),
      '--limit', String(PAGE_SIZE)];
    if (!hasPage) args.push('--tail', '200');
    let active;
    const recover = () => {
      if (active && reader !== active) return;
      reader = null;
      status('disconnected');
      if (following && !retry) {
        retry = setTimeout(() => { retry = null; connect(); }, 1000);
        retry.unref?.();
      }
    };
    try {
      active = spawn(command, args, {
        shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      recover();
      return;
    }
    reader = active;
    const decoder = new StringDecoder('utf8');
    let pending = '';
    const onInvalid = () => {
      recover();
      active.kill('SIGTERM');
    };
    active.stdout.on('data', (chunk) => {
      if (reader !== active) return;
      pending += decoder.write(chunk);
      let end;
      while ((end = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (Buffer.byteLength(line) > MAX_PAGE_BYTES) return onInvalid();
        try {
          const page = JSON.parse(line);
          if (!validPage(page, recording, PAGE_SIZE) || page.after < cursor
            || (hasPage && page.after !== cursor)) {
            return onInvalid();
          }
          cursor = page.after + page.records.length;
          hasPage = true;
          send({ type: 'page', recording, after: page.after, records: page.records,
            changes: page.changes, prompts: page.prompts });
        } catch {
          return onInvalid();
        }
      }
      if (Buffer.byteLength(pending) > MAX_PAGE_BYTES) onInvalid();
    });
    active.once('error', recover);
    active.once('close', (code) => {
      if (reader !== active) return;
      if (code !== 0 || pending) return recover();
      reader = null;
      status('complete');
    });
  }

  return {
    ownsCheckpoint(id, sequence) {
      return Boolean(recording && recording === id && sequence >= 1 && sequence <= cursor);
    },
    start(id) {
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return;
      stop();
      cancelRequests();
      generation += 1;
      recording = id;
      cursor = 0;
      hasPage = false;
      following = true;
      send({ type: 'reset', recording });
      connect();
    },
    stop,
    disconnect() {
      stop();
      status('disconnected');
    },
    async readEarlier(id, before, limit = 12) {
      if (!recording || id !== recording || !Number.isSafeInteger(before) || before < 2
        || before - 1 > cursor || !Number.isSafeInteger(limit) || limit < 1
        || limit > MAX_HISTORY_PAGE) {
        throw new Error('invalid live review history request');
      }
      const requested = generation;
      const request = new AbortController();
    const kind = limit === 1 ? 'prompt' : 'activity';
    historyRequests.get(kind)?.abort();
    historyRequests.set(kind, request);
      try {
        const page = await runJsonCommand(
          ['replay-records', '--before', String(before), '--limit', String(limit), '--', id],
          { timeoutMs: 15000, maxBytes: 2 * MAX_PAGE_BYTES, signal: request.signal },
        );
      if (generation !== requested || request.signal.aborted || !validPage(page, id, limit)
          || (page.records.length > 0 && page.after + page.records.length !== before - 1)) {
          throw new Error('historical activity unavailable');
        }
        return { type: 'page', recording: id, after: page.after, records: page.records, changes: page.changes };
      } finally {
      if (historyRequests.get(kind) === request) historyRequests.delete(kind);
      }
    },
    async readFile(id, sequence, file) {
      if (!recording || id !== recording || !Number.isSafeInteger(sequence)
        || sequence < 1 || sequence > cursor || typeof file !== 'string' || file.length > 4096
        || /[\\\u0000-\u001f]/.test(file)
        || file.split('/').some((part) => !part || part === '.' || part === '..')) {
        throw new Error('invalid live review file request');
      }
      const requested = generation;
      fileRequest?.abort();
      const request = new AbortController();
      fileRequest = request;
      const evidence = await runJsonCommand(
        ['replay-live-file', '--', id, String(sequence), file],
        { timeoutMs: 15000, maxBytes: 14 * 1024 * 1024, signal: request.signal },
      );
      if (generation !== requested) throw new Error('live review project changed');
      return evidence;
    },
    dispose() {
      stop();
      cancelRequests();
    },
  };
}

module.exports = { createLiveReview };
