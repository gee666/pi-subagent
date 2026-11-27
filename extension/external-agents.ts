/** A main agent's machine-wide identity: name lease, status, and inbox delivery. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  agentsDirectory,
  claimMainAgentName,
  HEARTBEAT_MS,
  releaseMainAgent,
  takeExternalMessages,
  updateMainAgent,
  type ExternalMessage,
  type MainAgentStatus,
} from "../storage/agent-directory.js";
import { isRecord } from "./contracts.js";
import { notifyLead } from "./async-jobs.js";
import { ensureExternalAgentToolsActive } from "./policy.js";
import type { ExtensionState } from "./state.js";

export const MAIN_AGENT_CUSTOM_TYPE = "pi-subagent-main-agent";
const INBOX_POLL_MS = 500;
const STATUS_KEY = "pi-subagent-agent-name";

function persistedName(entries: unknown): string | undefined {
  if (!Array.isArray(entries)) return undefined;
  for (const entry of [...entries].reverse()) {
    if (isRecord(entry) && entry.type === "custom" && entry.customType === MAIN_AGENT_CUSTOM_TYPE) {
      const data = entry.data;
      if (isRecord(data) && typeof data.name === "string") return data.name;
    }
  }
  return undefined;
}

export function formatExternalMessage(message: ExternalMessage): string {
  return `Message from external agent "${message.from}" (cwd: ${message.fromCwd}):\n${message.message}\n\nReply with message_agent using the name "${message.from}" if a response is needed.`;
}

function stopMainAgent(state: ExtensionState): void {
  const main = state.mainAgent;
  if (!main) return;
  clearInterval(main.timer);
  state.mainAgent = undefined;
  try {
    releaseMainAgent(main.dir, main.record);
  } catch (error) {
    console.warn("[pi-subagent] Failed to release main agent name:", error);
  }
}

async function claim(state: ExtensionState, ctx: ExtensionContext, dir: string, preferred?: string) {
  const record = await claimMainAgentName(dir, {
    preferred,
    sessionId: state.currentSessionId,
    cwd: ctx.cwd,
    namesFile: state.currentNamesFile || undefined,
    status: ctx.isIdle() ? "idle" : "running",
  });
  if (record.name !== preferred) state.pi.appendEntry?.(MAIN_AGENT_CUSTOM_TYPE, { name: record.name });
  if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, `agent ${record.name}`);
  return record;
}

function poll(state: ExtensionState, generation: number): void {
  const main = state.mainAgent;
  if (!main || !state.sessionActive || generation !== state.lifecycleGeneration) return;
  try {
    if (Date.now() - main.record.updatedAt >= HEARTBEAT_MS && !updateMainAgent(main.dir, main.record)) {
      // Our lease was judged stale and taken over (e.g. after a long suspend). Pick a fresh name.
      const ctx = state.latestSessionCtx;
      if (ctx)
        void claim(state, ctx, main.dir).then((record) => {
          if (state.mainAgent === main) main.record = record;
        });
      return;
    }
    for (const message of takeExternalMessages(main.dir, main.record))
      notifyLead(state, formatExternalMessage(message), generation);
  } catch (error) {
    console.warn("[pi-subagent] External agent inbox check failed:", error);
  }
}

function setStatus(state: ExtensionState, status: MainAgentStatus): void {
  const main = state.mainAgent;
  if (!main || main.record.status === status) return;
  main.record.status = status;
  try {
    updateMainAgent(main.dir, main.record);
  } catch {
    /* The next heartbeat retries. */
  }
}

const pendingClaims = new WeakMap<ExtensionState, Promise<void>>();

/** Hold a machine-wide name exactly while this is an enabled main agent with an active session. */
export async function syncMainAgent(state: ExtensionState, ctx: ExtensionContext): Promise<void> {
  if (state.currentDepth > 0 || state.disabled || !state.sessionActive) return stopMainAgent(state);
  if (state.mainAgent) return;
  const pending = pendingClaims.get(state);
  if (pending) return pending;
  const generation = state.lifecycleGeneration;
  const run = (async () => {
    try {
      const dir = agentsDirectory(state.settings);
      const record = await claim(state, ctx, dir, persistedName(ctx.sessionManager.getEntries?.()));
      if (generation !== state.lifecycleGeneration || state.disabled) return releaseMainAgent(dir, record);
      const timer = setInterval(() => poll(state, generation), INBOX_POLL_MS);
      timer.unref?.();
      state.mainAgent = { dir, record, timer };
      ensureExternalAgentToolsActive(state.pi);
    } catch (error) {
      console.error("[pi-subagent] Failed to register this main agent on the machine:", error);
    } finally {
      pendingClaims.delete(state);
    }
  })();
  pendingClaims.set(state, run);
  return run;
}

/** Only main agents hold machine-wide names; subagents are addressed through their tree. */
export function registerExternalAgents(state: ExtensionState): void {
  state.pi.on("session_start", async (_event, ctx) => {
    stopMainAgent(state);
    await syncMainAgent(state, ctx);
  });
  state.pi.on("agent_start", () => setStatus(state, "running"));
  state.pi.on("agent_end", () => setStatus(state, "idle"));
  state.pi.on("session_shutdown", () => stopMainAgent(state));
}

export function externalAgentsPrompt(state: ExtensionState): string {
  const name = state.mainAgent?.record.name;
  if (!name) return "";
  return `\n\n## External agents

You are the main agent "${name}". Other main agents on this machine can message you, and you can message them. Use \`discover_external_agents\` to list them by name and working directory, then \`message_agent\` with their name to coordinate, for example before using shared resources such as ports, databases, or files. Running agents are steered; idle agents wake up. Their messages reach you as steering messages naming the sender. Only main agents take part; subagents cannot be addressed from outside their tree.`;
}
