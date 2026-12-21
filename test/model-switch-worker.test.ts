import assert from "node:assert/strict";
import { test } from "node:test";
import { protocol } from "./helpers/steering-protocol.js";

test("a live model switch waits for Pi to accept the model, then the thinking level", async (t) => {
  const p = protocol(t);
  const switched = p.handle.setModel!({ provider: "anthropic", modelId: "claude-sonnet-5-5", thinking: "low" });
  await Promise.resolve();
  assert.deepEqual(p.sent, [
    { type: "set_model", provider: "anthropic", modelId: "claude-sonnet-5-5", id: p.sent[0].id },
  ]);
  p.response(p.sent[0].id, true, "prompt");
  await Promise.resolve();
  assert.equal(p.sent.length, 1, "a response for another command type does not count");
  p.response(p.sent[0].id, true, "set_model");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(p.sent[1], { type: "set_thinking_level", level: "low", id: p.sent[1].id });
  p.response(p.sent[1].id, true, "set_thinking_level");
  assert.equal(await switched, true);
  assert.equal(p.state.pendingWorkerCommands!.size, 0);
});

test("a rejected or unanswered model switch reports false and skips the thinking level", async (t) => {
  const rejected = protocol(t);
  const first = rejected.handle.setModel!({ provider: "anthropic", modelId: "missing", thinking: "low" });
  rejected.response(rejected.sent[0].id, false, "set_model");
  assert.equal(await first, false);
  assert.equal(rejected.sent.length, 1);
  assert.match(rejected.result.stderr, /worker set_model rejected/);

  const silent = protocol(t, 20);
  assert.equal(await silent.handle.setModel!({ provider: "anthropic", modelId: "claude-sonnet-5-5" }), false);
  assert.match(silent.result.stderr, /worker set_model acknowledgment timed out/);
});
