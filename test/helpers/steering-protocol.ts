import type { TestContext } from "node:test";
import type { AttemptState } from "../../runner/attempt-state.js";
import { createProtocolHandler, createSteeringHandle } from "../../runner/protocol.js";
import { makeRunningResult } from "./results.js";

/** One attempt's protocol handler and steering handle, with captured worker writes. */
export function protocol(t: TestContext, timeoutMs = 1000, writeSucceeds = true) {
  const state: AttemptState = {
    resolved: false,
    receivedFirstEvent: true,
    agentSettled: false,
    startupTimedOut: false,
    wasAborted: false,
    activeToolCallIds: new Set(),
  };
  const result = makeRunningResult();
  const sent: Record<string, unknown>[] = [];
  let stopped = 0;
  const line = createProtocolHandler({
    state,
    result,
    promptRequestId: "initial",
    emitUpdate() {},
    stopChild() {},
    doResolve() {},
    forceStopAndSettle() {
      stopped++;
    },
  });
  const event = (value: Record<string, unknown>) => line(JSON.stringify(value));
  const handle = createSteeringHandle({
    state,
    result,
    promptRequestId: "initial",
    timeoutMs,
    settleDeferred: () => event({ type: "agent_settled" }),
    sendWorker(command) {
      sent.push(command);
      return writeSucceeds;
    },
  });
  t.after(() => {
    state.stopping = true;
    for (const complete of state.pendingSteeringRequests!.values()) complete(false);
  });
  const response = (id: unknown, success: boolean, command = "prompt") =>
    event({ type: "response", id, command, success, error: "Cannot submit a prompt while compaction is in progress." });
  return { state, result, sent, event, handle, response, stopped: () => stopped };
}
