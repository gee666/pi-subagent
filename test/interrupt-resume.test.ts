import assert from "node:assert/strict";
import test from "node:test";
import { sendAutomaticResumePrompt } from "../extension/runtime.js";
import { interruptFixture as setup } from "./helpers/interrupt.js";

test("extension input without a pending automatic resume cannot read an interrupt epoch", async () => {
  const f = await setup();
  try {
    assert.equal(f.state.pendingAutomaticResume, undefined);
    for (const input of [
      { source: "extension" },
      { source: "extension", text: "" },
      { source: "extension", text: "hi" },
    ]) {
      assert.equal(f.event("input", input), undefined);
    }
    f.event("before_agent_start", { messageType: "user" });
    f.event("agent_start", {});
    assert.equal(f.aborts, 0);
  } finally {
    f.emit("session_shutdown");
    await f.close();
  }
});

test("automatic prompts retain their submission epoch through delayed preflight", async () => {
  const f = await setup();
  f.state.pi.sendUserMessage = () => {};
  try {
    const prompt = "Resuming 2 subagents...";
    sendAutomaticResumePrompt(f.state, prompt);
    f.escape();
    assert.deepEqual(f.event("input", { source: "extension", text: prompt }), { action: "handled" });
    sendAutomaticResumePrompt(f.state, prompt);
    f.escape();
    // An earlier input hook already ran before interruption; loop-entry cancellation remains.
    f.event("before_agent_start", { messageType: "user", prompt });
    const before = f.aborts;
    f.event("agent_start", {});
    assert.equal(f.aborts, before + 1);
    sendAutomaticResumePrompt(f.state, prompt);
    f.event("before_agent_start", { messageType: "user", prompt });
    f.escape();
    const interrupted = f.aborts;
    f.event("agent_start", {});
    assert.equal(f.aborts, interrupted + 1, "interruption during later preflight also cancels loop entry");
  } finally {
    f.emit("session_shutdown");
    await f.close();
  }
});

test("custom-message starts do not consume a pending automatic user prompt", async () => {
  const f = await setup();
  f.state.pi.sendUserMessage = () => {};
  try {
    const prompt = "Resuming 2 subagents...";
    sendAutomaticResumePrompt(f.state, prompt);
    const pending = f.state.pendingAutomaticResume;
    f.event("before_agent_start", {
      messageType: "custom",
      message: { customType: "subagent_completion", content: "done", display: true },
    });
    assert.equal(f.state.pendingAutomaticResume, pending);
    const before = f.aborts;
    f.event("agent_start", {});
    assert.equal(f.aborts, before);
    f.event("before_agent_start", { messageType: "user", prompt });
    assert.equal(f.state.pendingAutomaticResume, undefined);
  } finally {
    f.emit("session_shutdown");
    await f.close();
  }
});
