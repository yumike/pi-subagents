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
- [x] Replace the dual registry/runtime mock and global provider with a native
  faux provider registered on a real ModelRuntime with in-memory credentials.
  Use modelRuntime for SDK session creation and ModelRegistry on extension
  contexts. An isolated child returned the scripted answer; disabling runtime
  forwarding failed that check even though the facade identity test passed.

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
Iteration 1 removed the obsolete modelRegistry session option. The source
typecheck excludes tests, so check changed test files separately.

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
- [x] Reproduced stale scope after registry and auth changes; removed the global
  cache. Checked exact provider/id matching, nested and RPC callers. Kept fuzzy
  model resolution separate and did not adopt ctx.scopedModels: CLI, globs,
  project trust and thinking suffixes would change policy.
- [x] Isolated private registry runtime access in src/child-session.ts.
  An offline Pi probe confirmed a child extension's provider override survives
  disposal in the shared runtime. Documented the trust boundary; do not restore
  a stale snapshot over concurrent registrations.

### 5. Settings, prompts and schema dependencies

- [x] One global subagents.json snapshot before discovery. Real activation tests
  cover strict startup, disabled defaults, settings_loaded and one warning on
  malformed input. Removed the setter adapter and duplicate profile projection.
- [x] Use Pi parseFrontmatter directly. Real-file and toggle tests cover BOM,
  CRLF, explicit enabled flags, comments, unsafe YAML and quoted wildcards.
  Eject round trips retain ext: restrictions and max_turns: 0.
- [x] Use required before_agent_start.systemPromptOptions directly. A real Pi
  session chain checks the provider-visible delegation section at all three
  levels. Keep hidden-tool checks, effective prompt projection, reload order
  and mismatch fallback, and the stricter skill preload symlink policy.
- [x] Use host-provided typebox v1 and pin 1.3.27 for development. Compared
  nine parent and nested schemas (including both scheduling modes) and 609
  argument cases against @sinclair/typebox 0.34.49. Parsed JSON schemas and
  validation outcomes matched across versions; metadata and key order differ.
  Pi coerces some inputs that Value.Check rejects. Kept consumer aliases.

### Final review

- [x] Reject profile substitution at top-level spawn. The registry/RPC boundary
  strips nestedProfile and the runner only uses it for nested work.

- [x] A throwing completion callback cannot prevent queue drain. Verified
  cancellation during bind with a second background agent waiting for the slot.

- [x] Reparse the proposed enable edit. Leave the file untouched when the
  matched line belongs to a string or removal would produce invalid YAML.

- [x] Align nested spawn and resume fixtures with the SDK-facing types.
  Strict TypeScript checks pass on the four test files touched by review fixes.

## Boundaries

Keep the cancellable completion outbox, consumption handshake, RPC v2, scheduled
jobs and nested ownership. Usage accounting does not replace completion delivery.
Pi's UI select still returns a label, so keep unique labels for colliding rows.
No live provider calls, publishing or changes to the installed master checkout.
