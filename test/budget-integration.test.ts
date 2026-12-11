import { anyModelRegistry } from "./helpers/tool-context.js";
import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createExtensionHarness, customEntry, hostDouble, model } from "./helpers/extension.js";
import { SubagentParams } from "../extension/schemas.js";
import { isRecord } from "../extension/contracts.js";
import { findPersistedBudget, readBudget, SUBAGENT_BUDGET_CUSTOM_TYPE, type SubagentBudget } from "../budget.js";
import { readNamesRegistry, SUBAGENT_NAMES_CUSTOM_TYPE } from "../names.js";
import { simulatedTreeWorker } from "./helpers/tree-concurrency.js";

function workspace(): string {
  fs.mkdirSync(path.join(process.cwd(), "tmp"), { recursive: true });
  return fs.mkdtempSync(path.join(process.cwd(), "tmp", "budget-integration-"));
}

async function withSetup(
  run: (dir: string, log: string, parent: ReturnType<typeof simulatedTreeWorker>) => Promise<void>,
) {
  const dir = workspace();
  const parent = simulatedTreeWorker(path.join(dir, "concurrency"));
  const log = path.join(dir, "launches.jsonl");
  const variables: Record<string, string> = {
    PI_SUBAGENT_INTELLIGENCE: "false",
    PI_SUBAGENT_MAX_TOTAL_AGENTS: "5",
    PI_SUBAGENT_DEPTH: "0",
    ...parent.env,
    PI_SUBAGENT_STACK: "[]",
    PI_SUBAGENT_BUDGET_DIR: "",
    PI_SUBAGENT_CONFIRM_PROJECT_AGENTS: "false",
    PI_SUBAGENT_PI_COMMAND: process.execPath,
    PI_SUBAGENT_DISABLE_RESUME: "true",
  };
  const script = path.join(dir, "fake-pi.cjs");
  fs.writeFileSync(
    script,
    `
    const fs = require('node:fs');
    const path = require('node:path');
    const readline = require('node:readline');
    const args = process.argv;
    const session = args[args.indexOf('--session-dir') + 1];
    readline.createInterface({ input: process.stdin }).on('line', (line) => {
      const request = JSON.parse(line);
      if (request.type !== 'prompt') return;
      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ prompt: request.message, budget: process.env.PI_SUBAGENT_BUDGET_DIR, args }) + '\\n');
      fs.mkdirSync(session, { recursive: true });
      fs.writeFileSync(path.join(session, 'session.jsonl'), JSON.stringify({ type: 'session', id: 'fake' }) + '\\n');
      console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' } }));
      console.log(JSON.stringify({ type: 'agent_settled' }));
    });
  `,
  );
  variables.PI_SUBAGENT_PI_ARGS_PREFIX = JSON.stringify([script]);
  const previous = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]));
  Object.assign(process.env, variables);
  const agents = path.join(dir, ".pi", "agents");
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(
    path.join(agents, "worker.md"),
    "---\nname: budget-worker\ndescription: Test worker\n---\nDo the work.\n",
  );
  try {
    await run(dir, log, parent);
  } finally {
    await parent.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function harness(dir: string, id: string, budget?: SubagentBudget, entries?: SessionEntry[]) {
  const host = createExtensionHarness();
  const saved = entries ?? [
    customEntry(SUBAGENT_NAMES_CUSTOM_TYPE, { namesFile: path.join(dir, "names.json"), ownerId: id }),
  ];
  if (budget) saved.push(customEntry(SUBAGENT_BUDGET_CUSTOM_TYPE, budget));
  const ctx = host.makeCtx(saved, {
    cwd: dir,
    hasUI: false,
    isProjectTrusted: () => true,
    model: model("test", "model"),
    modelRegistry: anyModelRegistry(),
    sessionManager: hostDouble<ExtensionContext["sessionManager"]>({
      getEntries: () => saved,
      getBranch: () => saved,
      getLeafId: () => null,
      getSessionId: () => id,
      getSessionDir: () => path.join(dir, "sessions", id),
    }),
  });
  await host.emit("session_start", { reason: "startup" }, ctx);
  return {
    tools: host.tools,
    tool: host.tool,
    ctx,
    entries: saved,
    async [Symbol.asyncDispose]() {
      await host.emit("session_shutdown", {}, ctx);
    },
    call: (name: string, id: string, args: unknown) => host.callAndWait(name, id, args, ctx),
    async prompt(): Promise<string> {
      const results = await host.emit("before_agent_start", { systemPrompt: "base" }, ctx);
      const result = results.at(-1);
      assert.ok(isRecord(result) && typeof result.systemPrompt === "string");
      return result.systemPrompt;
    },
  };
}

function persistedBudget(entries: SessionEntry[]): SubagentBudget {
  const budget = findPersistedBudget(entries);
  assert.ok(budget);
  return budget;
}

function task(max_subagents_allowed: number) {
  return { agent: "budget-worker", task: "work", max_subagents_allowed };
}

function calls(log: string): Array<{ prompt: string; budget: string; args: string[] }> {
  if (!fs.existsSync(log)) return [];
  return fs
    .readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const value: unknown = JSON.parse(line);
      assert.ok(isRecord(value) && typeof value.prompt === "string" && typeof value.budget === "string");
      assert.ok(Array.isArray(value.args) && value.args.every((arg: unknown) => typeof arg === "string"));
      return { prompt: value.prompt, budget: value.budget, args: value.args };
    });
}

function lastCall(log: string) {
  const call = calls(log).at(-1);
  assert.ok(call);
  return call;
}

describe("budget tool integration", () => {
  test("resume guidance does not impose follow-up size or cost restrictions", async () => {
    await withSetup(async (dir) => {
      await using root = await harness(dir, "root");
      const description = root.tool("message_agent").description;
      assert.match(
        description,
        /saved context\. Subagents launched with an intelligence preset follow its current settings/,
      );
      for (const text of [description, await root.prompt()]) {
        assert.doesNotMatch(
          text,
          /substantial follow-up|Resumes still cost money|Do small edits|same efficiency and delegation-allowance rules|Access to names does not justify/,
        );
      }
    });
  });

  test("hides large main-agent allowances but shows small and delegated allowances", async () => {
    await withSetup(async (dir) => {
      process.env.PI_SUBAGENT_MAX_TOTAL_AGENTS = "1000";
      await using main = await harness(dir, "main");
      assert.doesNotMatch(await main.prompt(), /\b1000\b/);
      const rejected = await main.call("subagents", "too-large", { tasks: [task(1000)] });
      assert.equal(rejected.isError, true);
      assert.doesNotMatch(rejected.content[0].text, /\b1000\b/);
      const budget = persistedBudget(main.entries);
      assert.equal(readBudget(budget).remaining, 1000);
      process.env.PI_SUBAGENT_DEPTH = "1";
      await using child = await harness(dir, "child", budget);
      assert.match(await child.prompt(), /launch at most 1000 more/);
      process.env.PI_SUBAGENT_DEPTH = "0";
      process.env.PI_SUBAGENT_MAX_TOTAL_AGENTS = "29";
      await using small = await harness(dir, "small");
      assert.match(await small.prompt(), /launch at most 29 more/);
    });
  });

  test("requires an allowance and rejects an oversized batch before starting or naming workers", async () => {
    await withSetup(async (dir, log) => {
      await using h = await harness(dir, "root");
      // Main agents get the shared task fields plus an optional worker cwd.
      const schema = JSON.parse(JSON.stringify(h.tool("subagents").parameters)).properties.tasks.items;
      const shared = Object.keys(SubagentParams.properties.tasks.items.properties);
      assert.deepEqual(Object.keys(schema.properties).sort(), [...shared, "cwd"].sort());
      assert.ok(schema.required.includes("max_subagents_allowed"));
      assert.equal(schema.properties.max_subagents_allowed.minimum, 0);
      assert.equal(schema.properties.max_subagents_allowed.maximum, Number.MAX_SAFE_INTEGER - 1);
      assert.equal(Object.hasOwn(schema.properties, "max_agents_in_branch"), false);
      // The real host rejects malformed arguments before invoking execute.
      await assert.rejects(
        h.call("subagents", "missing", { tasks: [{ agent: "budget-worker", task: "work" }] }),
        /Expected required property/,
      );
      await assert.rejects(
        h.call("subagents", "negative", { tasks: [task(-1)] }),
        /Expected integer to be greater or equal to 0/,
      );
      await assert.rejects(
        h.call("subagents", "overflow", { tasks: [task(Number.MAX_SAFE_INTEGER)] }),
        /Expected integer to be less or equal to/,
      );
      const rejected = await h.call("subagents", "too-large", { tasks: [task(3), task(2)] });
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, /needs 7 slots.*has 5 slots left/);
      assert.equal(readBudget(persistedBudget(h.entries)).remaining, 5);
      assert.equal(calls(log).length, 0);
      assert.equal(fs.existsSync(path.join(dir, "names.json")), false);
    });
  });

  test("preserves branch budgets through nested calls, owned resumes, foreign-owner rejection, and reloads", async () => {
    await withSetup(async (dir, log, parent) => {
      await using root = await harness(dir, "root");
      const result = await root.call("subagents", "first", { tasks: [task(2), task(1)] });
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      const [a, b] = result.details.results;
      assert.ok(a.budget && b.budget && a.name);
      assert.notEqual(a.budget.directory, b.budget.directory);
      const rootBudget = persistedBudget(root.entries);
      assert.equal(readBudget(rootBudget).remaining, 0);
      assert.equal(readBudget(a.budget).remaining, 2);
      assert.equal(readBudget(b.budget).remaining, 1);
      for (const record of calls(log)) {
        assert.match(
          record.prompt,
          /You may launch (?:at most 2 more subagents|one subagent and resume it as often as needed)/,
        );
        const remaining = readBudget({ directory: record.budget }).remaining;
        assert.match(
          record.prompt,
          remaining === 1 ? /You may launch one subagent and resume it as often as needed\./ : /max_subagents_allowed/,
        );
        assert.ok([a.budget.directory, b.budget.directory].includes(record.budget));
      }
      assert.deepEqual(readNamesRegistry(path.join(dir, "names.json")).agents[a.name].budget, a.budget);

      process.env.PI_SUBAGENT_DEPTH = "1";
      process.env.PI_SUBAGENT_BUDGET_DIR = a.budget.directory;
      await using branch = await harness(dir, "branch");
      process.env.PI_SUBAGENT_BUDGET_DIR = "";
      assert.deepEqual(findPersistedBudget(branch.entries), a.budget);
      const tooLarge = await branch.call("subagents", "too-large", { tasks: [task(2)] });
      assert.equal(tooLarge.isError, true);
      assert.match(tooLarge.content[0].text, /needs 3 slots.*has 2 slots left/);
      const leaves = await branch.call("subagents", "leaves", { tasks: [task(0), task(0)] });
      assert.notEqual(leaves.isError, true, JSON.stringify(leaves.content));
      assert.equal(parent.store.get(parent.token)?.status, "running");
      assert.equal(parent.store.snapshot().filter((entry) => entry.parentToken === parent.token).length, 2);
      assert.equal(parent.store.getLimit(), 50);
      assert.equal(readBudget(a.budget).remaining, 0);
      assert.equal(readBudget(b.budget).remaining, 1);
      assert.equal(readBudget(rootBudget).remaining, 0);
      process.env.PI_SUBAGENT_DEPTH = "0";

      const resumed = await root.call("message_agent", "resume", {
        name: a.name,
        message: "continue",
      });
      assert.notEqual(resumed.isError, true, JSON.stringify(resumed.content));
      assert.deepEqual(resumed.details.results[0].budget, a.budget);
      assert.equal(lastCall(log).prompt, "continue");
      assert.doesNotMatch(lastCall(log).prompt, /Set max_subagents_allowed on each task/);
      assert.equal(readBudget(rootBudget).remaining, 0);

      // A branch cannot resume a sibling owned by the root.
      const beforeForeign = calls(log).length;
      const foreign = await branch.call("message_agent", "fork", {
        name: b.name,
        message: "follow up",
      });
      assert.equal(foreign.isError, true);
      assert.match(foreign.content[0].text, /direct children/);
      assert.equal(calls(log).length, beforeForeign);
      assert.equal(readBudget(b.budget).remaining, 1);

      process.env.PI_SUBAGENT_MAX_TOTAL_AGENTS = "500";
      await using reloaded = await harness(dir, "new-session-id", undefined, [...root.entries]);
      const denied = await reloaded.call("subagents", "another", { tasks: [task(0)] });
      assert.equal(denied.isError, true);
      assert.match(denied.content[0].text, /has 0 slots left/);
      assert.equal(readBudget(persistedBudget(reloaded.entries)).limit, 5);
    });
  });

  test("optional resume overrides persist, preserve unique names, and reject unaffordable increases", async () => {
    await withSetup(async (dir, log) => {
      await using root = await harness(dir, "root");
      const result = await root.call("subagents", "first", { tasks: [task(1)] });
      const worker = result.details.results[0];
      assert.ok(worker.budget && worker.name);
      const parentBudget = persistedBudget(root.entries);
      const resume = (id: string, max_subagents_allowed?: number) =>
        root.call("message_agent", id, {
          name: worker.name,
          message: "continue",
          ...(max_subagents_allowed === undefined ? {} : { max_subagents_allowed }),
        });
      const raised = await resume("raise", 3);
      assert.notEqual(raised.isError, true, JSON.stringify(raised.content));
      assert.equal(readBudget(parentBudget).remaining, 1);
      assert.equal(readBudget(worker.budget).remaining, 3);
      assert.equal(lastCall(log).prompt, "continue");
      assert.notEqual((await resume("unchanged")).isError, true);
      assert.equal(readBudget(worker.budget).remaining, 3);
      assert.notEqual((await resume("lower", 0)).isError, true);
      assert.equal(readBudget(worker.budget).remaining, 0);
      assert.doesNotMatch(lastCall(log).prompt, /You cannot launch subagents|max_subagents_allowed/);
      assert.equal(readBudget(parentBudget).remaining, 1);
      assert.notEqual((await resume("restore", 3)).isError, true);
      assert.equal(readBudget(parentBudget).remaining, 1);
      const before = calls(log).length;
      const denied = await resume("too-large", 5);
      assert.equal(denied.isError, true);
      assert.match(denied.content[0].text, /needs 2 extra slots/);
      assert.equal(calls(log).length, before);
      assert.equal(readBudget(worker.budget).remaining, 3);
      assert.equal(readBudget(parentBudget).remaining, 1);
      await assert.rejects(resume("invalid", -1), /Invalid tool arguments:[\s\S]*\/max_subagents_allowed/);
      await assert.rejects(
        resume("overflow", Number.MAX_SAFE_INTEGER),
        /Invalid tool arguments:[\s\S]*\/max_subagents_allowed/,
      );
      assert.equal(calls(log).length, before);
      assert.equal(Object.keys(readNamesRegistry(path.join(dir, "names.json")).agents).length, 1);
      await using reloaded = await harness(dir, "reloaded", undefined, [...root.entries]);
      const continued = await reloaded.call("message_agent", "after-reload", {
        name: worker.name,
        message: "continue",
      });
      assert.notEqual(continued.isError, true, JSON.stringify(continued.content));
      assert.equal(readBudget(worker.budget).remaining, 3);
    });
  });

  test("budgets apply to named workers even when new launches are exhausted", async () => {
    await withSetup(async (dir, log) => {
      process.env.PI_SUBAGENT_MAX_TOTAL_AGENTS = "1";
      await using h = await harness(dir, "root");
      assert.ok(h.tools.has("message_agent"));
      const result = await h.call("subagents", "one", { tasks: [task(0)] });
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      assert.ok(result.details.results[0].budget);
      assert.ok(result.details.results[0].name);
      const denied = await h.call("subagents", "two", { tasks: [task(0)] });
      assert.equal(denied.isError, true);
      assert.equal(calls(log).length, 1);
      assert.doesNotMatch(lastCall(log).prompt, /You cannot launch subagents|max_subagents_allowed/);
    });
  });
});
