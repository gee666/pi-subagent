import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { emptyUsage } from "../types.js";
import { savedSessionDir } from "./helpers/saved-session.js";

function hungPiMockOptions(timeoutMs = 50) {
  return {
    startupTimeoutMsOverride: timeoutMs,
    piCommandOverride: {
      command: process.execPath,
      argsPrefix: ["-e", "setInterval(() => {}, 1000)", "--"],
    },
  };
}

describe("runAgent resilience", () => {
  test("returns error result for unknown agent", async () => {
    const { runAgentSubprocess: runAgent } = await import("../runner.js");
    const result = await runAgent({
      cwd: "/tmp",
      agents: [],
      agentName: "nonexistent",
      task: "do something",
      parentDepth: 0,
      parentAgentStack: [],
      maxDepth: 3,
      preventCycles: false,
      makeDetails: (results) => ({
        mode: "single",
        delegationMode: "spawn",
        projectAgentsDir: null,
        results,
        aggregatedUsage: emptyUsage(),
        aggregatedToolCalls: {},
        usageTree: [],
      }),
    });
    assert.equal(result.exitCode, 1);
    assert.ok(result.stderr.includes("nonexistent"));
    assert.ok(result.stderr.includes("Unknown agent"));
  });

  test("resume subprocess that exits without new messages is an error", async (t) => {
    const { runAgentSubprocess: runAgent } = await import("../runner.js");
    const sessionDir = savedSessionDir(t);
    const fakeAgent = {
      name: "fake",
      description: "fake agent",
      systemPrompt: "",
      source: "user" as const,
      filePath: "/fake/agent.md",
    };

    const result = await runAgent({
      piCommandOverride: {
        command: process.execPath,
        argsPrefix: ["-e", "process.exit(0)", "--"],
      },
      cwd: sessionDir,
      agents: [fakeAgent],
      agentName: "fake",
      task: "continue work",
      parentDepth: 0,
      parentAgentStack: [],
      maxDepth: 3,
      preventCycles: false,
      resumeSession: true,
      sessionDir,
      makeDetails: (results) => ({
        mode: "single",
        delegationMode: "spawn",
        projectAgentsDir: null,
        results,
        aggregatedUsage: emptyUsage(),
        aggregatedToolCalls: {},
        usageTree: [],
      }),
    });

    assert.equal(result.exitCode, 1);
    assert.equal(result.stopReason, "error");
    assert.match(result.errorMessage ?? "", /before agent_settled/i);
  });

  test("startup timeout kills a hung process and returns a result", async () => {
    const { runAgentSubprocess: runAgent } = await import("../runner.js");

    const fakeAgent = {
      name: "fake",
      description: "fake agent",
      systemPrompt: "",
      source: "user" as const,
      filePath: "/fake/agent.md",
    };

    const result = await runAgent({
      ...hungPiMockOptions(),
      cwd: "/tmp",
      agents: [fakeAgent],
      agentName: "fake",
      task: "do something",
      parentDepth: 0,
      parentAgentStack: [],
      maxDepth: 3,
      preventCycles: false,
      makeDetails: (results) => ({
        mode: "single",
        delegationMode: "spawn",
        projectAgentsDir: null,
        results,
        aggregatedUsage: emptyUsage(),
        aggregatedToolCalls: {},
        usageTree: [],
      }),
    });

    assert.ok(typeof result.exitCode === "number");
    assert.ok(typeof result.stderr === "string");
    assert.ok(Array.isArray(result.messages));
    assert.ok(result.stderr.includes("startup timeout"));
    assert.equal(result.exitCode, 1);
    assert.equal(result.stopReason, "error");
  });
});
