import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { runAgentSubprocess } from "../runner.js";
import { buildSubagentDetails, type SingleResult } from "../types.js";
import type { AgentConfig } from "../agents.js";

const makeDetails = (results: SingleResult[]) => buildSubagentDetails("single", "spawn", null, results);

const fakeAgent: AgentConfig = {
  name: "test-agent",
  description: "test",
  systemPrompt: "hello",
  source: "user",
  filePath: "/fake",
};

/**
 * Mock pi process: collects the first two worker lines received on stdin, echoes
 * them back inside an assistant message, then ends the agent.
 */
const echoWorkerScript = `
const received = [];
let buf = "";
function finish() {
  const msg = {
    role: "assistant",
    content: [{ type: "text", text: JSON.stringify(received) }],
    stopReason: "stop",
    timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
  };
  process.stdout.write(JSON.stringify({ type: "message_end", message: msg }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_end", willRetry: false }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
}
process.stdin.on("data", (d) => {
  buf += d.toString();
  const lines = buf.split("\\n");
  buf = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const command = JSON.parse(line);
    if (command.type !== "prompt") continue;
    received.push(line);
    process.stdout.write(JSON.stringify({ type: "response", command: "prompt", id: command.id, success: true }) + "\\n");
    if (received.length === 2) finish();
  }
});
`;

describe("subagent steering handle worker transport", () => {
  test("the initial task precedes steering sent immediately by onHandle", async () => {
    let steering: Promise<boolean | void> | undefined;
    const result = await runAgentSubprocess({
      cwd: process.cwd(),
      agents: [fakeAgent],
      agentName: "test-agent",
      task: "test task",
      parentDepth: 0,
      parentAgentStack: [],
      maxDepth: 3,
      preventCycles: false,
      makeDetails,
      piCommandOverride: {
        command: process.execPath,
        argsPrefix: ["-e", echoWorkerScript, "--"],
      },
      onHandle: (handle) => {
        steering = Promise.resolve(handle.steer("steer me"));
      },
    });

    assert.ok(steering, "expected a steering delivery request");
    assert.equal(await steering, true, "the mock must acknowledge steering before settlement");
    assert.doesNotMatch(result.stderr, /Steering acknowledgment timed out|Steering prompt rejected/);
    assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
    const assistant = result.messages.find((message) => message.role === "assistant");
    assert.ok(assistant, "expected the mock to echo an assistant message");
    assert.ok(Array.isArray(assistant.content), "expected assistant content blocks");
    const text: unknown = assistant.content[0];
    assert.ok(text !== null && typeof text === "object" && "type" in text && text.type === "text");
    assert.ok("text" in text && typeof text.text === "string", "expected echoed worker commands as text");
    const lines: unknown = JSON.parse(text.text);
    assert.ok(Array.isArray(lines), "expected an array of worker lines");
    const received = lines.map((line: unknown) => {
      assert.ok(typeof line === "string");
      const command: unknown = JSON.parse(line);
      assert.ok(command !== null && typeof command === "object" && !Array.isArray(command));
      return command;
    });

    assert.equal(received.length, 2);
    const [task, steer] = received;
    assert.ok("task" in task && task.task === true && "message" in task && String(task.message).includes("test task"));
    assert.ok("message" in steer && steer.message === "steer me" && !("task" in steer));
  });
});
