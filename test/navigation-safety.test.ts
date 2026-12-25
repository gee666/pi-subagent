/** Browsing history must not interrupt live workers. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { notifyLead } from "../extension/async-jobs.js";
import { publishCompletion } from "../extension/completion.js";
import { registerSessionEvents } from "../extension/events.js";
import { registerSubagentInterrupt } from "../extension/interrupt.js";
import { createExtensionState } from "../extension/state.js";
import { createExtensionHarness, hostDouble } from "./helpers/extension.js";
import { makeResult } from "./helpers/results.js";
import { settingsFixture } from "./helpers/settings.js";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Delivery = {
  message: Parameters<ExtensionAPI["sendMessage"]>[0];
  options: Parameters<ExtensionAPI["sendMessage"]>[1];
};

function setup() {
  // Clears inherited worker env (depth, budget, broker) before state reads it.
  const f = settingsFixture();
  const handlers = new Map<string, Handler[]>();
  const sent: Delivery[] = [];
  const pi = hostDouble<ExtensionAPI>({
    events: createEventBus(),
    getFlag: () => undefined,
    registerShortcut() {},
    on: ((name: string, handler: Handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    }) as ExtensionAPI["on"],
    sendMessage(message, options) {
      sent.push({ message, options });
    },
    sendUserMessage() {},
    async setModel() {
      return true;
    },
  });
  const state = createExtensionState(pi);
  state.sessionActive = true;
  state.lifecycleGeneration = 1;
  registerSessionEvents(state);
  registerSubagentInterrupt(state);
  const ctx = createExtensionHarness().makeCtx([]);
  state.latestSessionCtx = ctx;
  const emit = async (name: string, event: Record<string, unknown> = {}) => {
    const results: unknown[] = [];
    for (const handler of handlers.get(name) ?? []) results.push(await handler({ type: name, ...event }, ctx));
    return results;
  };
  return {
    state,
    sent,
    emit,
    navigate: () => emit("session_tree", { newLeafId: "elsewhere", oldLeafId: "leaf" }),
    close() {
      for (const timer of state.scheduledTasks) clearTimeout(timer);
      state.pendingCompletionDeliveries.clear();
      f.close();
    },
  };
}

test("workers launched before a tree switch still deliver completions and messages", async (t) => {
  const s = setup();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    // A launch captures the interrupt epoch; browsing history afterwards is not an interrupt.
    const launchEpoch = s.state.interruptEpoch;
    await s.navigate();
    notifyLead(s.state, "Message from subagent Ada:\nhalfway", s.state.lifecycleGeneration, launchEpoch);
    publishCompletion(
      s.state,
      makeResult({ name: "Ada", finalOutput: "all done" }),
      s.state.lifecycleGeneration,
      undefined,
      undefined,
      launchEpoch,
    );
    t.mock.timers.tick(0);

    assert.equal(s.sent.length, 2);
    for (const { options } of s.sent) assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
    assert.match(String(s.sent[0].message.content), /halfway/);
    const completion = s.sent[1].message;
    assert.equal(completion.display, true);
    assert.match(String(completion.content), /Subagent Ada finished:\nall done/);
    assert.doesNotMatch(String(completion.content), /stopped as requested/);
  } finally {
    s.close();
  }
});
