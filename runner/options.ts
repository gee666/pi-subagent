import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { AgentConfig } from "../agents.js";
import type { SingleResult, SubagentDetails } from "../types.js";
import type { SubagentBudget } from "../budget.js";
import type { IntelligencePreset } from "../intelligence.js";
export type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;
export type DetailsFactory = ((results: SingleResult[]) => SubagentDetails) & {
  live?: (results: SingleResult[]) => SubagentDetails;
};

export interface RunningSubagentHandle {
  /** Immediately SIGKILL this worker's process tree. No graceful-stop delay. */
  kill?(): void;
  /** Request unloading an idle broker-supervised parent. Admission remains held until confirmed exit. */
  park?(): boolean;
  isSettling?(): boolean;
  isIdle?(): boolean;
  /** Brokered reports go straight to the parent's handle, bypassing the sender's event stream. */
  reportToParent?(message: string, deliver: RunningSubagentHandle["steer"]): Promise<boolean>;
  /** True acknowledges worker acceptance, not just a channel write. False means acceptance was not confirmed. */
  steer(message: string): boolean | void | Promise<boolean>;
  /** Switch the live worker's model, then its thinking level. True when Pi accepted both. */
  setModel?(settings: ModelSwitch): Promise<boolean>;
}

export interface ModelSwitch {
  provider: string;
  modelId: string;
  thinking?: string;
}

export type RunningSubagentStartedCallback = (handle: RunningSubagentHandle) => void;

export interface RunAgentOptions {
  /** Caller working directory; saved-session resumes run in the saved project's cwd. */
  cwd: string;
  /** Caller configuration snapshot. Project values have already passed the trust check. */
  settings?: import("../settings.js").SubagentSettings;
  /** Effective trust for this cwd; absent SDK callers fail closed. */
  projectTrusted?: boolean;
  /** All available agent configs. */
  agents: AgentConfig[];
  /** Name of the agent to run. */
  agentName: string;
  /** Task description. */
  task: string;
  /** Unique resumable human name assigned to this subagent (e.g. "John"). */
  subagentName?: string;
  /** Reserved branch allowance. Reused on retries and resumes. */
  budget?: SubagentBudget;
  /** When true, send the task text to the child verbatim (no "Task:" / resume preamble). */
  rawPrompt?: boolean;
  /** Current delegation depth of the caller process. */
  parentDepth: number;
  /** Delegation stack from the caller process (ancestor agent names). */
  parentAgentStack: string[];
  /** Maximum allowed delegation depth to propagate to child processes. */
  maxDepth: number;
  /** Whether cycle prevention should be enforced in child processes. */
  preventCycles: boolean;
  /** Shared root-tree slot, acquired before every attempt and retained until confirmed process exit. */
  treeAdmission?: import("./tree-admission.js").TreeWorkerAdmission;
  /** Abort signal for cancellation. */
  signal?: AbortSignal;
  /** Streaming update callback. */
  onUpdate?: OnUpdateCallback;
  /** Immediate-child notifications. Invoked in arrival order, never awaited by the runner. */
  onLeadMessage?: (message: string) => void | Promise<void>;
  /** Actual worker settlement with live child jobs, and subsequent turn restarts. */
  onWaitingForChildren?: (waiting: boolean) => void;
  /** Factory to wrap results into durable SubagentDetails. Optional .live keeps transient TUI state. */
  makeDetails: DetailsFactory;
  /** Dedicated session directory for this subagent process. */
  sessionDir?: string;
  /** Top-level root for all subagent session directories in this delegation tree. */
  sessionRoot?: string;
  /**
   * Shared name-registry file for this delegation tree, passed to the child
   * via its spawn environment. Deliberately NOT set on process.env of the
   * parent itself: pi reloads extension modules on session switches, and a
   * self-set env var would then masquerade as "inherited from a parent".
   */
  namesFile?: string;
  /** Select and pin the most recent saved session in sessionDir instead of creating a new one. */
  resumeSession?: boolean;
  /** Previously captured state for this same subagent, used to render resumed nested trees. */
  initialResult?: SingleResult;
  /** Fallback model to use when the agent config does not pin one. */
  fallbackModel?: string;
  /** Original settings for a named resume. Even an empty object bypasses current presets/defaults. */
  resumeSettings?: import("../storage/name-records.js").SubagentModelSettings;
  /** Caller-selected preset for a launch. Omission keeps existing defaults. */
  intelligence?: string;
  /** Valid presets loaded from trusted configuration. */
  intelligencePresets?: IntelligencePreset[];
  /** Test/debug override for the spawned pi executable. */
  piCommandOverride?: { command: string; argsPrefix?: string[] };
  /** Test/debug override for startup timeout. */
  startupTimeoutMsOverride?: number;
  /** Test/debug override for the steering acknowledgment timeout. Defaults to 30 seconds. */
  steeringTimeoutMsOverride?: number;
  /** Test/debug override for graceful-stop to SIGKILL escalation. */
  terminationTimeoutMsOverride?: number;
  /** Called once the child worker process is ready to receive steering messages. */
  onHandle?: RunningSubagentStartedCallback;
}
