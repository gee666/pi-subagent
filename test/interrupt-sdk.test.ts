import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { setTimeout as delay } from "node:timers/promises";
import { registerAsyncDeliveryEvents } from "../extension/async-jobs.js";
import { publishCompletion } from "../extension/completion.js";
import { registerSubagentInterrupt } from "../extension/interrupt.js";
import { createExtensionState, type ExtensionState } from "../extension/state.js";
import { SUBAGENT_COMPLETION_TYPE } from "../types.js";
import { makeResult } from "./helpers/results.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("real SDK: completion wake, and aborts that keep subagents and their queued completions", async () => {
  fs.mkdirSync("tmp", { recursive: true });
  const root = fs.mkdtempSync(path.resolve("tmp/interrupt-sdk-"));
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    allowModelNetwork: false,
  });
  let waiting = false;
  let started = deferred();
  const keptSeen: number[] = [];
  runtime.registerProvider("interrupt-fixture", {
    api: "openai-completions",
    baseUrl: "https://fixture.invalid",
    apiKey: "dummy-key",
    models: [
      {
        id: "fixture",
        name: "fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 128,
      },
    ],
    streamSimple(model, context, options) {
      keptSeen.push(
        context.messages.filter((message) => JSON.stringify(message).includes("Subagent kept finished")).length,
      );
      const stream = createAssistantMessageEventStream();
      const message = {
        ...fauxAssistantMessage("completion handled"),
        api: model.api,
        provider: model.provider,
        model: model.id,
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        if (waiting) {
          options?.signal?.addEventListener(
            "abort",
            () => {
              stream.push({ type: "error", reason: "aborted", error: { ...message, stopReason: "aborted" } });
              stream.end();
            },
            { once: true },
          );
          started.resolve();
        } else {
          stream.push({ type: "done", reason: "stop", message });
          stream.end();
        }
      });
      return stream;
    },
  });
  let state: ExtensionState | undefined;
  const kinds: string[] = [];
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd: root,
    agentDir: path.join(root, "agent"),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (pi) => {
        state = createExtensionState(pi);
        state.currentDepth = 0;
        state.sessionActive = true;
        registerSubagentInterrupt(state);
        registerAsyncDeliveryEvents(state);
        pi.on("before_agent_start", (event) => {
          kinds.push(event.messageType);
        });
      },
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: root,
    agentDir: path.join(root, "agent"),
    modelRuntime: runtime,
    model: runtime.getModel("interrupt-fixture", "fixture"),
    resourceLoader,
    settingsManager,
    sessionManager: SessionManager.inMemory(root),
    tools: [],
  });
  const errors: string[] = [];
  try {
    await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error.error) });
    assert.ok(state);
    assert.equal(state.pendingAutomaticResume, undefined);
    await session.sendCustomMessage(
      {
        customType: SUBAGENT_COMPLETION_TYPE,
        content: "Subagent finished: done",
        display: true,
        details: undefined,
      },
      { triggerTurn: true, deliverAs: "steer" },
    );
    assert.deepEqual(kinds, ["custom"]);
    assert.equal(session.getLastAssistantText(), "completion handled");
    assert.deepEqual(errors, [], "completion wake must not dereference an absent pending resume");

    let kills = 0;
    state.activeSubagents.set(1, {
      agent: "",
      task: "work",
      handle: {
        steer() {},
        kill() {
          kills++;
        },
      },
    });
    const completions = () =>
      session.messages.filter(
        (message) => message.role === "custom" && message.customType === SUBAGENT_COMPLETION_TYPE,
      );
    const before = completions().length;
    const runs = kinds.length;
    waiting = true;
    // Interactive Escape clears Pi's queues before aborting, dropping the queued completion.
    const first = session.prompt("Wait for interruption");
    await started.promise;
    publishCompletion(state, makeResult({ name: "queued" }), state.lifecycleGeneration);
    await delay(20);
    session.clearQueue();
    await session.abort();
    await first;
    assert.equal(kills, 0, "aborting the main agent must keep subagents running");
    assert.equal(completions().length, before + 1, "the dropped completion is recorded");
    assert.equal(state.pendingCompletionDeliveries.size, 0);
    assert.equal(kinds.length, runs + 1, "recording it starts no run");

    // An abort that keeps Pi's queue consumes the completion later; the model sees it once.
    started = deferred();
    const second = session.prompt("Wait for a plain abort");
    await started.promise;
    publishCompletion(state, makeResult({ name: "kept" }), state.lifecycleGeneration);
    await delay(20);
    await session.abort();
    await second;
    assert.equal(kills, 0);
    waiting = false;
    await session.prompt("Continue");
    assert.equal(keptSeen.at(-1), 1, "a replayed completion reaches the model once");
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
