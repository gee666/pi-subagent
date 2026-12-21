import { configuredEnv, type SubagentSettings } from "../settings.js";
import { subagentDisabled } from "../runner/extension-policy.js";
import type { ExtensionAPI, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "../agents.js";
import type { SubagentBudget } from "../budget.js";
import { loadPiSubagentsConfig, type PiSubagentsConfig } from "../config.js";
import type { ResumableSubagentCall } from "../resume.js";
import type { RunningSubagentHandle } from "../runner.js";
import { DEFAULT_MAX_TASKS_PER_CALL, parseNonNegativeInt, SUBAGENT_MAX_TASKS_PER_CALL_ENV } from "../shared.js";
import type { SubagentUsageSummary } from "../types.js";
import type { BroadcastTarget } from "./broadcast.js";
import type { ResumeModel, ResumeModelRegistry, SessionContext } from "./contracts.js";
import type { SyntheticResumeState } from "./models.js";
import { resolveDelegationDepthConfig, type DelegationDepthConfig } from "./policy.js";

import type { BackgroundJob } from "./async-jobs.js";
import type { MainAgentRecord } from "../storage/agent-directory.js";

/** Live work kept across a Pi reload until the reloaded extension instance adopts it. */
export interface ReloadHandoff {
  sessionId: string;
  /** Lead messages and completions raised while no session is bound, replayed in order on adoption. */
  queue: Array<() => void>;
  /** The handing-off instance's normal shutdown. Idempotent. */
  stop: () => Promise<void>;
  /** Cancel the adoption deadline once a session owns the work. */
  release: () => void;
}

export type CompletionReplay = "stopped" | "quiet";

export interface ExtensionState extends DelegationDepthConfig {
  workerConnection?: import("./worker.js").WorkerConnection;
  workerOutput?: Pick<import("node:net").Socket, "write" | "writableNeedDrain" | "destroyed">;
  reloadHandoff?: ReloadHandoff;
  backgroundJobs: Map<string, BackgroundJob>;
  onBackgroundChanged?: (messageQueued?: boolean) => void;
  /** Delivery token -> session generation, retained until the completion is consumed. */
  pendingCompletionDeliveries: Map<string, number>;
  /** Replays a retained completion: accounting only for stopped work, or visible without a wake. */
  pendingCompletionInterrupts: Map<string, (mode: CompletionReplay) => void>;
  interruptEpoch: number;
  /** Recovery-only cancellation; tree browsing must not interrupt live workers. */
  resumeEpoch: number;
  onSessionReadyForInterrupt?: (ctx: SessionContext, reason: SessionStartEvent["reason"]) => void;
  pendingAutomaticResume?: { prompt: string; interruptEpoch: number; resumeEpoch: number };
  pi: ExtensionAPI;
  settings?: SubagentSettings;
  sessionSettings?: SubagentSettings;
  disabled?: boolean;
  toolsRegistered?: boolean;
  registeredConfigKey?: string;
  configuredToolPrompts: Record<string, string>;
  intelligencePresets?: PiSubagentsConfig["intelligencePresets"];
  intelligencePresetsFile?: string;
  refreshRegisteredToolPrompts?: (cwd: string, includeProject: boolean, config?: PiSubagentsConfig) => void;
  resumeModelRegistry?: ResumeModelRegistry;
  lastRestorableModel?: ResumeModel;
  latestSessionCtx?: SessionContext;
  pendingInteractiveResumePrompt: string | null;
  lifecycleGeneration: number;
  sessionActive: boolean;
  scheduledTasks: Set<ReturnType<typeof setTimeout>>;
  resumeState: SyntheticResumeState;
  maxTasksPerCall: number;
  discoveredAgents: AgentConfig[];
  currentSessionId: string;
  currentSubagentSessionRoot: string;
  currentNamesFile: string;
  currentOwnerId: string;
  currentBudget?: SubagentBudget;
  /** Machine-wide identity of a main agent; subagents never hold one. */
  mainAgent?: { dir: string; record: MainAgentRecord; timer: ReturnType<typeof setInterval> };
  budgetSetupError?: unknown;
  pendingResumePlans: ResumableSubagentCall[];
  recoveryPlansByToolCallId?: Map<string, ResumableSubagentCall>;
  modelToRestoreAfterResume?: ResumeModel;
  approvedProjectAgentDirsForSession: Set<string>;
  activeSubagents: Map<
    number,
    { agent: string; task: string; handle: RunningSubagentHandle; name?: string; startedAt?: number }
  >;
  onActivityChanged?: () => void;
  activeResumeNames: Set<string>;
  forcedErrorToolCallIds: Set<string>;
  activeSubagentUsageSummaries: Map<string, SubagentUsageSummary>;
  latestBroadcastTargets: { all: BroadcastTarget[]; youngest: BroadcastTarget[] };
  nextActiveSubagentId: number;
}

export function createExtensionState(pi: ExtensionAPI): ExtensionState {
  const config = loadPiSubagentsConfig();
  const depth = resolveDelegationDepthConfig(pi, config.settings);
  const disabled = subagentDisabled(process.env, config.settings);
  return {
    settings: config.settings,
    pi,
    ...depth,
    disabled,
    canDelegate: !disabled && depth.canDelegate,
    configuredToolPrompts: config.toolPrompts,
    pendingInteractiveResumePrompt: null,
    lifecycleGeneration: 0,
    sessionActive: false,
    scheduledTasks: new Set(),
    resumeState: { plans: [], phase: "tool", trigger: "resumePrompt" },
    maxTasksPerCall:
      parseNonNegativeInt(configuredEnv(SUBAGENT_MAX_TASKS_PER_CALL_ENV, config.settings)) ??
      DEFAULT_MAX_TASKS_PER_CALL,
    discoveredAgents: [],
    currentSessionId: "ephemeral",
    currentSubagentSessionRoot: "",
    currentNamesFile: "",
    currentOwnerId: "ephemeral",
    pendingResumePlans: [],
    approvedProjectAgentDirsForSession: new Set(),
    backgroundJobs: new Map(),
    pendingCompletionDeliveries: new Map(),
    pendingCompletionInterrupts: new Map(),
    interruptEpoch: 0,
    resumeEpoch: 0,
    activeSubagents: new Map(),
    activeResumeNames: new Set(),
    forcedErrorToolCallIds: new Set(),
    activeSubagentUsageSummaries: new Map(),
    latestBroadcastTargets: { all: [], youngest: [] },
    nextActiveSubagentId: 1,
  };
}
