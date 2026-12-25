import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { runAttempt } from "../runner/attempt.js";
import { makeRunningResult } from "./helpers/results.js";
import type { RunningSubagentHandle } from "../runner/options.js";
import { buildSubagentDetails } from "../types.js";

/** A real Pi worker with a fixture model, returned once its first turn has started. */
async function startWorker(t: TestContext, task: string, steeringTimeoutMsOverride?: number) {
  const root = mkdtempSync(resolve("tmp/worker-steering-"));
  const previous = { ...process.env };
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    process.env = previous;
    rmSync(root, { recursive: true, force: true });
  });
  Object.assign(process.env, {
    PI_CODING_AGENT_DIR: root,
    PI_REAL_WORKER: "1",
    PI_SUBAGENT_SHELLFOX: "off",
    FIXTURE_DELAY: "300",
    PI_OFFLINE: "1",
  });
  const result = makeRunningResult();
  let handle: RunningSubagentHandle | undefined;
  let started: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const done = runAttempt(
    {
      cwd: root,
      agents: [],
      agentName: "test",
      task,
      steeringTimeoutMsOverride,
      parentDepth: 0,
      parentAgentStack: [],
      maxDepth: 1,
      preventCycles: false,
      settings: {},
      signal: controller.signal,
      startupTimeoutMsOverride: 15000,
      piCommandOverride: {
        command: process.execPath,
        argsPrefix: [resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js")],
      },
      onHandle(value) {
        handle = value;
      },
      makeDetails: (results) => buildSubagentDetails("single", "spawn", null, results),
    },
    result,
    [
      "--offline",
      "-ne",
      "-e",
      resolve("startup.js"),
      "-e",
      resolve("test/fixtures/worker-model.ts"),
      "--model",
      "worker-fixture/fixture",
      "--no-mcp",
      "--no-context-files",
      "--approve",
    ],
    task,
    0,
    () => {
      if (result.turnInProgress) started?.();
    },
  );
  await Promise.race([ready, done]);
  assert.ok(handle && result.turnInProgress, result.stderr);
  return { handle, result, done };
}

test("Pi confirms steering, switches models and drains the custom continuation", { timeout: 30000 }, async (t) => {
  const { handle, result, done } = await startWorker(t, "first");
  assert.equal(await handle.setModel?.({ provider: "worker-fixture", modelId: "missing" }), false);
  assert.equal(await handle.setModel?.({ provider: "worker-fixture", modelId: "fixture", thinking: "off" }), true);
  assert.equal(await handle.steer("second"), true);
  assert.equal((await done).exitCode, 0, result.stderr);
  const messages = result.messages.filter((m) => m.role === "custom");
  assert.deepEqual(
    messages.map((m) => "customType" in m && m.customType),
    ["lead_agent_message", "lead_agent_message"],
  );
  assert.match(JSON.stringify(result.messages.at(-1)), /second/);
  assert.equal(result.usage.turns, 2);
});

test("steering is confirmed while a tool call outlasts the acknowledgment timeout", { timeout: 30000 }, async (t) => {
  const { handle, result, done } = await startWorker(t, "slow tool", 1000);
  while (!result.messages.some((m) => m.role === "assistant")) await delay(20);
  assert.equal(await handle.steer("second"), true, result.stderr);
  assert.equal(result.usage.turns, 1, "confirmed before the tool call ended");
  assert.equal((await done).exitCode, 0, result.stderr);
  assert.equal(JSON.stringify(result.messages).split("Message from lead agent:\\nsecond").length, 2, "delivered once");
  assert.equal(result.usage.turns, 2);
});
