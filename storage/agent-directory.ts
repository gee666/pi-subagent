/** Machine-wide directory of live main agents: unique names, status and inboxes. */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomInt, randomUUID } from "node:crypto";
import { AGENT_NAMES } from "../agent-names.js";
import { configuredEnv, type SubagentSettings } from "../settings.js";
import { acquireNamesLock } from "./names-lock.js";
import { readNamesRegistry } from "./names-registry.js";
import { isRecord } from "./values.js";
import { localPathFrom, machineEnv } from "./machine-env.js";

export const AGENTS_DIR_ENV = "PI_SUBAGENT_AGENTS_DIR";
const REJECTED_SUFFIX = ".rejected";
/** Records refresh this often so other OS environments (WSL vs Windows) can judge liveness. */
export const HEARTBEAT_MS = 20_000;
/** Another environment's agent is listed while its heartbeat is this recent. */
const FOREIGN_LIVE_MS = 90_000;
/** Another environment's name stays reserved this long, covering sleep, before it may be pruned. */
const FOREIGN_RESERVE_MS = 60 * 60_000;

export type MainAgentStatus = "running" | "idle";

export interface MainAgentRecord {
  version: 1;
  name: string;
  /** OS environment; pids are only checked against records from the same one. */
  host: string;
  wslDistro?: string;
  pid: number;
  /** Distinguishes a reused pid where the OS exposes process start times (Linux). */
  pidStart?: string;
  sessionId: string;
  cwd: string;
  /** The agent's delegation-tree registry, so new names avoid its subagents. */
  namesFile?: string;
  status: MainAgentStatus;
  updatedAt: number;
}

export interface ExternalMessage {
  from: string;
  fromCwd: string;
  /** Recipient session, so a later holder of the same name never reads it. */
  toSessionId: string;
  message: string;
}

const KNOWN_NAMES = new Map(AGENT_NAMES.map((name) => [name.toLowerCase(), name]));

/** The pool spelling of a name, or undefined for anything outside the pool. */
export function canonicalAgentName(name: string): string | undefined {
  return KNOWN_NAMES.get(name.toLowerCase());
}

/** Per-user and local to this machine; WSL shares the Windows temp directory with Windows. */
export function agentsDirectory(settings?: SubagentSettings): string {
  const configured = configuredEnv(AGENTS_DIR_ENV, settings);
  return configured ? path.resolve(configured) : machineEnv().defaultDirectory;
}

/**
 * Create the directory or verify an existing one. Messages become prompts, so a
 * directory another user can write to (or a symlink, e.g. planted in a shared /tmp) is refused.
 */
function ensureAgentsDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) throw new Error(`Agent directory ${dir} is not a real directory.`);
  const uid = process.getuid?.();
  if (uid === undefined) return; // Windows: the temp directory is already per-user.
  if (stat.uid !== uid)
    throw new Error(`Agent directory ${dir} is owned by another user. Set ${AGENTS_DIR_ENV} to a private directory.`);
  if ((stat.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

const fileKey = (name: string) => encodeURIComponent(name.toLowerCase());
const recordFile = (dir: string, name: string) => path.join(dir, "agents", `${fileKey(name)}.json`);
const inboxDir = (dir: string, name: string) => path.join(dir, "inbox", fileKey(name));

function writeAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(tmp, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}

function processStart(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 22 (starttime); fields after the parenthesized command name start at field 3.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

const OWN_START = processStart(process.pid);

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return isRecord(err) && err.code === "EPERM";
  }
}

const isForeign = (record: MainAgentRecord) => record.host !== machineEnv().host;

function isLive(record: MainAgentRecord): boolean {
  if (isForeign(record)) return Date.now() - record.updatedAt < FOREIGN_LIVE_MS;
  if (!isPidAlive(record.pid)) return false;
  const start = record.pidStart === undefined ? undefined : processStart(record.pid);
  return start === undefined || start === record.pidStart;
}

/** Live, or another environment's agent that may only be asleep: its name stays taken. */
const isReserved = (record: MainAgentRecord) =>
  isLive(record) || (isForeign(record) && Date.now() - record.updatedAt < FOREIGN_RESERVE_MS);

const sameHolder = (a: MainAgentRecord, b: MainAgentRecord) =>
  a.host === b.host && a.pid === b.pid && a.sessionId === b.sessionId;

export function isOwnRecord(record: MainAgentRecord, sessionId: string): boolean {
  return !isForeign(record) && record.pid === process.pid && record.sessionId === sessionId;
}

function parseRecord(value: unknown): MainAgentRecord | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined;
  const { name, host, wslDistro, pid, pidStart, sessionId, cwd, namesFile, status, updatedAt } = value;
  if (typeof name !== "string" || !canonicalAgentName(name)) return undefined;
  if (typeof sessionId !== "string" || typeof cwd !== "string" || typeof pid !== "number") return undefined;
  if (status !== "running" && status !== "idle") return undefined;
  if (namesFile !== undefined && typeof namesFile !== "string") return undefined;
  if (pidStart !== undefined && typeof pidStart !== "string") return undefined;
  if (typeof host !== "string" || typeof updatedAt !== "number") return undefined;
  if (wslDistro !== undefined && typeof wslDistro !== "string") return undefined;
  return { version: 1, name, host, wslDistro, pid, pidStart, sessionId, cwd, namesFile, status, updatedAt };
}

function readRecordFile(file: string): MainAgentRecord | undefined {
  try {
    return parseRecord(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}

function recordFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(path.join(dir, "agents"))
      .filter((file) => file.endsWith(".json"))
      .map((file) => path.join(dir, "agents", file));
  } catch {
    return [];
  }
}

/** Live main agents sorted by name. Read-only; stale records are pruned under the names lock. */
export function listMainAgents(dir: string): MainAgentRecord[] {
  return recordFiles(dir)
    .map(readRecordFile)
    .filter((record): record is MainAgentRecord => !!record && isLive(record))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function pruneStale(dir: string): void {
  for (const file of recordFiles(dir)) {
    const record = readRecordFile(file);
    if (!record || !isReserved(record)) fs.rmSync(file, { force: true });
  }
}

export function findMainAgent(dir: string, name: string): MainAgentRecord | undefined {
  if (!canonicalAgentName(name)) return undefined;
  const record = readRecordFile(recordFile(dir, name));
  return record && isLive(record) ? record : undefined;
}

/** Serialize every machine-wide name allocation, main and subagent alike. */
export async function withAgentNamesLock<T>(dir: string, fn: () => T | Promise<T>): Promise<T> {
  ensureAgentsDir(dir);
  const release = await acquireNamesLock(path.join(dir, "names"));
  try {
    pruneStale(dir);
    return await fn();
  } finally {
    release();
  }
}

/** Lowercase names held by live main agents and their delegation trees. Call under the names lock. */
export function takenAgentNames(dir: string, extraNamesFiles: Array<string | undefined> = []): Set<string> {
  const taken = new Set<string>();
  const files = new Set(extraNamesFiles.filter((file): file is string => !!file));
  for (const file of recordFiles(dir)) {
    const record = readRecordFile(file);
    if (!record || !isReserved(record)) continue;
    taken.add(record.name.toLowerCase());
    const namesFile = record.namesFile && localPathFrom(record.namesFile, record);
    if (namesFile) files.add(namesFile);
  }
  for (const file of files) {
    try {
      if (!fs.existsSync(file)) continue;
      for (const name of Object.keys(readNamesRegistry(file).agents)) taken.add(name.toLowerCase());
    } catch {
      /* An unreadable tree cannot reserve names. */
    }
  }
  return taken;
}

export interface ClaimRequest {
  /** Name persisted in the session; reclaimed when no other live agent holds it. */
  preferred?: string;
  sessionId: string;
  cwd: string;
  namesFile?: string;
  status: MainAgentStatus;
}

export async function claimMainAgentName(dir: string, request: ClaimRequest): Promise<MainAgentRecord> {
  return withAgentNamesLock(dir, () => {
    const env = machineEnv();
    const record: MainAgentRecord = {
      version: 1,
      name: "",
      host: env.host,
      ...(env.wslDistro ? { wslDistro: env.wslDistro } : {}),
      pid: process.pid,
      ...(OWN_START !== undefined ? { pidStart: OWN_START } : {}),
      sessionId: request.sessionId,
      cwd: request.cwd,
      ...(request.namesFile ? { namesFile: request.namesFile } : {}),
      status: request.status,
      updatedAt: Date.now(),
    };
    const preferred = request.preferred ? canonicalAgentName(request.preferred) : undefined;
    const currentFile = preferred ? readRecordFile(recordFile(dir, preferred)) : undefined;
    const current = currentFile && isReserved(currentFile) ? currentFile : undefined;
    const taken = takenAgentNames(dir, [request.namesFile]);
    if (preferred && (current ? sameHolder(current, record) : !taken.has(preferred.toLowerCase())))
      record.name = preferred;
    else {
      const available = AGENT_NAMES.filter((candidate) => !taken.has(candidate.toLowerCase()));
      if (available.length === 0)
        throw new Error(`All ${AGENT_NAMES.length} agent names are held by live agents on this machine.`);
      record.name = available[randomInt(available.length)];
    }
    // Leftover messages belong to a previous holder. A reload keeps its session and its messages.
    const previous = readRecordFile(recordFile(dir, record.name));
    if (previous?.sessionId !== record.sessionId) clearInbox(dir, record.name);
    writeAtomic(recordFile(dir, record.name), record);
    return record;
  });
}

function clearInbox(dir: string, name: string): void {
  fs.rmSync(inboxDir(dir, name), { recursive: true, force: true });
}

/** Refresh our record. False when another agent now holds the name (ours was pruned while asleep). */
export function updateMainAgent(dir: string, record: MainAgentRecord): boolean {
  const current = readRecordFile(recordFile(dir, record.name));
  if (current && !sameHolder(current, record)) return false;
  record.updatedAt = Date.now();
  writeAtomic(recordFile(dir, record.name), record);
  return true;
}

/** Keeps the inbox: a reload reclaims the name for the same session and still wants its messages. */
export function releaseMainAgent(dir: string, record: MainAgentRecord): void {
  const file = recordFile(dir, record.name);
  const current = readRecordFile(file);
  if (current && sameHolder(current, record)) fs.rmSync(file, { force: true });
}

let messageSequence = 0;

/** Drop a message in the recipient's inbox. Returns the file whose removal acknowledges pickup. */
export function postExternalMessage(dir: string, to: MainAgentRecord, message: Omit<ExternalMessage, "toSessionId">) {
  // File names sort in send order: by time, then by this process's sequence within one millisecond.
  const order = `${Date.now().toString(36).padStart(10, "0")}-${(messageSequence++).toString(36).padStart(8, "0")}`;
  const file = path.join(inboxDir(dir, to.name), `${order}-${randomUUID()}.json`);
  writeAtomic(file, { ...message, toSessionId: to.sessionId } satisfies ExternalMessage);
  return file;
}

export type PickupState = "pending" | "delivered" | "rejected";

/** Whether the recipient took a posted message. A rejection is consumed by this check. */
export function pickupState(file: string): PickupState {
  if (fs.existsSync(file)) return "pending";
  const rejected = `${file}${REJECTED_SUFFIX}`;
  if (!fs.existsSync(rejected)) return "delivered";
  fs.rmSync(rejected, { force: true });
  return "rejected";
}

function parseMessage(value: unknown): ExternalMessage | undefined {
  if (!isRecord(value)) return undefined;
  const { from, fromCwd, toSessionId, message } = value;
  if (typeof from !== "string" || typeof fromCwd !== "string" || typeof toSessionId !== "string") return undefined;
  if (typeof message !== "string") return undefined;
  return { from, fromCwd, toSessionId, message };
}

/** Remove and return this session's pending messages in send order. Messages for another session are rejected. */
export function takeExternalMessages(dir: string, record: MainAgentRecord): ExternalMessage[] {
  const inbox = inboxDir(dir, record.name);
  let files: string[];
  try {
    files = fs
      .readdirSync(inbox)
      .filter((file) => file.endsWith(".json"))
      .sort();
  } catch {
    return [];
  }
  const messages: ExternalMessage[] = [];
  for (const file of files) {
    const full = path.join(inbox, file);
    let parsed: ExternalMessage | undefined;
    try {
      parsed = parseMessage(JSON.parse(fs.readFileSync(full, "utf8")));
    } catch {
      parsed = undefined; // Senders rename complete files into place, so this one is corrupt.
    }
    try {
      if (parsed?.toSessionId === record.sessionId) {
        fs.rmSync(full, { force: true });
        messages.push(parsed);
      } else fs.renameSync(full, `${full}${REJECTED_SUFFIX}`);
    } catch {
      /* Retried on the next check. */
    }
  }
  return messages;
}
