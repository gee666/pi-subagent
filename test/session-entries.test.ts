import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { sessionEntryMessage } from "../storage/session-entries.js";
import { SUBAGENT_COMPLETION_TYPE } from "../types.js";

test("sessionEntryMessage converts custom_message entries like Pi's context builder", () => {
  const sm = SessionManager.inMemory();
  sm.appendCustomMessageEntry(SUBAGENT_COMPLETION_TYPE, "done", true, { brokerJobId: "job" });
  const message = sessionEntryMessage(sm.getEntries().at(-1));
  assert.equal(message?.role, "custom");
  assert.equal(message?.customType, SUBAGENT_COMPLETION_TYPE);
  assert.deepEqual(message?.details, { brokerJobId: "job" });
  assert.equal(sessionEntryMessage({ type: "custom", customType: "x" }), undefined);
});
