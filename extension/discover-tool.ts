import { Type } from "@sinclair/typebox";
import { listMainAgents } from "../storage/agent-directory.js";
import { validatePreparedArguments } from "./schemas.js";
import type { ExtensionState } from "./state.js";
import { DISCOVER_EXTERNAL_AGENTS_TOOL_NAME } from "../types.js";

const parameters = Type.Object(
  {
    query: Type.Optional(
      Type.String({ description: "Case-insensitive filter matched against agent names and working directories." }),
    ),
    page: Type.Optional(Type.Integer({ minimum: 1, description: "1-based page number. Defaults to 1." })),
    page_size: Type.Optional(
      Type.Integer({ minimum: 1, maximum: 100, description: "Agents per page, 1-100. Defaults to 20." }),
    ),
  },
  { additionalProperties: false },
);

export function registerDiscoverExternalAgentsTool(state: ExtensionState): void {
  state.pi.registerTool({
    name: DISCOVER_EXTERNAL_AGENTS_TOOL_NAME,
    label: "Discover external agents",
    description:
      state.configuredToolPrompts[DISCOVER_EXTERNAL_AGENTS_TOOL_NAME] ??
      "List other main agents running this extension on the same machine, with their names, working directories and status, paginated. Running and idle agents can both be messaged with message_agent: running agents are steered, idle ones wake up. Subagents are not listed.",
    parameters,
    prepareArguments: (args) => validatePreparedArguments(parameters, args),
    async execute(_toolCallId, params) {
      const self = state.mainAgent;
      if (!self) throw new Error("This agent has no machine-wide name, so it cannot discover external agents.");
      const query = params.query?.trim().toLowerCase();
      const agents = listMainAgents(self.dir)
        .filter((agent) => !(agent.pid === self.record.pid && agent.sessionId === self.record.sessionId))
        .filter(
          (agent) => !query || agent.name.toLowerCase().includes(query) || agent.cwd.toLowerCase().includes(query),
        )
        .map(({ name, cwd, status }) => ({ name, cwd, status }));
      const pageSize = params.page_size ?? 20;
      const pages = Math.max(1, Math.ceil(agents.length / pageSize));
      const page = Math.min(params.page ?? 1, pages);
      const items = agents.slice((page - 1) * pageSize, page * pageSize);
      const lines = items.map((agent) => `- ${agent.name} (${agent.status}): ${agent.cwd}`);
      const text = [
        `You are "${self.record.name}". ${agents.length} external agent${agents.length === 1 ? "" : "s"}${query ? ` matching "${params.query}"` : ""}; page ${page} of ${pages}.`,
        ...(lines.length ? lines : ["(none)"]),
      ].join("\n");
      return { content: [{ type: "text", text }], details: { agents: items, page, pages, total: agents.length } };
    },
  });
}
