import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readNamesRegistry } from "../names.js";
import type { ModelSwitch } from "../runner/options.js";
import { hostDouble, model } from "./helpers/extension.js";
import { assertSuccess, fixture, gatedRunner, text, until } from "./helpers/message-subagent.js";

async function presetFixture(presetModel: string) {
  const f = await fixture();
  const models = [model("original", "provider-model"), model("original", "provider-model-2")];
  Object.assign(f.ctx, {
    modelRegistry: hostDouble<ExtensionContext["modelRegistry"]>({
      find: (provider, id) => models.find((entry) => entry.provider === provider && entry.id === id),
      getAll: () => models,
    }),
  });
  f.state.intelligencePresets = [{ name: "old-label", provider: "original", model: presetModel, thinking: "low" }];
  f.state.intelligencePresetsFile = "/home/me/.pi/agent/pi-subagent.json";
  const steered: string[] = [];
  const switches: ModelSwitch[] = [];
  const live = () =>
    f.state.activeSubagents.set(1, {
      name: f.name,
      agent: "removed-worker",
      task: "old",
      handle: {
        steer(message) {
          steered.push(message);
          return true;
        },
        async setModel(settings) {
          switches.push(settings);
          return true;
        },
      },
    });
  return { ...f, steered, switches, live };
}

test("a running worker switches to its preset's new model before the message", async () => {
  const f = await presetFixture("provider-model-2");
  f.live();
  try {
    assertSuccess(await f.execute({ name: f.name, message: "continue" }));
    assert.deepEqual(f.switches, [{ provider: "original", modelId: "provider-model-2", thinking: "low" }]);
    assert.deepEqual(f.steered, ["continue"]);
    const record = readNamesRegistry(f.state.currentNamesFile).agents[f.name];
    assert.equal(record.model, "original/provider-model-2");
    assert.equal(record.thinking, "low");
    assertSuccess(await f.execute({ name: f.name, message: "again" }));
    assert.equal(f.switches.length, 1, "an unchanged preset is not switched again");
  } finally {
    await f.close();
  }
});

test("a running worker on a broken preset gets the fix instructions instead of the message", async () => {
  const f = await presetFixture("provider-modle-2");
  f.live();
  try {
    const result = await f.execute({ name: f.name, message: "continue" });
    assert.equal(Reflect.get(result, "isError"), true);
    assert.equal(
      text(result),
      'Intelligence preset "old-label" uses an unknown model original/provider-modle-2. The closest match is "provider-model-2". ' +
        'Fix the "model" under "subagents-models" in /home/me/.pi/agent/pi-subagent.json. Message the subagent again after the fix.',
    );
    assert.deepEqual(f.steered, []);
    assert.deepEqual(f.switches, []);
  } finally {
    await f.close();
  }
});

test("an idle worker resumes on its preset's current settings", { timeout: 15000 }, async () => {
  const f = await presetFixture("provider-model-2");
  const runner = gatedRunner(f);
  try {
    assertSuccess(await f.execute({ name: f.name, message: "continue" }));
    await until(() => runner.runs().length === 1);
    const { args } = runner.runs()[0];
    const flag = (name: string) => args[args.indexOf(name) + 1];
    assert.equal(flag("--provider"), "original");
    assert.equal(flag("--model"), "provider-model-2");
    assert.equal(flag("--thinking"), "low");
  } finally {
    await f.close();
  }
});
