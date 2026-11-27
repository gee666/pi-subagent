import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SubagentBudgetError } from "../budget.js";

/** Resolve a launch's optional worker directory. Undefined means the caller's own directory. */
export function resolveTaskCwd(baseCwd: string, requested: string | undefined, index: number): string | undefined {
  if (requested === undefined) return undefined;
  const expanded =
    requested === "~"
      ? os.homedir()
      : requested.startsWith("~/")
        ? path.join(os.homedir(), requested.slice(2))
        : requested;
  const resolved = path.resolve(baseCwd, expanded);
  let isDirectory = false;
  try {
    isDirectory = fs.statSync(resolved).isDirectory();
  } catch {
    /* Reported below. */
  }
  if (!isDirectory)
    throw new SubagentBudgetError(`tasks[${index}].cwd is not a directory: ${resolved}. No slots were reserved.`);
  return resolved === path.resolve(baseCwd) ? undefined : resolved;
}
