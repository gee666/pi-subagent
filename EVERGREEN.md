## Summary
- Delegate asynchronously to separate Pi processes, with private context and durable named sessions.
- Completion and messages steer/wake the lead; resuming a worker spends no new launch slot.
- Pi touchpoints: extension tools/events, session persistence, CLI, providers, and terminal UI.
- Runtime uses no private Pi imports; SDK-loader tests use an internal loader path.
- Main risks: settlement ordering, cross-process admission/parking, ownership, and session reconstruction.

## Intent
Enable useful parallel work and context isolation without blocking the lead or leaking worker transcripts.
Names survive reloads; only direct parents may message or stop workers. Budgets cover the whole
nested tree, and a shared live-process cap queues work or parks waiting parents rather than deadlocking.
Stopping a subtree must neither kill siblings nor refund reserved delegation capacity.
Workers retain their original effective model, thinking level, settings, and saved conversation on resume.

## Pi integration (public APIs)
`index.ts` registers tools, commands, flags, lifecycle hooks, custom messages/renderers, and a recovery provider.
`sendMessage` steering and `agent_before_settle` keep completion delivery alive in print/JSON modes.
Session-manager entries/branches persist identities and budgets; `SessionManager` selects saved sessions.
Children use Pi CLI options and an extension-owned local connection for prompts, steering, and events.
Interactive workers run in Shellfox subtabs; background workers run in print mode with stdin ignored.
A small script owns each subtab and starts Pi on the root's command, so parking kills Pi but keeps the tab.
Exported package/settings discovery APIs enforce child extension exclusions and project trust.
`pi-ai` provider helpers support recovery; `pi-tui` supplies widgets, key handling, and transcript overlays.
Idle Escape stops subagent work through a wrapper around the main editor's `onEscape`, installed with
`ui.setEditorComponent` and composed with any earlier factory. Pi calls `onEscape` only while the editor
has focus, so overlays and dialogs keep Escape. `agent_settled.aborted` never stops subagents; it re-records
completions Pi dropped from its queue. No raw terminal-input listener or shortcut is installed.

## Internal Pi APIs
No private Pi imports, private object-field access, or monkey patches in runtime code.
Loader integration tests (including `evergreen-integration.test.ts`) resolve `core/extensions/loader.js`
relative to the SDK entry point; strict-schema tests also import `pi-ai/api/constrained-sampling.js`.
These internal test-only dependencies are sensitive to SDK layout changes.
The local worker protocol (including `subagent_background` and settlement confirmation) is owned by
this extension, not Pi RPC. Runtime also parses documented session JSONL and inherits CLI argument spelling.

Main agents register in a machine-wide file directory (`storage/agent-directory.ts`) and use
`agent_start`/`agent_end` for running/idle status; external messages are delivered with `sendMessage` steering.

## Weak points
External-agent liveness relies on local PIDs (plus Linux start times) within one OS environment and on heartbeats between WSL and Windows, which meet in the Windows temp dir via `cmd.exe`/`wslpath` interop.
Launch validation uses `modelRegistry.find`/`getAll`, and preset changes reach live workers through local `set_model`/`set_thinking_level` messages; Pi starts a known provider with an unknown model id, so this check is what stops such workers.
Idle Escape depends on CustomEditor `onEscape` wiring; an extension that later sets an editor without composing drops it.
Settlement versus queued steering can cause premature exit, lost completions, or duplicate continuation.
Broker persistence, process identity, FIFO admission, parking, cancellation, and PID cleanup must agree.
Saved branch selection, custom-message formats, owner tokens, and budget ledgers govern safe recovery.
Named resumes recover the explicit provider from session entries; provider IDs may contain slashes.
Resource discovery/trust and CLI forwarding can change between Pi releases; filtering must fail closed.
Real model tests require credentials, available provider quota, network access, and tool-following; terminal themes need manual checks.

## Tests
`npm run test:evergreen` refreshes latest SDK packages, typechecks, runs all unit/integration tests,
then runs `test/e2e/evergreen.test.ts`. The runner uses a temporary checkout copy to prevent ancestor
`.pi` configuration contaminating fixtures, clears inherited delegation state, and bounds file concurrency.
`evergreen-integration.test.ts` loads the actual extension through Pi's loader, validates tool arguments,
and exercises launch → completion → reload → owned resume with a scripted local worker (no model calls).
It protects durable ownership, foreign-owner denial, spent-budget preservation, and resume without new slots.
The e2e uses `$EVERGREEN_PI_BIN` (otherwise `pi` on PATH) and requires `$EVERGREEN_E2E_MODEL`.
It launches real lead/worker model calls, verifies asynchronous completion reaches the lead before exit,
then reopens the lead and asks the same worker to recall a deleted file from its saved session.
Sessions remain enabled; spawned lead Pi stdin is ignored. Auth/models are copied to a disposable agent dir.
Existing broker/tree tests protect caps and parking; stop/ownership/budget tests protect delegation boundaries.
Print-lifecycle, steering, recovery, usage, and render tests cover delivery, reconstruction, accounting, and UI.
Interrupt tests cover idle-Escape cancellation of real workers, main-only aborts, and the Escape cases owned
by bash mode, running commands, and busy sessions. `interrupt-sdk.test.ts` drives actual SDK aborts and checks
that queued completions survive them once. Focus routing to overlays remains Pi-owned; the editor wiring
(`onEscape` assigned after the factory, only when unset) is an observed Pi behavior, not a documented API.
Tested with global Pi 1.6.1 and latest 1.6.1 SDK packages; live interactive terminal behavior is not e2e-covered.
Pi 1.5 validates our JSON Schema-compatible TypeBox tools through pi-schema; no TypeBox-only refinements
or custom formats are used. Named-resume tests cover slash-containing providers in stored model changes
and assistant messages. Session-write rollback and compaction OAuth fixes are owned by Pi.
Pi 1.5.2's missing-cwd Continue/Fork/Cancel and /import copy cleanup are Pi-owned UI paths.
Worker resumes still pin an explicit saved file and require its original cwd to exist before spawning;
they do not silently continue in the caller's cwd or invoke Pi's import/fork UI. Persisted custom identity
entries survive Pi forks with new session IDs; legacy reconstruction follows the parentSession chain.
The real SDK resume-selection test covers cross-cwd private forks, repeat resumes without duplicate files,
and an untouched original transcript. No runtime change is needed for 1.5.2.

Pi 1.6.0 compatibility: RPC/JSON `session_start` records are ignored by the worker JSONL
parser; extension lifecycle initialization does not depend on duplicate start/discovery calls.
Delegation gates filter only this extension's tools, preserving unrelated active tools (including MCP).
Rendering maps cached Text lines instead of mutating them. Worker model/reasoning selection remains
explicit and saved on resume; Pi owns default-model selection and provider reasoning validation.
Esc's `Operation aborted` tool results do not allocate workers or reservations for unstarted calls.
No runtime changes were needed for these upstream fixes.

Pi 1.6.1 compatibility: linear incomplete-line scanning and large post-compaction session loading
are upstream fixes; RPC framing and saved-session formats are unchanged. Windows RPC bash cleanup
is Pi-owned (tests run on Linux). Optional dialog `blockedKind` does not require changes to existing
select/confirm/input calls. No runtime changes were needed; all 851 tests and the live saved-worker
resume e2e passed with sessions enabled.

## Dependency maintenance
Keep TypeScript on 5.9.3: 7.0.2 rejects the package export test's explicit-file compiler invocation
when a tsconfig is present (TS5112); defer that migration rather than changing the test harness.
Keep Node typings on 25.9.9: Node 26's assertion overloads reject optional string diagnostics in tests.
The latest Pi SDK still brings npm audit findings in minimatch and undici with no available fix;
avoid forcing incompatible transitive majors and recheck when the SDK updates.

## Relevant changelog topics
Watch extension event ordering/settlement, queued steering, print/JSON keepalive, RPC framing and UI events;
session/custom-message schemas, branch reconstruction and resume flags; extension loading, package discovery
and project trust; model/provider registration and thinking selection; TUI widgets, key events, and rendering.
History anchors: async messaging (`5b22e77`), tree scheduling (`69a47f6`), custom-message recovery (`8c80006`),
print keepalive (`dcd786e`), and input interrupt guards (`7598587`).

Pi 1.7.0: tested with latest 1.7.0 SDK packages, including main-agent naming, external messaging and task cwd.
Workers inherit the resolved `PI_CODING_AGENT_DIR` rather than forwarding raw `--agent-dir` across cwd changes.
OSC 7577 command reporting and token removal are Pi-owned; workers resume directly through RPC.
Pi's invalid `models.json` warnings arrive on stderr, which the worker runner already captures.

Pi 1.8.0: worker CLI resumes already pair `--session` with the private `--session-dir`; the
SDK selection test checks that Pi retains it as the custom directory. Initial and steering RPC
prompts already specify `streamingBehavior: "steer"`; same-tick queuing and terminal-loss shutdown
are Pi-owned. The combined usage footer includes Pi's standalone `usage` entries; the extension
still accounts for its own workers through durable results rather than recording them twice.

Pi 1.9.0: model labels, fuzzy match ranking, and Google AI Ultra sign-in are Pi-owned. Presets
and RPC model switches still use provider/model IDs. When a new worker follows a parent model
on a different provider, it must not reuse the parent's startup `--provider` or its inline key.

Pi 1.9.1: the extension appends to Pi's system prompt, leaving Pi's per-model section intact.
Radius defaults are Pi-owned; any explicit `balanced` preset must be migrated by its owner.
Framed Unicode redraws and MCP shutdown are Pi-owned; worker RPC exit still bounds inherited pipe cleanup.
Budget/recovery fixtures shut down their brokers before deleting mailboxes, and fresh budget processes
share the TypeScript transform cache without sharing in-memory budget limits.

Pi 1.10.0: `prompt-model-sdk.test.ts` verifies that the extension's full prompt return retains Pi's
refreshed model section after a switch. Pi clamps thinking to the model's available levels (Astra
has no `off`; llama.cpp can report levels from its chat template), and the extension reads the
effective level from session records. The live delegation test reports provider errors before
checking tool calls; after Codex Luna hit quota, the test passed using Codex GPT-6.2 Sol.

Pi 1.11.0: Pi owns model-runtime disposal on session replacement and waits for outstanding OAuth
writes on shutdown. Workers open their saved sessions via CLI flags; they do not issue RPC `new_session`.
Inherited resource paths and real nested worker extension loading are tested with U+3000 spaces.
Scripted workers connect when they first use their fixture streams, after loader startup, so startup
latency does not consume the IPC hello timeout.
