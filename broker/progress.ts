import * as fs from "node:fs";
import { dirname } from "node:path";
import { slimDetailsForProgress } from "../extension/progress-details.js";
import { ProgressCoalescer } from "../runner/progress-coalescer.js";
import { isSubagentDetails, type SingleResult, type SubagentDetails } from "../types.js";

/** One disposable snapshot per job. Only the root writes; workers never consume or acknowledge it. */
export function brokerProgressWriter(file: string) {
  const temp = `${file}.tmp`;
  let latest: SubagentDetails | undefined;
  const updates = new ProgressCoalescer(() => {
    if (!latest) return;
    try {
      fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(temp, JSON.stringify(slimDetailsForProgress(latest)), { mode: 0o600 });
      fs.renameSync(temp, file);
    } catch {
      // Progress must never interfere with the durable result or worker lifecycle.
    }
  });
  return {
    publish(details: SubagentDetails) {
      latest = details;
      updates.request();
    },
    dispose() {
      updates.dispose();
      for (const path of [file, temp]) {
        try {
          fs.rmSync(path, { force: true });
        } catch {
          // A finished job takes precedence over a stale snapshot.
        }
      }
    },
  };
}

export function brokerProgressReader(file: string, onUpdate: (result: SingleResult) => void) {
  let signature = "";
  let nextCheck = 0;
  return () => {
    const now = Date.now();
    if (now < nextCheck) return;
    nextCheck = now + 100;
    try {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) return;
      const key = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
      if (signature === key) return;
      const details: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!isSubagentDetails(details) || details.results.length !== 1) return;
      const result = details.results[0];
      if (result?.exitCode !== -1 || typeof result.agent !== "string" || typeof result.task !== "string") return;
      onUpdate(slimDetailsForProgress(details).results[0]);
      signature = key;
    } catch {
      // A disappearing or malformed snapshot is not a worker failure.
    }
  };
}
