import { publishCompletion } from "./completion.js";
import { notifyLead } from "./async-jobs.js";
import { type AgentConfig } from "../agents.js";
import { type SubagentBudget } from "../budget.js";
import { executeParallelSubprocess } from "../runner.js";
import { updateLatestBroadcastTargets } from "./broadcast.js";
import type { ProgressUpdate } from "./contracts.js";
import { makeDetailsFactory } from "./details.js";
import type { ExtensionState } from "./state.js";
import { schedulerFor, type WorkerStatus } from "./scheduler.js";
import { executeBrokerParallel } from "./broker-execution.js";

export async function executeParallel(
  state: ExtensionState,
  tasks: Array<{ agent: string; task: string; intelligence?: string; cwd?: string }>,
  agents: AgentConfig[],
  defaultCwd: string,
  signal: AbortSignal | undefined,
  onUpdate: ((partial: ProgressUpdate) => void) | undefined,
  makeDetails: ReturnType<typeof makeDetailsFactory>,
  getSessionDir: (index: number) => string,
  resumeExistingSessions: boolean,
  fallbackModel: string | undefined,
  topLevelBaseId: number,
  extras?: {
    jobId?: string;
    names?: Array<string | undefined>;
    rawPrompts?: boolean;
    budgets?: Array<SubagentBudget | undefined>;
    resumeSettings?: Array<import("../storage/name-records.js").SubagentModelSettings>;
    onScheduled?: (index: number, status: WorkerStatus) => void;
  },
) {
  if (state.currentDepth > 0)
    return executeBrokerParallel(state, {
      tasks,
      agents,
      cwd: defaultCwd,
      signal,
      onUpdate,
      makeDetails,
      sessionDirs: tasks.map((_task, index) => getSessionDir(index)),
      resumeSession: resumeExistingSessions,
      fallbackModel,
      baseId: topLevelBaseId,
      extras,
    });
  const generation = state.lifecycleGeneration;
  const interruptEpoch = state.interruptEpoch ?? 0;
  const scheduler = schedulerFor(state);
  const taskIds = new Map<number, number>();
  try {
    return await executeParallelSubprocess(
      tasks,
      agents,
      defaultCwd,
      state.currentDepth,
      state.maxDepth,
      state.ancestorAgentStack,
      state.preventCycles,
      signal,
      onUpdate,
      makeDetails("parallel"),
      (index) => getSessionDir(index),
      resumeExistingSessions,
      state.currentSubagentSessionRoot,
      fallbackModel,
      (index, task, handle) => {
        if (generation !== state.lifecycleGeneration) {
          handle.kill?.();
          return;
        }
        const id = topLevelBaseId + index;
        taskIds.set(index, id);
        state.activeSubagents.set(id, {
          agent: task.agent,
          task: task.task,
          handle,
          name: extras?.names?.[index],
          startedAt: Date.now(),
        });
        const name = extras?.names?.[index];
        if (name) scheduler.setSteer(name, (message) => handle.steer(message));
        updateLatestBroadcastTargets(state, undefined);
      },
      (index) => {
        if (generation !== state.lifecycleGeneration) return;
        const id = taskIds.get(index);
        if (id !== undefined) {
          state.activeSubagents.delete(id);
          taskIds.delete(index);
          updateLatestBroadcastTargets(state, undefined);
        }
      },
      {
        ...extras,
        scheduler,
        onCancelTask: (index) => {
          if (generation === state.lifecycleGeneration)
            state.activeSubagents.get(topLevelBaseId + index)?.handle.kill?.();
        },
        compactCompletedResults: true,
        cancelOnError: true,
        onResult: (index, result) => {
          const job = extras?.jobId ? state.backgroundJobs.get(extras.jobId) : undefined;
          if (job && result.name) job.names = job.names.filter((name) => name !== result.name);
          publishCompletion(
            state,
            result,
            generation,
            extras?.jobId ? { jobId: extras.jobId, taskIndex: index } : undefined,
            undefined,
            interruptEpoch,
          );
        },
        onLeadMessage: (index, task, message) =>
          notifyLead(
            state,
            `Message from subagent ${extras?.names?.[index] ?? task.agent}:\n${message}`,
            generation,
            interruptEpoch,
          ),
        settings: state.settings,
        namesFile: state.currentNamesFile || undefined,
        intelligencePresets: state.intelligencePresets,
        projectTrusted: state.latestSessionCtx?.cwd === defaultCwd && state.latestSessionCtx.isProjectTrusted(),
      },
    );
  } finally {
    if (generation === state.lifecycleGeneration) {
      for (const id of taskIds.values()) state.activeSubagents.delete(id);
      updateLatestBroadcastTargets(state, undefined);
    }
  }
}
