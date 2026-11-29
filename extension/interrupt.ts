import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { persistWorkerStops } from "../storage/worker-stops.js";
import { releaseCompletionDelivery } from "./async-jobs.js";
import { installEditorEscapeHook } from "./escape-hook.js";
import { cachedSchedulerFor } from "./scheduler.js";
import { clearSyntheticResumeState, restoreModelAfterResumeFailure } from "./runtime.js";
import { stopBranches } from "./stop-tool.js";
import type { ExtensionState } from "./state.js";
import { SUBAGENT_MESSAGE_TYPE } from "../types.js";

const LIVE_TREE_STATUSES = new Set(["queued", "running", "parking", "suspended", "waking", "stopping"]);

/**
 * Escape aborts a running main agent through Pi and leaves subagents alone. Escape that reaches
 * the idle main editor stops all subagent work instead. Overlays and dialogs keep their Escape.
 */
export function registerSubagentInterrupt(state: ExtensionState): void {
  let startingResume: ExtensionState["pendingAutomaticResume"];
  // Interactive mode runs one `!` command at a time; Escape while it runs cancels only the command.
  let userBash: { command: string; startedAt: number } | undefined;
  const resumeCanceled = (pending: NonNullable<ExtensionState["pendingAutomaticResume"]>) =>
    pending.interruptEpoch !== (state.interruptEpoch ?? 0) || pending.resumeEpoch !== (state.resumeEpoch ?? 0);
  const escapeBelongsToBash = (ctx: ExtensionContext) => {
    // Pi's editor leaves bash mode on Escape.
    if (ctx.ui.getEditorText().trimStart().startsWith("!")) return true;
    if (!userBash) return false;
    // Pi records every finished command, so a missing record means it is still running.
    const entries = ctx.sessionManager.getEntries();
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];
      if (Date.parse(entry.timestamp) < userBash.startedAt) break;
      if (
        entry.type === "message" &&
        entry.message.role === "bashExecution" &&
        entry.message.command === userBash.command
      ) {
        userBash = undefined;
        return false;
      }
    }
    return true;
  };
  // Runs before any startup recovery confirmation, so Escape can cancel recovery from then on.
  state.onSessionReadyForInterrupt = (ctx, reason) => {
    startingResume = undefined;
    userBash = undefined;
    if (ctx.mode !== "tui" || state.currentDepth !== 0) return;
    installEditorEscapeHook(ctx, reason, () => {
      // Pi routes this key to the abort of a run, compaction, or retry when not idle.
      if (!state.sessionActive || !ctx.isIdle() || escapeBelongsToBash(ctx)) return;
      stopAllSubagentWork(state, ctx);
    });
  };
  state.pi.on("user_bash", (event) => {
    userBash = { command: event.command, startedAt: Date.now() };
  });
  state.pi.on("agent_settled", (event) => {
    if (!event.aborted || !state.sessionActive) return;
    // Pi's interrupt clears its queues, dropping completions queued for the aborted run.
    // Record them in the transcript without starting another run.
    for (const replay of [...state.pendingCompletionInterrupts.values()]) replay("quiet");
  });
  state.pi.on("input", (event) => {
    const pending = state.pendingAutomaticResume;
    if (pending && event.source === "extension" && event.text === pending.prompt && resumeCanceled(pending)) {
      state.pendingAutomaticResume = undefined;
      return { action: "handled" as const };
    }
  });
  state.pi.on("before_agent_start", (event) => {
    const pending = state.pendingAutomaticResume;
    startingResume = event.messageType === "user" && pending && event.prompt === pending.prompt ? pending : undefined;
    if (startingResume) state.pendingAutomaticResume = undefined;
  });
  state.pi.on("agent_start", (_event, ctx) => {
    const pending = startingResume;
    startingResume = undefined;
    // Pi can await prompt preflight after submission. Abort at loop entry if
    // an interrupt or tree switch canceled recovery during that preflight.
    if (pending && resumeCanceled(pending)) ctx.abort();
  });
  state.pi.on("session_shutdown", () => {
    startingResume = undefined;
    userBash = undefined;
    state.pendingAutomaticResume = undefined;
  });
}

/** Stop running, queued, and parked work, including broker-owned descendants, and cancel recovery. */
function stopAllSubagentWork(state: ExtensionState, ctx: ExtensionContext): void {
  const generation = state.lifecycleGeneration;
  // Also cancel an outstanding resume confirmation, even before plans are armed.
  state.interruptEpoch = (state.interruptEpoch ?? 0) + 1;
  const scheduler = cachedSchedulerFor(state);
  const deliveries = [...state.pendingCompletionDeliveries.keys()];
  const names = new Set<string>();
  let hasWork = !!(
    state.backgroundJobs.size ||
    state.activeSubagents.size ||
    deliveries.length ||
    state.pendingResumePlans.length ||
    state.pendingInteractiveResumePrompt ||
    state.pendingAutomaticResume
  );
  const errors: string[] = [];
  const attempt = (operation: () => void) => {
    try {
      operation();
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  };
  // Gather local work before reading the ledger, so a disk error cannot hide local handles.
  for (const entry of scheduler?.snapshot() ?? []) names.add(entry.name);
  for (const worker of state.activeSubagents.values()) if (worker.name) names.add(worker.name);
  for (const job of state.backgroundJobs.values()) for (const name of job.names) names.add(name);
  for (const plan of state.pendingResumePlans)
    for (const result of plan.details?.results ?? []) if (result.name) names.add(result.name);
  attempt(() => {
    // Include broker-owned descendants and parked parents, not just local handles.
    for (const entry of scheduler?.treeStore?.snapshot() ?? [])
      if (LIVE_TREE_STATUSES.has(entry.status)) names.add(entry.name);
  });
  hasWork ||= names.size > 0;
  if (!hasWork && !errors.length) return;
  // Without a ledger result, the fallback below kills every gathered worker.
  let stopped = [...names].map((name) => ({ name, status: "stopped" }));
  try {
    state.pendingInteractiveResumePrompt = null;
    state.pendingResumePlans = [];
    clearSyntheticResumeState(state);
    attempt(() => {
      if (!names.size) return;
      const result = stopBranches(state, [...names]);
      stopped = result.statuses;
      errors.push(...result.statuses.flatMap((status) => (status.error ? [status.error] : [])));
      // Synchronous markers precede completion microtasks and automatic recovery.
      persistWorkerStops(state.currentNamesFile, result.stoppedNames);
    });
    // Fallbacks are independent: a failed kill or ledger write must not skip other workers.
    if (errors.length) {
      for (const worker of state.activeSubagents.values()) attempt(() => worker.handle.kill?.());
      for (const job of state.backgroundJobs.values()) attempt(() => job.controller.abort());
    } else {
      for (const worker of state.activeSubagents.values()) if (!worker.name) attempt(() => worker.handle.kill?.());
    }
  } finally {
    // Record retained completions as stopped, without starting a turn.
    for (const id of deliveries) {
      attempt(() => state.pendingCompletionInterrupts?.get(id)?.("stopped"));
      releaseCompletionDelivery(state, id, generation);
    }
    void restoreModelAfterResumeFailure(state, ctx);
    attempt(() => reportStop(state, stopped));
    if (errors.length) ctx.ui.notify(`Failed to stop some subagent work: ${errors.join("; ")}`, "error");
  }
}

/**
 * Stopped workers report back only as hidden accounting, so tell the lead in its next context.
 * The session is idle here; the message is appended without starting a run.
 */
function reportStop(state: ExtensionState, statuses: Array<{ name: string; status: string }>): void {
  const list = (status: string) => statuses.filter((entry) => entry.status === status).map(({ name }) => name);
  const stopped = list("stopped");
  const canceled = list("canceled");
  if (!stopped.length && !canceled.length) return;
  const lines = ["The user pressed Escape and stopped subagent work. These workers are no longer running:"];
  if (stopped.length) lines.push(`- stopped: ${stopped.join(", ")}`);
  if (canceled.length) lines.push(`- canceled before starting: ${canceled.join(", ")}`);
  lines.push("They will not report results. Use message_agent to resume a direct child if its work is still needed.");
  state.pi.sendMessage(
    { customType: SUBAGENT_MESSAGE_TYPE, content: lines.join("\n"), display: true, details: undefined },
    { triggerTurn: false },
  );
}
