import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import type { FaultMeshAdapter } from './adapter';
import { FixtureAdapter, ImportedAdapter, LiveSpectateAdapter, EmptyAdapter, ReplayAdapter } from './adapter';
import { validateReplayExport } from './replay/validators';
import type {
  ChapterRunRecord,
  PromptClaimCheck,
  PromptUnderstanding,
  ReplayChapter,
  SelectionSummary,
  SessionSummary,
  StepNarration,
} from './replay/types';
import type { HistoryRoot, HistorySession, NarrationEvent, SavedReview } from './spectate/types';
import type { RunSummary, TestItem, GraphData, PinnedSymbol } from './types';
import { Header, type WorkspaceActiveView } from './components/Header';
import { Sidebar } from './components/Sidebar';
import { GraphView, type GraphViewMode } from './components/GraphView';
import { InspectorDrawer } from './components/InspectorDrawer';
import { RunDiagnosticsPane } from './components/RunDiagnosticsPane';
import { ReplayComparisonView } from './components/ReplayComparisonView';
import { ReplayWorkspace } from './components/replay/ReplayWorkspace';
import { ProjectSelectorScreen } from './components/ProjectSelectorScreen';
import { StartupScreen } from './components/StartupScreen';
import { LiveEntranceScreen } from './components/LiveEntranceScreen';
import { SpectateHook } from './components/SpectateHook';
import { LiveToast } from './components/LiveToast';
import { LiveFilesView } from './components/LiveFilesView';
import { LiveChangesView } from './components/LiveChangesView';
import { LiveMapDrawers } from './components/LiveMapDrawers';
import { useLiveSpectate } from './spectate/useLiveSpectate';
import { useLiveReview } from './spectate/useLiveReview';
import { LiveReviewWorkspace } from './components/replay/LiveReviewWorkspace';
import { DesktopSidebar, type LiveTarget, type SessionTarget } from './components/replay/DesktopSidebar';
import { isDemoMode } from './utils/demo';
import { formatWatchingStatus } from './utils/nestedPaths';
import {
  AGENT_SIMULATION_STEPS,
  AGENT_ORIGINAL_SNIPPET,
  type AgentLogEntry,
} from './agent/agentSimulation';
import {
  validateV3Structure,
  validateV2RunEvidence,
  MAX_V3_SIZE_BYTES,
  type V3StructureExport,
  type V2RunEvidenceExport,
} from './import';
import { AlertTriangle, ChevronRight, FileUp, FolderOpen, PanelLeft, Square } from 'lucide-react';
import { EMPTY_LIVE_SPECTATE_STATE, type LiveSpectateState } from './spectate/liveState';
import type { Core } from 'cytoscape';
import './styles/theme.css';

export interface AppProps {
  adapter?: FaultMeshAdapter;
  initialScreen?: 'selector' | 'entrance' | 'workspace';
  isDemo?: boolean;
}

type OnDemandValue = StepNarration | SelectionSummary | null;
const HISTORY_PROMPT_POLL_MS = 5000;

interface OnDemandTask {
  run: () => Promise<OnDemandValue>;
  resolve: (value: OnDemandValue) => void;
  reject: (reason: unknown) => void;
}

function replayAdapterFromImport(
  result: { name: string; text: string; size: number },
  focusSequence?: number,
): ReplayAdapter {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(result.text);
  } catch (err) {
    throw new Error(
      `Malformed JSON in "${result.name}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const validation = validateReplayExport(json, result.size, result.name);
  if (!validation.success) {
    throw new Error(
      `Replay validation failed for "${result.name}": ${validation.errors?.map((error) => error.message).join('; ')}`
    );
  }
  const replayAdapter = new ReplayAdapter(validation.data!, validation.origin);
  if (focusSequence !== undefined) replayAdapter.setCurrentSequence(focusSequence);
  return replayAdapter;
}

export const App: React.FC<AppProps> = ({
  adapter,
  initialScreen = 'selector',
  isDemo,
}) => {
  const isDemoActive = isDemo ?? isDemoMode();
  const [activeAdapter, setActiveAdapter] = useState<FaultMeshAdapter>(() => {
    if (adapter) return adapter;
    return isDemoActive ? new FixtureAdapter(0) : new EmptyAdapter();
  });

  const [importError, setImportError] = useState<string | null>(null);
  const [currentScreen, setCurrentScreen] = useState<'selector' | 'entrance' | 'workspace'>(initialScreen);
  const [desktopSelection, setDesktopSelection] = useState<SessionTarget | null>(null);
  const [desktopFocus, setDesktopFocus] = useState<{ sequence: number }>();
  const [desktopLoading, setDesktopLoading] = useState(false);
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useState(true);
  const [desktopLiveTarget, setDesktopLiveTarget] = useState<LiveTarget>({ thread: null, prompt: null });
  const [desktopSaved, setDesktopSaved] = useState<SavedReview | null>(null);
  const [savedTarget, setSavedTarget] = useState<LiveTarget>({ thread: null, prompt: null });
  const [savedError, setSavedError] = useState(false);
  const desktopRequest = useRef(0);
  const [activeView, setActiveView] = useState<WorkspaceActiveView>('map');
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [tests, setTests] = useState<TestItem[]>([]);
  const [graphData, setGraphData] = useState<GraphData>({
    nodes: [],
    edges: [],
    unresolvedReferences: [],
    parseErrors: [],
    files: [],
  });
  const [liveChangedNodeIds, setLiveChangedNodeIds] = useState<string[]>([]);
  const [liveSpectateState, setLiveSpectateState] = useState<LiveSpectateState>(EMPTY_LIVE_SPECTATE_STATE);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [activeMapDrawer, setActiveMapDrawer] = useState<'none' | 'files' | 'diff'>('none');
  const cyInstanceRef = useRef<Core | null>(null);
  const lastChangeTimeRef = useRef<string | null>(null);
  const burstCounterRef = useRef<{ count: number; windowStart: number }>({ count: 0, windowStart: 0 });
  const liveAdapterRef = useRef<LiveSpectateAdapter | null>(null);
  const recordingFileInputRef = useRef<HTMLInputElement>(null);
  const liveRefreshSeq = useRef(0);
  const activeAdapterRef = useRef<FaultMeshAdapter>(activeAdapter);
  const activeRunIdRef = useRef<string | null>(activeRunId);

  useEffect(() => {
    activeAdapterRef.current = activeAdapter;
  }, [activeAdapter]);

  useEffect(() => {
    if (adapter) {
      setActiveAdapter(adapter);
    }
  }, [adapter]);

  useEffect(() => {
    activeRunIdRef.current = activeRunId;
  }, [activeRunId]);

  // Selection states
  const [selectedTestId, setSelectedTestId] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<GraphViewMode>('structure');

  // Shortlist and File cluster collapse states
  const [pinnedSymbols, setPinnedSymbols] = useState<PinnedSymbol[]>([]);
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(new Set());

  // Loading & Error States
  const [isLoadingRuns, setIsLoadingRuns] = useState<boolean>(true);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [isLoadingRunData, setIsLoadingRunData] = useState<boolean>(false);
  const [runDataError, setRunDataError] = useState<string | null>(null);

  // Autonomous Agent Repair Simulation State
  const [isAgentActive, setIsAgentActive] = useState<boolean>(false);
  const [agentStepIndex, setAgentStepIndex] = useState<number>(0);
  const [isAgentPlaying, setIsAgentPlaying] = useState<boolean>(false);
  const [agentSpeed, setAgentSpeed] = useState<number>(1);
  const [isExplanationExpanded, setIsExplanationExpanded] = useState<boolean>(false);
  const [, setAgentLogs] = useState<AgentLogEntry[]>([]);
  const agentTimerRef = useRef<NodeJS.Timeout | null>(null);

  // Cached history discovery & folder expansion state to preserve home view on return
  const [cachedHistoryRoots, setCachedHistoryRoots] = useState<HistoryRoot[] | null>(null);
  const [cachedHistorySessions, setCachedHistorySessions] = useState<HistorySession[] | null>(null);
  const [expandedFolderKeys, setExpandedFolderKeys] = useState<Set<string>>(() => new Set());
  const [selectedHistoryTool, setSelectedHistoryTool] = useState<string | null>(null);
  const [importedHistorySessionId, setImportedHistorySessionId] = useState<string | null>(null);
  const [importedHistorySource, setImportedHistorySource] = useState<'history' | 'replay_store'>('history');
  const [historyPromptPolling, setHistoryPromptPolling] = useState(false);
  const [historyPromptRefreshRevision, setHistoryPromptRefreshRevision] = useState(0);
  const importedHistorySessionIdRef = useRef<string | null>(null);
  const selectedHistoryToolRef = useRef<string | null>(null);
  const historyPromptRefreshInFlightRef = useRef(false);
  const [narrationRevision, setNarrationRevision] = useState(0);
  const [narrationProgress, setNarrationProgress] = useState<{
    done: number;
    total: number;
    stage?: 'summarizing' | 'checking';
  } | null>(null);
  const [narrationError, setNarrationError] = useState<string | null>(null);
  const [modelSetupOpen, setModelSetupOpen] = useState(false);
  const [modelSetupMessage, setModelSetupMessage] = useState('Choose a local model to upgrade the template narration.');
  const [modelSetupBusy, setModelSetupBusy] = useState(false);
  const [modelDownloadProgress, setModelDownloadProgress] = useState<{ downloaded: number; total: number } | null>(null);
  const [plainMode, setPlainMode] = useState(false);
  const [onDemandModelReady, setOnDemandModelReady] = useState(false);
  const onDemandModelReadyRef = useRef(false);
  const onDemandInFlightRef = useRef(false);
  const queuedOnDemandRef = useRef<OnDemandTask | null>(null);

  const handleToggleFolderExpanded = useCallback((folderKey: string) => {
    setExpandedFolderKeys((prev) => {
      const next = new Set(prev);
      if (next.has(folderKey)) {
        next.delete(folderKey);
      } else {
        next.add(folderKey);
      }
      return next;
    });
  }, []);

  const handleCacheHistory = useCallback((roots: HistoryRoot[], sessions: HistorySession[]) => {
    setCachedHistoryRoots(roots);
    setCachedHistorySessions(sessions);
  }, []);

  // Request cancellation token / sequence counter to guard against async race conditions
  const requestSeq = useRef<number>(0);

  // Initial runs load
  const loadRuns = useCallback(async () => {
    setIsLoadingRuns(true);
    setRunsError(null);
    try {
      const loadedRuns = await activeAdapter.getRuns();
      setRuns(loadedRuns);
      if (loadedRuns.length > 0) {
        setActiveRunId((prev) => {
          if (prev && loadedRuns.some((r) => r.id === prev)) {
            return prev;
          }
          return loadedRuns[0].id;
        });
      } else {
        setActiveRunId(null);
      }
    } catch (err) {
      setRunsError(err instanceof Error ? err.message : 'Failed to discover recorded runs.');
    } finally {
      setIsLoadingRuns(false);
    }
  }, [activeAdapter]);

  useEffect(() => {
    loadRuns();
  }, [loadRuns]);

  // Load active run tests and graph
  const loadActiveRunData = useCallback(async (runId: string) => {
    const currentSeq = ++requestSeq.current;
    setIsLoadingRunData(true);
    setRunDataError(null);

    try {
      const [loadedTests, loadedGraph] = await Promise.all([
        activeAdapter.getTests(runId),
        activeAdapter instanceof ReplayAdapter && !isDemoActive
          ? Promise.resolve<GraphData>({ nodes: [], edges: [], unresolvedReferences: [], parseErrors: [], files: [] })
          : activeAdapter.getGraph(runId),
      ]);

      // Guard against stale async responses if user switched runs quickly
      if (currentSeq !== requestSeq.current) return;

      setTests(loadedTests);
      setGraphData(loadedGraph);

      // Structure mode by default on open: all files collapsed into clean overview constellation, no test preselected
      const allFiles = new Set((loadedGraph.files || []).map((fc) => fc.file));
      setCollapsedFiles(activeAdapter instanceof LiveSpectateAdapter ? new Set() : allFiles);

      setSelectedTestId(null);
      setSelectedNodeId(null);
      setSelectedFile(null);
    } catch (err) {
      if (currentSeq !== requestSeq.current) return;
      setRunDataError(err instanceof Error ? err.message : `Failed to load artifacts for run ${runId}`);
    } finally {
      if (currentSeq === requestSeq.current) {
        setIsLoadingRunData(false);
      }
    }
  }, [activeAdapter, isDemoActive]);

  useEffect(() => {
    if (!activeRunId) {
      setTests([]);
      setGraphData({ nodes: [], edges: [], unresolvedReferences: [], parseErrors: [], files: [] });
      setSelectedTestId(null);
      setSelectedNodeId(null);
      setSelectedFile(null);
      return;
    }
    loadActiveRunData(activeRunId);
  }, [activeRunId, loadActiveRunData]);

  const activeRun = runs.find((r) => r.id === activeRunId) || null;
  const failedTestCount = tests.filter((t) => t.status === 'fail').length;
  const errorCount = tests.filter((t) => t.status === 'error').length;
  const diagnosticsCount =
    (graphData.unresolvedReferences?.length || 0) +
    (graphData.parseErrors?.length || 0) +
    (activeRun?.errorMessage ? 1 : 0);

  const latestSavedTimestamp = useMemo(() => {
    if (liveSpectateState.fileHistory.length > 0) {
      return Math.max(...liveSpectateState.fileHistory.map((f) => f.timestamp || 0));
    }
    return null;
  }, [liveSpectateState.fileHistory]);

  const lastSavedRelativeText = useMemo(() => {
    if (!latestSavedTimestamp) return 'just now';
    const diffSec = Math.max(0, Math.round((Date.now() - latestSavedTimestamp) / 1000));
    if (diffSec < 10) return 'just now';
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.round(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHours = Math.round(diffMin / 60);
    return `${diffHours}h ago`;
  }, [latestSavedTimestamp]);

  // Shortlist management
  const handlePinSymbol = (symbol: PinnedSymbol) => {
    setPinnedSymbols((prev) => {
      if (prev.some((p) => p.id === symbol.id)) return prev;
      return [...prev, symbol];
    });
  };

  const handleUnpinSymbol = (symbolId: string) => {
    setPinnedSymbols((prev) => prev.filter((p) => p.id !== symbolId));
  };

  // File cluster collapse management
  const handleToggleCollapseFile = (file: string) => {
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(file)) next.delete(file);
      else next.add(file);
      return next;
    });
  };

  const handleCollapseAllFiles = () => {
    const allFiles = new Set((graphData.files || []).map((fc) => fc.file));
    setCollapsedFiles(allFiles);
  };

  const handleExpandAllFiles = () => {
    setCollapsedFiles(new Set());
  };

  const handleSelectViewMode = (mode: GraphViewMode) => {
    setViewMode(mode);
    if (mode === 'changes') {
      setSelectedTestId(null);
    }
  };

  const handleSelectNode = (nodeId: string | null) => {
    setSelectedNodeId(nodeId);
    if (nodeId) {
      setSelectedFile(null);
      // Auto-unfold parent file if currently collapsed so the node is visible
      const node = graphData.nodes.find((n) => n.id === nodeId);
      if (node && collapsedFiles.has(node.file)) {
        setCollapsedFiles((prev) => {
          const next = new Set(prev);
          next.delete(node.file);
          return next;
        });
      }
    }
  };

  const handleSelectFile = (file: string | null) => {
    setSelectedFile(file);
    if (file) {
      setSelectedNodeId(null);
    }
  };

  const handleSelectTest = (testId: string | null) => {
    setSelectedTestId(testId);
    if (testId) {
      setSelectedNodeId(null);
      setSelectedFile(null);
      // Auto-unfold files involved in the selected test trace
      const test = tests.find((t) => t.id === testId);
      if (test && test.exercisedNodeIds) {
        const filesToUnfold = new Set<string>();
        graphData.nodes.forEach((n) => {
          if (test.exercisedNodeIds.includes(n.id) || n.id === testId) {
            filesToUnfold.add(n.file);
          }
        });
        if (filesToUnfold.size > 0) {
          setCollapsedFiles((prev) => {
            const next = new Set(prev);
            filesToUnfold.forEach((f) => next.delete(f));
            return next;
          });
        }
      }
    }
  };

  const handleSelectRun = (runId: string) => {
    setActiveRunId(runId);
    if (
      activeAdapter instanceof ImportedAdapter
      || activeAdapter instanceof LiveSpectateAdapter
    ) {
      activeAdapter.setActiveV2Run(runId);
    }
    setPinnedSymbols([]);
    setSelectedNodeId(null);
    setSelectedFile(null);
    setSelectedTestId(null);
  };

  // File import handler for local V3 and V2 JSON exports
  const handleImportFiles = async (files: FileList | File[]) => {
    setImportError(null);
    setImportedHistorySessionId(null);
    setImportedHistorySource('history');
    try {
      const fileList = Array.from(files);
      if (fileList.length === 0) return;

      let v3Doc: V3StructureExport | null = null;
      const v2Docs: V2RunEvidenceExport[] = [];

      for (const f of fileList) {
        if (f.size > MAX_V3_SIZE_BYTES) {
          throw new Error(`File "${f.name}" (${(f.size / (1024 * 1024)).toFixed(1)} MB) exceeds 64 MB size limit`);
        }
        const text = await f.text();
        let json: Record<string, unknown>;
        try {
          json = JSON.parse(text);
        } catch (err) {
          throw new Error(`Malformed JSON in file "${f.name}": ${err instanceof Error ? err.message : String(err)}`);
        }

        if (
          json.schema_version === 'replay-export-1.0'
          || json.schema_version === 'replay-export-1.1'
          || json.schema_version === 'replay-export-2.0'
        ) {
          const val = validateReplayExport(json, f.size, f.name);
          if (!val.success) {
            throw new Error(`Replay validation failed for "${f.name}": ${val.errors?.map((e) => e.message).join('; ')}`);
          }
          const replayAdapter = new ReplayAdapter(val.data!, val.origin);
          liveAdapterRef.current = null;
          setLiveChangedNodeIds([]);
          setActiveAdapter(replayAdapter);
          setPinnedSymbols([]);
          setSelectedNodeId(null);
          setSelectedFile(null);
          setSelectedTestId(null);
          setIsAgentActive(false);

          const loadedRuns = await replayAdapter.getRuns();
          setRuns(loadedRuns);
          if (loadedRuns.length > 0) {
            setActiveRunId(loadedRuns[0].id);
          }
          setCurrentScreen('workspace');
          setActiveView('replay');
          return;
        }

        if (json.schema_version === '3.0') {
          const val = validateV3Structure(json, f.size);
          if (!val.success) {
            throw new Error(`V3 validation failed for "${f.name}": ${val.errors.map((e) => e.message).join('; ')}`);
          }
          v3Doc = val.data!;
        } else if (json.schema_version === '2.0') {
          const val = validateV2RunEvidence(json, f.size);
          if (!val.success) {
            throw new Error(`V2 validation failed for "${f.name}": ${val.errors.map((e) => e.message).join('; ')}`);
          }
          v2Docs.push(val.data!);
        } else {
          throw new Error(
            `Unsupported schema_version in "${f.name}": expected "3.0" for structure or "2.0" for run evidence, found "${String(json.schema_version)}"`
          );
        }
      }

      if (!v3Doc) {
        if (
          activeAdapter instanceof ImportedAdapter
          || activeAdapter instanceof LiveSpectateAdapter
        ) {
          for (const v2 of v2Docs) {
            activeAdapter.addV2Run(v2);
          }
          const loadedRuns = await activeAdapter.getRuns();
          setRuns(loadedRuns);
          if (loadedRuns.length > 0) {
            setActiveRunId(loadedRuns[0].id);
            await loadActiveRunData(loadedRuns[0].id);
          }
          return;
        }
        throw new Error(
          'Please select a V3 static structure JSON export (schema_version 3.0). V2 evidence requires a matching V3 structure.'
        );
      }

      // Valid V3 document loaded
      const newAdapter = new ImportedAdapter(v3Doc, v2Docs);
      liveAdapterRef.current = null;
      setLiveChangedNodeIds([]);
      setActiveAdapter(newAdapter);

      // Reset selection and pins to prevent stale state
      setPinnedSymbols([]);
      setSelectedNodeId(null);
      setSelectedFile(null);
      setSelectedTestId(null);
      setIsAgentActive(false);

      const loadedRuns = await newAdapter.getRuns();
      setRuns(loadedRuns);
      if (loadedRuns.length > 0) {
        setActiveRunId(loadedRuns[0].id);
      }
      setCurrentScreen('workspace');
    } catch (err) {
      // Keep previous dataset and show specific dismissible error
      setImportError(err instanceof Error ? err.message : String(err));
    }
  };

  const loadValidatedRecording = useCallback(
    async (
      result: { name: string; text: string; size: number },
      focusSequence?: number,
    ): Promise<ReplayAdapter> => {
      const replayAdapter = replayAdapterFromImport(result, focusSequence);
      if (!isDemoActive) {
        const sequence = replayAdapter.getCurrentSequence();
        const prompt = replayAdapter.getPromptGroups().find((group) => group.startSequence === sequence);
        if (prompt?.fileChangingSequences[0] !== undefined) {
          replayAdapter.setCurrentSequence(prompt.fileChangingSequences[0]);
        }
      }
      activeAdapterRef.current = replayAdapter;
      liveAdapterRef.current = null;
      setLiveChangedNodeIds([]);
      setActiveAdapter(replayAdapter);
      setPinnedSymbols([]);
      setSelectedNodeId(null);
      setSelectedFile(null);
      setSelectedTestId(null);
      setIsAgentActive(false);

      const loadedRuns = await replayAdapter.getRuns();
      setRuns(loadedRuns);
      if (loadedRuns.length > 0) {
        setActiveRunId(loadedRuns[0].id);
      }
      setCurrentScreen('workspace');
      setActiveView('replay');
      return replayAdapter;
    },
    [isDemoActive]
  );

  const handleOpenRecordingDialog = async () => {
    setImportError(null);
    try {
      const bridge = window.faultmeshSpectate;
      if (bridge?.openRecording) {
        const result = await bridge.openRecording();
        if (!result) return;
        desktopRequest.current += 1;
        setDesktopSelection(null);
        setDesktopFocus(undefined);
        setDesktopLoading(false);
        setImportedHistorySessionId(null);
        setImportedHistorySource('history');
        await loadValidatedRecording(result);
      } else {
        recordingFileInputRef.current?.click();
      }
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportSession = useCallback(
    async (
      sessionId: string,
      tool: string,
      focusSequence?: number,
      source: 'history' | 'replay_store' = 'history',
      request?: number,
    ) => {
      setSelectedHistoryTool(tool);
      onDemandModelReadyRef.current = false;
      setOnDemandModelReady(false);
      const bridge = window.faultmeshSpectate;
      if (!bridge?.importSession) {
        throw new Error('Desktop bridge is not available for session import');
      }
      const result = source === 'history'
        ? await bridge.importSession(sessionId, tool)
        : await bridge.importSession(sessionId, tool, source);
      if (request !== undefined && desktopRequest.current !== request) return;
      await loadValidatedRecording(result, focusSequence);
      if (request !== undefined && desktopRequest.current !== request) return;
      importedHistorySessionIdRef.current = sessionId;
      selectedHistoryToolRef.current = tool;
      setImportedHistorySessionId(sessionId);
      setImportedHistorySource(source);
      setHistoryPromptRefreshRevision(0);
      setNarrationError(null);
      setNarrationProgress(null);
      setModelSetupOpen(false);
      setPlainMode(false);
      if (source === 'replay_store') {
        setPlainMode(true);
        return;
      }
      if (!bridge.modelStatus) {
        setPlainMode(true);
        return;
      }
      try {
        const status = await bridge.modelStatus();
        if (request !== undefined && desktopRequest.current !== request) return;
        onDemandModelReadyRef.current = status.ready;
        setOnDemandModelReady(status.ready);
        if (request !== undefined) {
          setPlainMode(true);
          return;
        }
        if (status.ready && bridge.startNarration) {
          try {
            await bridge.startNarration(sessionId, tool);
            const current = activeAdapterRef.current;
            setNarrationProgress({
              done: 0,
              total: current instanceof ReplayAdapter ? current.getPromptGroups().length : 0,
              stage: 'summarizing',
            });
          } catch (error) {
            setNarrationError(error instanceof Error ? error.message : 'Local narration could not start.');
          }
          return;
        }
        setModelSetupMessage(status.message || 'Choose a local model to upgrade the template narration.');
        setPlainMode(true);
      } catch {
        onDemandModelReadyRef.current = false;
        setOnDemandModelReady(false);
        setModelSetupMessage('Local narration setup could not be checked. Template mode is still available.');
        setPlainMode(true);
      }
    },
    [loadValidatedRecording]
  );

  useEffect(() => {
    const bridge = window.faultmeshSpectate;
    const enabled = Boolean(
      importedHistorySessionId
      && selectedHistoryTool
      && importedHistorySource === 'history'
      && currentScreen === 'workspace'
      && activeView === 'replay'
      && bridge?.listPrompts
      && !bridge.onLiveReview
      && bridge.importSession
    );
    if (!enabled || !bridge?.listPrompts || !bridge.importSession) {
      setHistoryPromptPolling(false);
      return undefined;
    }

    const sessionId = importedHistorySessionId!;
    const tool = selectedHistoryTool!;
    let cancelled = false;
    setHistoryPromptPolling(true);

    const poll = async () => {
      if (historyPromptRefreshInFlightRef.current) return;
      const current = activeAdapterRef.current;
      if (!(current instanceof ReplayAdapter)) return;
      historyPromptRefreshInFlightRef.current = true;
      try {
        const currentMax = Math.max(0, ...current.getTimeline().map((entry) => entry.sequence));
        const promptIndex = await bridge.listPrompts!(sessionId, tool);
        const promptMax = Math.max(
          0,
          ...promptIndex.prompts.map((prompt) => prompt.end_sequence),
        );
        if (cancelled || promptMax <= currentMax) return;

        const imported = await bridge.importSession!(sessionId, tool);
        const fresh = replayAdapterFromImport(imported);
        const freshMax = Math.max(0, ...fresh.getTimeline().map((entry) => entry.sequence));
        if (cancelled || freshMax <= currentMax) return;

        const updated = current.withHistoryUpdate(fresh.getExport());
        activeAdapterRef.current = updated;
        setActiveAdapter(updated);
        setHistoryPromptRefreshRevision((revision) => revision + 1);
      } catch {
        // A transient projection or import failure should not interrupt the open replay.
      } finally {
        historyPromptRefreshInFlightRef.current = false;
      }
    };

    void poll();
    const timer = window.setInterval(() => { void poll(); }, HISTORY_PROMPT_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      setHistoryPromptPolling(false);
    };
  }, [
    activeView,
    currentScreen,
    importedHistorySessionId,
    importedHistorySource,
    selectedHistoryTool,
  ]);

  const startNarrationForImportedSession = useCallback(async (rerun: boolean) => {
    const sessionId = importedHistorySessionIdRef.current;
    const tool = selectedHistoryToolRef.current;
    const bridge = window.faultmeshSpectate;
    if (!sessionId || !tool || !bridge) return;
    setNarrationError(null);
    setPlainMode(false);
    setModelSetupOpen(false);
    const current = activeAdapterRef.current;
    setNarrationProgress({
      done: 0,
      total: current instanceof ReplayAdapter ? current.getPromptGroups().length : 0,
      stage: 'summarizing',
    });
    try {
      if (rerun) await bridge.rerunNarration?.(sessionId, tool);
      else await bridge.startNarration?.(sessionId, tool);
    } catch (error) {
      setNarrationProgress(null);
      setNarrationError(error instanceof Error ? error.message : 'Local narration could not start.');
    }
  }, []);

  const checkModelAndStartNarration = useCallback(async () => {
    const bridge = window.faultmeshSpectate;
    if (!bridge?.modelStatus) return;
    try {
      const status = await bridge.modelStatus();
      onDemandModelReadyRef.current = status.ready;
      setOnDemandModelReady(status.ready);
      if (status.ready) {
        await startNarrationForImportedSession(false);
      } else {
        setModelSetupBusy(false);
        setModelSetupMessage(status.message);
        setModelSetupOpen(true);
      }
    } catch (error) {
      onDemandModelReadyRef.current = false;
      setOnDemandModelReady(false);
      setModelSetupBusy(false);
      setModelSetupMessage(error instanceof Error ? error.message : 'Local narration is not ready.');
      setModelSetupOpen(true);
    }
  }, [startNarrationForImportedSession]);

  useEffect(() => {
    const bridge = window.faultmeshSpectate;
    if (!bridge?.onNarrationEvent) return undefined;
    return bridge.onNarrationEvent((event: NarrationEvent) => {
      if (event.scope === 'download') {
        if (event.event === 'progress') {
          setModelDownloadProgress({ downloaded: event.downloaded_bytes, total: event.total_bytes });
          return;
        }
        if (event.event === 'done') {
          setModelSetupBusy(false);
          setModelDownloadProgress(null);
          void checkModelAndStartNarration();
          return;
        }
        setModelSetupBusy(false);
        setModelDownloadProgress(null);
        setModelSetupMessage(event.message);
        return;
      }
      if (event.event === 'baseline') {
        const validation = validateReplayExport(event.export);
        const replayAdapter = activeAdapterRef.current;
        if (validation.success && replayAdapter instanceof ReplayAdapter) {
          replayAdapter.replaceNarratedExport(validation.data!);
          setNarrationRevision((value) => value + 1);
          const total = replayAdapter.getPromptGroups().length;
          setNarrationProgress({ done: 0, total, stage: 'summarizing' });
        }
        return;
      }
      if (event.event === 'chapter') {
        const replayAdapter = activeAdapterRef.current;
        if (replayAdapter instanceof ReplayAdapter && event.chapter && event.chapter_run) {
          replayAdapter.applyChapterUpdate(
            event.chapter as ReplayChapter,
            event.chapter_run as ChapterRunRecord,
          );
          setNarrationRevision((value) => value + 1);
        }
        return;
      }
      if (event.event === 'prompt') {
        const replayAdapter = activeAdapterRef.current;
        if (replayAdapter instanceof ReplayAdapter && event.prompt_understanding) {
          replayAdapter.applyPromptUnderstanding(
            event.prompt_understanding as PromptUnderstanding,
          );
          setNarrationRevision((value) => value + 1);
        }
        setNarrationProgress({ done: event.done, total: event.total, stage: 'summarizing' });
        return;
      }
      if (event.event === 'prompt-check') {
        const replayAdapter = activeAdapterRef.current;
        if (replayAdapter instanceof ReplayAdapter && event.prompt_check) {
          replayAdapter.applyPromptClaimCheck(event.prompt_check as PromptClaimCheck);
          setNarrationRevision((value) => value + 1);
        }
        setNarrationProgress({ done: event.done, total: event.total, stage: 'checking' });
        return;
      }
      if (event.event === 'summary') {
        const replayAdapter = activeAdapterRef.current;
        if (replayAdapter instanceof ReplayAdapter && event.summary) {
          replayAdapter.applySessionSummary(event.summary as SessionSummary);
          setNarrationRevision((value) => value + 1);
        }
        return;
      }
      if (event.event === 'done') {
        const validation = validateReplayExport(event.export);
        const replayAdapter = activeAdapterRef.current;
        if (validation.success && replayAdapter instanceof ReplayAdapter) {
          replayAdapter.replaceNarratedExport(validation.data!);
          setNarrationRevision((value) => value + 1);
          setNarrationError(null);
        } else {
          setNarrationError('The local narration result was invalid; template mode is still available.');
        }
        setNarrationProgress(null);
        return;
      }
      setNarrationProgress(null);
      setNarrationError(event.message);
    });
  }, [checkModelAndStartNarration]);

  const queueOnDemand = useCallback((run: () => Promise<OnDemandValue>) => (
    new Promise<OnDemandValue>((resolve, reject) => {
      const start = (task: OnDemandTask) => {
        onDemandInFlightRef.current = true;
        void task.run().then(task.resolve, task.reject).finally(() => {
          onDemandInFlightRef.current = false;
          const queued = queuedOnDemandRef.current;
          queuedOnDemandRef.current = null;
          if (queued) start(queued);
        });
      };
      const task: OnDemandTask = { run, resolve, reject };
      if (onDemandInFlightRef.current) {
        queuedOnDemandRef.current?.resolve(null);
        queuedOnDemandRef.current = task;
        return;
      }
      start(task);
    })
  ), []);

  const explainImportedStep = useCallback(async (sequence: number): Promise<StepNarration | null> => {
    const sessionId = importedHistorySessionIdRef.current;
    const tool = selectedHistoryToolRef.current;
    const bridge = window.faultmeshSpectate;
    const replayAdapter = activeAdapterRef.current;
    if (!sessionId || !tool || !bridge?.explainStep || !(replayAdapter instanceof ReplayAdapter)) {
      return null;
    }
    const cached = replayAdapter.getNarration(sequence);
    if (cached) return cached;
    if (!onDemandModelReadyRef.current) return null;
    const scheduled = await queueOnDemand(async () => {
      const result = await bridge.explainStep!(sessionId, tool, sequence);
      if ('superseded' in result) return null;
      const step = result.step as StepNarration;
      if (!step || step.sequence !== sequence || !step.claims) {
        throw new Error('The local step explanation was invalid.');
      }
      replayAdapter.applyStepNarration(step);
      setNarrationRevision((value) => value + 1);
      return step;
    });
    return scheduled && 'sequence' in scheduled ? scheduled : null;
  }, [queueOnDemand]);

  const summarizeImportedSelection = useCallback(async (
    start: number,
    end: number,
  ): Promise<SelectionSummary | null> => {
    const sessionId = importedHistorySessionIdRef.current;
    const tool = selectedHistoryToolRef.current;
    const bridge = window.faultmeshSpectate;
    if (!sessionId || !tool || !bridge?.summarizeSelection) return null;
    if (!onDemandModelReadyRef.current) return null;
    const scheduled = await queueOnDemand(async () => {
      const result = await bridge.summarizeSelection!(sessionId, tool, start, end);
      if ('superseded' in result) return null;
      const summary = result.summary as SelectionSummary;
      if (
        !summary
        || summary.start_sequence !== start
        || summary.end_sequence !== end
        || typeof summary.text !== 'string'
      ) {
        throw new Error('The local selection summary was invalid.');
      }
      return summary;
    });
    return scheduled && 'start_sequence' in scheduled ? scheduled : null;
  }, [queueOnDemand]);

  const handleDownloadModel = useCallback(() => {
    const bridge = window.faultmeshSpectate;
    if (!bridge?.downloadModel) return;
    setModelSetupBusy(true);
    setModelSetupMessage('Downloading the recommended local model…');
    void bridge.downloadModel('qwen2.5-3b-instruct-q4-k-m').then((result) => {
      if (!result.started) {
        setModelSetupBusy(false);
        setModelSetupMessage('A model download is already running.');
      }
    }).catch((error: unknown) => {
      setModelSetupBusy(false);
      setModelSetupMessage(error instanceof Error ? error.message : 'Model download failed.');
    });
  }, []);

  const handleChooseModel = useCallback(() => {
    const bridge = window.faultmeshSpectate;
    if (!bridge?.chooseModel) return;
    setModelSetupBusy(true);
    void bridge.chooseModel().then((choice) => {
      setModelSetupBusy(false);
      if (choice) void checkModelAndStartNarration();
    }).catch((error: unknown) => {
      setModelSetupBusy(false);
      setModelSetupMessage(error instanceof Error ? error.message : 'The model could not be selected.');
    });
  }, [checkModelAndStartNarration]);

  const handleResetToSampleDemo = useCallback(() => {
    liveAdapterRef.current = null;
    setLiveChangedNodeIds([]);
    setActiveAdapter(new FixtureAdapter(0));
    setImportError(null);
    setSelectedTestId(null);
    setSelectedNodeId(null);
    setSelectedFile(null);
    setPinnedSymbols([]);
    setIsAgentActive(false);
    setImportedHistorySessionId(null);
    setImportedHistorySource('history');
    importedHistorySessionIdRef.current = null;
    selectedHistoryToolRef.current = null;
    setNarrationProgress(null);
    setNarrationError(null);
    setModelSetupOpen(false);
    setPlainMode(false);
    onDemandModelReadyRef.current = false;
    setOnDemandModelReady(false);
  }, []);

  const handleLiveStateChange = useCallback((state: LiveSpectateState) => {
    if (window.faultmeshSpectate?.onLiveReview) return;
    if (!state.initialized || !state.sessionId) return;
    setLiveSpectateState(state);

    // Toast notification for observed saved changes on disk (quiet, auto-dismissing, static claims only)
    if (state.change && state.change.updatedAt !== lastChangeTimeRef.current) {
      lastChangeTimeRef.current = state.change.updatedAt;
      const now = Date.now();
      if (now - burstCounterRef.current.windowStart < 1500) {
        burstCounterRef.current.count++;
      } else {
        burstCounterRef.current = { count: 1, windowStart: now };
      }

      if (burstCounterRef.current.count > 1) {
        setToastMessage('Files actively changing on disk');
      } else {
        setToastMessage(`${state.change.path} changed on disk`);
      }
    }

    let liveAdapter = liveAdapterRef.current;
    const isNewDataset = liveAdapter?.getSessionId() !== state.sessionId;
    if (isNewDataset) {
      const currentAdapter = activeAdapterRef.current;
      const v2Runs = currentAdapter instanceof ImportedAdapter
        || currentAdapter instanceof LiveSpectateAdapter
        ? currentAdapter.getV2Runs()
        : [];
      liveAdapter = new LiveSpectateAdapter(state, v2Runs);
      liveAdapterRef.current = liveAdapter;
      activeAdapterRef.current = liveAdapter;
      setActiveAdapter(liveAdapter);
      // When watching starts / project selected, land on calm entrance screen instead of tab bar
      setCurrentScreen((prev) => (prev === 'selector' ? 'entrance' : prev));
      setActiveView('map');
      setPinnedSymbols([]);
      setSelectedTestId(null);
      setSelectedNodeId(null);
      setSelectedFile(null);
      setCollapsedFiles(new Set());
      setIsAgentActive(false);
    } else if (liveAdapter) {
      liveAdapter.update(state);
    }
    if (!liveAdapter) return;
    const adapterForRefresh = liveAdapter;

    setLiveChangedNodeIds(state.changedNodeIds);
    const refreshSeq = ++liveRefreshSeq.current;
    void (async () => {
      const loadedRuns = await adapterForRefresh.getRuns();
      const previousRunId = activeRunIdRef.current;
      const runId = previousRunId && loadedRuns.some((run) => run.id === previousRunId)
        ? previousRunId
        : loadedRuns[0]?.id ?? null;
      const [loadedTests, loadedGraph] = runId
        ? await Promise.all([
            adapterForRefresh.getTests(runId),
            adapterForRefresh.getGraph(runId),
          ])
        : [[], { nodes: [], edges: [], unresolvedReferences: [], parseErrors: [], files: [] }];
      if (refreshSeq !== liveRefreshSeq.current) return;
      setRuns(loadedRuns);
      setActiveRunId(runId);
      activeRunIdRef.current = runId;
      setTests(loadedTests);
      setGraphData(loadedGraph);
      setRunDataError(null);
      setIsLoadingRunData(false);
    })().catch((error: unknown) => {
      if (refreshSeq !== liveRefreshSeq.current) return;
      setRunDataError(error instanceof Error ? error.message : 'Failed to build live project map.');
    });
  }, []);

  const spectate = useLiveSpectate({ onLiveStateChange: handleLiveStateChange });
  const liveReview = useLiveReview(spectate.bridge);
  const savedReview = useLiveReview(spectate.bridge, true);
  const openSaved = async (recording: SavedReview, target: LiveTarget) => {
    const request = ++desktopRequest.current;
    setDesktopSaved(recording);
    setSavedTarget(target);
    setSavedError(false);
    setCurrentScreen('entrance');
    if (savedReview.state.recording === recording.id) return;
    try {
      await spectate.bridge?.openSavedReview?.(recording.id);
    } catch {
      if (request === desktopRequest.current) setSavedError(true);
    }
  };
  const startLiveProject = async () => {
    const project = await spectate.startWatching();
    if (project && spectate.bridge?.onLiveReview) {
      desktopRequest.current += 1;
      setDesktopLoading(false);
      setDesktopSaved(null);
      setDesktopLiveTarget({ thread: null, prompt: null });
      setCurrentScreen('entrance');
    }
    return project;
  };
  const desktop = !isDemoActive && Boolean(spectate.bridge?.onLiveReview
    && spectate.bridge?.listHistory && spectate.bridge?.listPrompts);
  const selectDesktopSession = (target: SessionTarget) => {
    if (currentScreen === 'workspace' && desktopSelection?.id === target.id
      && desktopSelection.tool === target.tool && desktopSelection.source === target.source) return;
    desktopRequest.current += 1;
    setDesktopLoading(false);
    setDesktopSelection(target);
    setDesktopFocus(undefined);
    setImportError(null);
  };
  const openDesktopPrompt = async (target: SessionTarget, sequence?: number) => {
    const request = ++desktopRequest.current;
    const sameSession = importedHistorySessionIdRef.current === target.id
      && selectedHistoryToolRef.current === target.tool && importedHistorySource === target.source
      && activeAdapterRef.current instanceof ReplayAdapter;
    setDesktopSelection(target);
    setDesktopFocus(sequence === undefined ? undefined : { sequence });
    setImportError(null);
    if (sameSession) {
      setDesktopLoading(false);
      setCurrentScreen('workspace');
      setActiveView('replay');
      return;
    }
    setDesktopLoading(true);
    try {
      await handleImportSession(target.id, target.tool, sequence, target.source, request);
    } catch (err) {
      if (request === desktopRequest.current) setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === desktopRequest.current) setDesktopLoading(false);
    }
  };

  const handleDrawerSelectFile = useCallback((file: string) => {
    setSelectedFile(file);
    setSelectedNodeId(null);
    setSelectedTestId(null);
    const cy = cyInstanceRef.current;
    if (cy) {
      const fileNode = cy.getElementById(`file:${file}`);
      if (fileNode.length > 0) {
        cy.animate({
          center: { eles: fileNode },
          duration: 250,
        });
      }
    }
  }, []);

  const handleCloseInspector = () => {
    setSelectedNodeId(null);
    setSelectedFile(null);
    setSelectedTestId(null);
  };

  const currentAgentStep = isAgentActive ? AGENT_SIMULATION_STEPS[agentStepIndex] : null;

  const applyAgentStep = useCallback((idx: number) => {
    const step = AGENT_SIMULATION_STEPS[idx];
    if (!step) return;

    setAgentStepIndex(idx);

    // 1. Target node selection: track active target without jarring drawer open/close layout shifts
    setSelectedNodeId(step.targetNodeId);
    setSelectedFile(null);

    // 2. Unfold active step's target file if collapsed, preserving existing layout
    if (step.targetNodeId) {
      const targetNode = graphData.nodes.find((n) => n.id === step.targetNodeId);
      if (targetNode && collapsedFiles.has(targetNode.file)) {
        setCollapsedFiles((prev) => {
          const next = new Set(prev);
          next.delete(targetNode.file);
          return next;
        });
      }
    }

    // 3. Test Status Time-Travel (revert to fail if jumping back to steps 0..3)
    if (step.activeTestStatus) {
      setTests((prev) =>
        prev.map((t) =>
          t.id === 'tests/test_auth.py::test_login_expired_token'
            ? { ...t, status: step.activeTestStatus as any }
            : t
        )
      );
    }

    // 4. Code Mutation State Time-Travel (revert code to original if jumping back to steps 0..2)
    if (step.patchedSnippet && step.patchedDiff) {
      setGraphData((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) =>
          n.id === 'auth/tokens.py::validate_token'
            ? { ...n, sourceSnippet: step.patchedSnippet!, gitDiff: step.patchedDiff!, changeStatus: 'modified' }
            : n
        ),
      }));
    } else {
      // Revert code snippet and diff back to original pre-patch state when jumping backward!
      setGraphData((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) =>
          n.id === 'auth/tokens.py::validate_token'
            ? { ...n, sourceSnippet: AGENT_ORIGINAL_SNIPPET, gitDiff: undefined, changeStatus: 'modified' }
            : n
        ),
      }));
    }

    // 5. View Mode Time-Travel (Structure mode in steps 0..4, Changes mode in step 5)
    if (step.phase === 'resolved') {
      setViewMode('changes');
    } else {
      setViewMode('structure');
    }

    // Append to agent thought logs
    const now = new Date();
    const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    setAgentLogs((prev) => [
      ...prev,
      {
        id: `agent-log-${Date.now()}-${idx}`,
        timestamp: timeStr,
        phase: step.phase,
        title: step.log.title,
        message: step.log.message,
        badge: step.log.badge,
        codeTarget: step.targetNodeId,
      },
    ]);
  }, []);

  const startAgentSimulation = useCallback(() => {
    setIsAgentActive(true);
    setIsAgentPlaying(true);
    setAgentLogs([]);
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      next.delete('tests/test_auth.py');
      next.delete('auth/service.py');
      next.delete('auth/tokens.py');
      return next;
    });
    applyAgentStep(0);
  }, [applyAgentStep]);

  const stopAgentSimulation = useCallback(() => {
    setIsAgentActive(false);
    setIsAgentPlaying(false);
    if (agentTimerRef.current) clearTimeout(agentTimerRef.current);
    if (activeRunId) {
      loadActiveRunData(activeRunId);
    }
  }, [activeRunId, loadActiveRunData]);

  // Playback timer effect with variable step duration
  useEffect(() => {
    if (!isAgentActive || !isAgentPlaying) {
      if (agentTimerRef.current) clearTimeout(agentTimerRef.current);
      return;
    }

    if (agentStepIndex >= AGENT_SIMULATION_STEPS.length - 1) {
      setIsAgentPlaying(false);
      return;
    }

    const currentStep = AGENT_SIMULATION_STEPS[agentStepIndex];
    const duration = currentStep?.durationMs || 2500;
    const delay = Math.round(duration / agentSpeed);
    agentTimerRef.current = setTimeout(() => {
      applyAgentStep(agentStepIndex + 1);
    }, delay);

    return () => {
      if (agentTimerRef.current) clearTimeout(agentTimerRef.current);
    };
  }, [isAgentActive, isAgentPlaying, agentStepIndex, agentSpeed, applyAgentStep]);

  const primaryReplay = activeView === 'replay' && activeAdapter instanceof ReplayAdapter && !isDemoActive;

  return (
    <div
      className={desktop ? 'desktop-app' : undefined}
      data-native-titlebar={spectate.bridge?.nativeTitlebar ? 'macos' : undefined}
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100vh',
        width: '100vw',
        overflow: 'hidden',
        backgroundColor: '#101114',
        color: 'var(--text-primary)',
      }}
    >
      <input
        type="file"
        ref={recordingFileInputRef}
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            handleImportFiles(e.target.files);
            e.target.value = '';
          }
        }}
        accept=".json"
        style={{ display: 'none' }}
        aria-label="Open recording file input"
      />
      {importError && (
        <div
          role="alert"
          style={{
            backgroundColor: 'rgba(239, 68, 68, 0.15)',
            borderBottom: '1px solid #ef4444',
            color: '#fca5a5',
            padding: '8px 16px',
            fontSize: '12px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            zIndex: 9999,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <AlertTriangle size={15} color="#ef4444" />
            <span>{importError}</span>
          </div>
          <button
            onClick={() => setImportError(null)}
            style={{
              background: 'none',
              border: 'none',
              color: '#fca5a5',
              cursor: 'pointer',
              fontSize: '14px',
              padding: '2px 6px',
            }}
            aria-label="Dismiss error"
          >
            ✕
          </button>
        </div>
      )}

      {desktop && <header className="desktop-chrome">
        <div className="desktop-brand">
          <button type="button" className="desktop-icon" aria-label="Toggle project sidebar"
            aria-pressed={desktopSidebarOpen} title="Toggle project sidebar"
            onClick={() => setDesktopSidebarOpen((open) => !open)}><PanelLeft size={16} /></button>
          <strong>FaultMesh</strong>
        </div>
        <div className="desktop-breadcrumb" aria-label="Review location">
          {currentScreen === 'entrance' ? <>
            <span>{desktopSaved?.project ?? spectate.project?.displayName ?? 'Project'}</span><ChevronRight size={13} />
            <span>{!desktopSaved && spectate.watching ? 'Live review' : 'Recorded activity'}</span>
          </> : desktopSelection ? <>
            <span>{desktopSelection.project}</span><ChevronRight size={13} />
            <span title={desktopSelection.title}>{desktopSelection.title}</span>
          </> : <span>{currentScreen === 'workspace' ? 'Opened recording' : 'Session library'}</span>}
          {desktopLoading && <span className="desktop-loading-pill" role="status">Loading prompt…</span>}
        </div>
        <div className="desktop-chrome-actions">
          {spectate.watching && <button type="button" className="desktop-action"
            onClick={() => void spectate.stopWatching()}><Square size={13} />Stop watching</button>}
          <button type="button" className="desktop-action desktop-action-primary"
            data-testid="startup-select-project-btn" disabled={spectate.busy}
            onClick={() => void startLiveProject()}><FolderOpen size={15} />Watch project</button>
          <button type="button" className="desktop-icon" aria-label="Open recording"
            title="Open recording" onClick={() => void handleOpenRecordingDialog()}><FileUp size={16} /></button>
        </div>
      </header>}
      <div className={desktop ? 'desktop-layout' : undefined}
        style={desktop ? undefined : { display: 'contents' }}>
        {desktop && desktopSidebarOpen && spectate.bridge && <DesktopSidebar
          bridge={spectate.bridge}
          selected={desktopSelection}
          activePrompt={desktopFocus?.sequence ?? null}
          onSession={selectDesktopSession}
          onPrompt={(target, sequence) => void openDesktopPrompt(target, sequence)}
          live={liveReview.state}
          liveProject={spectate.project?.displayName ?? 'Watched project'}
          watching={spectate.watching}
          liveOpen={currentScreen === 'entrance' && !desktopSaved}
          liveTarget={desktopLiveTarget}
          savedView={currentScreen === 'entrance' && desktopSaved ? {
            id: desktopSaved.id, target: savedTarget,
            prompts: savedReview.state.recording === desktopSaved.id ? savedReview.state.prompts : [],
          } : null}
          onSaved={(recording, target) => void openSaved(recording, target)}
          onWatchProject={() => void startLiveProject()}
          onLive={(target) => {
            desktopRequest.current += 1;
            setDesktopLoading(false);
            setDesktopSaved(null);
            setDesktopLiveTarget(target);
            setCurrentScreen('entrance');
          }}
        />}
        <div className={desktop ? 'desktop-workspace' : undefined}
          style={desktop ? undefined : { display: 'contents' }}>
      {currentScreen === 'selector' ? (
        isDemoActive ? (
          <ProjectSelectorScreen
            runs={runs}
            activeRun={activeRun}
            tests={tests}
            onSelectRun={(runId) => {
              setActiveRunId(runId);
            }}
            onResetToSample={handleResetToSampleDemo}
            onOpenWorkspace={(testId, startAgent) => {
              if (testId) {
                setSelectedTestId(testId);
              }
              setCurrentScreen('workspace');
              if (startAgent && !activeRun?.isRealImport) {
                startAgentSimulation();
              }
            }}
            onOpenDiagnostics={() => {
              setActiveView('diagnostics');
              setCurrentScreen('workspace');
            }}
            isLoading={isLoadingRuns || isLoadingRunData}
            error={runsError || runDataError}
            onRetry={
              runsError
                ? loadRuns
                : activeRunId
                ? () => loadActiveRunData(activeRunId)
                : undefined
            }
            onOpenFiles={handleImportFiles}
          />
        ) : desktop ? (
          <section className="desktop-empty" aria-label="Review workspace">
            <div>
              <h1>{desktopLoading ? 'Importing session…' : desktopSelection?.title ?? 'Select a project to watch or review'}</h1>
              <p>{desktopLoading
                ? 'Loading recorded code and activity. Large sessions may take a few seconds on first open; switching prompts in the same session is instant.'
                : desktopSelection ? 'Select a user prompt in the sidebar to review its code and activity.'
                  : 'Watch a live project folder to follow Codex as it edits files, or pick any recorded prompt from the sidebar.'}</p>
              {!desktopLoading && !desktopSelection && (
                <div className="desktop-empty-actions">
                  <button type="button" className="desktop-action desktop-action-primary"
                    disabled={spectate.busy} onClick={() => void startLiveProject()}>
                    <FolderOpen size={15} />Watch project
                  </button>
                  <button type="button" className="desktop-action"
                    onClick={() => void handleOpenRecordingDialog()}>
                    <FileUp size={15} />Open recording
                  </button>
                </div>
              )}
              {spectate.statusNote && <p role="status">{spectate.statusNote}</p>}
            </div>
          </section>
        ) : (
          <StartupScreen
            onSelectProject={startLiveProject}
            onOpenRecording={handleOpenRecordingDialog}
            onImportSession={handleImportSession}
            isBusy={spectate.busy}
            hasBridge={spectate.hasBridge}
            statusNote={spectate.statusNote}
            activeRun={activeRun}
            onReturnToWorkspace={() => setCurrentScreen(activeRun?.isLive ? 'entrance' : 'workspace')}
            cachedRoots={cachedHistoryRoots}
            cachedSessions={cachedHistorySessions}
            onCacheHistory={handleCacheHistory}
            expandedFolderKeys={expandedFolderKeys}
            onToggleFolderExpanded={handleToggleFolderExpanded}
            selectedTool={selectedHistoryTool}
            onSelectTool={setSelectedHistoryTool}
            restoredSessionId={importedHistorySessionId}
          />
        )
      ) : currentScreen === 'entrance' && desktopSaved && savedReview.state.recording !== desktopSaved.id ? (
        <section className="desktop-empty"><p role="status">
          {savedError ? 'This recording could not be opened.' : 'Opening saved recording…'}
        </p></section>
      ) : currentScreen === 'entrance' && spectate.bridge?.onLiveReview ? (
        <LiveReviewWorkspace
          key={desktopSaved
            ? `saved:${desktopSaved.id}:${savedReview.state.generation}:${savedTarget.thread}:${savedTarget.prompt}:${savedTarget.projectActivity}`
            : `live:${liveReview.state.generation}:${desktopLiveTarget.thread}:${desktopLiveTarget.prompt}:${desktopLiveTarget.projectActivity}`}
          project={desktopSaved?.project ?? spectate.project?.displayName ?? 'Watched project'}
          bridge={spectate.bridge}
          watching={!desktopSaved && spectate.watching}
          statusNote={desktopSaved ? null : spectate.statusNote}
          state={desktopSaved ? savedReview.state : liveReview.state}
          saved={Boolean(desktopSaved)}
          onReturnLive={!desktopSaved && desktopLiveTarget.prompt !== null
            ? () => setDesktopLiveTarget({ thread: desktopLiveTarget.thread, prompt: null })
            : undefined}
          onBack={() => setCurrentScreen('selector')}
          desktopTarget={desktop ? desktopSaved ? savedTarget : desktopLiveTarget : undefined}
        />
      ) : currentScreen === 'entrance' ? (
        <LiveEntranceScreen
          projectName={activeRun?.project || liveSpectateState.projectName || 'Watched Project'}
          filesCount={liveSpectateState.files.length || graphData.files?.length || 0}
          nodesCount={graphData.nodes?.length || liveSpectateState.symbols?.length || 0}
          changedFilesCount={liveSpectateState.fileHistory.length}
          lastSavedText={lastSavedRelativeText}
          liveStatus={liveSpectateState.status === 'live' ? 'live' : 'stopped'}
          onSelectMode={(mode) => {
            setActiveView(mode);
            setCurrentScreen('workspace');
          }}
          onBackToSelector={() => setCurrentScreen('selector')}
          onSelectAnotherProject={spectate.startWatching}
        />
      ) : (
        <>
          {!primaryReplay && <Header
            runs={runs}
            activeRun={activeRun}
            onSelectRun={handleSelectRun}
            onBackToSelector={() => setCurrentScreen('selector')}
            onBackToEntrance={() => setCurrentScreen('entrance')}
            activeView={activeView}
            onSelectView={setActiveView}
            failedTestCount={failedTestCount}
            errorCount={errorCount}
            diagnosticsCount={diagnosticsCount}
            onOpenFiles={handleImportFiles}
            liveWatchingStatus={activeRun?.isLive ? formatWatchingStatus(liveSpectateState.files) : undefined}
          />}

          <main
            style={{
              flex: 1,
              display: 'flex',
              overflow: 'hidden',
              position: 'relative',
              minWidth: 0,
              minHeight: 0,
            }}
          >
            {/* Loading state for run data */}
            {isLoadingRunData && (
              <div
                style={{
                  position: 'absolute',
                  top: '12px',
                  right: '16px',
                  zIndex: 100,
                  backgroundColor: 'var(--bg-raised)',
                  border: '1px solid var(--border-default)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '4px 10px',
                  fontSize: '11px',
                  color: 'var(--text-secondary)',
                }}
              >
                Opening recording…
              </div>
            )}

            {/* Files View (Live Watch 3-View Layout) */}
            {activeView === 'files' ? (
              <LiveFilesView
                files={liveSpectateState.files}
                fileHistory={liveSpectateState.fileHistory}
                liveStatus={liveSpectateState.status}
                stopReason={liveSpectateState.stopReason}
                projectName={activeRun?.project}
                onSelectFile={(f) => {
                  setSelectedFile(f);
                  setSelectedNodeId(null);
                }}
                onOpenMap={(f) => {
                  setSelectedFile(f);
                  setSelectedNodeId(null);
                  setActiveView('map');
                }}
                onOpenChanges={(f) => {
                  setSelectedFile(f);
                  setSelectedNodeId(null);
                  setActiveView('changes');
                }}
              />
            ) : activeView === 'changes' ? (
              /* Changes View (Live Watch 3-View Layout) */
              <LiveChangesView
                fileHistory={liveSpectateState.fileHistory}
                liveStatus={liveSpectateState.status}
                stopReason={liveSpectateState.stopReason}
                selectedFilePath={selectedFile}
                onSelectFilePath={(f) => setSelectedFile(f)}
                onOpenMap={(f) => {
                  setSelectedFile(f);
                  setSelectedNodeId(null);
                  setActiveView('map');
                }}
              />
            ) : activeView === 'diagnostics' ? (
              <RunDiagnosticsPane activeRun={activeRun} graphData={graphData} />
            ) : activeView === 'replay' ? (
              activeAdapter instanceof ReplayAdapter ? (
                <ReplayWorkspace
                  key={desktop ? importedHistorySessionId ?? activeAdapter.getSession().id : undefined}
                  adapter={activeAdapter}
                  desktopNavigation={desktop}
                  desktopFocus={desktop ? desktopFocus : undefined}
                  graphData={graphData}
                  onBackToSession={!isDemoActive ? () => setCurrentScreen('selector') : undefined}
                  onSetUpExplanation={importedHistorySource === 'history' && spectate.bridge?.modelStatus
                    ? () => void checkModelAndStartNarration()
                    : undefined}
                  importedSessionId={importedHistorySessionId}
                  importedSessionTool={selectedHistoryTool}
                  importedSessionSource={importedHistorySource}
                  historyPromptPolling={historyPromptPolling}
                  historyPromptRefreshRevision={historyPromptRefreshRevision}
                  hasSpectateBridge={spectate.hasBridge}
                  watchProjectBusy={spectate.busy}
                  onWatchProject={spectate.startWatching}
                  onLinkSessionProject={async (sessionId, projectHandle) => {
                    if (!spectate.bridge?.linkSessionProject) return;
                    await spectate.bridge.linkSessionProject(sessionId, projectHandle);
                  }}
                  onOpenSessionFile={async (sessionId, relativePath) => {
                    if (!spectate.bridge?.openSessionFile) {
                      throw new Error('Open in editor is available in the desktop app.');
                    }
                    return spectate.bridge.openSessionFile(sessionId, relativePath);
                  }}
                  onRequestRevertPlan={async (sessionId, tool, start, end, source) => {
                    if (!spectate.bridge?.revertPlan) {
                      throw new Error('Revert plans are available in the desktop app.');
                    }
                    return spectate.bridge.revertPlan(sessionId, tool, start, end, source);
                  }}
                  narrationRevision={narrationRevision}
                  narrationProgress={narrationProgress}
                  narrationError={narrationError}
                  modelSetupOpen={modelSetupOpen}
                  modelSetupMessage={modelSetupMessage}
                  modelSetupBusy={modelSetupBusy}
                  modelDownloadProgress={modelDownloadProgress}
                  plainMode={plainMode}
                  onDemandModelReady={onDemandModelReady}
                  onDownloadModel={handleDownloadModel}
                  onChooseModel={handleChooseModel}
                  onSkipModelSetup={() => {
                    setModelSetupOpen(false);
                    setPlainMode(true);
                  }}
                  onCancelNarration={() => {
                    void window.faultmeshSpectate?.cancelNarration?.();
                    setNarrationProgress(null);
                  }}
                  onRerunNarration={() => { void startNarrationForImportedSession(true); }}
                  onExplainStep={importedHistorySource === 'history' && spectate.bridge?.explainStep ? explainImportedStep : undefined}
                  onExplainCode={spectate.bridge?.explainCode && importedHistorySessionId
                    && (selectedHistoryTool === 'codex' || selectedHistoryTool === 'claude_code')
                    ? (range, prompt_sequence) => spectate.bridge!.explainCode!({
                      ...range, recording: importedHistorySessionId, prompt_sequence,
                      ...(importedHistorySource === 'history'
                        ? { source: 'history', tool: selectedHistoryTool }
                        : { source: 'store' }),
                    }) : undefined}
                  onSummarizeSelection={importedHistorySource === 'history' && spectate.bridge?.summarizeSelection ? summarizeImportedSelection : undefined}
                />
              ) : (
                <ReplayComparisonView
                  activeRun={activeRun}
                  runs={runs}
                  adapter={activeAdapter}
                  onSelectRun={handleSelectRun}
                  onSelectTest={handleSelectTest}
                />
              )
            ) : (
              /* Holistic Map Workspace */
              <div
                style={{
                  display: 'flex',
                  width: '100%',
                  height: '100%',
                  minWidth: 0,
                  overflow: 'hidden',
                  position: 'relative',
                }}
              >
                {/* 1. Left Sidebar (Tests, Pinned Shortlist, Files) */}
                <Sidebar
                  tests={tests}
                  selectedTestId={selectedTestId}
                  onSelectTest={handleSelectTest}
                  files={graphData.files}
                  selectedFile={selectedFile}
                  onSelectFile={handleSelectFile}
                  collapsedFiles={collapsedFiles}
                  onToggleCollapseFile={handleToggleCollapseFile}
                  onCollapseAllFiles={handleCollapseAllFiles}
                  onExpandAllFiles={handleExpandAllFiles}
                  nodes={graphData.nodes}
                  pinnedSymbols={pinnedSymbols}
                  onPinSymbol={handlePinSymbol}
                  onUnpinSymbol={handleUnpinSymbol}
                  selectedNodeId={selectedNodeId}
                  onSelectNode={handleSelectNode}
                  viewMode={viewMode}
                  isRealImport={activeRun?.isRealImport}
                  isLive={activeRun?.isLive}
                  harnessError={activeRun?.harnessError}
                />

                {/* 2. Center: Dominant Whole-Project Map */}
                <div
                  style={{
                    flex: 1,
                    minWidth: 0,
                    height: '100%',
                    overflow: 'hidden',
                    backgroundColor: '#101114',
                    position: 'relative',
                  }}
                >
                  <GraphView
                    graphData={graphData}
                    tests={tests}
                    highlightedNodeIds={liveChangedNodeIds}
                    datasetKey={`${activeRun?.id || 'none'}:${activeRun?.contentSha256 || activeRun?.envelopeHeadSha || 'none'}`}
                    selectedTestId={selectedTestId}
                    onSelectTest={handleSelectTest}
                    selectedNodeId={selectedNodeId}
                    onSelectNode={handleSelectNode}
                    selectedFile={selectedFile}
                    onSelectFile={handleSelectFile}
                    pinnedSymbolIds={pinnedSymbols.map((p) => p.id)}
                    collapsedFiles={collapsedFiles}
                    onToggleCollapseFile={handleToggleCollapseFile}
                    onCollapseAllFiles={handleCollapseAllFiles}
                    onExpandAllFiles={handleExpandAllFiles}
                    viewMode={viewMode}
                    onSelectViewMode={handleSelectViewMode}
                    runStatus={activeRun?.status}
                    errorMessage={activeRun?.errorMessage}
                    isRealImport={activeRun?.isRealImport}
                    isLive={activeRun?.isLive}
                    hasActiveToast={Boolean(toastMessage)}
                    activeMapDrawer={activeMapDrawer}
                    onToggleMapDrawer={setActiveMapDrawer}
                    onCyReady={(cy) => {
                      cyInstanceRef.current = cy;
                    }}
                    isAgentMode={activeRun?.isRealImport || activeRun?.isLive ? false : isAgentActive}
                    onToggleAgentMode={
                      activeRun?.isRealImport || activeRun?.isLive
                        ? undefined
                        : isAgentActive
                        ? stopAgentSimulation
                        : startAgentSimulation
                    }
                    agentActiveNodeId={currentAgentStep?.targetNodeId}
                    agentPhase={currentAgentStep?.phase}
                    agentPhaseLabel={currentAgentStep?.phaseLabel}
                    agentActionPill={currentAgentStep?.actionPill}
                    agentActiveEdgeIds={currentAgentStep?.activeEdgeIds}
                    agentZoomTarget={currentAgentStep?.cameraZoom}
                    isInspectorOpen={Boolean(selectedNodeId || selectedTestId || selectedFile)}
                    agentStepIndex={agentStepIndex}
                    totalAgentSteps={AGENT_SIMULATION_STEPS.length}
                    isAgentPlaying={isAgentPlaying}
                    onToggleAgentPlay={() => setIsAgentPlaying((prev) => !prev)}
                    onPrevAgentStep={() => {
                      setIsAgentPlaying(false);
                      applyAgentStep(Math.max(0, agentStepIndex - 1));
                    }}
                    onNextAgentStep={() => {
                      setIsAgentPlaying(false);
                      applyAgentStep(
                        Math.min(AGENT_SIMULATION_STEPS.length - 1, agentStepIndex + 1)
                      );
                    }}
                    onRestartAgent={startAgentSimulation}
                    onJumpAgentStep={(idx) => {
                      setIsAgentPlaying(false);
                      applyAgentStep(idx);
                    }}
                    agentSpeed={agentSpeed}
                    onChangeAgentSpeed={setAgentSpeed}
                    currentAgentStep={currentAgentStep}
                    isExplanationExpanded={isExplanationExpanded}
                    onToggleExplanationExpand={() => setIsExplanationExpanded((prev) => !prev)}
                  />

                  {/* Quiet Toast on Map View */}
                  {activeRun?.isLive && (
                    <LiveToast
                      message={toastMessage}
                      onDismiss={() => setToastMessage(null)}
                    />
                  )}

                  {/* Unfoldable Drawers on Map View */}
                  {activeRun?.isLive && (
                    <LiveMapDrawers
                      activeDrawer={activeMapDrawer}
                      onClose={() => setActiveMapDrawer('none')}
                      files={liveSpectateState.files}
                      fileHistory={liveSpectateState.fileHistory}
                      selectedFile={selectedFile}
                      onSelectFile={handleDrawerSelectFile}
                    />
                  )}
                </div>

                {/* 3. Right: Contextual Slide-Out Inspector Drawer */}
                {activeMapDrawer === 'none' && (
                  <InspectorDrawer
                  selectedNodeId={selectedNodeId}
                  onSelectNode={handleSelectNode}
                  selectedTestId={selectedTestId}
                  onSelectTest={handleSelectTest}
                  selectedFile={selectedFile}
                  onSelectFile={handleSelectFile}
                  nodes={graphData.nodes}
                  edges={graphData.edges}
                  tests={tests}
                  files={graphData.files}
                  collapsedFiles={collapsedFiles}
                  onToggleCollapseFile={handleToggleCollapseFile}
                  pinnedSymbols={pinnedSymbols}
                  onPinSymbol={handlePinSymbol}
                  onUnpinSymbol={handleUnpinSymbol}
                  onClose={handleCloseInspector}
                  isAgentActive={activeRun?.isRealImport || activeRun?.isLive ? false : isAgentActive}
                  agentPhase={currentAgentStep?.phase}
                  agentPhaseEvidence={currentAgentStep?.phaseEvidence}
                  agentPatchedSnippet={currentAgentStep?.patchedSnippet}
                  agentPatchedDiff={currentAgentStep?.patchedDiff}
                  onReplayInvestigation={activeRun?.isRealImport || activeRun?.isLive ? undefined : startAgentSimulation}
                />
              )}
            </div>
            )}
          </main>
        </>
      )}
      </div>
      </div>
      {!desktop && (currentScreen === 'workspace' || currentScreen === 'entrance') && (!primaryReplay || spectate.watching) && (
        <SpectateHook controller={spectate} hideBanner={primaryReplay || Boolean(activeRun?.isLive)} />
      )}
    </div>
  );
};
