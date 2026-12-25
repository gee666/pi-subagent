import * as path from "node:path";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizePathComponent } from "./values.js";

export const SUBAGENT_SESSION_ROOT_ENV = "PI_SUBAGENT_SESSION_ROOT";

export function getDefaultSubagentSessionRoot(ctx: ExtensionContext): string {
  const inheritedRoot = process.env[SUBAGENT_SESSION_ROOT_ENV];
  if (inheritedRoot) return inheritedRoot;

  const mainSessionDir = ctx.sessionManager.getSessionDir?.();
  if (typeof mainSessionDir === "string" && mainSessionDir.length > 0) {
    return path.join(mainSessionDir, "subagents");
  }

  return path.join(getAgentDir(), "sessions", "subagents");
}

export function buildSubagentSessionDir(
  root: string,
  parentSessionId: string,
  toolCallId: string,
  index: number,
): string {
  const safeParent = sanitizePathComponent(parentSessionId);
  const safeTool = sanitizePathComponent(toolCallId);
  return path.join(root, safeParent, safeTool, String(index));
}
