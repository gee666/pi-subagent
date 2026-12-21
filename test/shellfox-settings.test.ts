import assert from "node:assert/strict";
import { test } from "node:test";
import { createExtensionHarness } from "./helpers/extension.js";
import { setup } from "./helpers/settings-commands.js";
import { loadSubagentSettings, readSettings, shellfoxMode } from "../settings.js";
import { saveSubagentSettings } from "../storage/save-settings.js";

test("Shellfox uses validated modes, session precedence and explicit persistence", async () => {
  const s = setup({ runner: { shellfox: "off" } });
  try {
    assert.equal(shellfoxMode(), "off");
    assert.equal(shellfoxMode({}), "auto");
    assert.deepEqual(readSettings({ runner: { shellfox: true } }, "test"), {});
    assert.throws(() => saveSubagentSettings(s.f.project, "project", { PI_SUBAGENT_SHELLFOX: "on" }), /invalid/);
    process.env.PI_SUBAGENT_SHELLFOX = "required";
    await s.host.emit("session_start", {}, s.ctx);
    await s.command("shellfox");
    assert.match(s.notifications.at(-1) ?? "", /^shellfox: required/);
    const choices = await s.host.commands.get("subagent:shellfox")?.getArgumentCompletions?.("");
    assert.deepEqual(
      choices?.map(({ value }) => value),
      ["auto", "off", "required"],
    );
    await s.command("shellfox", "on");
    assert.match(s.notifications.at(-1) ?? "", /Use auto, off, required/);
    await s.command("shellfox", "auto");
    await s.command("settings");
    assert.match(s.notifications.at(-1) ?? "", /shellfox auto\|off\|required = auto/);
    assert.equal(shellfoxMode(), "required");
    await s.command("save-settings", "project");
    assert.equal(loadSubagentSettings(s.f.project, true).PI_SUBAGENT_SHELLFOX, "auto");
    await s.host.emit("session_shutdown", {}, s.ctx);
  } finally {
    s.f.close();
  }
});

test("interactive workers can inspect settings and steer, but cannot configure even without depth metadata", async () => {
  const s = setup();
  const previous = process.env.PI_SUBAGENT_INTERACTIVE;
  try {
    process.env.PI_SUBAGENT_INTERACTIVE = "1";
    for (const depth of ["0", "1"]) {
      process.env.PI_SUBAGENT_DEPTH = depth;
      const host = createExtensionHarness();
      await host.emit("session_start", {}, s.ctx);
      for (const name of ["enable", "disable", "save-settings"]) assert.ok(!host.commands.has(`subagent:${name}`));
      assert.ok(host.commands.has("message_subagent"));
      assert.ok(host.commands.has("subagent:expand"));
      const shellfox = host.commands.get("subagent:shellfox");
      assert.ok(shellfox);
      assert.equal(shellfox.getArgumentCompletions, undefined);
      await shellfox.handler("required", s.ctx);
      assert.match(s.notifications.at(-1) ?? "", /main session/);
      await shellfox.handler("", s.ctx);
      assert.match(s.notifications.at(-1) ?? "", /^shellfox: auto/);
      await host.commands.get("subagent:settings")?.handler("", s.ctx);
      const text = s.notifications.at(-1) ?? "";
      assert.match(text, /Read-only/);
      assert.match(text, /shellfox = auto/);
      assert.doesNotMatch(text, /save-settings|:enable|:disable|<number>/);
      await host.emit("session_shutdown", {}, s.ctx);
    }
  } finally {
    if (previous === undefined) delete process.env.PI_SUBAGENT_INTERACTIVE;
    else process.env.PI_SUBAGENT_INTERACTIVE = previous;
    s.f.close();
  }
});
