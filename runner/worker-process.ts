import { spawn, type ChildProcess } from "node:child_process";
import { shellfoxMode } from "../settings.js";
import { getPiSpawnCommand, killProcessTreeImmediately, stopProcessTree } from "./launch.js";
import { openShellfoxTab, type ShellfoxTab } from "./shellfox.js";
import { WORKER_TOKEN_ENV, type TreeWorkerAdmission } from "./tree-admission.js";
import type { RunAgentOptions } from "./options.js";
import { processRegistry } from "../storage/process-registry.js";

// Nested launches are supervised by the root even while their immediate parent is parked.
const tabs = processRegistry("worker-tabs", () => new Map<string, string>());
/** Tabs without a running Pi, kept for the worker's next attempt. */
const paused = new WeakMap<TreeWorkerAdmission, ShellfoxTab>();

function pauseTab(admission: TreeWorkerAdmission, tab: ShellfoxTab): void {
  paused.set(admission, tab);
  tab.pause(`Paused, waiting for ${admission.childNames().join(", ") || "subagents"}`);
  const gone = () => {
    if (paused.get(admission) !== tab) return;
    // Closing a paused tab stops the worker, just like closing a running one.
    admission.stop();
    void closePausedTab(admission);
  };
  void tab.closed.then(gone, gone);
}

/** Close the tab of a worker that ends without running again. */
export async function closePausedTab(admission?: TreeWorkerAdmission): Promise<void> {
  const tab = admission && paused.get(admission);
  if (!tab) return;
  paused.delete(admission);
  tabs.delete(admission.token);
  await tab.stop().catch((error: unknown) => console.error("[pi-subagent] Could not close a paused tab:", error));
}

/** A nested worker opens only under its parent's tab. An empty ID reports a parent without one. */
function parentTab(admission?: TreeWorkerAdmission): string | undefined {
  const parent = admission?.store.get(admission.token)?.parentToken;
  // A worker without a root broker launches its own children, so its tab is this process's tab.
  if (!parent || parent === process.env[WORKER_TOKEN_ENV]) return undefined;
  return tabs.get(parent) ?? "";
}

export class WorkerProcess {
  private child?: ChildProcess;
  private terminal?: ShellfoxTab;
  private controller = new AbortController();
  pid?: number;

  constructor(private opts: RunAgentOptions) {}

  async launch(
    args: string[],
    env: NodeJS.ProcessEnv,
    callbacks: {
      bind(pid: number): void;
      diagnostic(chunk: Buffer): void;
      exit(code: number | null, signal: NodeJS.Signals | null): void;
      close(code: number | null, signal: NodeJS.Signals | null): void;
      error(error: Error): void;
    },
  ) {
    const { opts } = this;
    const { command, argsPrefix } = getPiSpawnCommand(opts.piCommandOverride, opts.settings);
    const admission = opts.treeAdmission;
    // Don't await without a tab: a background worker spawns in the same tick.
    const opening = (admission && paused.get(admission)) ?? this.openTab(env);
    const tab = opening && (await opening);
    if (tab) {
      if (admission) paused.delete(admission);
      this.terminal = tab;
      if (this.controller.signal.aborted) this.stop(false);
      if (admission) tabs.set(admission.token, tab.tabId);
      let keep = false;
      try {
        const { code, signal } = await tab.run({ command, args: [...argsPrefix, ...args], cwd: opts.cwd, env });
        if (code === 130) admission?.stop();
        callbacks.exit(code, signal);
        keep = admission?.status === "suspended" || admission?.status === "waking";
        if (admission && keep) pauseTab(admission, tab);
        callbacks.close(code, signal);
      } finally {
        if (!keep) {
          if (admission) tabs.delete(admission.token);
          tab.release();
        }
      }
      return;
    }
    this.controller.signal.throwIfAborted();
    const child = spawn(command, [...argsPrefix, "--print", ...args, "/pi-subagent-worker"], {
      cwd: opts.cwd,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
      env,
    });
    this.child = child;
    child.stderr.on("data", callbacks.diagnostic);
    child.on("error", callbacks.error);
    child.on("exit", callbacks.exit);
    child.on("close", callbacks.close);
    if (child.pid) callbacks.bind(child.pid);
  }

  private openTab(env: NodeJS.ProcessEnv): Promise<ShellfoxTab | undefined> | undefined {
    const { opts } = this;
    const mode = shellfoxMode(opts.settings);
    if (mode === "off" || (mode === "auto" && !env.SHELLFOX_TERMINAL_MARKER)) return undefined;
    return openShellfoxTab({
      mode,
      cwd: opts.cwd,
      env,
      name: opts.subagentName ?? opts.agentName,
      parentId: parentTab(opts.treeAdmission),
      signal: this.controller.signal,
    });
  }

  park() {
    // Kill only Pi. Its tab stays open for the resumed session and the children's subtabs.
    if (this.child && process.platform !== "win32" && this.pid) process.kill(-this.pid, "SIGKILL");
    else if (this.pid) process.kill(this.pid, "SIGKILL");
  }
  stop(force: boolean, immediate = false) {
    if (this.child) {
      if (immediate) killProcessTreeImmediately(this.child);
      else stopProcessTree(this.child, force);
    } else if (this.terminal)
      void this.terminal.stop().catch(() => undefined); // The run reports a failed close.
    else this.controller.abort();
  }
  dispose() {
    this.child?.stderr?.destroy();
    this.child?.unref();
  }
}
