import { createIntelligenceSchemas, validatePreparedArguments } from "./schemas.js";
import { selectIntelligence } from "../intelligence.js";
import { resolveLaunchModelSettings } from "../runner/arguments.js";
import { DEFAULT_AGENT, discoverAgents } from "../agents.js";
import { isBranchBudgetAmount, SubagentBudgetError } from "../budget.js";
import { allocateSubagentNames } from "../names.js";
import { agentsDirectory } from "../storage/agent-directory.js";
import { recordToolCallStart, renderCall, renderResult } from "../render.js";
import { buildSubagentDetails, DEFAULT_DELEGATION_MODE, SUBAGENT_TOOL_NAME } from "../types.js";
import { updateLatestBroadcastTargets } from "./broadcast.js";
import { makeDetailsFactory } from "./details.js";
import { executeParallel } from "./execution.js";
import { startBackground } from "./async-jobs.js";
import type { WorkerStatus } from "./scheduler.js";
import { launchReceipt } from "./launch-result.js";
import { assertBrokerLaunchReceipts } from "./broker-execution.js";
import { formatModelFlag } from "./models.js";
import { assertLaunchModels, SubagentModelError } from "./model-validation.js";
import {
  confirmProjectAgentsIfNeeded,
  filterAgentsForCurrentLayer,
  formatAgentNames,
  getProjectAgentConfirmationSetting,
  getProjectAgentSessionKey,
  getRequestedProjectAgents,
  isRpcMode,
  SUBAGENT_CONFIRM_PROJECT_AGENTS_ENV,
} from "./policy.js";
import { trackProgress } from "./progress.js";
import { getSubagentsToolDescription } from "./prompts.js";
import { getParentModelForSubagent, getSessionDirForTask } from "./runtime.js";
import { launchBudgets } from "./launch-budgets.js";
import { resolveTaskCwd } from "./task-cwd.js";
import {
  findRecoveryPlanIndex,
  getPreparedRecoveryPlan,
  prepareIntelligenceArguments,
  prepareRecoveryArguments,
} from "./schemas.js";
import type { ExtensionState } from "./state.js";

export function registerSubagentsTool(state: ExtensionState) {
  const hasAgentTypes = state.discoveredAgents.length > 0;
  const allowCwd = state.currentDepth === 0;
  const parameters = createIntelligenceSchemas(
    state.intelligencePresets,
    state.settings,
    hasAgentTypes,
    allowCwd,
  ).subagents;
  state.pi.registerTool({
    name: SUBAGENT_TOOL_NAME,
    label: "Subagents",
    description:
      state.configuredToolPrompts[SUBAGENT_TOOL_NAME] ?? getSubagentsToolDescription(hasAgentTypes, allowCwd),
    parameters,
    prepareArguments(args) {
      return validatePreparedArguments(
        parameters,
        prepareRecoveryArguments(
          prepareIntelligenceArguments(args, "tasks"),
          state.pendingResumePlans,
          state.intelligencePresets,
          state.settings,
          hasAgentTypes,
        ),
      );
    },

    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      const toolResult = await (async () => {
        try {
          if (!state.canDelegate) throw new Error("Subagent delegation is disabled for this session.");
          // Pick up settings edited or project files added since the session started.
          state.refreshRegisteredToolPrompts?.(ctx.cwd, ctx.isProjectTrusted());
          recordToolCallStart(toolCallId);
          updateLatestBroadcastTargets(state, undefined);
          const discovery = discoverAgents(ctx.cwd, "both", state.settings);
          const agents = hasAgentTypes
            ? filterAgentsForCurrentLayer(discovery.agents, state.currentDepth, state.maxDepth)
            : [DEFAULT_AGENT];

          const makeDetails = makeDetailsFactory(discovery.projectAgentsDir, DEFAULT_DELEGATION_MODE);

          const tasks = (params.tasks ?? []).map((task) => ({ ...task, agent: task.agent ?? DEFAULT_AGENT.name }));
          if (tasks.length === 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Invalid parameters. Provide a non-empty tasks array.\nAvailable agents: ${formatAgentNames(agents)}`,
                },
              ],
              details: makeDetails("single")([]),
              isError: true,
            };
          }

          // Resolved separately: recovery matching compares the cwd exactly as the model passed it.
          const cwds = tasks.map((task, index) => resolveTaskCwd(ctx.cwd, task.cwd, index));
          for (const [index, task] of tasks.entries()) {
            selectIntelligence(state.intelligencePresets, task.intelligence, state.settings);
            if (!isBranchBudgetAmount(task.max_subagents_allowed)) {
              throw new SubagentBudgetError(
                `tasks[${index}].max_subagents_allowed is required. Use a non-negative safe integer below Number.MAX_SAFE_INTEGER, excluding the assigned agent. Use 0 for a direct worker.`,
              );
            }
          }
          const parentModel = formatModelFlag(getParentModelForSubagent(state, ctx));
          assertLaunchModels(
            ctx.modelRegistry,
            tasks.map((task) => {
              const agent = agents.find((candidate) => candidate.name === task.agent);
              const preset = selectIntelligence(state.intelligencePresets, task.intelligence, state.settings);
              const model = resolveLaunchModelSettings(agent ?? {}, parentModel, preset, state.settings);
              return { model, preset: preset?.name, agent };
            }),
            state.intelligencePresetsFile,
          );
          if (tasks.length > state.maxTasksPerCall)
            throw new SubagentBudgetError(
              `Too many tasks: ${tasks.length}. Batch capacity is ${state.maxTasksPerCall}. No slots were reserved.`,
            );
          if (signal?.aborted) throw new SubagentBudgetError("Launch canceled. No slots were reserved.");
          const launchGeneration = state.lifecycleGeneration;

          const executionMode = tasks.length === 1 ? "single" : "parallel";
          const topLevelBaseId = state.nextActiveSubagentId;
          state.nextActiveSubagentId += tasks.length;
          const trackedOnUpdate = trackProgress(state, toolCallId, topLevelBaseId, ctx);

          // Cyclic tasks must not block legal siblings or consume durable names.
          const cyclicTaskIndexes = new Set<number>();
          if (state.preventCycles) {
            const stack = new Set(state.ancestorAgentStack);
            tasks.forEach((task, index) => {
              if (hasAgentTypes && stack.has(task.agent)) cyclicTaskIndexes.add(index);
            });
          }
          const requested = new Set<string>();
          tasks.forEach((task, index) => {
            if (!cyclicTaskIndexes.has(index)) requested.add(task.agent);
          });

          const requestedProjectAgents = getRequestedProjectAgents(agents, requested);
          const projectAgentConfirmationSetting = getProjectAgentConfirmationSetting(state.settings);
          const projectAgentSessionKey = getProjectAgentSessionKey(discovery.projectAgentsDir);
          const shouldConfirmProjectAgents =
            requestedProjectAgents.length > 0 &&
            projectAgentConfirmationSetting === "ask" &&
            !state.approvedProjectAgentDirsForSession.has(projectAgentSessionKey);
          if (shouldConfirmProjectAgents) {
            if (ctx.hasUI && !isRpcMode(process.argv)) {
              const approval = await confirmProjectAgentsIfNeeded(
                requestedProjectAgents,
                discovery.projectAgentsDir,
                ctx,
              );
              if (approval === "no") {
                return {
                  content: [
                    {
                      type: "text" as const,
                      text: "Canceled: project-local agents not approved.",
                    },
                  ],
                  details: makeDetails(executionMode)([]),
                };
              }
              if (approval === "session") {
                state.approvedProjectAgentDirsForSession.add(projectAgentSessionKey);
              }
            } else {
              const names = requestedProjectAgents.map((a) => a.name).join(", ");
              const dir = discovery.projectAgentsDir ?? "(unknown)";
              return {
                content: [
                  {
                    type: "text" as const,
                    text: `Blocked: project-local agent confirmation is required in non-UI mode.\nAgents: ${names}\nSource: ${dir}\n\nSet ${SUBAGENT_CONFIRM_PROJECT_AGENTS_ENV}=false or =session only if this repository is trusted.`,
                  },
                ],
                details: makeDetails(executionMode)([]),
                isError: true,
              };
            }
          }

          const boundPlan = state.recoveryPlansByToolCallId?.get(toolCallId) ?? getPreparedRecoveryPlan(params);
          const resumePlanIndex = boundPlan
            ? state.pendingResumePlans.indexOf(boundPlan)
            : findRecoveryPlanIndex(
                tasks,
                state.pendingResumePlans,
                state.intelligencePresets,
                state.settings,
                hasAgentTypes,
              );
          if (
            boundPlan &&
            (resumePlanIndex < 0 ||
              findRecoveryPlanIndex(tasks, [boundPlan], state.intelligencePresets, state.settings, hasAgentTypes) < 0)
          ) {
            throw new Error("Subagent recovery plan is no longer pending or its arguments have changed.");
          }
          const resumePlan = resumePlanIndex >= 0 ? state.pendingResumePlans[resumePlanIndex] : null;
          if (resumePlan) {
            tasks.forEach((task, index) => {
              if (!hasAgentTypes) task.agent = resumePlan.tasks[index].agent;
              if (!agents.some((agent) => agent.name === task.agent)) {
                agents.push({ ...DEFAULT_AGENT, name: task.agent });
              }
            });
          }
          if (launchGeneration !== state.lifecycleGeneration || signal?.aborted)
            throw new SubagentBudgetError("Launch canceled or session changed. No slots were reserved.");
          // A recovery plan may hold only the interrupted subset of its launch,
          // so each worker keeps its recorded or original-slot session directory.
          const sessionDirFor = (index: number) =>
            resumePlan?.details?.results[index]?.sessionDir ??
            getSessionDirForTask(
              state,
              resumePlan?.previousToolCallId ?? toolCallId,
              resumePlan?.taskIndexes?.[index] ?? index,
            );
          const runnable = tasks
            .map(({ agent, task, max_subagents_allowed }, index) => ({
              index,
              task: { agent, task, max_subagents_allowed },
            }))
            .filter(
              ({ task, index }) => !cyclicTaskIndexes.has(index) && agents.some((agent) => agent.name === task.agent),
            );
          const budgets = launchBudgets(state, toolCallId, tasks.length, runnable, resumePlan, sessionDirFor);

          if (resumePlanIndex >= 0) state.pendingResumePlans.splice(resumePlanIndex, 1);
          state.recoveryPlansByToolCallId?.delete(toolCallId);

          const names: Array<string | undefined> = tasks.map(
            (_task, index) => resumePlan?.details?.results[index]?.name,
          );
          if (state.currentNamesFile) {
            const pendingAllocation = tasks
              .map((task, index) => ({ task, index }))
              .filter(({ index }) => !cyclicTaskIndexes.has(index) && !names[index]);
            if (pendingAllocation.length > 0) {
              try {
                const allocated = await allocateSubagentNames(
                  state.currentNamesFile,
                  state.currentOwnerId,
                  pendingAllocation.map(({ task, index }) => {
                    const agentConfig = agents.find((agent) => agent.name === task.agent);
                    const preset = selectIntelligence(state.intelligencePresets, task.intelligence, state.settings);
                    return {
                      agent: task.agent,
                      task: task.task,
                      budget: budgets[index],
                      ...resolveLaunchModelSettings(
                        agentConfig ?? {},
                        formatModelFlag(getParentModelForSubagent(state, ctx)),
                        preset,
                        state.settings,
                      ),
                      tools: agentConfig?.tools,
                      sessionDir: sessionDirFor(index),
                    };
                  }),
                  agentsDirectory(state.settings),
                );
                pendingAllocation.forEach(({ index }, allocIndex) => {
                  names[index] = allocated[allocIndex];
                });
              } catch (err) {
                throw new Error(
                  `Failed to allocate unique subagent names: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
          }

          if (launchGeneration !== state.lifecycleGeneration || signal?.aborted)
            throw new SubagentBudgetError(
              "Launch canceled after reservation. Reserved slots remain assigned to these branches.",
            );
          const admissions: Array<WorkerStatus | "completed"> = tasks.map(() => "completed");
          startBackground(
            state,
            toolCallId,
            names.filter((name): name is string => !!name),
            (jobSignal) =>
              executeParallel(
                state,
                tasks.map((task, index) => ({ ...task, cwd: cwds[index] })),
                agents,
                ctx.cwd,
                jobSignal,
                trackedOnUpdate,
                makeDetails,
                resumePlan?.details?.results,
                sessionDirFor,
                !!resumePlan,
                formatModelFlag(getParentModelForSubagent(state, ctx)),
                topLevelBaseId,
                {
                  jobId: toolCallId,
                  names,
                  budgets,
                  onScheduled: (index, status) => {
                    admissions[index] = status;
                  },
                },
              ),
          );
          assertBrokerLaunchReceipts(state, admissions, cyclicTaskIndexes, resumePlan?.details?.results);
          return launchReceipt(
            tasks,
            names,
            budgets,
            admissions,
            sessionDirFor,
            (index) => selectIntelligence(state.intelligencePresets, tasks[index].intelligence, state.settings)?.name,
            makeDetails(executionMode),
            toolCallId,
          );
        } catch (err) {
          if (err instanceof SubagentBudgetError || err instanceof SubagentModelError) {
            return {
              content: [{ type: "text" as const, text: err.message }],
              details: buildSubagentDetails("single", DEFAULT_DELEGATION_MODE, null, []),
              isError: true,
            };
          }
          const msg = err instanceof Error ? err.message : String(err);
          const stack = err instanceof Error && err.stack ? `\n\n${err.stack}` : "";
          return {
            content: [{ type: "text" as const, text: `[pi-subagent] Unexpected error: ${msg}${stack}` }],
            details: buildSubagentDetails("single", DEFAULT_DELEGATION_MODE, null, []),
            isError: true,
          };
        }
      })();
      if ("isError" in toolResult && toolResult.isError === true) state.forcedErrorToolCallIds.add(toolCallId);
      return toolResult;
    },

    renderCall: (args, theme, context) => renderCall(args, theme, context),
    renderResult: (result, { expanded }, theme, context) => renderResult(result, expanded, theme, context),
  });
}
