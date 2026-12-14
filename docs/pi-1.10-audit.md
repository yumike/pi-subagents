# Pi 1.10 API audit and iteration plan

For maintainers of the yumike fork. Baseline: `628a424` (0.19.0), Pi 1.10.0.
The package already requires Pi >=1.10.0. CI tests the pin and latest, not Pi 0.x.

## Evidence

- [x] Clean install and offline baseline: `npm ci --ignore-scripts`, then `npm run check`.
  Lint and source typecheck passed; 90 test files, 1,790 tests passed, 4 skipped.
  Vite warns about the future native config loader; this is not a Pi failure.
- [x] Standalone SDK probe, not an end-to-end subagent test: a bound extension
  appended usage for two faux models to a real in-memory session. Before another
  tool call, two `entry_appended` events arrived, total tokens increased by 86 and
  cost by 0.375. One context message remained; context stayed at 0.0015625%.
  This does not establish correct routing across child sessions or reloads.

## Iterations

Keep each change independently reviewable. For code, run affected tests and
`npm run check`. Update README, RPC docs and Unreleased notes with behavior changes.
Do not turn static findings below into policy changes without a reproducer.

### 1. Remove obsolete SDK test paths

- [x] Use public ModelRegistry and ModelRuntime exports in
  `test/e2e/isolated-provider.e2e.test.ts`. Preserve the real facade identity
  assertion: the registry's runtime field itself is still private.
  The focused test passed, and changing the field lookup to renamedRuntime failed
  as expected. After restoration the full check passed (1,790 passed, 4 skipped).
  One earlier full run missed overlap in the 120 ms foreground concurrency control;
  both cases passed separately and on rerun. No timing changes were made.
- [ ] Audit `test/helpers/faux-model-backend.ts` and callers separately. Remove
  ignored modelRegistry options only where the SDK takes modelRuntime. Exercise
  a child with a parent-registered provider, not just a mock.

### 2. Report native usage, once, to the owning session

- [x] Start with a real-session regression in `test/e2e/usage-reaches-session-stats.e2e.test.ts`.
  Replace synthetic tool-result accounting with a bound extension. Verify tokens,
  cache reads/writes, cost, per-model attribution and unchanged parent context.
- [x] At assistant message_end in `src/agent-runner.ts`, pass the original Usage,
  provider and responseModel ?? model alongside the existing display delta.
  Forward through all three manager paths: spawn, foreground and background resume.
  The original object preserves provider totals and the cost breakdown.
- [x] At the per-message manager callback in `src/index.ts`, use the owning
  extension API's appendUsage with kind subagent when reportUsage is on and the
  delta is nonzero. Record a child's own delta, never its ancestors' rollups.
  Retire PendingUsagePool and the tool wrappers in the same commit: Pi counts
  both usage entries and toolResult.usage. Keep the registered Agent object for @mentions.
- [x] Preserve reportUsage default false, independent showCost, lifetime UI totals,
  and existing subagents:usage and completed/failed payloads. Test a failed write
  without aborting child work or suppressing events. Warn without retrying: a failed append may already have inserted the entry.
- [x] Verify nested, failed/aborted, @mention, RPC and scheduled work without a
  following tool call, two models, compaction, session replacement, shutdown and
  late callbacks. Do not route via a mutable global current session. The clone's
  own inference and summary generation are separate spending sources; do not
  silently add them to the accounting contract.

Verification: `npm run check` passed (90 files, 1,779 tests passed, 4 skipped).
Removing appendUsage temporarily failed 14 checks including both enabled real-session
cases. The offline Pi tests use a scripted child and compare its saved transcript
to the parent's native usage entries and totals before and after compaction.
A separate temporary probe used a mocked runner for an aborted RPC spawn, a
failed direct mention and a scheduled run; each produced one immediate entry.
Shutdown and replacement are tested at the extension handler boundary, not by
switching a live TUI. Entries arriving after disposal are not persisted.
The existing test helper still passes an obsolete modelRegistry option; the
source typecheck does not cover test files. See iteration 1.

### 3. Verify caller scope and child lifecycle before reducing guards

- [x] Carry the approved nested profile into the runner. Verified separate
  configuration roots and reproduced a stale write grant after narrowing a
  worker to read in a real Pi session with a faux provider.
- [x] Reject unknown plain tool names before SDK selector expansion. Real Pi
  tests cover typos, globs, modifiers, empty grants and a denied shell.
- [x] Tested same-name extensions, built-in overrides and late registration
  against Pi 1.10. Match the live definition to its owner and use its own
  defaultActive rather than merging permissions or scanning losing definitions.
- [x] Retained registry filtering, active-set narrowing, tool_call veto, nested
  ownership, depth checks and the seven built-ins. Indirect tools remain callable
  only within scope; no implicit powershell grant.
- [x] Reproduced immediate reuse after stop and stale foreground/queued promises.
  Both resume modes now publish the current turn; waitForAll includes stopping
  turns. Regression tests check promise identity before entering the barrier.
- [x] Reproduced failed binding and interrupted creation/binding in
  `test/child-session-bind.test.ts`. The runner closes unpublished sessions;
  the manager closes retained sessions and bounds the wait for startup cleanup.
  Both use explicit shutdown before disposal. Resume callbacks are shared.

### 4. Simplify session setup and model selection

- [x] Seed mention clones with SessionManager.inMemory and typed Pi 1.10
  options. Verified branch isolation, live instructions, Agent-only exposure
  and main-session attribution. Acknowledge actual admission before UI work;
  failed attempts permit direct fallback without duplicating accepted work.
- [ ] Test registry/auth changes with unchanged settings in `src/enabled-models.ts`.
  Avoid stale global cache results. Keep exact-name policy and fuzzy model
  resolution distinct. Moving to ctx.scopedModels changes CLI, glob, trust and
  thinking-suffix semantics; decide explicitly and cover nested and RPC paths.
- [x] Isolated private registry runtime access in src/child-session.ts.
  An offline Pi probe confirmed a child extension's provider override survives
  disposal in the shared runtime. Documented the trust boundary; do not restore
  a stale snapshot over concurrent registrations.

### 5. Settings, prompts and schema dependencies

- [ ] Read subagents.json once before discovery, preserving strictAgentFiles,
  disableDefaultAgents, settings_loaded and existing precedence. Keep it separate
  from merged Pi settings. Deduplicate profile projection in `src/agent-types.ts`.
- [ ] Use Pi parseFrontmatter directly after BOM/CRLF tests. Preserve BOM on writes.
  Add round-trip cases in `test/agent-file-toggle.test.ts` for disabling an
  explicitly enabled file and saving a wildcard tool list as a YAML string.
- [ ] before_agent_start.systemPromptOptions is required. Remove obsolete presence
  checks after testing real events. Keep effective prompt projection, section
  order, hidden-tool checks and fallback on mismatched reload history. Base
  options are not the effective prompt. Keep skill preload symlink restrictions.
- [ ] Align production and test schema imports with typebox v1. The Pi loader
  aliases @sinclair/typebox to typebox, while direct tests install 0.34.49.
  Compare generated schemas and validation behavior for Agent and nested tools
  before changing peer dependencies. Do not remove consumer-facing aliases as
  part of an SDK cleanup.

## Boundaries

Keep the cancellable completion outbox, consumption handshake, RPC v2, scheduled
jobs and nested ownership. Usage accounting does not replace completion delivery.
Pi's UI select still returns a label, so keep unique labels for colliding rows.
No live provider calls, publishing or changes to the installed master checkout.
