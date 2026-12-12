import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  createFauxCore,
  fauxAssistantMessage,
  getSystemMessageText,
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { registerPromptHook } from "../extension/prompt-hook.js";
import { createExtensionState } from "../extension/state.js";

test("real SDK: subagent guidance preserves the system prompt's switched model", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "subagent-prompt-sdk-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    allowModelNetwork: false,
  });
  const fixture = createFauxCore({
    provider: "prompt-fixture",
    api: "openai-completions",
    models: [{ id: "initial-model" }, { id: "switched-model" }],
  });
  runtime.registerProvider(fixture.provider, {
    api: "openai-completions",
    baseUrl: "https://fixture.invalid",
    apiKey: "fixture-key",
    models: fixture.models,
    streamSimple: fixture.streamSimple,
  });
  const received: string[] = [];
  fixture.setResponses([
    ({ messages }) => {
      received.push(...messages.filter((message) => message.role === "system").map(getSystemMessageText));
      return fauxAssistantMessage("ok");
    },
  ]);
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    noPromptTemplates: true,
    extensionFactories: [
      (pi) => {
        const state = createExtensionState(pi);
        state.canDelegate = false;
        state.toolsRegistered = true;
        registerPromptHook(state);
      },
    ],
  });
  await resourceLoader.reload();
  const initial = runtime.getModel(fixture.provider, "initial-model");
  const switched = runtime.getModel(fixture.provider, "switched-model");
  assert.ok(initial && switched);
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    modelRuntime: runtime,
    model: initial,
    resourceLoader,
    settingsManager,
    sessionManager: SessionManager.inMemory(cwd),
    tools: [],
  });
  try {
    await session.bindExtensions({ mode: "print" });
    await session.setModel(switched);
    await session.prompt("Reply ok.");
    const prompt = received.at(-1) ?? "";
    assert.match(prompt, /<model>[^<]*switched-model/);
    assert.doesNotMatch(prompt, /initial-model/);
    assert.match(prompt, /Delegation is disabled/);
  } finally {
    session.dispose();
  }
});
