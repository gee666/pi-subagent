import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerWorker } from "./extension/worker.js";
import { registerAgentMessageRenderers } from "./extension/agent-messages.js";
import { subagentDisabled } from "./runner/extension-policy.js";
import { registerSettingsCommands } from "./extension/settings-commands.js";
import { registerSessionEvents } from "./extension/events.js";
import { registerSubagentInterrupt } from "./extension/interrupt.js";
import { registerActivityWidget } from "./extension/activity-widget.js";
import { registerSubagentExpandCommand } from "./extension/expand-command.js";
import { registerMessageSubagentCommand } from "./extension/message-command.js";
import { registerPromptHook } from "./extension/prompt-hook.js";
import { registerResumeProvider } from "./extension/provider.js";
import { registerSessionLifecycle } from "./extension/session-start.js";
import { registerExternalAgents } from "./extension/external-agents.js";
import { createExtensionState } from "./extension/state.js";
import { claimReloadHandoff } from "./extension/reload-handoff.js";
import { registerTools } from "./extension/tool-registration.js";

export { selectParentModelForSubagent } from "./extension/models.js";
export { getSubagentsToolDescription } from "./extension/prompts.js";
export { collectCombinedUsageStatusLine, collectLiveUsageSummary } from "./extension/usage.js";

export default function (pi: ExtensionAPI): void {
  // Only an environment disable can skip the lifecycle. Trusted project JSON may
  // override personal JSON once the session's trust decision is available.
  if (subagentDisabled(process.env, {})) return;
  pi.registerFlag("subagent-max-depth", {
    description: "Maximum allowed subagent delegation depth (default: 3).",
    type: "string",
  });
  pi.registerFlag("subagent-prevent-cycles", {
    description: "Block delegating to agents already in the current delegation stack (default: true).",
    type: "boolean",
  });
  // After a Pi reload, adopt the previous instance's live workers instead of starting empty.
  const state = claimReloadHandoff(pi) ?? createExtensionState(pi);
  registerResumeProvider(state);
  registerSessionLifecycle(state);
  registerExternalAgents(state);
  registerSessionEvents(state);
  registerSubagentInterrupt(state);
  registerPromptHook(state);
  registerTools(state);
  registerSubagentExpandCommand(state);
  registerMessageSubagentCommand(state);
  registerActivityWidget(state);
  registerSettingsCommands(state);
  registerAgentMessageRenderers(pi);
  registerWorker(state);
}
