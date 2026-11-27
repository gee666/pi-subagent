export const BASE_SUBAGENTS_TOOL_DESCRIPTION =
  "Submit agents asynchronously in separate processes. Returns their names immediately, without waiting for completion. All depths share one live-process cap; extra work queues. Idle parents may unload so children run first. Do not wait with bash sleep or polling. Finish your turn and go idle; messages and completions wake you automatically. Keep the session open. Use message_agent for your direct children; suspended parents reject manual messages. stop_subagent stops a direct child and its subtree.";

export const SUBAGENT_USAGE_GUIDANCE = [
  "When to launch new subagents:",
  "1. Launch new subagents for independent review, when parallel work will save substantial time, or when a large task would crowd out your context and force compaction. Every new agent costs money and must learn its task from scratch. The benefit must cover that setup and the work of combining results. Permission to delegate is not a reason to do it.",
  "2. Before launching, say what each agent will do and why delegation helps. Set max_subagents_allowed on every task: count all descendants, excluding the assigned agent. Use 0 for a direct worker, or 1 for a worker that launches its own reviewer. Each task reserves one slot for the worker plus its descendant cap. Siblings get separate shares; unused shares stay reserved for resumes. Count only workers the planned work needs, not speculative teams. The whole call is rejected if the total exceeds your remaining slots. Respect any tighter user limit.",
  "3. Prefer a few independent workers, not workers each building teams. Another management layer must save enough attention to pay for itself. Passing your whole task unchanged to another agent just adds a relay. Do not launch new agents merely to read a file, run a command, or make a small edit.",
  "4. Delegate before deep research. Agents do not inherit your conversation. If you already gathered findings, share them in the task or a handoff file under the project's tmp/ directory, using its absolute path. Include scope, constraints, relevant files, decisions, completed checks, and expected output. Ask agents to check evidence and fill gaps, not repeat your research.",
  "5. Stop unneeded work with stop_subagent using one direct-child name or an array. It kills the child's subtree, including queued work; other branches survive. No spent or reserved slots are refunded. Explicit messaging may resume saved workers.",
].join("\n");

export function getSubagentsToolDescription(hasAgentTypes = true, allowCwd = false): string {
  const fields = `${hasAgentTypes ? "agent, " : ""}task, max_subagents_allowed${allowCwd ? ", cwd?" : ""}`;
  const cwd = allowCwd ? " Optional cwd runs a worker in another directory, such as a different repository." : "";
  return `${BASE_SUBAGENTS_TOOL_DESCRIPTION} Pass { tasks: [{ ${fields} }] }.${cwd}\n\n${SUBAGENT_USAGE_GUIDANCE}`;
}

export function sameToolPrompts(left: Record<string, string>, right: Record<string, string>): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && leftKeys.every((key) => left[key] === right[key]);
}

/** Custom message_agent prompt. The former message_subagent key remains accepted in config files. */
export function configuredMessagePrompt(state: { configuredToolPrompts: Record<string, string> }): string | undefined {
  return state.configuredToolPrompts.message_agent ?? state.configuredToolPrompts.message_subagent;
}
