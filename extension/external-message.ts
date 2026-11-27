import * as fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { readNamesRegistry } from "../names.js";
import { findMainAgent, postExternalMessage } from "../storage/agent-directory.js";
import { schedulerFor } from "./scheduler.js";
import type { ExtensionState } from "./state.js";

const PICKUP_WAIT_MS = 3_000;

function isOwnTreeName(state: ExtensionState, name: string): boolean {
  if ([...state.activeSubagents.values()].some((item) => item.name === name)) return true;
  if (
    schedulerFor(state)
      .snapshot()
      .some((item) => item.name === name)
  )
    return true;
  try {
    return !!state.currentNamesFile && Object.hasOwn(readNamesRegistry(state.currentNamesFile).agents, name);
  } catch {
    return false;
  }
}

/**
 * Deliver to another live main agent on this machine. Returns undefined when the
 * name belongs to this agent's own tree or no external agent holds it, so the
 * caller continues with subagent messaging.
 */
export async function messageExternalAgent(
  state: ExtensionState,
  name: string,
  message: string,
  options: { maxSubagentsAllowed?: number; signal?: AbortSignal; pickupWaitMs?: number } = {},
): Promise<string | undefined> {
  const self = state.mainAgent;
  if (!self || state.currentDepth > 0 || isOwnTreeName(state, name)) return undefined;
  if (name.toLowerCase() === self.record.name.toLowerCase()) throw new Error(`"${name}" is your own name.`);
  const recipient = findMainAgent(self.dir, name);
  if (!recipient) return undefined;
  if (options.maxSubagentsAllowed !== undefined)
    throw new Error(`max_subagents_allowed applies only to your own subagents, not external agent "${name}".`);
  const file = postExternalMessage(self.dir, recipient, {
    from: self.record.name,
    fromCwd: self.record.cwd,
    message,
    sentAt: Date.now(),
  });
  const how = recipient.status === "running" ? "steered while running" : "woken from idle";
  const deadline = Date.now() + (options.pickupWaitMs ?? PICKUP_WAIT_MS);
  while (Date.now() < deadline && !options.signal?.aborted) {
    if (!fs.existsSync(file)) return `Message delivered to external agent "${recipient.name}" (${how}).`;
    await delay(50);
  }
  return `Message queued for external agent "${recipient.name}"; it has not picked it up yet.`;
}
