import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentDetails } from "../types.js";

export type SessionContext = ExtensionContext;
export type ProgressUpdate = AgentToolResult<SubagentDetails>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
