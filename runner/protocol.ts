import { createHash } from "node:crypto";
import { getFinalOutput, isResultError, type SingleResult } from "../types.js";
import { isRecord } from "../types/records.js";
import { parseWorkerEvent, processWorkerEvent } from "./events.js";
import { appendBoundedStderr } from "./result.js";
import type { AttemptState } from "./attempt-state.js";
import { isLeadMessageEvent } from "./lead-message.js";
import type { ModelSwitch, RunAgentOptions, RunningSubagentHandle } from "./options.js";

interface ProtocolOptions {
  state: AttemptState;
  result: SingleResult;
  promptRequestId: string;
  onLeadMessage?: RunAgentOptions["onLeadMessage"];
  onWaitingForChildren?: (waiting: boolean) => void;
  emitUpdate(): void;
  stopChild(force: boolean): void;
  doResolve(code: number): void;
  forceStopAndSettle(code?: number): void;
  confirmIdle?(epoch: number): void;
}

/** A channel write is not delivery. Wait for the worker to accept each request. */
export function createSteeringHandle(
  options: Pick<ProtocolOptions, "state" | "result" | "promptRequestId"> & {
    sendWorker(command: Record<string, unknown>): boolean;
    timeoutMs?: number;
    settleDeferred(): void;
  },
): RunningSubagentHandle {
  const { state, result, promptRequestId, sendWorker, settleDeferred } = options;
  const pending = (state.pendingSteeringRequests ??= new Map());
  const timeoutMs = Math.max(1, options.timeoutMs ?? 30_000);
  let request = 0;
  const commands = (state.pendingWorkerCommands ??= new Map());
  /** One worker command answered by Pi's matching response, without steering settlement bookkeeping. */
  const call = (command: { type: string } & Record<string, unknown>) =>
    new Promise<boolean>((resolve) => {
      if (state.agentSettled || state.confirming || state.resolved || state.stopping) return resolve(false);
      const id = `${promptRequestId}-cmd-${++request}`;
      const complete = (accepted: boolean) => {
        if (!commands.delete(id)) return;
        clearTimeout(timer);
        resolve(accepted);
      };
      const timer = setTimeout(() => {
        appendBoundedStderr(result, `[pi-subagent] worker ${command.type} acknowledgment timed out: ${id}\n`);
        complete(false);
      }, timeoutMs);
      commands.set(id, { type: command.type, complete });
      if (!sendWorker({ ...command, id })) complete(false);
    });
  return {
    async setModel({ provider, modelId, thinking }: ModelSwitch) {
      if (!(await call({ type: "set_model", provider, modelId }))) return false;
      return thinking === undefined || call({ type: "set_thinking_level", level: thinking });
    },
    isSettling: () => state.confirming === true || state.agentSettled || state.resolved || state.stopping === true,
    isIdle: () => state.waitingForChildren === true,
    steer(message: string): Promise<boolean> {
      if (state.agentSettled || state.confirming || state.resolved || state.stopping) return Promise.resolve(false);
      const id = `${promptRequestId}-steer-${++request}`;
      return new Promise<boolean>((resolve) => {
        const complete = (accepted: boolean) => {
          if (!pending.delete(id)) return;
          clearTimeout(timer);
          resolve(accepted);
          if (state.resolved || state.stopping) return;
          if (accepted) {
            // Preflight can answer after an older run's settlement but before
            // the new turn starts. Wait for that continuation's own settlement.
            state.pendingAgentSettled = false;
          } else if (pending.size === 0 && state.pendingAgentSettled) {
            state.pendingAgentSettled = false;
            settleDeferred();
          }
        };
        const timer = setTimeout(() => {
          appendBoundedStderr(result, `[pi-subagent] Steering acknowledgment timed out: ${id}\n`);
          complete(false);
        }, timeoutMs);
        pending.set(id, complete);
        if (!sendWorker({ id, type: "prompt", message })) complete(false);
      });
    },
  };
}

/** Interpret run boundaries and semantic activity independently of JSONL framing. */
export function createProtocolHandler(options: ProtocolOptions): (line: string) => void {
  const { state, result, promptRequestId, emitUpdate, stopChild, doResolve, forceStopAndSettle } = options;
  // One bounded digest per active nested call, not a retained serialized tree.
  const nestedSignatures = new Map<string, string>();
  return (line: string) => {
    if (state.resolved) return;
    const event = parseWorkerEvent(line);
    if (!event) return;

    if (event.type === "subagent_background" && Number.isSafeInteger(event.running) && Number(event.running) >= 0) {
      state.backgroundJobs = Number(event.running);
      return;
    }
    if (event.type === "turn_start" || event.type === "user_steer") {
      state.confirming = false;
      result.idle = false;
      state.waitingForChildren = false;
      options.onWaitingForChildren?.(false);
      state.pendingAgentSettled = false;
    }

    if (isLeadMessageEvent(event) || (event.type === "user_steer" && typeof event.message === "string")) {
      if (state.resolved) return;
      result.lastActionAt = Date.now();
      const reportError = () => appendBoundedStderr(result, "[pi-subagent] Lead message callback failed.\n");
      try {
        // Notifications must not block stream draining, settlement, or subsequent messages.
        const notification = isLeadMessageEvent(event)
          ? options.onLeadMessage?.(event.message)
          : options.onLeadMessage?.(`Direct user input received:\n${event.message}`, "user");
        void Promise.resolve(notification).catch(reportError);
      } catch {
        reportError();
      }
      return;
    }

    if (event?.type === "tool_execution_start" && typeof event.toolCallId === "string") {
      state.activeToolCallIds.add(event.toolCallId);
    } else if (event?.type === "tool_execution_end" && typeof event.toolCallId === "string") {
      state.activeToolCallIds.delete(event.toolCallId);
    }

    if (event.type === "response" && typeof event.id === "string") {
      const command = state.pendingWorkerCommands?.get(event.id);
      if (command && command.type === event.command) {
        if (event.success !== true) {
          const error = typeof event.error === "string" ? event.error : "unknown worker error";
          appendBoundedStderr(result, `[pi-subagent] worker ${command.type} rejected: ${error}\n`);
        }
        command.complete(event.success === true);
        return;
      }
    }

    if (event.type === "response" && event.command === "prompt" && typeof event.id === "string") {
      const complete = state.pendingSteeringRequests?.get(event.id);
      if (complete) {
        if (event.success !== true) {
          const error = typeof event.error === "string" ? event.error : "unknown worker error";
          appendBoundedStderr(result, `[pi-subagent] Steering prompt rejected: ${error}\n`);
        }
        complete(event.success === true);
        return;
      }
    }

    if (event?.type === "response" && event.id === promptRequestId && event.command === "prompt") {
      if (event.success !== true) {
        const message = `Subagent prompt rejected: ${typeof event.error === "string" ? event.error : "unknown worker error"}`;
        state.forcedExitCode = 1;
        result.stopReason = "error";
        result.errorMessage = message;
        appendBoundedStderr(result, `[pi-subagent] ${message}\n`);
        // No agent turn ever started, so there is no buffered semantic
        // output to drain. Kill the rejected worker process tree and settle
        // immediately instead of waiting on slow Windows taskkill/stdio.
        stopChild(true);
        doResolve(1);
      }
      return;
    }

    // agent_end is only a low-level run boundary. Pi may now auto-retry,
    // compact-and-retry, or process a queued continuation. Killing here was
    // the direct cause of the WebSocket failures in the inspected session.
    if (event?.type === "agent_end") {
      result.lastActionAt = Date.now();
      return;
    }

    if (event.type === "agent_settled" || event.type === "finished") {
      if (typeof event.epoch === "number") state.epoch = event.epoch;
      options.onWaitingForChildren?.((state.backgroundJobs ?? 0) > 0);
      if ((state.backgroundJobs ?? 0) > 0 && !result.idle) {
        result.idle = true;
        state.waitingForChildren = true;
        emitUpdate();
        const output = getFinalOutput(result.messages, result.finalOutput) || "(no output)";
        const reportError = () => appendBoundedStderr(result, "[pi-subagent] Idle notification failed.\n");
        try {
          void Promise.resolve(options.onLeadMessage?.(`Idle, waiting for children.\n${output}`)).catch(reportError);
        } catch {
          reportError();
        }
      }
      if ((state.pendingSteeringRequests?.size ?? 0) > 0) {
        // Prompt preflight may still be running in an input hook. Its response
        // determines whether this old settlement is final or a new turn follows.
        state.pendingAgentSettled = true;
        if ((state.backgroundJobs ?? 0) > 0) state.waitingForChildren = true;
        return;
      }
      // Async descendants may wake this idle worker session with a completion.
      // Do not reap the process tree until that continuation has settled too.
      if ((state.backgroundJobs ?? 0) > 0) {
        state.waitingForChildren = true;
        return;
      }
      if (event.type !== "finished" && state.epoch !== undefined && options.confirmIdle) {
        state.confirming = true;
        options.confirmIdle(state.epoch);
        return;
      }
      state.agentSettled = true;
      result.lastActionAt = Date.now();
      if (result.stopReason === "length" && !result.errorMessage) {
        result.errorMessage = "Subagent output was incomplete because the model reached its output limit.";
      }
      const settledCode = state.forcedExitCode ?? (isResultError({ ...result, exitCode: 0 }) ? 1 : 0);
      forceStopAndSettle(settledCode);
      return;
    }

    const previousActionAt = result.lastActionAt;
    if (
      (event.type === "message_end" || event.type === "tool_result_end") &&
      isRecord(event.message) &&
      typeof event.message.toolCallId === "string"
    )
      nestedSignatures.delete(event.message.toolCallId);
    const accepted = processWorkerEvent(event, result);
    if (accepted) {
      // Cancel the startup timer as soon as the subprocess proves it has
      // reached the LLM-call phase. Two conditions qualify:
      //   1. A turn has started (turn_start sets turnInProgress=true).
      //   2. A complete assistant turn has arrived (turns > 0).
      if (!state.receivedFirstEvent && (result.usage.turns > 0 || result.turnInProgress)) {
        state.receivedFirstEvent = true;
        if (state.startupTimer) {
          clearTimeout(state.startupTimer);
          state.startupTimer = undefined;
        }
      }
      // Parallel progress is emitted every second even when nothing changed.
      // Only a changed nested snapshot counts as a new action.
      if (event?.type === "subagent_progress") {
        const signature = createHash("sha256").update(JSON.stringify(event.details)).digest("hex");
        const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
        if (signature === nestedSignatures.get(id)) result.lastActionAt = previousActionAt;
        nestedSignatures.set(id, signature);
      }
      emitUpdate();
    } else if (state.receivedFirstEvent) {
      if (event?.type === "message_update" || event?.type === "tool_execution_update") {
        // Streaming deltas are intentionally not retained in result.messages,
        // but they prove the model/tool is still making real progress.
        result.lastActionAt = Date.now();
      } else if (
        event?.type === "auto_retry_start" ||
        event?.type === "auto_retry_end" ||
        event?.type === "compaction_start" ||
        event?.type === "compaction_end" ||
        event?.type === "summarization_retry_scheduled" ||
        event?.type === "summarization_retry_attempt_start" ||
        event?.type === "summarization_retry_finished"
      ) {
        result.lastActionAt = Date.now();
      }
    }
  };
}
