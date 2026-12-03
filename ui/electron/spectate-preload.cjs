'use strict';

const { contextBridge, ipcRenderer } = require('electron');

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

contextBridge.exposeInMainWorld('faultmeshSpectate', Object.freeze({
  nativeTitlebar: process.platform === 'darwin',
  chooseProjectFolder: () => ipcRenderer.invoke(CHANNELS.choose),
  startWatch: () => ipcRenderer.invoke(CHANNELS.start),
  stopWatch: () => ipcRenderer.invoke(CHANNELS.stop),
  readLiveFile: (recording, sequence, file, saved) =>
    ipcRenderer.invoke(CHANNELS.liveFile, recording, sequence, file, ...(saved ? [true] : [])),
  readEarlierActivity: (recording, before, limit, saved) =>
    ipcRenderer.invoke(CHANNELS.earlierActivity, recording, before, limit, ...(saved ? [true] : [])),
  listSavedReviews: () => ipcRenderer.invoke(CHANNELS.savedReviews),
  openSavedReview: (id) => ipcRenderer.invoke(CHANNELS.openSavedReview, id),
  onLiveReview: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('live review callback must be a function');
    const listener = (_event, record) => callback(record);
    ipcRenderer.on(CHANNELS.liveReview, listener);
    return () => ipcRenderer.removeListener(CHANNELS.liveReview, listener);
  },
  openRecording: () => ipcRenderer.invoke(CHANNELS.openRecording),
  listHistory: () => ipcRenderer.invoke(CHANNELS.listHistory),
  listPrompts: (sessionId, tool) => ipcRenderer.invoke(CHANNELS.listPrompts, sessionId, tool),
  searchHistory: (query) => ipcRenderer.invoke(CHANNELS.searchHistory, query),
  importSession: (sessionId, tool, source = 'history') => ipcRenderer.invoke(
    CHANNELS.importSession,
    sessionId,
    tool,
    source,
  ),
  linkSessionProject: (sessionId, projectHandle) => ipcRenderer.invoke(
    CHANNELS.linkSessionProject,
    sessionId,
    projectHandle,
  ),
  openSessionFile: (sessionId, relativePath) => ipcRenderer.invoke(
    CHANNELS.openSessionFile,
    sessionId,
    relativePath,
  ),
  revertPlan: (sessionId, tool, start, end, source = 'history') => ipcRenderer.invoke(
    CHANNELS.revertPlan,
    sessionId,
    tool,
    start,
    end,
    source,
  ),
  modelStatus: () => ipcRenderer.invoke(CHANNELS.modelStatus),
  downloadModel: (modelId) => ipcRenderer.invoke(CHANNELS.downloadModel, modelId),
  cancelModelDownload: () => ipcRenderer.invoke(CHANNELS.cancelModelDownload),
  chooseModel: () => ipcRenderer.invoke(CHANNELS.chooseModel),
  startNarration: (sessionId, tool) => ipcRenderer.invoke(
    CHANNELS.startNarration,
    sessionId,
    tool,
  ),
  cancelNarration: () => ipcRenderer.invoke(CHANNELS.cancelNarration),
  rerunNarration: (sessionId, tool) => ipcRenderer.invoke(
    CHANNELS.rerunNarration,
    sessionId,
    tool,
  ),
  explainStep: (sessionId, tool, sequence) => ipcRenderer.invoke(
    CHANNELS.explainStep,
    sessionId,
    tool,
    sequence,
  ),
  explainCode: (selection, requestId) => ipcRenderer.invoke(
    CHANNELS.explainCode, selection, ...(requestId === undefined ? [] : [requestId]),
  ),
  contextQuestion: (selection) => ipcRenderer.invoke(CHANNELS.contextQuestion, selection),
  cancelCodeExplanation: (requestId) => ipcRenderer.invoke(CHANNELS.cancelCode, requestId),
  onCodeExplanationProgress: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('code explanation callback must be a function');
    const listener = (_event, record) => callback(record);
    ipcRenderer.on(CHANNELS.codeProgress, listener);
    return () => ipcRenderer.removeListener(CHANNELS.codeProgress, listener);
  },
  summarizeSelection: (sessionId, tool, start, end) => ipcRenderer.invoke(
    CHANNELS.summarizeSelection,
    sessionId,
    tool,
    start,
    end,
  ),
  onNarrationEvent: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('narration callback must be a function');
    const listener = (_event, record) => callback(record);
    ipcRenderer.on(CHANNELS.narrationEvent, listener);
    return () => ipcRenderer.removeListener(CHANNELS.narrationEvent, listener);
  },
  onSpectateEvent: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('spectate callback must be a function');
    const listener = (_event, record) => callback(record);
    ipcRenderer.on(CHANNELS.event, listener);
    return () => ipcRenderer.removeListener(CHANNELS.event, listener);
  },
}));
