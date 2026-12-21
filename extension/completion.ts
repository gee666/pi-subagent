import {
  buildSubagentDetails,
  DEFAULT_DELEGATION_MODE,
  getFinalOutput,
  isResultError,
  SUBAGENT_COMPLETION_TYPE,
  type SingleResult,
  type AsyncExecutionKey,
} from "../types.js";
import { releaseCompletionDelivery, retainCompletionDelivery } from "./async-jobs.js";
import { deferDuringReload, scheduleSessionTask } from "./runtime.js";
import type { CompletionReplay, ExtensionState } from "./state.js";
import { withContactNote } from "../runner/lead-message.js";
import { readWorkerStops } from "../storage/worker-stops.js";

function explicitlyStopped(state: ExtensionState, result: SingleResult): boolean {
  const submittedAt = result.submittedAt ?? result.startedAt;
  if (!isResultError(result) || !result.name || !state.currentNamesFile || submittedAt === undefined) return false;
  try {
    return (readWorkerStops(state.currentNamesFile).get(result.name) ?? -1) >= submittedAt;
  } catch (error) {
    console.error("[pi-subagent] Cannot check explicit stop marker:", error);
    return false;
  }
}

export function publishCompletion(
  state: ExtensionState,
  result: SingleResult,
  generation: number,
  executionKey?: AsyncExecutionKey,
  brokerJobId?: string,
  interruptEpoch = state.interruptEpoch ?? 0,
): void {
  const replay = () => publishCompletion(state, result, generation, executionKey, brokerJobId, interruptEpoch);
  if (deferDuringReload(state, generation, replay)) return;
  if (!state.sessionActive || generation !== state.lifecycleGeneration) return;
  const failed = isResultError(result);
  const output = failed
    ? result.errorMessage || result.stderr || getFinalOutput(result.messages, result.finalOutput)
    : getFinalOutput(result.messages, result.finalOutput);
  const stored = failed && !result.errorMessage && result.stderr ? { ...result, errorMessage: result.stderr } : result;
  const content = withContactNote(
    result,
    `Subagent ${result.name ?? result.agent} ${failed ? "failed" : "finished"}:\n${output || "(no output)"}`,
  );
  const details = Object.assign(
    buildSubagentDetails("single", DEFAULT_DELEGATION_MODE, null, [stored]),
    executionKey ? { asyncJobId: executionKey.jobId, asyncTaskIndex: executionKey.taskIndex } : {},
    brokerJobId ? { brokerJobId } : {},
  );
  const deliveryId = retainCompletionDelivery(state, generation);
  let delivered = false;
  // "wake" is the normal path. "stopped" records accounting for work the user stopped. "quiet"
  // re-sends a completion that an aborted run dropped from Pi's queue, without waking the lead.
  const deliver = (mode: CompletionReplay | "wake" = "wake") => {
    if (state.pendingCompletionDeliveries.get(deliveryId) !== generation) return;
    if (mode === "wake" ? delivered : mode === "quiet" && !delivered) return;
    let messageQueued = false;
    try {
      const silent =
        mode === "stopped" || interruptEpoch !== (state.interruptEpoch ?? 0) || explicitlyStopped(state, result);
      const wake = mode === "wake" && !silent;
      state.pi.sendMessage(
        {
          customType: SUBAGENT_COMPLETION_TYPE,
          content: silent ? `Subagent ${result.name} stopped as requested.` : content,
          display: !silent,
          details: Object.assign(details, { asyncDeliveryId: deliveryId }, silent ? { silentStopped: true } : {}),
        },
        wake ? { deliverAs: "steer", triggerTurn: true } : { triggerTurn: false },
      );
      delivered = true;
      messageQueued = wake;
      // Only a wake has a continuation to await; the others are appended at once while idle.
      if (!wake) releaseCompletionDelivery(state, deliveryId, generation);
      // Normal sendMessage returns before queued messages are consumed.
      // Keep its replay callback until message_start releases the delivery.
    } catch (error) {
      releaseCompletionDelivery(state, deliveryId, generation);
      console.error("[pi-subagent] Completion delivery failed:", error);
    } finally {
      state.onBackgroundChanged?.(messageQueued);
    }
  };
  (state.pendingCompletionInterrupts ??= new Map()).set(deliveryId, deliver);
  scheduleSessionTask(state, () => deliver(), 0, false, true);
}
