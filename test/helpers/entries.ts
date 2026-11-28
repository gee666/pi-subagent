/** Session entry fixtures shared by extension tests. */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { CustomEntry, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { buildSubagentDetails } from "../../types.js";
import { serializedDetails } from "./json.js";
import { makeResult } from "./results.js";

export function messageEntry(message: SessionMessageEntry["message"], id: string): SessionMessageEntry {
  return { type: "message", id, parentId: null, timestamp: new Date().toISOString(), message };
}

export function customEntry(customType: string, data: unknown): CustomEntry {
  return {
    type: "custom",
    id: `custom-${customType}`,
    parentId: null,
    timestamp: new Date().toISOString(),
    customType,
    data,
  };
}

/** A saved branch whose subagent call was interrupted, or finished. */
export const resumeTasks = [
  { agent: "worker", task: "do work" },
  { agent: "reviewer", task: "review work" },
];

export function resumeBranch(finished = false): SessionEntry[] {
  const results = resumeTasks.map(({ agent, task }) =>
    makeResult({
      agent,
      task,
      exitCode: finished ? 0 : 130,
      stderr: finished ? "" : "aborted",
      stopReason: finished ? "stop" : "aborted",
      errorMessage: finished ? undefined : "Subagent was aborted.",
    }),
  );
  return [
    messageEntry(
      fauxAssistantMessage(
        { type: "toolCall", id: "call-1", name: "subagent", arguments: { tasks: resumeTasks } },
        { stopReason: "toolUse" },
      ),
      "assistant-call-1",
    ),
    messageEntry(
      {
        role: "toolResult",
        toolName: "subagent",
        toolCallId: "call-1",
        content: [{ type: "text", text: finished ? "done" : "aborted" }],
        details: serializedDetails(buildSubagentDetails("parallel", "spawn", null, results)),
        isError: !finished,
        timestamp: Date.now(),
      },
      "result-call-1",
    ),
  ];
}
