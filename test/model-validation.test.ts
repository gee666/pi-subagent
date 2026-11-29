import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { findPersistedBudget, readBudget } from "../budget.js";
import { SUBAGENT_NAMES_CUSTOM_TYPE } from "../names.js";
import { describeModelProblem, findModelProblem } from "../extension/model-validation.js";
import { createExtensionHarness, customEntry, hostDouble, model } from "./helpers/extension.js";
import { fixture, text } from "./helpers/message-subagent.js";

const known = [
  ["anthropic", "claude-haiku-5-5"],
  ["anthropic", "claude-sonnet-5-5"],
  ["anthropic", "claude-opus-5-5"],
  ["openrouter/team", "openai/gpt-6"],
  ["parent", "live"],
] as const;

function registry(): ExtensionContext["modelRegistry"] {
  const models = known.map(([provider, id]) => model(provider, id));
  return hostDouble<ExtensionContext["modelRegistry"]>({
    find: (provider, id) => models.find((entry) => entry.provider === provider && entry.id === id),
    getAll: () => models,
  });
}

test("unknown models of known providers are found, with the closest spelling", () => {
  const models = registry();
  const typo = findModelProblem(models, { provider: "anthropic", model: "claude-sonet-5-5" });
  assert.deepEqual(typo, {
    model: "anthropic/claude-sonet-5-5",
    suggestion: "claude-sonnet-5-5",
    unknownProvider: false,
  });
  assert.equal(
    describeModelProblem(typo),
    'unknown model anthropic/claude-sonet-5-5. Did you mean "claude-sonnet-5-5"?',
  );
  assert.deepEqual(findModelProblem(models, { model: "anthropic/claude-sonet-5-5" }), typo, "saved provider/id form");
  assert.deepEqual(findModelProblem(models, { provider: "antropic", model: "claude-opus-5-5" }), {
    model: "antropic/claude-opus-5-5",
    suggestion: "anthropic",
    unknownProvider: true,
  });
  assert.equal(findModelProblem(models, { provider: "anthropic", model: "anthropic/claude-opus-5-5" }), undefined);
  assert.equal(findModelProblem(models, { model: "openrouter/team/openai/gpt-6" }), undefined, "slashes in both parts");
  // Pi itself rejects these at startup, so they cannot hang a worker.
  assert.equal(findModelProblem(models, { model: "claude-sonet-5-5" }), undefined);
  assert.equal(findModelProblem(models, { model: "nobody/model" }), undefined);
  assert.equal(findModelProblem(models, {}), undefined);
});

test("launch rejects a misspelled preset model with the file to fix, and re-reads settings on every launch", async () => {
  fs.mkdirSync("tmp", { recursive: true });
  const root = fs.mkdtempSync(path.resolve("tmp/model-validation-"));
  const script = path.join(root, "fake-pi.cjs");
  fs.writeFileSync(
    script,
    `require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      if (JSON.parse(line).type !== 'prompt') return;
      console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' } }));
      console.log(JSON.stringify({ type: 'agent_settled' }));
    });`,
  );
  const variables = {
    HOME: path.join(root, "home"),
    PI_CODING_AGENT_DIR: path.join(root, "user"),
    PI_SUBAGENT_MAX_TOTAL_AGENTS: "10",
    PI_SUBAGENT_DEPTH: "0",
    PI_SUBAGENT_STACK: "[]",
    PI_SUBAGENT_BUDGET_DIR: "",
    PI_SUBAGENT_SESSION_ROOT: path.join(root, "sessions/subagents"),
    PI_SUBAGENT_NAMES_FILE: "",
    PI_SUBAGENT_PI_COMMAND: process.execPath,
    PI_SUBAGENT_PI_ARGS_PREFIX: JSON.stringify([script]),
    PI_SUBAGENT_DISABLE_RESUME: "true",
  };
  const previous = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]));
  Object.assign(process.env, variables);
  const project = path.join(root, "project");
  for (const dir of [variables.HOME, variables.PI_CODING_AGENT_DIR, project]) fs.mkdirSync(dir, { recursive: true });
  const userConfig = path.join(variables.PI_CODING_AGENT_DIR, "pi-subagent.json");
  const writePresets = (file: string, middle: string) =>
    fs.writeFileSync(
      file,
      JSON.stringify({
        "subagents-models": [
          { junior: { provider: "anthropic", model: "claude-haiku-5-5", "reasoning-level": "low" } },
          { middle: { provider: "anthropic", model: middle, "reasoning-level": "medium" } },
        ],
      }),
    );
  writePresets(userConfig, "claude-sonet-5-5");
  const namesFile = path.join(root, "names.json");
  const entries = [customEntry(SUBAGENT_NAMES_CUSTOM_TYPE, { namesFile, ownerId: "root" })];
  const host = createExtensionHarness();
  const ctx = host.makeCtx(entries, {
    cwd: project,
    hasUI: false,
    isProjectTrusted: () => true,
    model: model("parent", "live"),
    modelRegistry: registry(),
    sessionManager: hostDouble<ExtensionContext["sessionManager"]>({
      getEntries: () => entries,
      getBranch: () => entries,
      getLeafId: () => null,
      getSessionId: () => "root",
      getSessionDir: () => path.join(root, "sessions"),
    }),
  });
  const launch = (intelligence: string) =>
    host.call(
      "subagents",
      `launch-${intelligence}-${Math.random()}`,
      { tasks: [{ task: "work", max_subagents_allowed: 0, intelligence }] },
      ctx,
    );
  const text = (result: Awaited<ReturnType<typeof launch>>) =>
    result.content.map((part: { text?: string }) => part.text ?? "").join("");
  try {
    await host.emit("session_start", { reason: "startup" }, ctx);
    await host.emit("before_agent_start", {}, ctx);
    const budget = findPersistedBudget(entries)!;
    const rejected = await launch("middle");
    assert.equal(rejected.isError, true);
    assert.equal(
      text(rejected),
      `Intelligence preset "middle" uses an unknown model anthropic/claude-sonet-5-5. Did you mean "claude-sonnet-5-5"? ` +
        `Fix its "model" under "subagents-models" in ${userConfig}.\n` +
        "Nothing was launched and no slots were reserved. Settings are re-read on every launch, so launch again after the fix.",
    );
    assert.equal(readBudget(budget).remaining, 10);
    assert.equal(fs.existsSync(namesFile), false, "no worker name was allocated");

    writePresets(userConfig, "claude-sonnet-5-5");
    const fixed = await launch("middle");
    assert.equal(fixed.isError, false, text(fixed));

    // A project file added mid-session replaces the personal presets on the next launch.
    const projectConfig = path.join(project, ".pi", "pi-subagent.json");
    fs.mkdirSync(path.dirname(projectConfig));
    writePresets(projectConfig, "claude-sonnet-5-55");
    const fromProject = await launch("middle");
    assert.equal(fromProject.isError, true);
    assert.match(
      text(fromProject),
      new RegExp(
        `claude-sonnet-5-55\\. Did you mean "claude-sonnet-5-5"\\?.*in ${projectConfig.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")}\\.`,
      ),
    );
  } finally {
    await host.emit("session_shutdown", { reason: "quit" }, ctx);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a worker saved with an unknown model is not resumed", async () => {
  const f = await fixture();
  try {
    const models = [model("original", "provider-model-2")];
    Object.assign(f.ctx, {
      modelRegistry: hostDouble<ExtensionContext["modelRegistry"]>({
        find: (provider, id) => models.find((entry) => entry.provider === provider && entry.id === id),
        getAll: () => models,
      }),
    });
    const result = await f.execute({ name: f.name, message: "continue" });
    assert.equal(Reflect.get(result, "isError"), true);
    assert.equal(
      text(result),
      `Cannot resume subagent "${f.name}": its saved session uses an unknown model original/provider-model. ` +
        'Did you mean "provider-model-2"? Launch a new subagent instead.',
    );
    assert.equal(f.state.backgroundJobs.size, 0);
  } finally {
    await f.close();
  }
});
