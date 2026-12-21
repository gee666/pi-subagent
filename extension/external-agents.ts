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

function poll(state: ExtensionState, generation: number): void {
  const main = state.mainAgent;
  if (!main || !state.sessionActive || generation !== state.lifecycleGeneration) return;
  try {
    if (Date.now() - main.record.updatedAt >= HEARTBEAT_MS && !updateMainAgent(main.dir, main.record)) {
      // Another environment pruned our record during a long sleep and the name was taken. Claim again.
      const ctx = state.latestSessionCtx;
      stopMainAgent(state);
      if (ctx) void syncMainAgent(state, ctx);
      return;
    }
    for (const message of takeExternalMessages(main.dir, main.record))
      notifyLead(state, { external: formatExternalMessage(message) }, generation);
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
    /* The next status change retries. */
  }
}

const pendingClaims = new WeakMap<ExtensionState, { generation: number; promise: Promise<void> }>();

async function claim(state: ExtensionState, ctx: ExtensionContext, dir: string, generation: number): Promise<void> {
  try {
    const preferred = persistedName(ctx.sessionManager.getEntries?.());
    const record = await claimMainAgentName(dir, {
      preferred,
      sessionId: state.currentSessionId,
      cwd: ctx.cwd,
      namesFile: state.currentNamesFile || undefined,
      status: ctx.isIdle() ? "idle" : "running",
    });
    if (generation !== state.lifecycleGeneration || !wantsName(state)) return releaseMainAgent(dir, record);
    if (record.name !== preferred) state.pi.appendEntry?.(MAIN_AGENT_CUSTOM_TYPE, { name: record.name });
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, `agent ${record.name}`);
    const timer = setInterval(() => poll(state, generation), INBOX_POLL_MS);
    timer.unref?.();
    state.mainAgent = { dir, record, timer };
    ensureExternalAgentToolsActive(state.pi);
  } catch (error) {
    // The next agent start or settings change retries.
    console.error("[pi-subagent] Failed to register this main agent on the machine:", error);
  }
}

const wantsName = (state: ExtensionState) => state.currentDepth === 0 && !state.disabled && state.sessionActive;

/** Hold a machine-wide name exactly while this is an enabled main agent with an active session. */
export async function syncMainAgent(state: ExtensionState, ctx: ExtensionContext): Promise<void> {
  if (!wantsName(state)) return stopMainAgent(state);
  const dir = agentsDirectory(state.settings);
  if (state.mainAgent?.dir === dir) return;
  stopMainAgent(state);
  const generation = state.lifecycleGeneration;
  const pending = pendingClaims.get(state);
  if (pending?.generation === generation) return pending.promise;
  const promise = (pending?.promise ?? Promise.resolve())
    .then(() => claim(state, ctx, dir, generation))
    .finally(() => {
      if (pendingClaims.get(state)?.promise === promise) pendingClaims.delete(state);
    });
  pendingClaims.set(state, { generation, promise });
  return promise;
}

/** Only main agents hold machine-wide names; subagents are addressed through their tree. */
export function registerExternalAgents(state: ExtensionState): void {
  state.pi.on("session_start", async (_event, ctx) => {
    stopMainAgent(state);
    await syncMainAgent(state, ctx);
  });
  state.pi.on("agent_start", (_event, ctx) => {
    if (!state.mainAgent) void syncMainAgent(state, ctx);
    setStatus(state, "running");
  });
  state.pi.on("agent_end", () => setStatus(state, "idle"));
  state.pi.on("session_shutdown", () => stopMainAgent(state));
}

export function externalAgentsPrompt(state: ExtensionState): string {
  const name = state.mainAgent?.record.name;
  if (!name) return "";
  return `\n\n## External agents

You are the main agent "${name}". Other main agents on this machine can message you, and you can message them. Use \`discover_external_agents\` to list them by name and working directory, then \`message_agent\` with their name to coordinate, for example before using shared resources such as ports, databases, or files. Running agents are steered; idle agents wake up. Their messages reach you as steering messages naming the sender. Only main agents take part; subagents cannot be addressed from outside their tree.`;
}
