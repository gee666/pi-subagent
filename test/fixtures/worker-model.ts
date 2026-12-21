import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function fixture(pi: ExtensionAPI) {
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
      const message = {
        ...(launch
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
          stream.push({ type: "done", reason: launch ? "toolUse" : "stop", message });
          stream.end();
        },
        Number(process.env.FIXTURE_DELAY || 50),
      );
      return stream;
    },
  });
}
