import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import test from "node:test";
import { openWorkerChannel, channelPath } from "../runner/channel.js";
import { createProtocolHandler } from "../runner/protocol.js";
import { makeRunningResult } from "./helpers/results.js";
import type { AttemptState } from "../runner/attempt-state.js";

test("only the authenticated worker receives queued instructions or publishes events", { timeout: 5000 }, async (t) => {
  const events: string[] = [];
  const pids: number[] = [];
  const channel = openWorkerChannel(
    (line) => events.push(line),
    (pid) => pids.push(pid),
    (error) => assert.fail(error),
  );
  t.after(() => channel.close());
  channel.send({ type: "prompt", message: "private" });
  const path = channelPath(channel.env.PI_SUBAGENT_CHANNEL);
  const wrong = connect(path);
  wrong.write(JSON.stringify({ key: "wrong", pid: 42 }) + '\n{"type":"agent_settled"}\n');
  await once(wrong, "close");
  assert.equal(wrong.bytesRead, 0);
  const worker = connect(path);
  worker.write(JSON.stringify({ key: channel.env.PI_SUBAGENT_KEY, pid: process.pid }) + '\n{"type":"turn_start"}\n');
  const [line] = await once(worker, "data");
  assert.equal(JSON.parse(line.toString()).message, "private");
  assert.deepEqual(events, ['{"type":"turn_start"}']);
  assert.deepEqual(pids, [process.pid]);
  worker.destroy();
});

test("a user turn invalidates pending exit and informs the immediate parent once", () => {
  const state: AttemptState = {
    resolved: false,
    receivedFirstEvent: true,
    agentSettled: false,
    startupTimedOut: false,
    wasAborted: false,
    activeToolCallIds: new Set(),
  };
  const notices: unknown[] = [];
  const epochs: number[] = [];
  let stopped = 0;
  const dispatch = createProtocolHandler({
    state,
    result: makeRunningResult(),
    promptRequestId: "first",
    onLeadMessage: (message, source) => {
      notices.push({ message, source });
    },
    confirmIdle: (epoch) => epochs.push(epoch),
    emitUpdate() {},
    stopChild() {},
    doResolve() {},
    forceStopAndSettle() {
      stopped++;
    },
  });
  const emit = (type: string, fields: object = {}) => dispatch(JSON.stringify({ type, ...fields }));
  emit("agent_settled", { epoch: 1 });
  assert.equal(state.confirming, true);
  emit("user_steer", { message: "change it" });
  assert.equal(state.confirming, false);
  emit("turn_start");
  emit("agent_settled", { epoch: 3 });
  assert.equal(stopped, 0);
  emit("finished");
  assert.deepEqual(epochs, [1, 3]);
  assert.equal(stopped, 1);
  assert.deepEqual(notices, [{ message: "Direct user input received:\nchange it", source: "user" }]);
});
