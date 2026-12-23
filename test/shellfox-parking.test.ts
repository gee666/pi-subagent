import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { createRootBroker, shutdownRootBroker } from "../broker/root.js";
import { runAgentSubprocess } from "../runner/single.js";
import { WorkerScheduler } from "../runner/worker-scheduler.js";
import { createTreeConcurrencyStore } from "../storage/tree-concurrency.js";
import { buildSubagentDetails } from "../types.js";
import { until } from "./helpers/message-subagent.js";
import { fakeShellfox, mainTab } from "./helpers/shellfox.js";

const agent = { name: "worker", description: "test", systemPrompt: "", source: "builtin" as const, filePath: "" };

/** Worker A waits for a child until the file `resume` exists. Worker B ends when the file `finish` exists. */
const workerScript = (root: string, sessionDir: string) => `
  const fs = require('node:fs'), root = ${JSON.stringify(root)}, sessionDir = ${JSON.stringify(sessionDir)};
  const socket = require('node:net').connect(process.env.PI_SUBAGENT_CHANNEL.replace(/^@/, String.fromCharCode(0)));
  const emit = event => socket.write(JSON.stringify(event) + String.fromCharCode(10));
  const parent = process.argv.includes('--session-dir'), resumed = process.argv.includes('--session');
  const done = () => {
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' } });
    emit({ type: 'agent_settled', epoch: 1 });
  };
  fs.appendFileSync(root + '/runs', JSON.stringify({ parent, pid: process.pid, tab: process.env.SHELLFOX_TERMINAL_MARKER }) + String.fromCharCode(10));
  emit({ key: process.env.PI_SUBAGENT_KEY, pid: process.pid });
  socket.on('data', data => { if (data.includes('finish')) socket.end(JSON.stringify({ type: 'finished' }) + String.fromCharCode(10)); });
  socket.on('close', () => process.exit());
  if (parent && !resumed) {
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(sessionDir + '/s.jsonl', JSON.stringify({ type: 'session', id: 'saved', cwd: root }) + String.fromCharCode(10));
    emit({ type: 'subagent_background', running: 1 });
    done();
  } else {
    const timer = setInterval(() => {
      if (!parent && !fs.existsSync(root + '/finish')) return;
      clearInterval(timer);
      emit({ type: 'subagent_background', running: 0 });
      emit({ type: 'turn_start' });
      done();
    }, 10);
  }
`;

async function pausedParent(t: TestContext) {
  // Hooks run in registration order: stop the workers before the fake host's files go.
  let shutdown = async () => {};
  t.after(() => shutdown());
  const host = fakeShellfox(t);
  const root = host.dir;
  const sessionDir = path.join(root, "session");
  const store = createTreeConcurrencyStore({ directory: path.join(root, "ledger"), limit: 1 });
  const brokerEndpoint = createRootBroker(store);
  const main = new WorkerScheduler(1, { store, root: true, brokerEndpoint });
  const start = (scheduler: WorkerScheduler, name: string, options: { sessionDir?: string } = {}) =>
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
        settings: { PI_SUBAGENT_SHELLFOX: "required" },
        signal,
        treeAdmission,
        piCommandOverride: { command: process.execPath, argsPrefix: ["-e", workerScript(root, sessionDir), "--"] },
        ...options,
      }),
    );
  const a = start(main, "A", { sessionDir });
  const token = store.snapshot()[0].token;
  await until(() => host.tabs().length === 1);
  const nested = new WorkerScheduler(1, { store, parentToken: token, brokerEndpoint });
  const b = start(nested, "B");
  await until(() => host.tabs().length === 2);
  shutdown = async () => {
    nested.shutdown();
    main.shutdown();
    await Promise.allSettled([a.promise, b.promise]);
    await shutdownRootBroker(brokerEndpoint);
  };
  const tab = (name: string) => host.tabs().find((candidate) => candidate.title === name)!;
  const runs = (): Array<{ parent: boolean; pid: number; tab: string }> =>
    fs
      .readFileSync(path.join(root, "runs"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  await until(() => runs().length === 2);
  assert.equal(store.get(token)?.status, "waking", "a paused worker holds no slot");
  assert.equal(tab("A").parent, mainTab);
  assert.equal(tab("B").parent, tab("A").id, "the child opens under its paused parent");
  assert.ok(host.open(tab("A").id));
  return { host, root, store, token, main, a, b, tab, runs };
}

const posix = { skip: process.platform === "win32", timeout: 20000 };

test("a paused worker resumes in its own tab, and finished workers leave none", posix, async (t) => {
  const { host, root, a, b, tab, runs } = await pausedParent(t);
  fs.writeFileSync(path.join(root, "finish"), "");
  assert.equal((await b.promise).exitCode, 0);
  assert.equal((await a.promise).exitCode, 0);
  await until(() => !host.open(tab("A").id) && !host.open(tab("B").id));
  assert.equal(host.tabs().length, 2);
  assert.deepEqual(
    runs().map((run) => run.tab),
    [tab("A").id, tab("B").id, tab("A").id],
  );
  assert.ok(!host.calls().includes('"close"'));
});

for (const how of ["stopping the worker", "closing its tab by hand"]) {
  test(`${how} while it is paused ends it and its children`, posix, async (t) => {
    const { host, store, main, a, b, tab } = await pausedParent(t);
    if (how === "stopping the worker") main.stop("A");
    else spawnSync(path.join(host.dir, "shellfox"), ["terminals", "close", "--json", tab("A").id, "--yes"]);
    const [parent, child] = await Promise.allSettled([a.promise, b.promise]);
    assert.ok(parent.status === "fulfilled");
    assert.equal(parent.value.exitCode, 130);
    assert.ok(child.status === "rejected" || child.value.exitCode === 130);
    await until(() => !host.open(tab("A").id) && !host.open(tab("B").id));
    assert.equal(host.tabs().length, 2, "nothing starts again");
    assert.deepEqual(
      store.snapshot().filter((entry) => store.isProcessAlive(entry)),
      [],
    );
  });
}
