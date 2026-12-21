import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  LEAD_MESSAGE_TYPE,
  SUBAGENT_COMPLETION_TYPE,
  SUBAGENT_MESSAGE_TYPE,
  EXTERNAL_AGENT_MESSAGE_TYPE,
} from "../types.js";

export function sendLeadMessage(pi: ExtensionAPI, content: string, requestId?: string, task = false): void {
  // The broker also routes child reports through a running worker's steering channel.
  const childReport = /^Message from subagent [^\n]+:\n/.test(content);
  pi.sendMessage(
    {
      customType: childReport ? SUBAGENT_MESSAGE_TYPE : LEAD_MESSAGE_TYPE,
      content: childReport ? content : `Message from lead agent:\n${content}`,
      display: true,
      details:
        requestId === undefined ? undefined : { workerRequestId: requestId, ...(task ? { workerTask: true } : {}) },
    },
    { deliverAs: "steer", triggerTurn: true },
  );
}

export function registerAgentMessageRenderers(pi: ExtensionAPI): void {
  for (const [type, label] of Object.entries({
    [SUBAGENT_MESSAGE_TYPE]: "Subagent",
    [EXTERNAL_AGENT_MESSAGE_TYPE]: "External agent",
    [LEAD_MESSAGE_TYPE]: "Lead agent",
    [SUBAGENT_COMPLETION_TYPE]: "Subagent completion",
  })) {
    pi.registerMessageRenderer(type, (message, { outputPad }, theme) => {
      if (typeof message.content !== "string") return;
      const heading = theme.fg("customMessageLabel", `[System · ${label}]`);
      const body = theme.fg("customMessageText", stripVTControlCharacters(message.content));
      return new Text(`${heading}\n${body}`, outputPad, 0);
    });
  }
}
