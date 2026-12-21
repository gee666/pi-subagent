import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ShellfoxMode } from "../settings.js";

interface ShellfoxOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  name: string;
  mode: ShellfoxMode;
  parentId?: string;
  signal: AbortSignal;
}

interface ShellfoxLaunch {
  tabId: string;
  exit: Promise<number>;
  stop: () => void;
}

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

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

// Keep the worker key and full environment out of the CLI's argv and the
// terminal's saved command. Consume the private file before starting Pi.
const bootstrap = `
const fs = require('node:fs');
const file = process.argv[1];
const { command, args, env } = JSON.parse(fs.readFileSync(file, 'utf8'));
fs.unlinkSync(file);
if (!process.env.SHELLFOX_TERMINAL_MARKER) throw Error('Missing Shellfox tab marker');
env.SHELLFOX_TERMINAL_MARKER = process.env.SHELLFOX_TERMINAL_MARKER;
const child = require('node:child_process').spawnSync(command, args, { env, stdio: 'inherit' });
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
`;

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

function monitor(cli: string, tabId: string, signal: AbortSignal, cleanup: () => Promise<void>): ShellfoxLaunch {
  const waiter = new AbortController();
  let finished = false;
  let closing: Promise<unknown> | undefined;
  const stop = () => {
    if (finished || closing) return;
    closing = terminals(cli, "close", [tabId, "--yes"]);
    // A failed close must not leave the caller blocked in wait forever.
    closing.then(
      () => waiter.abort(),
      () => waiter.abort(),
    );
  };
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  const exit = wait(cli, tabId, waiter.signal)
    .catch((error: unknown) => {
      if (closing || lostTab(error)) return 130;
      stop();
      throw error;
    })
    .finally(async () => {
      finished = true;
      signal.removeEventListener("abort", stop);
      await cleanup();
      await closing?.catch((error: unknown) => {
        if (!lostTab(error)) throw error;
      });
    });
  return { tabId, exit, stop };
}

export async function launchShellfox(opts: ShellfoxOptions): Promise<ShellfoxLaunch | undefined> {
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
  try {
    const file = join(dir, "launch.json");
    const env = { ...opts.env, PI_SUBAGENT_INTERACTIVE: "1" };
    await writeFile(file, JSON.stringify({ command: opts.command, args: opts.args, env }), { mode: 0o600 });
    opts.signal.throwIfAborted();
    // Wait for the ID before acting on cancellation, even if aborted during start.
    const tabId = await start(cli, parent, file, opts);
    return monitor(cli, tabId, opts.signal, cleanup);
  } catch (error) {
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
