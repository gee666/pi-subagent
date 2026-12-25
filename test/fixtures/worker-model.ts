import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "@sinclair/typebox";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function fixture(pi: ExtensionAPI) {
  pi.registerTool({
    name: "slow_tool",
    label: "Slow tool",
    description: "Wait",
    parameters: Type.Object({}),
    async execute() {
      await delay(3000);
      return { content: [{ type: "text", text: "slow done" }], details: undefined };
    },
  });
  pi.registerProvider("worker-fixture", {
    api: "openai-completions",
    baseUrl: "https://fixture.invalid",
    apiKey: "local-test",
    models: [
      {
        id: "fixture",
        name: "fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 128,
      },
    ],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const last = context.messages.at(-1);
      const text = JSON.stringify(last?.content);
      const depth = Number(process.env.PI_SUBAGENT_DEPTH || 0);
      const launch =
        context.messages.filter((m) => m.role === "assistant").length === 0 && text.includes("delegate") && depth < 2;
      const slow = context.messages.every((m) => m.role !== "assistant") && text.includes("slow tool");
      const message = {
        ...(slow
          ? fauxAssistantMessage(
              { type: "toolCall", id: "slow", name: "slow_tool", arguments: {} },
              { stopReason: "toolUse" },
            )
          : launch
            ? fauxAssistantMessage(
                {
                  type: "toolCall",
                  id: `launch-${depth}`,
                  name: "subagents",
                  arguments: { tasks: [{ task: "delegate", max_subagents_allowed: 1 - depth }] },
                },
                { stopReason: "toolUse" },
              )
            : fauxAssistantMessage(`fixture ${depth}: ${text?.slice(0, 250)}`)),
        api: model.api,
        provider: model.provider,
        model: model.id,
      };
      setTimeout(
        () => {
          stream.push({ type: "start", partial: message });
          stream.push({ type: "done", reason: launch || slow ? "toolUse" : "stop", message });
          stream.end();
        },
        Number(process.env.FIXTURE_DELAY || 50),
      );
      return stream;
    },
  });
}
