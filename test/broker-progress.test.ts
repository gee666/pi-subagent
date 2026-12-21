import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { brokerPath, listBrokerJobs, persistBrokerResult } from "../broker/files.js";
import { brokerProgressReader, brokerProgressWriter } from "../broker/progress.js";
import { createRootBroker, shutdownRootBroker } from "../broker/root.js";
import { getActivitySnapshot } from "../extension/activity.js";
import { executeBrokerParallel } from "../extension/broker-execution.js";
import { makeDetailsFactory } from "../extension/details.js";
import { trackProgress } from "../extension/progress.js";
import { clearSessionTasks } from "../extension/runtime.js";
import { shutdownScheduler } from "../extension/scheduler.js";
import { createExtensionState } from "../extension/state.js";
import { createTreeConcurrencyStore } from "../storage/tree-concurrency.js";
import { buildLiveSubagentDetails, emptyUsage, type SingleResult } from "../types.js";
import { hostDouble } from "./helpers/host-double.js";
import { makeRunningResult } from "./helpers/results.js";
import { settingsFixture } from "./helpers/settings.js";

function live(name: string, cost: number, child?: SingleResult) {
  return makeRunningResult({
    name,
    usage: { ...emptyUsage(), cost },
    liveNestedSubagents: child ? { child: buildLiveSubagentDetails("single", "spawn", null, [child]) } : undefined,
  });
}

test("broker progress ignores malformed snapshots, coalesces updates and removes transient files", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const f = settingsFixture();
  const file = join(f.root, "progress.json");
  const writer = brokerProgressWriter(file);
  try {
    const costs: number[] = [];
    const read = brokerProgressReader(file, (result) => costs.push(result.usage.cost));
    writeFileSync(file, "{incomplete");
    read();
    for (const cost of [1, 2, 3]) writer.publish(buildLiveSubagentDetails("single", "spawn", null, [live("A", cost)]));
    t.mock.timers.tick(100);
    read();
    t.mock.timers.tick(100);
    read();
    assert.deepEqual(costs, [3]);
    writer.dispose();
    assert.ok(!existsSync(file));
  } finally {
    f.close();
  }
});

test("a worker sees nested activity and prices for concurrent broker jobs before completion", async () => {
  const f = settingsFixture();
  const store = createTreeConcurrencyStore({ directory: join(f.root, "ledger"), limit: 4 });
  const endpoint = createRootBroker(store);
  // Exercise the real submission and watch paths, driving the mailbox instead of starting child processes.
  await shutdownRootBroker(endpoint);
  const parent = store.enqueue("Parent");
  assert.equal(store.claim(parent), "running");
  store.bindPid(parent, process.pid);
  Object.assign(process.env, {
    PI_SUBAGENT_DEPTH: "1",
    PI_SUBAGENT_BROKER_DIR: endpoint.directory,
    PI_SUBAGENT_BROKER_SECRET: endpoint.secret,
    PI_SUBAGENT_CONCURRENCY_DIR: store.directory,
    PI_SUBAGENT_WORKER_TOKEN: parent,
  });
  const state = createExtensionState(hostDouble<ExtensionAPI>({ getFlag: () => undefined, sendMessage() {} }));
  state.sessionActive = true;
  const ctx = hostDouble<ExtensionContext>({ mode: "tui", hasUI: false });
  const names = ["A", "B"];
  const controller = new AbortController();
  const run = executeBrokerParallel(state, {
    agents: [],
    tasks: names.map((task) => ({ task, agent: "worker" })),
    cwd: f.project,
    sessionDirs: names.map((name) => join(f.root, name)),
    resumeSession: false,
    baseId: 7,
    makeDetails: makeDetailsFactory(null, "spawn"),
    extras: { names, jobId: "launch" },
    onUpdate: trackProgress(state, "launch", 7, ctx),
    signal: controller.signal,
  });
  try {
    const jobs = listBrokerJobs(endpoint);
    assert.equal(jobs.length, 2);
    for (const job of jobs) {
      const writer = brokerProgressWriter(brokerPath(endpoint, "progress", job.id));
      const result = job.name === "A" ? live("A", 1) : live("B", 2, live("C", 4));
      writer.publish(buildLiveSubagentDetails("single", "spawn", null, [result]));
    }
    const timeout = AbortSignal.timeout(3000);
    while (state.activeSubagentUsageSummaries.get("launch")?.costUsd !== 7)
      await delay(20, undefined, { signal: timeout });
    assert.deepEqual(
      getActivitySnapshot(state).map(({ name, topLevelId }) => [name, topLevelId]),
      [
        ["A", 7],
        ["B", 8],
        ["C", 8],
      ],
    );
    for (const job of jobs) persistBrokerResult(endpoint, job.id, { ...live(job.name, 5), exitCode: 0 });
    await run;
    assert.equal(state.activeSubagentUsageSummaries.get("launch")?.costUsd, 10);
    assert.deepEqual(getActivitySnapshot(state), []);
  } finally {
    controller.abort();
    await run;
    clearSessionTasks(state);
    await shutdownScheduler(state);
    f.close();
  }
});
