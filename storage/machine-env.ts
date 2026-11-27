/**
 * The OS environment this process runs in. WSL distributions and Windows share
 * one machine but not one pid space, so agents in different environments meet in
 * the Windows temp directory and judge each other's liveness by heartbeat.
 */
import { execFileSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";

export interface MachineEnv {
  /** Pids are comparable only between records with the same host id. */
  host: string;
  /** WSL distribution name, so Windows can reach this environment's paths. */
  wslDistro?: string;
  /** Default shared directory for agent records and inboxes. */
  defaultDirectory: string;
}

const safe = (value: string) => value.replace(/[^a-zA-Z0-9_.-]+/g, "_");

function localUser(): string {
  try {
    return os.userInfo().username;
  } catch {
    return String(process.getuid?.() ?? "user");
  }
}

/** Windows %TEMP% and %USERNAME% via interop, or undefined when interop is unavailable. */
function windowsTempFromWsl(): { directory: string; user: string } | undefined {
  try {
    const out = execFileSync("cmd.exe", ["/d", "/c", "echo %TEMP%^|%USERNAME%"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
      cwd: "/",
    }).trim();
    const [temp, user] = out.split("|");
    if (!temp || !user || temp.includes("%")) return undefined;
    const directory = execFileSync("wslpath", ["-u", temp], { encoding: "utf8", timeout: 5000 }).trim();
    return directory ? { directory, user } : undefined;
  } catch {
    return undefined;
  }
}

function detect(): MachineEnv {
  const wsl = process.platform === "linux" && (!!process.env.WSL_DISTRO_NAME || /microsoft/i.test(os.release()));
  if (wsl) {
    const distro = process.env.WSL_DISTRO_NAME || "wsl";
    const windows = windowsTempFromWsl();
    if (windows)
      return {
        host: `wsl:${distro}`,
        wslDistro: distro,
        defaultDirectory: path.join(windows.directory, `pi-subagent-agents-${safe(windows.user)}`),
      };
  }
  return {
    host: `${process.platform}:${os.hostname()}`,
    ...(wsl ? { wslDistro: process.env.WSL_DISTRO_NAME || "wsl" } : {}),
    defaultDirectory: path.join(os.tmpdir(), `pi-subagent-agents-${safe(localUser())}`),
  };
}

let cached: MachineEnv | undefined;

export function machineEnv(): MachineEnv {
  return (cached ??= detect());
}

/** Translate a path recorded by another environment of this machine, or undefined if unreachable. */
export function localPathFrom(recorded: string, from: { wslDistro?: string }): string | undefined {
  const own = machineEnv();
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(recorded);
  const unc = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)\\(.*)$/i.exec(recorded);
  if (process.platform === "win32") {
    if (!recorded.startsWith("/")) return recorded;
    const mount = /^\/mnt\/([a-z])\/(.*)$/.exec(recorded);
    if (mount) return `${mount[1].toUpperCase()}:\\${mount[2].replace(/\//g, "\\")}`;
    return from.wslDistro ? `\\\\wsl.localhost\\${from.wslDistro}${recorded.replace(/\//g, "\\")}` : undefined;
  }
  if (own.wslDistro && drive) return `/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, "/")}`;
  if (own.wslDistro && unc && unc[1].toLowerCase() === own.wslDistro.toLowerCase())
    return `/${unc[2].replace(/\\/g, "/")}`;
  if (!recorded.startsWith("/")) return undefined;
  return !from.wslDistro || from.wslDistro === own.wslDistro ? recorded : undefined;
}
