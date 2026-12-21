import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SessionManager,
  type ExtensionAPI,
  type MessageRenderOptions,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { registerAgentMessageRenderers, sendLeadMessage } from "../extension/agent-messages.js";
import { notifyLead } from "../extension/async-jobs.js";
import { createExtensionState } from "../extension/state.js";
import { parseTranscriptMessages } from "../detail.js";
import {
  buildSubagentDetails,
  SUBAGENT_MESSAGE_TYPE,
  EXTERNAL_AGENT_MESSAGE_TYPE,
  LEAD_MESSAGE_TYPE,
  SUBAGENT_COMPLETION_TYPE,
} from "../types.js";
import { makeResult } from "./fixtures/resume.js";
import { hostDouble } from "./helpers/extension.js";

function fixture() {
  const sent: Array<{
    message: Parameters<ExtensionAPI["sendMessage"]>[0];
    options: Parameters<ExtensionAPI["sendMessage"]>[1];
  }> = [];
  const state = createExtensionState(
    hostDouble<ExtensionAPI>({
      getFlag: () => undefined,
      sendMessage: (message, options) => {
        sent.push({ message, options });
      },
      sendUserMessage: () => {
        assert.fail("Subagent notifications must not masquerade as human messages");
      },
    }),
  );
  state.sessionActive = true;
  return { state, sent };
}

test("subagent steering uses Pi's custom-message box and still wakes idle leads", () => {
  const { state, sent } = fixture();
  const content = "Message from subagent Alice:\nIdle, waiting for children.\nImplementation ready.";
  notifyLead(state, content);
  assert.deepEqual(sent, [
    {
      message: { customType: SUBAGENT_MESSAGE_TYPE, content, display: true, details: undefined },
      options: { deliverAs: "steer", triggerTurn: true },
    },
  ]);
});

test("lead steering correlates requests and keeps forwarded child reports distinct", () => {
  const { state, sent } = fixture();
  sendLeadMessage(state.pi, "Check the logs", "id-1");
  const report = "Message from subagent Ada:\nDirect user input received:\nStop here";
  sendLeadMessage(state.pi, report, "id-2");
  assert.deepEqual(
    sent.map(({ message }) => message),
    [
      {
        customType: LEAD_MESSAGE_TYPE,
        content: "Message from lead agent:\nCheck the logs",
        display: true,
        details: { workerRequestId: "id-1" },
      },
      { customType: SUBAGENT_MESSAGE_TYPE, content: report, display: true, details: { workerRequestId: "id-2" } },
    ],
  );
  for (const { options } of sent) assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
});

test("system labels distinguish all agent sources without user styling", () => {
  const labels = new Map<string, string>();
  registerAgentMessageRenderers(
    hostDouble<ExtensionAPI>({
      registerMessageRenderer(customType, render) {
        const component = render(
          { role: "custom", customType, content: "hello", display: true, timestamp: 1 },
          hostDouble<MessageRenderOptions>({ expanded: false, outputPad: 0 }),
          hostDouble<Theme>({
            fg(color, text) {
              assert.ok(color.startsWith("customMessage"));
              return text;
            },
          }),
        );
        assert.ok(component);
        labels.set(customType, component.render(80).join("\n").replace(/ +$/gm, ""));
      },
    }),
  );
  assert.deepEqual(
    labels,
    new Map([
      [LEAD_MESSAGE_TYPE, "[System · Lead agent]\nhello"],
      [SUBAGENT_MESSAGE_TYPE, "[System · Subagent]\nhello"],
      [EXTERNAL_AGENT_MESSAGE_TYPE, "[System · External agent]\nhello"],
      [SUBAGENT_COMPLETION_TYPE, "[System · Subagent completion]\nhello"],
    ]),
  );
});

test("saved custom_message records stay in the task and do not add usage or expose hidden stops", () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage({ role: "user", content: "Work", timestamp: 1 });
  sm.appendCustomMessageEntry(LEAD_MESSAGE_TYPE, "continue", true, { workerRequestId: "id" });
  sm.appendCustomMessageEntry(EXTERNAL_AGENT_MESSAGE_TYPE, "port in use", true);
  const details = buildSubagentDetails("single", "spawn", null, [makeResult({ name: "Ada", exitCode: 0 })]);
  sm.appendCustomMessageEntry(SUBAGENT_COMPLETION_TYPE, "done", true, details);
  sm.appendCustomMessageEntry(SUBAGENT_COMPLETION_TYPE, "hidden", false, details);
  const parsed = parseTranscriptMessages(sm.getEntries());
  assert.equal(parsed.blocks.length, 1);
  assert.equal(parsed.usage.turns, 0);
  assert.deepEqual(
    parsed.blocks[0].events.flatMap((event) => (event.type === "message" ? [[event.label, event.text]] : [])),
    [
      ["LEAD", "continue"],
      ["EXTERNAL", "port in use"],
      ["COMPLETION", "done"],
    ],
  );
});

test("old-generation and inactive notifications remain suppressed", () => {
  const { state, sent } = fixture();
  notifyLead(state, "stale", state.lifecycleGeneration - 1);
  state.sessionActive = false;
  notifyLead(state, "inactive");
  assert.deepEqual(sent, []);
});

test("custom subagent messages remain visible in the saved activity timeline without creating another task", () => {
  const parsed = parseTranscriptMessages([
    { type: "message", message: { role: "user", content: "Original assignment" } },
    {
      type: "message",
      message: {
        role: "custom",
        customType: SUBAGENT_MESSAGE_TYPE,
        content: "Message from subagent Alice:\nTests passed.",
        timestamp: 1000,
      },
    },
  ]);
  assert.equal(parsed.blocks.length, 1);
  assert.equal(parsed.blocks[0].prompt, "Original assignment");
  assert.deepEqual(parsed.blocks[0].events, [
    {
      type: "message",
      label: "SUBAGENT",
      text: "Message from subagent Alice:\nTests passed.",
      at: 1000,
    },
  ]);
});
