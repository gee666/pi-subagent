import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { runAttempt } from "../runner/attempt.js";
import { makeRunningResult } from "./helpers/results.js";
import type { RunningSubagentHandle } from "../runner/options.js";
import { buildSubagentDetails } from "../types.js";

test("Pi confirms steering, switches models and drains the custom continuation", { timeout: 30000 }, async (t) => {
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
      task: "first",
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
    "first",
    0,
    () => {
      if (result.turnInProgress) started?.();
    },
  );
  await Promise.race([ready, done]);
  assert.ok(handle && result.turnInProgress, result.stderr);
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
