import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import test from "node:test";

const cli = process.env.WORKER_TEST_CLI || resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const mode = process.env.WORKER_TEST_MODE || "off";
test(`real Pi: nested ${mode} workers report completion and save custom messages`, { timeout: 120000 }, (t) => {
  mkdirSync("tmp", { recursive: true });
  const root = mkdtempSync(resolve("tmp/worker-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".pi", "agents"), { recursive: true }); // Don't inherit checkout agent types.
  const modelExtension = join(root, "worker　model.ts");
  copyFileSync(resolve("test/fixtures/worker-model.ts"), modelExtension);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PI[_-]/.test(key)));
  Object.assign(env, {
    PI_CODING_AGENT_DIR: root,
    PI_REAL_WORKER: "1",
    PI_SUBAGENT_SHELLFOX: mode,
    PI_SUBAGENT_INTELLIGENCE: "false",
    PI_SUBAGENT_STARTUP_TIMEOUT: "30000",
    PI_SUBAGENT_STARTUP_RETRIES: "0",
    PI_OFFLINE: "1",
  });
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "--offline",
      "--no-context-files",
      "--no-mcp",
      "--no-skills",
      "-ne",
      "-e",
      resolve("startup.js"),
      "-e",
      modelExtension,
      "--model",
      "worker-fixture/fixture",
      "--mode",
      "json",
      "--approve",
      "delegate",
    ],
    { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 105000, maxBuffer: 10000000 },
  );
  assert.equal(result.status, 0, `${result.error ?? ""} ${result.stderr} ${result.stdout.slice(-1000)}`);
  const events = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const messages = events.filter((e) => e.type === "message_end").map((e) => e.message);
  const completion = messages.find((m) => m.customType === "subagent_completion");
  assert.ok(completion, `No worker completion: ${result.stderr}\n${result.stdout.slice(-6000)}`);
  assert.match(completion.content, /fixture 1: .*fixture 2:/s, JSON.stringify(completion).slice(0, 1500));
  assert.equal(completion.details.usageSummary.subagentCount, 2);
  const sessions = readdirSync(root, { recursive: true }).filter(
    (f) => f.endsWith(".jsonl") && f.includes("subagents"),
  );
  assert.equal(sessions.length, 2);
  for (const file of sessions) {
    const entries = readFileSync(join(root, file), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(entries.filter((e) => e.customType === "lead_agent_message").length, 1);
    assert.ok(!entries.some((e) => e.message?.role === "user"));
  }
});
