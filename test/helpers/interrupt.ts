import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { registerSubagentInterrupt } from "../../extension/interrupt.js";
import { SUBAGENT_MESSAGE_TYPE } from "../../types.js";
import { editorSlot } from "./editor.js";
import { fixture } from "./message-subagent.js";

/** The interrupt handlers on a message-subagent fixture, with Pi's editor slot in an interactive session. */
export async function interruptFixture(idle = true, mode: ExtensionContext["mode"] = "tui") {
  const f = await fixture();
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  f.state.pi.on = ((name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
    handlers.set(name, handler);
    return () => handlers.delete(name);
  }) as ExtensionAPI["on"];
  f.state.pi.registerShortcut = () => assert.fail("Escape handling must not register shortcuts");
  let aborts = 0;
  const notices: string[] = [];
  const sent: Array<{ message: Parameters<ExtensionAPI["sendMessage"]>[0]; options: unknown }> = [];
  f.state.pi.sendMessage = (message, options) => {
    sent.push({ message, options });
  };
  const entries: SessionEntry[] = [];
  const editor = editorSlot();
  Object.assign(f.ctx, {
    mode,
    hasUI: true,
    model: { provider: "original", id: "provider-model" },
    sessionManager: { getEntries: () => [...entries], getBranch: () => entries, getLeafId: () => "leaf" },
    isIdle: () => idle,
    abort: () => {
      aborts++;
      idle = true;
    },
    ui: {
      ...editor.ui,
      onTerminalInput() {
        assert.fail("subagent interrupts must not subscribe to raw terminal input");
      },
      notify(message: string) {
        notices.push(message);
      },
      setWidget() {},
    },
  });
  registerSubagentInterrupt(f.state);
  const event = (name: string, value: unknown) => handlers.get(name)!(value, f.ctx);
  const emit = (name: string, ctx = f.ctx) =>
    name === "session_start" ? f.state.onSessionReadyForInterrupt?.(ctx, "startup") : handlers.get(name)!({}, ctx);
  emit("session_start");
  return {
    ...f,
    editor,
    entries,
    emit,
    event,
    notices,
    sent,
    /** Service messages that tell the lead which workers Escape stopped. */
    stopReports: () =>
      sent
        .filter(({ message }) => message.customType === SUBAGENT_MESSAGE_TYPE)
        .map(({ message, options }) => ({ content: message.content, display: message.display, options })),
    /** Escape in the main editor. Pi aborts a running main agent, which then settles as aborted. */
    escape() {
      const running = !idle;
      editor.escape();
      if (running) {
        f.ctx.abort();
        event("agent_settled", { type: "agent_settled", aborted: true });
      }
    },
    settle(aborted = false) {
      event("agent_settled", { type: "agent_settled", aborted });
    },
    setIdle(value: boolean) {
      idle = value;
    },
    get aborts() {
      return aborts;
    },
  };
}

export function fakeWorker(f: Awaited<ReturnType<typeof interruptFixture>>) {
  let kills = 0;
  f.state.activeSubagents.set(1, {
    agent: "",
    task: "work",
    handle: {
      steer() {},
      kill() {
        kills++;
      },
    },
  });
  return () => kills;
}
