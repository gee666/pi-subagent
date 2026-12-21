import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { allocateSubagentNames } from "../names.js";
import {
  canonicalAgentName,
  claimMainAgentName,
  findMainAgent,
  listMainAgents,
  pickupState,
  postExternalMessage,
  releaseMainAgent,
  takeExternalMessages,
} from "../storage/agent-directory.js";
import { AGENT_NAMES } from "../agent-names.js";
import { localPathFrom, machineEnv } from "../storage/machine-env.js";
import { createExtensionHarness, hostDouble } from "./helpers/extension.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("main agent names are unique per machine and avoid every live delegation tree", async () => {
  const dir = tempDir("pi-subagent-agents-");
  try {
    const treeFile = path.join(dir, "tree", "subagent-names.json");
    const [child] = await allocateSubagentNames(treeFile, "owner", [{ agent: "w", task: "t", sessionDir: "/s" }]);
    const first = await claimMainAgentName(dir, { sessionId: "a", cwd: "/a", namesFile: treeFile, status: "idle" });
    assert.notEqual(first.name.toLowerCase(), child.toLowerCase(), "a main agent never takes its own child's name");
    const taken = await claimMainAgentName(dir, { preferred: first.name, sessionId: "b", cwd: "/b", status: "idle" });
    assert.notEqual(taken.name, first.name, "a live agent keeps its name");
    assert.notEqual(taken.name.toLowerCase(), child.toLowerCase(), "names held by live trees stay reserved");
    const reclaimed = await claimMainAgentName(dir, {
      preferred: first.name,
      sessionId: "a",
      cwd: "/a",
      status: "idle",
    });
    assert.equal(reclaimed.name, first.name, "the same session reclaims its persisted name");

    // Subagents of any tree avoid live main agents' names.
    const otherTree = path.join(dir, "other", "subagent-names.json");
    const names = await allocateSubagentNames(
      otherTree,
      "o",
      Array.from({ length: 50 }, (_, index) => ({ agent: "w", task: String(index), sessionDir: `/s/${index}` })),
      dir,
    );
    const held = new Set([first.name, taken.name, child].map((name) => name.toLowerCase()));
    assert.equal(names.filter((name) => held.has(name.toLowerCase())).length, 0);

    releaseMainAgent(dir, first);
    assert.equal(findMainAgent(dir, first.name), undefined);
    assert.deepEqual(
      listMainAgents(dir).map((record) => record.name),
      [taken.name],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dead or reused pids are not live, and messages for another session are rejected", async () => {
  const dir = tempDir("pi-subagent-agents-");
  try {
    const live = await claimMainAgentName(dir, { sessionId: "live", cwd: "/live", status: "running" });
    const ghostName = AGENT_NAMES.find((name) => name !== live.name);
    assert.ok(ghostName);
    const ghostFile = path.join(dir, "agents", `${encodeURIComponent(ghostName.toLowerCase())}.json`);
    fs.writeFileSync(ghostFile, JSON.stringify({ ...live, name: ghostName, pid: 2 ** 22 + 12345, sessionId: "dead" }));
    assert.deepEqual(
      listMainAgents(dir).map((record) => record.name),
      [live.name],
    );
    if (fs.existsSync(`/proc/${process.pid}/stat`)) {
      // Same pid, different process start time: a reused pid.
      fs.writeFileSync(ghostFile, JSON.stringify({ ...live, name: ghostName, pidStart: "0", sessionId: "reused" }));
      assert.equal(findMainAgent(dir, ghostName), undefined);
    }
    await claimMainAgentName(dir, { sessionId: "other", cwd: "/o", status: "idle" });
    assert.equal(fs.existsSync(ghostFile), false, "claims prune stale records under the lock");

    const stale = postExternalMessage(
      dir,
      { ...live, sessionId: "previous-holder" },
      { from: "X", fromCwd: "/x", message: "old" },
    );
    const first = postExternalMessage(dir, live, { from: "Y", fromCwd: "/y", message: "first" });
    postExternalMessage(dir, live, { from: "Z", fromCwd: "/z", message: "second" });
    assert.equal(pickupState(first), "pending");
    assert.deepEqual(
      takeExternalMessages(dir, live).map((message) => message.message),
      ["first", "second"],
    );
    assert.equal(pickupState(first), "delivered");
    assert.equal(pickupState(stale), "rejected", "the sender learns a message reached the wrong session");
    assert.deepEqual(takeExternalMessages(dir, live), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("persisted names outside the pool are ignored and unsafe directories are refused", async () => {
  const dir = tempDir("pi-subagent-agents-");
  try {
    const record = await claimMainAgentName(dir, { preferred: "..", sessionId: "s", cwd: "/s", status: "idle" });
    assert.equal(canonicalAgentName(record.name), record.name);
    const reclaimed = await claimMainAgentName(dir, {
      preferred: record.name.toUpperCase(),
      sessionId: "s",
      cwd: "/s",
      status: "idle",
    });
    assert.equal(reclaimed.name, record.name, "persisted names match case-insensitively");
    const link = path.join(dir, "link");
    fs.symlinkSync(tempDir("pi-subagent-target-"), link);
    await assert.rejects(
      claimMainAgentName(link, { sessionId: "s", cwd: "/s", status: "idle" }),
      /not a real directory/,
    );
    fs.rmSync(fs.realpathSync(link), { recursive: true, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agents from another OS environment are live by heartbeat and keep their names reserved", async () => {
  const dir = tempDir("pi-subagent-agents-");
  try {
    const own = await claimMainAgentName(dir, { sessionId: "own", cwd: "/own", status: "idle" });
    const write = (name: string, updatedAt: number) => {
      const file = path.join(dir, "agents", `${encodeURIComponent(name.toLowerCase())}.json`);
      // A Windows pid means nothing here, so only the heartbeat counts.
      fs.writeFileSync(file, JSON.stringify({ ...own, name, host: "win32:other", pid: 1, sessionId: name, updatedAt }));
      return file;
    };
    const [fresh, sleeping, gone] = AGENT_NAMES.filter((name) => name !== own.name);
    write(fresh, Date.now());
    write(sleeping, Date.now() - 10 * 60_000);
    const goneFile = write(gone, Date.now() - 2 * 60 * 60_000);
    assert.deepEqual(
      listMainAgents(dir)
        .map((record) => record.name)
        .sort(),
      [fresh, own.name].sort(),
    );
    const next = await claimMainAgentName(dir, { preferred: sleeping, sessionId: "new", cwd: "/n", status: "idle" });
    assert.notEqual(next.name, sleeping, "a sleeping agent's name stays reserved");
    assert.equal(fs.existsSync(goneFile), false, "long-silent foreign records are pruned");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("paths recorded by WSL and Windows are translated for the other side", () => {
  const env = machineEnv();
  if (process.platform === "win32") {
    assert.equal(localPathFrom("/mnt/c/Users/a/x.json", {}), "C:\\Users\\a\\x.json");
    assert.equal(
      localPathFrom("/home/a/x.json", { wslDistro: "Debian" }),
      "\\\\wsl.localhost\\Debian\\home\\a\\x.json",
    );
  } else if (env.wslDistro) {
    assert.equal(localPathFrom("C:\\Users\\a\\x.json", {}), "/mnt/c/Users/a/x.json");
    assert.equal(localPathFrom(`\\\\wsl.localhost\\${env.wslDistro}\\home\\a\\x.json`, {}), "/home/a/x.json");
    assert.equal(localPathFrom("/home/a/x.json", { wslDistro: `${env.wslDistro}-other` }), undefined);
  } else {
    assert.equal(localPathFrom("/home/a/x.json", {}), "/home/a/x.json");
    assert.equal(localPathFrom("C:\\Users\\a\\x.json", {}), undefined);
  }
});

function mainContext(
  host: ReturnType<typeof createExtensionHarness>,
  sessionId: string,
  cwd: string,
): ExtensionContext {
  const base = host.makeCtx([]);
  return host.makeCtx([], {
    cwd,
    sessionManager: hostDouble<ExtensionContext["sessionManager"]>({
      getLeafId: () => null,
      getBranch: () => [],
      getEntries: () => [],
      getSessionId: () => sessionId,
      getSessionFile: () => undefined,
      getSessionDir: () => base.sessionManager.getSessionDir(),
      getHeader: () => null,
    }),
  });
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((part) => part.text ?? "").join("\n");
}

test(
  "main agents discover each other and message_agent steers or wakes an external agent",
  { timeout: 15000 },
  async () => {
    const cwdA = tempDir("pi-subagent-a-");
    const cwdB = tempDir("pi-subagent-b-");
    const alice = createExtensionHarness();
    const bob = createExtensionHarness();
    const ctxA = mainContext(alice, "session-alice", cwdA);
    const ctxB = mainContext(bob, "session-bob", cwdB);
    try {
      await alice.emit("session_start", {}, ctxA);
      await bob.emit("session_start", {}, ctxB);
      const discover = await alice.tool("discover_external_agents").execute("d1", { query: path.basename(cwdB) }, ctxA);
      const match = /^- (\S+) \(idle\): (.+)$/m.exec(text(discover));
      assert.ok(match, text(discover));
      const [, bobName, bobCwd] = match;
      assert.equal(bobCwd, cwdB);
      assert.doesNotMatch(text(discover), new RegExp(cwdA), "an agent never lists itself");
      const empty = await alice.tool("discover_external_agents").execute("d2", { query: "no-such-agent-cwd" }, ctxA);
      assert.match(text(empty), /0 external agents.*page 1 of 1\.\n\(none\)/);

      const sent = await alice.call("message_agent", "m1", { name: bobName, message: "I am using port 3000." }, ctxA);
      assert.equal(sent.isError, false, text(sent));
      assert.match(text(sent), /delivered to external agent .*woken from idle/);
      const delivered = bob.calls.sentMessages.find(({ message }) =>
        String(message.content).includes("I am using port 3000."),
      );
      assert.ok(delivered, "the recipient receives the message");
      assert.equal(delivered.message.customType, "external_agent_message");
      assert.deepEqual(delivered.options, { deliverAs: "steer", triggerTurn: true });
      assert.match(String(delivered.message.content), /^Message from external agent "\S+" \(cwd: .+\):/);

      const prompt = await alice.emit("before_agent_start", {}, ctxA);
      assert.match(JSON.stringify(prompt), /discover_external_agents/);

      const budgeted = await alice.call(
        "message_agent",
        "m2",
        { name: bobName, message: "hi", max_subagents_allowed: 1 },
        ctxA,
      );
      assert.equal(budgeted.isError, true);
      assert.match(text(budgeted), /applies only to your own subagents/);

      await bob.emit("session_shutdown", {}, ctxB);
      const afterQuit = await alice.call("message_agent", "m3", { name: bobName, message: "still there?" }, ctxA);
      assert.equal(afterQuit.isError, true, "a released name is no longer an external recipient");
    } finally {
      await alice.emit("session_shutdown", {}, ctxA);
      await bob.emit("session_shutdown", {}, ctxB);
      fs.rmSync(cwdA, { recursive: true, force: true });
      fs.rmSync(cwdB, { recursive: true, force: true });
    }
  },
);

test("subagents neither hold machine-wide names nor see external agents", async () => {
  const previous = process.env.PI_SUBAGENT_DEPTH;
  process.env.PI_SUBAGENT_DEPTH = "1";
  try {
    const worker = createExtensionHarness();
    const ctx = worker.makeCtx([]);
    await worker.emit("session_start", {}, ctx);
    assert.equal(worker.tools.has("discover_external_agents"), false);
    const prompt = await worker.emit("before_agent_start", {}, ctx);
    assert.doesNotMatch(JSON.stringify(prompt), /External agents/);
    await worker.emit("session_shutdown", {}, ctx);
  } finally {
    if (previous === undefined) delete process.env.PI_SUBAGENT_DEPTH;
    else process.env.PI_SUBAGENT_DEPTH = previous;
  }
});
