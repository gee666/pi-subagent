import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHmac } from "node:crypto";
import { processBrokerCommands } from "../../broker/commands.js";
import { writeExclusive } from "../../broker/files.js";
import type { RunningSubagentHandle } from "../../runner/options.js";
import { createTreeConcurrencyStore } from "../../storage/tree-concurrency.js";
import { processIdentity } from "../../storage/tree-concurrency-process.js";

export function fixture() {
  const temporary = path.resolve("tmp");
  fs.mkdirSync(temporary, { recursive: true });
  const root = fs.mkdtempSync(path.join(temporary, "broker-order-"));
  const store = createTreeConcurrencyStore({ directory: path.join(root, "ledger"), limit: 10 });
  const endpoint = { directory: path.join(root, "broker"), secret: "order-test-secret" };
  writeExclusive(path.join(endpoint.directory, "manifest.json"), {
    version: 1,
    rootPid: process.pid,
    rootStartTime: processIdentity(process.pid).startTime,
    concurrencyDirectory: store.directory,
  });
  fs.writeFileSync(path.join(endpoint.directory, "secret"), endpoint.secret);
  const owner = store.enqueue("owner");
  assert.equal(store.claim(owner), "running");
  const target = store.enqueue("target", owner);
  const handles = new Map<string, RunningSubagentHandle>();
  const poll = () => processBrokerCommands(endpoint, store, handles);
  const log = () => fs.readFileSync(path.join(endpoint.directory, "command-order"), "utf8");
  const ids = () => log().split("\n").filter(Boolean);
  const result = (id: string) =>
    JSON.parse(fs.readFileSync(path.join(endpoint.directory, "command-results", `${id}.json`), "utf8"));
  const command = (id: string, fields: object) => {
    const request = { id, ownerToken: owner, targetToken: target, ...fields };
    const mac = createHmac("sha256", endpoint.secret).update(JSON.stringify(request)).digest("hex");
    writeExclusive(path.join(endpoint.directory, "commands", `${id}.json`), { request, mac });
    writeExclusive(path.join(endpoint.directory, "command-ready", `${id}.json`), { id });
  };
  return {
    root,
    store,
    endpoint,
    owner,
    target,
    handles,
    poll,
    log,
    ids,
    result,
    command,
    close: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
