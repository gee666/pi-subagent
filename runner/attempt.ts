import { WorkerProcess } from "./worker-process.js";
import { openWorkerChannel } from "./channel.js";
import { StringDecoder } from "node:string_decoder";
import { isResultError, type SingleResult } from "../types.js";
import { attemptEnvironment } from "./attempt-env.js";
import { AttemptParking } from "./attempt-parking.js";
import {
  configuredNonNegativeInt,
  SIGKILL_TIMEOUT_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
  SUBAGENT_STARTUP_TIMEOUT_ENV,
} from "./constants.js";
import { appendBoundedStderr } from "./result.js";
import { createProtocolHandler, createSteeringHandle } from "./protocol.js";
import type { AttemptState } from "./attempt-state.js";
import type { RunAgentOptions } from "./options.js";

/** Spawn, supervise, and drain one child. Startup retry policy belongs to single.ts. */
export async function runAttempt(
  opts: RunAgentOptions,
  result: SingleResult,
  piArgs: string[],
  prompt: string,
  attempt: number,
  emitUpdate: () => void,
): Promise<{ exitCode: number; startupTimedOut: boolean; wasAborted: boolean; parked?: boolean }> {
  const { startupTimeoutMsOverride, terminationTimeoutMsOverride, signal } = opts;
  const state: AttemptState = {
    resolved: false,
    receivedFirstEvent: false,
    agentSettled: false,
    startupTimedOut: false,
    wasAborted: false,
    activeToolCallIds: new Set(),
    pendingSteeringRequests: new Map(),
  };
  try {
    if (opts.treeAdmission) await opts.treeAdmission.ensure(signal);
    signal?.throwIfAborted();
  } catch (error) {
    // Closing a paused worker's tab cancels its admission directly.
    if (signal?.aborted || (result.parked && opts.treeAdmission?.canceled))
      return { exitCode: 130, startupTimedOut: false, wasAborted: true };
    throw error;
  }
  if (result.parked) {
    result.parked = false;
    result.idle = false;
    emitUpdate();
  }
  let parked = false;
  const exitCode = await new Promise<number>((resolve) => {
    const proc = new WorkerProcess(opts);
    let abortHandler: (() => void) | undefined;
    const promptRequestId = `pi-subagent-${process.pid}-${Date.now()}-${attempt}`;
    const failPendingSteering = () => {
      for (const complete of state.pendingSteeringRequests!.values()) complete(false);
      for (const { complete } of [...(state.pendingWorkerCommands?.values() ?? [])]) complete(false);
    };

    const startupTimeoutMs =
      startupTimeoutMsOverride ??
      configuredNonNegativeInt(SUBAGENT_STARTUP_TIMEOUT_ENV, DEFAULT_STARTUP_TIMEOUT_MS, false, opts.settings);

    const doResolve = (code: number) => {
      if (state.resolved || (parking.requested && !parking.exited)) return;
      parking.dispose();
      state.resolved = true;
      failPendingSteering();
      if (state.startupTimer) {
        clearTimeout(state.startupTimer);
        state.startupTimer = undefined;
      }
      if (state.killTimer) {
        clearTimeout(state.killTimer);
        state.killTimer = undefined;
      }
      if (signal && abortHandler) signal.removeEventListener("abort", abortHandler);
      channel.close();
      proc.dispose();
      resolve(code);
    };

    const stopChild = (force: boolean) => proc.stop(force);
    const forceStopAndSettle = (settleCode = state.forcedExitCode ?? 1, immediately = false) => {
      state.stopping = true;
      failPendingSteering();
      if (immediately || !state.agentSettled || state.epoch === undefined) proc.stop(false, immediately);
      if (state.killTimer) clearTimeout(state.killTimer);
      state.killTimer = setTimeout(() => {
        if (state.resolved) return;
        stopChild(true);
        // Never depend exclusively on a close event from a wedged child.
        doResolve(settleCode);
      }, terminationTimeoutMsOverride ?? SIGKILL_TIMEOUT_MS);
    };

    const parking = new AttemptParking(opts, state, proc, result);
    const flushLine = createProtocolHandler({
      state,
      result,
      promptRequestId,
      onLeadMessage: opts.onLeadMessage,
      confirmIdle: (epoch) => channel.send({ type: "finish", epoch }),
      onWaitingForChildren: (waiting) => parking.waiting(waiting, () => forceStopAndSettle(1, true)),
      emitUpdate,
      stopChild,
      doResolve,
      forceStopAndSettle,
    });

    if (startupTimeoutMs > 0) {
      state.startupTimer = setTimeout(() => {
        if (state.resolved || state.receivedFirstEvent) return;
        state.startupTimedOut = true;
        const message = `Subagent startup timeout: no model turn after ${startupTimeoutMs}ms.`;
        state.forcedExitCode = 1;
        result.stopReason = "error";
        result.errorMessage = message;
        appendBoundedStderr(result, `\n[pi-subagent] Killed: ${message}`);
        forceStopAndSettle();
      }, startupTimeoutMs);
    }

    const stderrDecoder = new StringDecoder("utf8");
    const diagnostic = (chunk: Buffer) => appendBoundedStderr(result, stderrDecoder.write(chunk));
    const classifyUnexpectedExit = (code: number | null, exitSignal: NodeJS.Signals | null): number => {
      if (state.forcedExitCode !== undefined) return state.forcedExitCode;
      // Some launchers translate our expected SIGTERM into code 143. After
      // agent_settled, only the model result determines success.
      if (state.agentSettled) return isResultError({ ...result, exitCode: 0 }) ? 1 : 0;

      const message = exitSignal
        ? `Subagent process exited from signal ${exitSignal} before agent_settled.`
        : `Subagent process exited with code ${code ?? "null"} before agent_settled.`;
      result.stopReason = "error";
      result.errorMessage = message;
      appendBoundedStderr(result, `[pi-subagent] ${message}\n`);
      return code !== null && code !== 0 ? code : 1;
    };

    const bind = (pid: number) => {
      if (proc.pid || state.resolved) return;
      proc.pid = pid;
      try {
        if (opts.treeAdmission && !opts.treeAdmission.bindPid(pid)) {
          state.wasAborted = true;
          state.forcedExitCode = 130;
          forceStopAndSettle(130, true);
        }
      } catch (error) {
        result.stopReason = "error";
        result.errorMessage = `Global worker admission failed: ${error instanceof Error ? error.message : String(error)}`;
        state.forcedExitCode = 1;
        forceStopAndSettle(1, true);
      }
    };
    const channel = openWorkerChannel(flushLine, bind, (error) => {
      if (state.resolved || state.stopping) return;
      result.errorMessage = `Worker channel failed: ${error.message}`;
      result.stopReason = "error";
      state.forcedExitCode = 1;
      forceStopAndSettle(1);
    });
    const failed = (err: unknown) => {
      if (state.resolved) return;
      if (!proc.pid) opts.treeAdmission?.release();
      if (state.wasAborted) return doResolve(130);
      const message = err instanceof Error ? err.message : String(err);
      appendBoundedStderr(result, `Spawn error: ${message}`);
      result.stopReason = "error";
      result.errorMessage = `Failed to spawn pi process: ${message}`;
      doResolve(1);
    };
    void proc
      .launch(
        piArgs,
        { ...attemptEnvironment(opts, result), ...channel.env },
        {
          bind,
          diagnostic,
          error: failed,
          close(code, signal) {
            appendBoundedStderr(result, stderrDecoder.end());
            if (!state.resolved) doResolve(classifyUnexpectedExit(code, signal));
          },
          exit(code, signal) {
            parked = parking.confirmExit();
            if (state.resolved || state.stopping) return;
            if (code === 130) state.wasAborted = true;
            forceStopAndSettle(classifyUnexpectedExit(code, signal));
          },
        },
      )
      .catch(failed);
    if (signal) {
      abortHandler = () => {
        state.wasAborted = true;
        state.forcedExitCode = 130;
        forceStopAndSettle();
      };
      if (signal.aborted) abortHandler();
      else signal.addEventListener("abort", abortHandler, { once: true });
    }

    // Queue the task before exposing a handle that can receive immediate steering.
    if (!state.stopping) channel.send({ id: promptRequestId, type: "prompt", message: prompt, task: true });
    try {
      const handle = {
        ...createSteeringHandle({
          state,
          result,
          promptRequestId,
          sendWorker: channel.send,
          timeoutMs: opts.steeringTimeoutMsOverride,
          settleDeferred: () => flushLine(JSON.stringify({ type: "agent_settled" })),
        }),
        park: () => parking.park(),
        kill: () => {
          if (state.resolved) return;
          state.wasAborted = true;
          state.forcedExitCode = 130;
          forceStopAndSettle(130, true);
        },
      };
      parking.register(handle);
      opts.onHandle?.(handle);
    } catch (error) {
      state.forcedExitCode = 1;
      result.stopReason = "error";
      result.errorMessage = `Subagent handle callback failed: ${error instanceof Error ? error.message : String(error)}`;
      forceStopAndSettle(1);
    }
  });
  return { exitCode, startupTimedOut: state.startupTimedOut, wasAborted: state.wasAborted, parked };
}
