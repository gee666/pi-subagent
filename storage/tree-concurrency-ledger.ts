import * as fs from "node:fs";
import { publishRevision, readRevision } from "./revision.js";
import { decodeState, type TreeConcurrencyState } from "./tree-concurrency-state.js";

/** Missing/corrupt data must block admission, never silently reset the cap. */
export function readLedger(directory: string): { revision: number; state: TreeConcurrencyState } {
  try {
    let revision = -1;
    for (const name of fs.readdirSync(directory)) {
      const match = /^state-(\d+)\.json$/.exec(name);
      if (match) revision = Math.max(revision, Number(match[1]));
    }
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("No committed state");
    return {
      revision,
      state: decodeState(readRevision(directory, revision)),
    };
  } catch (error) {
    throw new Error(`Cannot read global tree concurrency at ${directory}; launches blocked: ${String(error)}`);
  }
}

export function commitLedger(directory: string, revision: number, state: TreeConcurrencyState): boolean {
  return publishRevision(directory, revision, state);
}
