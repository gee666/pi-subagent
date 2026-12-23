import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createRootBroker, shutdownRootBroker } from "../broker/root.js";
import { runAgentSubprocess } from "../runner/single.js";
import { WorkerScheduler } from "../runner/worker-scheduler.js";
import { createTreeConcurrencyStore } from "../storage/tree-concurrency.js";
import { buildSubagentDetails } from "../types.js";
import { until } from "./helpers/message-subagent.js";

const agent = { name: "worker", description: "test", systemPrompt: "", source: "builtin" as const, filePath: "" };
const busy = `setInterval(() => console.log(JSON.stringify({ type: "turn_start" })), 20)`;

test("a crashed parent takes its running and queued children with it", { timeout: 15000 }, async (t) => {
  fs.mkdirSync("tmp", { recursive: true });
  const root = fs.mkdtempSync(path.resolve("tmp/parent-crash-"));
  const store = createTreeConcurrencyStore({ directory: path.join(root, "ledger"), limit: 3 });
  const endpoint = createRootBroker(store);
  const scheduler = new WorkerScheduler(3, { store, root: true, brokerEndpoint: endpoint });
  const jobs = ["running", "queued"].map((name, taskIndex) => ({
    ownerId: "owner",
    toolCallId: "nested",
    taskIndex,
    name,
    agents: [agent],
    task: { agent: "worker", task: name },
    cwd: root,
    settings: {
      PI_SUBAGENT_PI_COMMAND: process.execPath,
      PI_SUBAGENT_PI_ARGS_PREFIX: JSON.stringify(["-e", busy, "--"]),
    },
    projectTrusted: true,
    parentDepth: 1,
    maxDepth: 5,
    parentAgentStack: [],
    preventCycles: false,
    sessionDir: path.join(root, name),
    sessionRoot: root,
    namesFile: "",
    resumeSession: false,
  }));
  // Only the owner's own process may submit nested work.
  const delegate = `
    import { submitBrokerJob } from ${JSON.stringify(pathToFileURL(path.resolve("broker/files.ts")).href)};
    ${busy};
    const ownerToken = process.env.PI_SUBAGENT_WORKER_TOKEN;
    process.stdin.once("data", () => {
      for (const job of ${JSON.stringify(jobs)}) submitBrokerJob(${JSON.stringify(endpoint)}, { ...job, ownerToken });
    });
  `;
  const start = (name: string, argsPrefix: string[]) =>
    scheduler.schedule(name, (signal, treeAdmission) =>
      runAgentSubprocess({
        cwd: root,
        agents: [agent],
        agentName: "worker",
        subagentName: name,
        task: name,
        parentDepth: 0,
        maxDepth: 5,
        parentAgentStack: [],
        preventCycles: false,
        makeDetails: (results) => buildSubagentDetails("single", "spawn", null, results),
        signal,
        treeAdmission,
        piCommandOverride: { command: process.execPath, argsPrefix },
      }),
    );
  const parent = start("parent", ["--import", "tsx/esm", "--input-type=module", "-e", delegate, "--"]);
  const sibling = start("sibling", ["-e", busy, "--"]);
  t.after(async () => {
    scheduler.shutdown();
    await Promise.allSettled([parent.promise, sibling.promise]);
    await shutdownRootBroker(endpoint);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const entry = (name: string) => store.snapshot().find((candidate) => candidate.name === name)!;
  await until(() => !!entry("parent").pid && !!entry("sibling").pid);
  // The root broker runs nested workers, so nothing of the parent survives to stop them.
  await until(() => !!entry("running")?.pid && entry("queued")?.status === "queued");

  process.kill(entry("parent").pid!, "SIGKILL");
  const result = await parent.promise;
  assert.equal(result.stopReason, "error", "a crash is a failure, not a stop");
  assert.match(result.errorMessage ?? "", /exited from signal SIGKILL/);
  await until(() => entry("running").status === "released");
  assert.equal(store.isProcessAlive(entry("running")), false);
  assert.equal(entry("queued").status, "canceled");
  assert.equal(entry("queued").pid, undefined);
  assert.equal(store.isProcessAlive(entry("sibling")), true, "other branches keep running");
});
