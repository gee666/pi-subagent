import { setTimeout as delay } from "node:timers/promises";
import { readNamesRegistry } from "../names.js";
import { findMainAgent, pickupState, postExternalMessage } from "../storage/agent-directory.js";
import { schedulerFor } from "./scheduler.js";
import type { ExtensionState } from "./state.js";

const PICKUP_WAIT_MS = 3_000;

function isOwnTreeName(state: ExtensionState, name: string): boolean {
  const key = name.toLowerCase();
  const matches = (candidate: string | undefined) => candidate?.toLowerCase() === key;
  if ([...state.activeSubagents.values()].some((item) => matches(item.name))) return true;
  if (
    schedulerFor(state)
      .snapshot()
      .some((item) => matches(item.name))
  )
    return true;
  try {
    return !!state.currentNamesFile && Object.keys(readNamesRegistry(state.currentNamesFile).agents).some(matches);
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
  options: { maxSubagentsAllowed?: number; signal?: AbortSignal } = {},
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
  });
  const how = recipient.status === "running" ? "steered while running" : "woken from idle";
  const deadline = Date.now() + PICKUP_WAIT_MS;
  while (Date.now() < deadline && !options.signal?.aborted) {
    const pickup = pickupState(file);
    if (pickup === "delivered") return `Message delivered to external agent "${recipient.name}" (${how}).`;
    if (pickup === "rejected")
      throw new Error(`External agent "${recipient.name}" switched sessions; the message was not delivered.`);
    await delay(50);
  }
  return `Message queued for external agent "${recipient.name}"; it has not picked it up yet.`;
}
