import assert from "node:assert/strict";
import { test } from "node:test";
import { acquireNamesLock } from "../storage/names-lock.js";
import { persistWorkerStops, readWorkerStops } from "../storage/worker-stops.js";
import { fixture } from "./helpers/message-subagent.js";

test("stop markers persist while a killed worker still holds the names lock", async () => {
  const f = await fixture();
  const unlock = await acquireNamesLock(f.state.currentNamesFile);
  try {
    persistWorkerStops(f.state.currentNamesFile, [f.name], 42);
    assert.equal(readWorkerStops(f.state.currentNamesFile).get(f.name), 42);
  } finally {
    unlock();
    await f.close();
  }
});
