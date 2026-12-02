# FaultMesh

FaultMesh is a local-first, language-agnostic tool for observing, understanding, and reviewing AI-assisted coding sessions.

The primary workflow is live agent observation, file change tracking, session replay, and on-demand local AI explanations.

## Development rules

- Functionality is the highest priority.
- Implement only the current assignment.
- Inspect relevant files, not the entire repository unnecessarily.
- Reuse existing infrastructure before creating replacements.
- Prefer straightforward, maintainable implementations.
- Do not expand static analysis, dependency mapping, or graph visualization.
- Keep generic recording independent of programming languages.
- Preserve security, privacy, and evidence integrity.
- Never fabricate recorded events, model explanations, or test results.
- Never silently substitute fixture data for real data.
- Do not weaken tests to make them pass.
- Preserve existing user changes.
- Avoid speculative refactoring, unnecessary abstractions, and new dependencies.
- Keep basic recording and replay functional without a local model.

## Verification

Run focused tests during implementation. Run broader relevant tests before completing changes that affect shared behavior.

Verify real integration behavior through actual execution whenever possible.

A successful build alone is not proof of functionality.

## Completion

Report changed files, actual test results, reproduction commands, and unresolved blockers concisely.

Do not produce lengthy phase reports, screenshot collections, additional roadmaps, or unrelated documentation.

Stop when the current assignment's acceptance criteria are satisfied.