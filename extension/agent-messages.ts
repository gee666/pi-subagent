import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { LEAD_MESSAGE_TYPE, SUBAGENT_MESSAGE_TYPE } from "../types.js";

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
