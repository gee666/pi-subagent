import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parallelResultContent } from "../runner/parallel-result.js";
import { makeResult } from "./helpers/results.js";
import { createExtensionHarness } from "./helpers/extension.js";
import { settingsFixture } from "./helpers/settings.js";

const cases = [
  { name: "Margaret", agent: "writer", intelligence: "senior", label: "Margaret (Senior/writer)" },
  { name: "Margaret", agent: "", intelligence: "senior", label: "Margaret (Senior)" },
  { name: "Margaret", agent: "writer", intelligence: undefined, label: "Margaret (writer)" },
  { name: "Margaret", agent: "", intelligence: undefined, label: "Margaret" },
  { name: undefined, agent: "", intelligence: "senior", label: "Senior" },
  { name: undefined, agent: "", intelligence: undefined, label: "subagent" },
];

test("parallel success and failure responses share optional identity qualifiers", () => {
  for (const failed of [false, true]) {
    for (const { name, agent, intelligence, label } of cases) {
      const outcome = failed ? { exitCode: 1, errorMessage: "boom" } : { exitCode: 0, finalOutput: "Done." };
      const response = parallelResultContent([makeResult({ name, agent, intelligence, ...outcome })]);
      const identity = name || agent || intelligence ? `[${label}]` : label;
      assert.equal(
        response.content[0].text,
        `Parallel: ${failed ? 0 : 1}/1 succeeded\n\n${identity} ${failed ? "failed: boom" : "completed: Done."}`,
      );
      assert.equal(response.isError, failed ? true : undefined);
    }
  }
});

test("legacy resume-disable env and JSON preserve names, messaging tools and prompt guidance on failed launches", async () => {
  const f = settingsFixture();
  const script = path.join(f.root, "failure.cjs");
  fs.writeFileSync(
    script,
    `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      if (JSON.parse(line).type !== 'prompt') return;
      console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant',
        content: [], stopReason: 'error', errorMessage: 'Failed task.' } }));
      console.log(JSON.stringify({ type: 'agent_settled' }));
    });`,
  );
  try {
    for (const legacyDisabled of ["false", "true"]) {
      for (const intelligence of [undefined, "senior"]) {
        process.env.DISABLE_RESUMABLE_SUBAGENTS = legacyDisabled;
        f.write(f.agent, {
          runner: { command: process.execPath, argsPrefix: [script] },
          limits: { total: 4 },
          resume: { disabled: true, disableAuto: true },
          ...(intelligence
            ? { "subagents-models": [{ senior: { model: "test", provider: "local", "reasoning-level": "off" } }] }
            : {}),
        });
        const host = createExtensionHarness();
        const ctx = host.makeCtx([], { cwd: f.project, hasUI: false });
        try {
          await host.emit("session_start", {}, ctx);
          assert.ok(host.getActiveTools().includes("subagents"));
          assert.ok(host.getActiveTools().includes("message_agent"));
          const prompt = (await host.emit("before_agent_start", {}, ctx)).at(-1) as { systemPrompt: string };
          assert.match(prompt.systemPrompt, /durable worker names/);
          assert.match(prompt.systemPrompt, /Use `message_agent`/);
          const response = await host.callAndWait(
            "subagents",
            "failed-call",
            { tasks: [{ task: "Fail", max_subagents_allowed: 0 }] },
            ctx,
          );
          const result = response.details.results[0];
          assert.equal(result.agent, "");
          assert.equal(result.intelligence, intelligence);
          assert.ok(result.name, "workers always receive durable names");
          assert.equal(response.started.isError, false, "launch acknowledges work before it fails");
          assert.equal(response.started.details.results[0].exitCode, -1);
          assert.equal(response.started.details.results[0].name, result.name);
          assert.equal(response.content[0].text, `Subagent ${result.name} failed:\nFailed task.`);
          assert.equal(result.errorMessage, "Failed task.");
          assert.equal(response.isError, true);
          assert.doesNotMatch(response.content[0].text, /\(\)|Senior\//);
        } finally {
          await host.emit("session_shutdown", {}, ctx);
        }
      }
    }
  } finally {
    f.close();
  }
});
