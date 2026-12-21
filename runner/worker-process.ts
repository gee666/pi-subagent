import { spawn, type ChildProcess } from "node:child_process";
import { shellfoxMode } from "../settings.js";
import { getPiSpawnCommand, killProcessTreeImmediately, stopProcessTree } from "./launch.js";
import { launchShellfox } from "./shellfox.js";
import type { RunAgentOptions } from "./options.js";
import { processRegistry } from "../storage/process-registry.js";

// Nested launches are supervised by the root even while their immediate parent is parked.
const tabs = processRegistry("worker-tabs", () => new Map<string, string>());

export class WorkerProcess {
  private child?: ChildProcess;
  private terminal?: Awaited<ReturnType<typeof launchShellfox>>;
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
    const parent = admission?.store.get(admission.token)?.parentToken;
    const mode = shellfoxMode(opts.settings);
    if (mode !== "off" && (mode === "required" || env.SHELLFOX_TERMINAL_MARKER)) {
      const terminal = await launchShellfox({
        mode,
        command,
        args: [...argsPrefix, ...args],
        cwd: opts.cwd,
        env,
        name: opts.subagentName ?? opts.agentName,
        parentId: parent ? tabs.get(parent) : undefined,
        signal: this.controller.signal,
      });
      if (terminal) {
        this.terminal = terminal;
        if (admission) tabs.set(admission.token, terminal.tabId);
        try {
          const code = await terminal.exit;
          if (code === 130) admission?.stop();
          callbacks.exit(code, null);
          callbacks.close(code, null);
        } finally {
          if (admission && admission.status !== "suspended" && admission.status !== "waking")
            tabs.delete(admission.token);
        }
        return;
      }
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

  park() {
    // Do not close an idle parent's terminal: Shellfox would also close its active children.
    if (this.child && process.platform !== "win32" && this.pid) process.kill(-this.pid, "SIGKILL");
    else if (this.pid) process.kill(this.pid, "SIGKILL");
  }
  stop(force: boolean, immediate = false) {
    if (this.child) {
      if (immediate) killProcessTreeImmediately(this.child);
      else stopProcessTree(this.child, force);
    } else if (this.terminal) this.terminal.stop();
    else this.controller.abort();
  }
  dispose() {
    this.child?.stderr?.destroy();
    this.child?.unref();
  }
}
