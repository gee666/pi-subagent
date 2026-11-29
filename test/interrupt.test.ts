import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { cachedSchedulerFor, schedulerFor } from "../extension/scheduler.js";
import { killProcessTreeImmediately } from "../runner/launch.js";
import { readWorkerStops } from "../storage/worker-stops.js";
import { readBudget } from "../budget.js";
import { publishCompletion } from "../extension/completion.js";
import { makeResult } from "./helpers/results.js";
import { emptyUsage } from "../types.js";
import { isSubagentDetails } from "../types.js";
import { fakeWorker, interruptFixture as setup } from "./helpers/interrupt.js";
import { gatedRunner, until, assertSuccess } from "./helpers/message-subagent.js";

test("idle Escape stops real running workers and queued work", { timeout: 15000 }, async () => {
  const f = await setup();
  const runner = gatedRunner(f, true);
  f.state.settings = { ...f.state.settings, PI_SUBAGENT_MAX_CONCURRENCY: "1" };
  try {
    const result = await f.launch({
      tasks: [
        { task: "first", max_subagents_allowed: 0 },
        { task: "second", max_subagents_allowed: 0 },
      ],
    });
    assertSuccess(result);
    assert.ok(isSubagentDetails(result.details));
    const names = result.details.results.map((worker) => worker.name!);
    await until(() => runner.runs().length === 1);
    const before = readBudget(f.state.currentBudget!);
    f.escape();
    assert.equal(f.editor.piEscapes, 1, "Pi's own Escape handling still runs");
    assert.equal(f.aborts, 0);
    for (const name of names) assert.ok(readWorkerStops(f.state.currentNamesFile).has(name));
    await until(() => f.state.backgroundJobs.size === 0);
    assert.equal(runner.runs().length, 1, "queued worker must never start");
    assert.equal(f.state.activeSubagents.size, 0);
    assert.deepEqual(readBudget(f.state.currentBudget!), before);
    assert.deepEqual(f.notices, []);
    assert.deepEqual(f.stopReports(), [
      {
        content: [
          "The user pressed Escape and stopped subagent work. These workers are no longer running:",
          `- stopped: ${names[0]}`,
          `- canceled before starting: ${names[1]}`,
          "They will not report results. Use message_agent to resume a direct child if its work is still needed.",
        ].join("\n"),
        display: true,
        options: { triggerTurn: false },
      },
    ]);
    assert.deepEqual(schedulerFor(f.state).snapshot(), []);
  } finally {
    f.emit("session_shutdown");
    await f.close();
  }
});

test("Escape while the main agent runs aborts only the main agent; a later idle Escape stops subagents", async () => {
  const f = await setup(false);
  const runner = gatedRunner(f);
  try {
    const result = await f.launch({ tasks: [{ task: "work", max_subagents_allowed: 0 }] });
    assertSuccess(result);
    await until(() => runner.runs().length === 1);
    const epoch = f.state.interruptEpoch;
    f.escape();
    assert.equal(f.aborts, 1);
    assert.equal(f.editor.piEscapes, 1);
    assert.equal(f.state.backgroundJobs.size, 1);
    assert.equal(f.state.activeSubagents.size, 1);
    assert.equal(f.state.interruptEpoch, epoch);
    assert.equal(readWorkerStops(f.state.currentNamesFile).size, 0);
    assert.deepEqual(f.stopReports(), [], "aborting the main agent reports no stop");
    f.escape();
    assert.equal(f.aborts, 1, "an idle Escape does not abort anything in Pi");
    assert.equal(f.stopReports().length, 1);
    await until(() => f.state.backgroundJobs.size === 0);
    assert.equal(f.state.activeSubagents.size, 0);
  } finally {
    f.emit("session_shutdown");
    await f.close();
  }
});

test(
  "idle Escape kills broker-only detached descendants and cancels queued descendants",
  { timeout: 10000 },
  async () => {
    const f = await setup();
    const processes = [0, 1].map(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: "ignore",
      }),
    );
    const closed = processes.map((process) => once(process, "close"));
    try {
      const store = schedulerFor(f.state).treeStore!;
      const parent = store.enqueue("parent");
      assert.equal(store.claim(parent), "running");
      store.bindPid(parent, processes[0].pid!);
      const child = store.enqueue("detached-child", parent);
      assert.equal(store.claim(child), "running");
      store.bindPid(child, processes[1].pid!);
      const queued = store.enqueue("queued-child", parent);
      assert.equal(f.state.activeSubagents.size, 0);
      assert.equal(f.state.backgroundJobs.size, 0);
      f.escape();
      await Promise.all(closed);
      assert.equal(store.get(queued)?.status, "canceled");
      assert.equal(store.get(child)?.status, "released");
      assert.equal(store.claim(store.enqueue("late-child", parent)), "canceled");
      for (const name of ["parent", "detached-child", "queued-child"])
        assert.ok(readWorkerStops(f.state.currentNamesFile).has(name));
      const [report] = f.stopReports();
      assert.match(
        String(report?.content),
        /- stopped: parent, detached-child\n- canceled before starting: queued-child\n/,
      );
    } finally {
      for (const process of processes) killProcessTreeImmediately(process);
      await Promise.all(closed);
      f.emit("session_shutdown");
      await f.close();
    }
  },
);

for (const alreadySent of [false, true]) {
  test(`idle Escape records pending completions as stopped ${alreadySent ? "after delivery" : "before delivery"}`, async (t) => {
    const f = await setup();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const deliveries: Array<{ trigger?: boolean; display?: boolean; details: unknown }> = [];
    f.state.pi.sendMessage = (message, options) => {
      deliveries.push({ trigger: options?.triggerTurn, display: message.display, details: message.details });
    };
    try {
      for (const exitCode of [0, 130])
        publishCompletion(
          f.state,
          makeResult({
            name: `worker-${exitCode}`,
            exitCode,
            usage: { ...emptyUsage(), cost: 2 },
          }),
          f.state.lifecycleGeneration,
        );
      if (alreadySent) {
        t.mock.timers.tick(0);
        assert.equal(deliveries.length, 2);
        assert.ok(deliveries.every((delivery) => delivery.trigger));
        deliveries.length = 0;
      }
      assert.equal(f.state.pendingCompletionDeliveries.size, 2);
      f.escape();
      t.mock.timers.tick(0);
      assert.equal(deliveries.length, 2, "accounting is replayed once, without a continuation");
      for (const delivery of deliveries) {
        assert.equal(delivery.trigger, false);
        assert.equal(delivery.display, false);
        assert.ok(isSubagentDetails(delivery.details));
        assert.equal(delivery.details.usageSummary?.costUsd, 2);
      }
      assert.equal(f.state.pendingCompletionDeliveries.size, 0);
      assert.equal(f.state.pendingCompletionInterrupts.size, 0);
      assert.equal(cachedSchedulerFor(f.state), undefined);
      publishCompletion(f.state, makeResult({ name: "explicit-new-work" }), f.state.lifecycleGeneration);
      t.mock.timers.tick(0);
      assert.equal(deliveries.at(-1)?.trigger, true, "later explicit work can wake the main agent");
    } finally {
      f.emit("session_shutdown");
      await f.close();
    }
  });
}

test("an aborted run records completions queued for it, visibly and without waking the lead", async (t) => {
  const f = await setup(false);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const deliveries: Array<{ content: unknown; trigger?: boolean; display?: boolean }> = [];
  f.state.pi.sendMessage = (message, options) => {
    deliveries.push({ content: message.content, trigger: options?.triggerTurn, display: message.display });
  };
  try {
    publishCompletion(f.state, makeResult({ name: "queued" }), f.state.lifecycleGeneration);
    t.mock.timers.tick(0);
    publishCompletion(f.state, makeResult({ name: "unsent" }), f.state.lifecycleGeneration);
    assert.equal(deliveries.length, 1);
    f.escape();
    assert.equal(deliveries.length, 2, "only the completion Pi dropped is replayed");
    assert.equal(deliveries[1].content, deliveries[0].content);
    assert.equal(deliveries[1].trigger, false);
    assert.equal(deliveries[1].display, true);
    assert.equal(f.state.pendingCompletionDeliveries.size, 1);
    t.mock.timers.tick(0);
    assert.equal(deliveries.at(-1)?.trigger, true, "completions arriving after the abort still wake the lead");
  } finally {
    f.emit("session_shutdown");
    await f.close();
  }
});

test("Escape that belongs to bash mode, a running command, or a busy session stops no subagents", async () => {
  const f = await setup();
  const kills = fakeWorker(f);
  try {
    f.editor.setText("  !ls");
    f.escape();
    assert.equal(kills(), 0);
    f.editor.setText("");
    f.event("user_bash", { type: "user_bash", command: "sleep 9", excludeFromContext: false, cwd: f.project });
    f.escape();
    assert.equal(kills(), 0, "Escape cancels the running command only");
    f.setIdle(false);
    f.entries.push({
      type: "message",
      id: "bash",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "bashExecution",
        command: "sleep 9",
        output: "",
        exitCode: undefined,
        cancelled: true,
        truncated: false,
        timestamp: Date.now(),
      },
    });
    f.editor.escape();
    assert.equal(kills(), 0, "compaction, retries, and runs are not idle");
    f.setIdle(true);
    f.escape();
    assert.equal(kills(), 1, "a finished command no longer owns Escape");
    assert.equal(f.editor.piEscapes, 4);
  } finally {
    f.emit("session_shutdown");
    await f.close();
  }
});

test("only the interactive root installs the editor hook", async () => {
  for (const variant of ["rpc", "nested"] as const) {
    const f = await setup(true, variant === "rpc" ? "rpc" : "tui");
    try {
      if (variant === "nested") {
        f.state.currentDepth = 1;
        f.editor.ui.setEditorComponent(undefined);
        f.emit("session_start");
      }
      const kills = fakeWorker(f);
      if (variant === "rpc") f.editor.escape();
      else assert.throws(() => f.editor.escape(), /no editor installed/);
      assert.equal(kills(), 0);
    } finally {
      f.emit("session_shutdown");
      await f.close();
    }
  }
});

test("late settlement from interrupted work cannot wake the main agent", async (t) => {
  const f = await setup();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const epoch = f.state.interruptEpoch;
  const options: unknown[] = [];
  f.state.pi.sendMessage = (_message, delivery) => {
    options.push(delivery);
  };
  try {
    f.state.pendingResumePlans = [];
    f.state.pendingInteractiveResumePrompt = "Resuming 1 subagent...";
    f.escape();
    assert.equal(f.state.pendingInteractiveResumePrompt, null);
    publishCompletion(f.state, makeResult(), f.state.lifecycleGeneration, undefined, undefined, epoch);
    t.mock.timers.tick(0);
    assert.deepEqual(options, [{ triggerTurn: false }]);
    assert.equal(f.state.pendingCompletionDeliveries.size, 0);
  } finally {
    f.emit("session_shutdown");
    await f.close();
  }
});
