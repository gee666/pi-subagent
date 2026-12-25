import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { persistWorkerStops } from "../storage/worker-stops.js";
import { assertSuccess, fixture, gatedRunner, text, until } from "./helpers/message-subagent.js";

for (const outcome of ["exits", "stays", "is stopped"] as const) {
  test(`a message to a finishing worker needs no retry when the worker ${outcome}`, { timeout: 15000 }, async () => {
    const f = await fixture();
    const runner = gatedRunner(f);
    const messages: string[] = [];
    let settling = true;
    try {
      f.state.backgroundJobs.set("finishing", {
        names: [f.name],
        controller: new AbortController(),
        promise: Promise.resolve(),
      });
      f.running(
        async (message) => {
          if (settling) return false;
          messages.push(message);
          return true;
        },
        () => settling,
      );
      let returned = false;
      const response = f.execute({ name: f.name, message: "follow-up" }).finally(() => {
        returned = true;
      });
      await delay(120);
      assert.equal(returned, false, "the tool must keep the message instead of asking for a retry");
      if (outcome === "stays") settling = false;
      else {
        if (outcome === "is stopped") persistWorkerStops(f.state.currentNamesFile, [f.name]);
        f.state.activeSubagents.clear();
        f.state.backgroundJobs.delete("finishing");
      }
      const result = await response;
      if (outcome === "is stopped") {
        assert.match(text(result), /was stopped. The message was not sent/);
        assert.equal(runner.runs().length, 0);
        return;
      }
      assertSuccess(result);
      if (outcome === "stays") {
        assert.deepEqual(messages, ["follow-up"]);
        return;
      }
      assert.match(text(result), /started.*background/);
      await until(() => runner.runs().length === 1);
      assert.equal(runner.runs()[0].prompt, "follow-up");
      assert.deepEqual(messages, []);
    } finally {
      await f.close();
    }
  });
}
