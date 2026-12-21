import type { SingleResult } from "../types.js";
import { isRecord } from "../types/records.js";

export function withContactNote(result: SingleResult, message: string): string {
  return result.pendingDirectContact ? message + "\n\n(The user communicated directly with this subagent.)" : message;
}

export async function reportToParent(
  result: SingleResult,
  message: string,
  deliver: (text: string) => boolean | void | Promise<boolean | void>,
): Promise<boolean> {
  const report = withContactNote(result, message);
  // Reserve the note before dispatch so overlapping reports cannot both claim it.
  const claimed = result.pendingDirectContact;
  delete result.pendingDirectContact;
  let accepted = false;
  try {
    accepted = (await deliver(report)) !== false;
    return accepted;
  } finally {
    if (claimed && !accepted) result.pendingDirectContact = true;
  }
}

export const LEAD_MESSAGE_EVENT_TYPE = "subagent_lead_message";
export const MAX_LEAD_MESSAGE_CHARS = 16_384;

export interface LeadMessageEvent {
  type: typeof LEAD_MESSAGE_EVENT_TYPE;
  message: string;
}

export function isLeadMessage(message: unknown): message is string {
  return typeof message === "string" && message.length <= MAX_LEAD_MESSAGE_CHARS && message.trim().length > 0;
}

export function isLeadMessageEvent(event: unknown): event is LeadMessageEvent {
  return isRecord(event) && event.type === LEAD_MESSAGE_EVENT_TYPE && isLeadMessage(event.message);
}

export function encodeLeadMessage(message: string): string {
  if (!isLeadMessage(message)) {
    throw new Error(`Message must contain non-whitespace text and be at most ${MAX_LEAD_MESSAGE_CHARS} characters.`);
  }
  return JSON.stringify({ type: LEAD_MESSAGE_EVENT_TYPE, message }) + "\n";
}
