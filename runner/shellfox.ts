import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import type { ShellfoxMode } from "../settings.js";
import { channelPath, openWorkerChannel } from "./channel.js";
import { parseWorkerEvent } from "./events.js";

interface ShellfoxOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  name: string;
  mode: ShellfoxMode;
  /** The tab to open under. Defaults to this process's own tab; an empty ID means that the parent has none. */
  parentId?: string;
  signal: AbortSignal;
}

interface Program {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface ProgramExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function isSignal(value: unknown): value is NodeJS.Signals {
  return typeof value === "string" && value in constants.signals;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// The Windows installer puts a .cmd shim on PATH. Run its native CLI directly
// so neither a title nor a program argument is interpreted by cmd.exe.
async function executable(): Promise<string> {
  if (process.platform !== "win32") return "shellfox";
  const dirs = (process.env.PATH ?? "").split(";");
  if (process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, "Shellfox", "bin"));
  for (const dir of dirs) {
    if (!dir) continue;
    const shim = await readFile(join(dir, "shellfox.cmd"), "utf8").catch(() => "");
    const cli = /^"([A-Z]:\\[^"\r\n]+[\\/]shellfox-cli\.exe)"\s+%\*/im.exec(shim)?.[1];
    if (cli) return cli;
  }
  return "shellfox-cli.exe";
}

class ShellfoxError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`Shellfox: ${message}`);
    this.code = code;
  }
}

async function terminals(cli: string, action: string, args: string[], signal?: AbortSignal): Promise<unknown> {
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      cli,
      ["terminals", action, "--json", ...args],
      {
        windowsHide: true,
        signal,
        timeout: action === "wait" ? 0 : 15000,
      },
      (error, output) => {
        // Shellfox also uses JSON for nonzero CLI exits.
        if (error && !output) reject(error);
        else resolve(output);
      },
    );
  });
  const reply: unknown = JSON.parse(stdout);
  if (record(reply)) {
    if (reply.ok === true) return reply.value;
    if (record(reply.error) && typeof reply.error.code === "string" && typeof reply.error.message === "string") {
      throw new ShellfoxError(reply.error.code, reply.error.message);
    }
  }
  throw new Error(`Invalid Shellfox ${action} response`);
}

// A tab lasts as long as its program, so this script outlives Pi while the worker is paused. It runs
// what its supervisor sends and exits when that connection closes, which also covers a crashed supervisor.
// The connection keeps the environment out of the CLI's argv and the terminal's saved command.
// Avoid double quotes, backslashes, and percent signs here: the script crosses Windows command lines.
const bootstrap = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { stdin, stdout } = process;
const file = process.argv[1];
const { path, key } = JSON.parse(fs.readFileSync(file, 'utf8'));
// The supervisor may be gone before it can clean up.
fs.rmSync(require('node:path').dirname(file), { recursive: true });
const marker = process.env.SHELLFOX_TERMINAL_MARKER;
if (!marker) throw Error('Missing Shellfox tab marker');
let child, leaving = false, status = 1;
const send = (message) => socket.write(JSON.stringify(message) + String.fromCharCode(10));
const leave = () => {
  if (leaving) return;
  leaving = true;
  if (!child) process.exit(status);
  child.kill();
  setTimeout(() => { child.kill('SIGKILL'); }, 3000);
};
const run = ({ command, args, cwd, env }) => {
  const program = spawn(command, args, { cwd, env: { ...env, SHELLFOX_TERMINAL_MARKER: marker }, stdio: 'inherit' });
  child = program;
  const exited = (code, signal, error) => {
    child = undefined;
    status = code ?? 1;
    if (leaving) process.exit(status);
    send({ type: 'exit', code, signal, error });
  };
  program.on('error', (error) => { if (!program.pid) exited(1, null, error.message); });
  program.on('exit', (code, signal) => exited(code, signal));
};
const socket = require('node:net').connect(path, () => send({ key, pid: process.pid }));
socket.on('error', (error) => console.error(error.message));
socket.on('close', leave);
stdin.on('error', leave);
process.on('SIGHUP', leave);
process.on('SIGTERM', leave);
process.on('SIGINT', () => {});
const lines = require('node:readline').createInterface({ input: socket });
lines.on('error', leave);
lines.on('line', (line) => {
  const message = JSON.parse(line);
  const paused = message.type === 'pause';
  if (stdin.isTTY) stdin.setRawMode(paused);
  if (paused) stdin.resume();
  else stdin.pause();
  stdout.write(message.screen, () => { if (!paused && !leaving) run(message); });
});
`;

// Pi is killed abruptly on a pause, so undo the terminal modes it had set, then write below its last screen.
const resetTerminal =
  "\x1b[?2026l\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?2031l" +
  "\x1b[<u\x1b[>4;0m\x1b]9;4;0\x07\x1b[0m\x1b[?25h\x1b[999;1H\r\n";
const clearTerminal = "\x1b[2J\x1b[3J\x1b[H";

async function start(cli: string, parent: string, file: string, opts: ShellfoxOptions): Promise<string> {
  const distro = process.platform === "linux" && process.env.WSL_DISTRO_NAME;
  const program = [process.execPath, "-e", bootstrap, file];
  const launch = distro
    ? ["--", "wsl.exe", "--distribution", distro, "--cd", opts.cwd, "--exec", ...program]
    : ["--cwd", opts.cwd, "--", ...program];
  const result = await terminals(cli, "start", ["--parent", parent, "--title", opts.name, ...launch]);
  if (!record(result) || typeof result.tabId !== "string" || !uuid.test(result.tabId) || result.tabId === parent) {
    throw new Error("Shellfox start did not return a new tab ID");
  }
  return result.tabId;
}

function lostTab(error: unknown): boolean {
  return error instanceof ShellfoxError && ["TARGET_LOST", "NOT_FOUND"].includes(error.code);
}

async function wait(cli: string, tabId: string, signal: AbortSignal): Promise<number> {
  const result = await terminals(cli, "wait", [tabId], signal);
  if (
    !record(result) ||
    result.tabId !== tabId ||
    typeof result.exitCode !== "number" ||
    !Number.isInteger(result.exitCode)
  ) {
    throw new Error("Invalid Shellfox exit status");
  }
  return result.exitCode;
}

/** One worker's tab. It stays open between programs until `release` or `stop`. */
export class ShellfoxTab {
  /** Resolves with the script's exit code once the tab's program is gone, or 130 if the tab was closed. */
  readonly closed: Promise<number>;
  private readonly waiter = new AbortController();
  private closing?: Promise<void>;
  private finished = false;
  private started = false;
  private settle?: (exit: ProgramExit) => void;
  private fail?: (error: Error) => void;

  constructor(
    private readonly cli: string,
    readonly tabId: string,
    private readonly channel: ReturnType<typeof openWorkerChannel>,
    cleanup: () => Promise<void>,
  ) {
    this.closed = wait(cli, tabId, this.waiter.signal)
      .catch((error: unknown) => {
        if (this.closing || lostTab(error)) return 130;
        void this.stop().catch(() => undefined);
        throw error;
      })
      .finally(async () => {
        this.finished = true;
        channel.close();
        await cleanup();
        await this.closing;
      });
    // A paused tab has no caller awaiting it yet.
    this.closed.catch(() => undefined);
  }

  /** Start a program in the tab. Closing the tab ends it with code 130. */
  run(program: Program): Promise<ProgramExit> {
    const exit = new Promise<ProgramExit>((resolve, reject) => {
      this.settle = resolve;
      this.fail = reject;
    });
    const env = { ...program.env, PI_SUBAGENT_INTERACTIVE: "1" };
    this.channel.send({ ...program, env, type: "run", screen: this.started ? clearTerminal : "" });
    this.started = true;
    return Promise.race([exit, this.closed.then((code) => ({ code, signal: null }))]);
  }

  /** Handle a message from the script in the tab. */
  receive(line: string): void {
    const event = parseWorkerEvent(line);
    if (event?.type !== "exit" || this.closing) return;
    if (typeof event.error === "string") this.fail?.(new Error(event.error));
    else
      this.settle?.({
        code: typeof event.code === "number" ? event.code : null,
        signal: isSignal(event.signal) ? event.signal : null,
      });
  }

  /** Keep the tab for the next program, with a notice in place of the exited one. */
  pause(notice: string): void {
    this.channel.send({ type: "pause", screen: `${resetTerminal}${notice}\r\n` });
  }

  /** Let the tab end by itself. Shellfox 0.11.6 also closes its subtabs, so no child may still be running. */
  release(): void {
    this.channel.close();
  }

  /** Close the tab and its subtabs. */
  stop(): Promise<void> {
    if (this.finished) return Promise.resolve();
    this.closing ??= terminals(this.cli, "close", [this.tabId, "--yes"])
      .then(
        () => undefined,
        (error: unknown) => {
          if (!lostTab(error)) throw error;
        },
      )
      .finally(() => {
        // A failed close must not leave the script running or the caller blocked in wait.
        this.release();
        this.waiter.abort();
      });
    return this.closing;
  }
}

/** The caller must stop the returned tab if the signal aborted while it was opening. */
export async function openShellfoxTab(opts: ShellfoxOptions): Promise<ShellfoxTab | undefined> {
  if (opts.mode === "off") return undefined;
  opts.signal.throwIfAborted();
  const parent = opts.parentId ?? opts.env.SHELLFOX_TERMINAL_MARKER ?? process.env.SHELLFOX_TERMINAL_MARKER;
  let cli: string;
  try {
    if (!parent || !uuid.test(parent)) throw new Error("Missing or invalid Shellfox parent tab ID");
    cli = await executable();
    const tabs = await terminals(cli, "list", ["--tab", parent], opts.signal);
    // Exited programs remain valid parents while their tabs are retained.
    if (!Array.isArray(tabs) || !tabs.some((tab: unknown) => record(tab) && tab.id === parent)) {
      throw new Error("Shellfox parent tab not found");
    }
  } catch (error) {
    opts.signal.throwIfAborted();
    if (opts.mode === "auto") return undefined;
    throw error;
  }
  const dir = await mkdtemp(join(tmpdir(), "pi-shellfox-"));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  let tab: ShellfoxTab | undefined;
  const channel = openWorkerChannel(
    (line) => tab?.receive(line),
    () => {},
    // The script exits when its connection fails, which ends `closed`.
    () => {},
  );
  try {
    const file = join(dir, "launch.json");
    const { PI_SUBAGENT_CHANNEL: path, PI_SUBAGENT_KEY: key } = channel.env;
    await writeFile(file, JSON.stringify({ path: channelPath(path), key }), { mode: 0o600 });
    opts.signal.throwIfAborted();
    // Wait for the ID before acting on cancellation, even if aborted during start.
    const tabId = await start(cli, parent, file, opts);
    tab = new ShellfoxTab(cli, tabId, channel, cleanup);
    return tab;
  } catch (error) {
    channel.close();
    await cleanup();
    // Only a parser rejection proves an older CLI didn't dispatch the program.
    if (
      opts.mode === "auto" &&
      error instanceof ShellfoxError &&
      ["VALIDATION", "INVALID_ARGUMENT", "UNKNOWN_OPTION"].includes(error.code) &&
      /^Shellfox: (unknown|unrecognized|unsupported) (option|flag|argument):? ['"]?--parent['"]?\.?$/i.test(
        error.message,
      )
    ) {
      opts.signal.throwIfAborted();
      return undefined;
    }
    throw error;
  }
}
