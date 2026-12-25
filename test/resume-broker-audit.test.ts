import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { restoreBrokerJobs } from "../extension/broker-jobs.js";
import { schedulerFor } from "../extension/scheduler.js";
import { BROKER_DIR_ENV, BROKER_SECRET_ENV } from "../broker/contracts.js";
import { persistBrokerResult, submitBrokerJob } from "../broker/files.js";
import { shutdownRootBroker } from "../broker/root.js";
import { WORKER_TOKEN_ENV } from "../runner/tree-admission.js";
import { customEntry, messageEntry } from "./helpers/extension.js";
import { fixture, until } from "./helpers/message-subagent.js";
import { makeResult } from "./helpers/results.js";

test("completion on an abandoned branch cannot suppress durable broker replay on the current branch", async () => {
  const f = await fixture();
  const scheduler = schedulerFor(f.state),
    endpoint = scheduler.brokerEndpoint!,
    store = scheduler.treeStore!;
  const parent = store.enqueue("Parent");
  assert.equal(store.claim(parent), "running");
  store.bindPid(parent, process.pid);
  const keys = [BROKER_DIR_ENV, BROKER_SECRET_ENV, WORKER_TOKEN_ENV];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    [BROKER_DIR_ENV]: endpoint.directory,
    [BROKER_SECRET_ENV]: endpoint.secret,
    [WORKER_TOKEN_ENV]: parent,
  });
  try {
    const receipt = submitBrokerJob(endpoint, {
      ownerToken: parent,
      ownerId: f.state.currentOwnerId,
      toolCallId: "saved-launch",
      taskIndex: 0,
      name: f.name,
      agents: [],
      task: { agent: "worker", task: "finished child" },
      cwd: f.ctx.cwd,
      projectTrusted: true,
      parentDepth: 1,
      maxDepth: 3,
      parentAgentStack: [],
      preventCycles: false,
      budget: f.budget,
      sessionDir: f.sessionDir,
      sessionRoot: f.state.currentSubagentSessionRoot,
      namesFile: f.state.currentNamesFile,
      resumeSession: true,
    });
    persistBrokerResult(endpoint, receipt.id, makeResult({ name: f.name, finalOutput: "saved child result" }));
    const branch: SessionEntry[] = [customEntry("current-branch-head", {})];
    const abandonedCompletion = messageEntry(
      {
        role: "custom",
        customType: "subagent_completion",
        content: "answer on abandoned branch",
        display: true,
        details: { brokerJobId: receipt.id },
        timestamp: Date.now(),
      },
      "abandoned-completion",
    );
    const ctx = {
      ...f.ctx,
      mode: "rpc",
      ui: { setStatus: () => {} },
      sessionManager: {
        getEntries: () => [...branch, abandonedCompletion],
        getLeafId: () => branch.at(-1)!.id,
        getBranch: () => branch,
        getSessionFile: () => undefined,
      },
    } as unknown as ExtensionContext;
    const sent: Array<Parameters<ExtensionAPI["sendMessage"]>[0]> = [];
    f.state.pi.sendMessage = (message) => {
      sent.push(message);
    };
    f.state.currentDepth = 1;
    f.state.latestSessionCtx = ctx;
    restoreBrokerJobs(f.state, ctx);
    await until(() => sent.length === 1);
    assert.equal(Reflect.get(sent[0].details!, "brokerJobId"), receipt.id);
    assert.match(JSON.stringify(sent[0].content), /saved child result/);
    assert.equal(store.snapshot().filter((entry) => entry.name === f.name).length, 1, "replay never relaunches work");
    branch.push(messageEntry(abandonedCompletion.message, "current-completion"));
    f.state.backgroundJobs.clear();
    restoreBrokerJobs(f.state, ctx);
    assert.equal(f.state.backgroundJobs.size, 0, "only persisted context on the active branch dedupes replay");
  } finally {
    await shutdownRootBroker(endpoint);
    f.state.currentDepth = 0;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await f.close();
  }
});
