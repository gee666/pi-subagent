/** Session entry fixtures shared by extension tests. */
import type { CustomEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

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
