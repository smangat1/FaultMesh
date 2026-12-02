import type { ChangedFileView, ReplayRecord, TimelineEntry, TranscriptSpan } from './types';
import { promptTitle } from './promptTitle';

type Kind = 'change' | 'plan' | 'message' | 'completion' | 'failure' | 'test' | 'read' | 'routine' | 'lifecycle' | 'gap' | 'prompt';
type ReadRecord = (sequence: number) => ReplayRecord | null;

export type ActivityEvent = {
  entry: TimelineEntry;
  record: ReplayRecord | null;
  call: ReplayRecord | undefined;
  spans: TranscriptSpan[];
  title: string;
  description: string;
  kind: Kind;
  result: string | null;
  exit: number | null;
  test: boolean;
  command: string | null;
  files: ChangedFileView[];
};

export type ActivityGroup = {
  title: string;
  description: string;
  events: ActivityEvent[];
};

export function changeKind(file: ChangedFileView) {
  if (file.renamed_from) return 'renamed';
  return file.change === 'added' ? 'created' : file.change;
}

export function eventFiles(entry: TimelineEntry) {
  const renamed = new Set(entry.changed_files.flatMap((file) => file.renamed_from || []));
  return entry.changed_files.filter((file) => file.change !== 'unchanged'
    && !(file.change === 'deleted' && renamed.has(file.path)));
}

export function lineChanges(file: ChangedFileView) {
  if (file.lines_added != null && file.lines_removed != null) {
    return { added: file.lines_added, removed: file.lines_removed };
  }
  // A patch used to reconstruct the checkout cannot establish the observed before and after.
  if ((file.file_state && file.file_state !== 'recorded') || file.derived_from || !file.unified_diff) return null;
  let added = 0;
  let removed = 0;
  let hunks = false;
  for (const line of file.unified_diff.split('\n')) {
    if (/^@@ -\d/.test(line)) hunks = true;
    else if (hunks && line.startsWith('+')) added += 1;
    else if (hunks && line.startsWith('-')) removed += 1;
  }
  return hunks ? { added, removed } : null;
}

const commandFrom = (record: ReplayRecord | undefined | null) => {
  const input = record?.tool_input;
  const command = input && typeof input === 'object' && 'command' in input ? input.command : null;
  return record?.edit_command || (typeof command === 'string' ? command : null);
};

export function implementationActivity(
  entries: TimelineEntry[], recordAt: ReadRecord, transcript: TranscriptSpan[], includePrompts = false,
) {
  const spansBySequence = new Map<number, TranscriptSpan[]>();
  for (const span of transcript) {
    if (span.kind === 'prompt') continue;
    const spans = spansBySequence.get(span.sequence) ?? [];
    spans.push(span);
    spansBySequence.set(span.sequence, spans);
  }
  const identity = (record: ReplayRecord) => record.tool_use_id
    ? JSON.stringify([record.codex_session_id, record.turn_id, record.tool_use_id]) : null;
  const pending = new Map<string, ReplayRecord>();
  const pairs = new Map<number, ReplayRecord>();
  const paired = new Set<number>();
  for (const entry of entries) {
    const record = recordAt(entry.sequence);
    const key = record && identity(record);
    if (!record || !key) continue;
    if (record.codex_activity === 'tool_call' || record.record_type === 'pre_tool') pending.set(key, record);
    if (record.codex_activity === 'tool_result' || record.record_type === 'post_tool') {
      const call = pending.get(key);
      if (call) {
        pairs.set(record.sequence, call);
        paired.add(call.sequence);
        pending.delete(key);
      }
    }
  }

  const groups: ActivityGroup[] = [];
  for (const entry of entries) {
    const record = recordAt(entry.sequence);
    const activity = record?.codex_activity;
    const isPrompt = activity === 'user_prompt' || (!activity && Boolean(record?.prompt_text));
    if ((isPrompt && !includePrompts) || activity === 'token_usage' || activity === 'context_compacted'
      || paired.has(entry.sequence)) continue;
    const call = pairs.get(entry.sequence);
    const spans = spansBySequence.get(entry.sequence) ?? [];
    const output = record?.tool_response;
    const resultObject = output && typeof output === 'object' ? output : null;
    const exit = resultObject && 'exit_code' in resultObject && typeof resultObject.exit_code === 'number'
      ? resultObject.exit_code : null;
    const command = commandFrom(record) ?? commandFrom(call);
    const test = Boolean(command && /(?:^|[\s'";&|])(?:pytest|vitest|(?:python[\d.]*\s+-m\s+(?:unittest|pytest))|(?:npm|pnpm|yarn|cargo|go)\s+(?:run\s+)?test\b|node\s+--test\b)/i.test(command))
      || entry.test_evidence.length > 0;
    const testStates = entry.test_evidence.map(({ state }) => state);
    const failed = (exit !== null && exit !== 0) || activity === 'error' || testStates.includes('fail')
      || Boolean(resultObject && 'success' in resultObject && resultObject.success === false);
    const files = eventFiles(entry);
    const message = spans.find((span) => span.kind === 'agent_message')?.text
      || (typeof output === 'string' && (activity === 'agent_message' || activity === 'plan') ? output : null);
    const statement = promptTitle(message?.replace(/\[([^\]]+)\]\([^\n)]+\)/g, '$1'), '');
    let kind: Kind;
    let title: string;
    let description: string;
    let result: string | null = exit === 0 ? 'Exited successfully' : exit !== null ? 'Exited unsuccessfully' : null;
    if (isPrompt) {
      kind = 'prompt'; title = promptTitle(record?.prompt_text, 'User request');
      description = 'The user sent this request.';
    } else if (activity === 'plan') {
      kind = 'plan'; title = 'Agent shared a plan'; description = statement || 'The recording includes a planning update.';
    } else if (record?.tool_name === 'FinalAnswer' && (message || activity === 'agent_message')) {
      kind = 'completion'; title = 'Agent’s final message'; description = statement || 'The final message text is unavailable.';
      result = 'Agent report';
    } else if (activity === 'agent_message' || message || record?.decision) {
      kind = 'message'; title = record?.decision ? 'Agent recorded a decision' : 'Agent shared an update';
      description = statement || record?.decision?.objective || 'The text of this update is unavailable.';
      result = 'Agent report';
    } else if (failed) {
      kind = 'failure'; title = test ? 'Test command failed' : command ? 'Command failed' : 'Recorded error';
      description = test ? 'The recorded test run reported a failure.' : 'Open the recorded output to see the error.';
    } else if (files.length) {
      kind = 'change';
      const verb = changeKind(files[0]);
      const action = verb[0].toUpperCase() + verb.slice(1);
      title = files.length === 1 ? `${action} ${files[0].path.split('/').pop()}` : `Changed ${files.length} files`;
      description = entry.provenance === 'filesystem_observation' ? 'FaultMesh observed these files change in the project.'
        : activity === 'edit_patch' ? 'Codex recorded a patch for these files.'
          : 'The recording contains file change evidence for this activity.';
      result = entry.provenance === 'filesystem_observation' ? 'Observed'
        : activity === 'edit_patch' ? 'Recorded patch' : 'Recorded change';
    } else if (test) {
      kind = 'test'; title = 'Ran tests';
      description = 'The recording includes a test command or test result.';
      if (testStates.includes('pass')) result = 'Tests reported passing';
      else if (!result) result = 'Result unavailable';
    } else if (command) {
      const read = /^(?:(?:\/\S+\/)?(?:bash|zsh|sh)\s+-lc\s+['"])?\s*(?:rg|ls|cat|head|tail|grep|pwd|git\s+(?:status|diff|log))\b/.test(command.trim())
        && !/[;|<>]|&&/.test(command);
      kind = read ? 'read' : 'routine'; title = read ? 'Inspected the project' : 'Ran a command';
      description = read ? 'A recorded command read files or project information.' : 'The recording contains the command and any available output.';
      if (!result) result = 'Result unavailable';
    } else if (activity === 'turn_started' || activity === 'turn_completed' || activity === 'turn_interrupted') {
      kind = 'lifecycle';
      title = activity === 'turn_started' ? 'Agent began work' : activity === 'turn_completed' ? 'Agent finished its turn' : 'Agent turn interrupted';
      description = activity === 'turn_completed' ? 'Codex reported that the turn ended.' : 'Codex recorded this turn status.';
    } else if (entry.gap_reason || entry.record_type === 'gap') {
      kind = 'gap'; title = 'Some evidence is unavailable'; description = 'The recording has a gap. Open for the recorded reason.';
    } else if (activity === 'session_started' || !entry.tool_name && !activity) {
      continue;
    } else {
      kind = 'routine'; title = 'Used a tool'; description = 'Tool details and any recorded result are available here.';
    }

    const event = { entry, record, call, spans, title, description, kind, result, exit, test, command, files };
    const previous = groups[groups.length - 1];
    const last = previous?.events[previous.events.length - 1];
    const sameFiles = last && kind === 'change' && last.kind === kind
      && entry.provenance === 'filesystem_observation' && last.entry.provenance === entry.provenance
      && files.length === last.files.length && files.every((file, index) =>
        file.path === last.files[index].path && file.change === last.files[index].change && !file.renamed_from);
    if (previous && sameFiles) {
      previous.events.push(event);
      previous.title = `${title} (${previous.events.length} revisions)`;
      previous.description = 'These consecutive observations contain separate recorded versions of the same files.';
    } else if (previous && last && (kind === 'read' || kind === 'routine') && kind === last.kind
      && record?.turn_id === last.record?.turn_id && entry.provenance === last.entry.provenance) {
      previous.events.push(event);
      previous.title = kind === 'read' ? `Inspected the project (${previous.events.length} commands)`
        : `Ran ${previous.events.length} routine actions`;
    } else groups.push({ title, description, events: [event] });
  }
  return groups;
}

export function activityTotals(groups: ActivityGroup[]) {
  const categories = new Map<string, Set<string>>();
  const paths = new Set<string>();
  const events = groups.flatMap(({ events }) => events);
  const observed = new Set(events.filter(({ entry }) => entry.provenance === 'filesystem_observation')
    .flatMap(({ files }) => files.flatMap((file) => [file.path, ...(file.renamed_from ? [file.renamed_from] : [])])));
  let countable = 0;
  let fileEvents = 0;
  let added = 0;
  let removed = 0;
  for (const { files, entry } of events) {
    for (const file of files) {
      if (entry.provenance !== 'filesystem_observation' && observed.has(file.path)) continue;
      paths.add(file.path);
      if (file.renamed_from) paths.delete(file.renamed_from);
      const kind = changeKind(file);
      const members = categories.get(kind) ?? new Set<string>();
      members.add(file.path);
      categories.set(kind, members);
      fileEvents += 1;
      const lines = lineChanges(file);
      if (!lines) continue;
      countable += 1;
      added += lines.added;
      removed += lines.removed;
    }
  }
  const uniqueCategoryPaths = new Set<string>();
  let overlaps = false;
  for (const members of categories.values()) {
    for (const path of members) {
      if (uniqueCategoryPaths.has(path)) overlaps = true;
      uniqueCategoryPaths.add(path);
    }
  }
  return { paths: paths.size, categories, added, removed, countable, fileEvents, overlaps,
    failures: events.filter((event) => event.kind === 'failure').length,
    commandFailures: events.filter((event) => event.kind === 'failure' && event.command !== null).length,
    tests: events.filter((event) => event.test).length,
    passedTests: events.filter((event) => event.test && event.result === 'Tests reported passing').length,
    successfulTestCommands: events.filter((event) => event.test && event.exit === 0).length,
    failedTests: events.filter((event) => event.test && event.kind === 'failure').length };
}
