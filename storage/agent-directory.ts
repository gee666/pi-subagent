/** Machine-wide directory of live main agents: unique names, status and inboxes. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomInt, randomUUID } from "node:crypto";
import { AGENT_NAMES } from "../agent-names.js";
import { configuredEnv, type SubagentSettings } from "../settings.js";
import { acquireNamesLock } from "./names-lock.js";
import { readNamesRegistry } from "./names-registry.js";
import { isRecord } from "./values.js";

export const AGENTS_DIR_ENV = "PI_SUBAGENT_AGENTS_DIR";
/** A live owner rewrites its record at least this often. */
export const HEARTBEAT_MS = 30_000;
/** Records older than this are stale even if their pid was reused by another process. */
const STALE_MS = 5 * 60_000;

export type MainAgentStatus = "running" | "idle";

export interface MainAgentRecord {
  version: 1;
  name: string;
  pid: number;
  sessionId: string;
  cwd: string;
  /** The agent's delegation-tree registry, so new names avoid its subagents. */
  namesFile?: string;
  status: MainAgentStatus;
  startedAt: number;
  updatedAt: number;
}

export interface ExternalMessage {
  from: string;
  fromCwd: string;
  /** Recipient session, so a later holder of the same name never reads it. */
  toSessionId: string;
  message: string;
  sentAt: number;
}

/** Per-user default under the OS temp dir: pids are only meaningful on this machine. */
export function agentsDirectory(settings?: SubagentSettings): string {
  const configured = configuredEnv(AGENTS_DIR_ENV, settings);
  if (configured) return path.resolve(configured);
  let user: string;
  try {
    user = os.userInfo().username;
  } catch {
    user = String(process.getuid?.() ?? "user");
  }
  return path.join(os.tmpdir(), `pi-subagent-agents-${user.replace(/[^a-zA-Z0-9_.-]+/g, "_")}`);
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return isRecord(err) && err.code === "EPERM";
  }
}

function parseRecord(value: unknown): MainAgentRecord | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined;
  const { name, pid, sessionId, cwd, namesFile, status, startedAt, updatedAt } = value;
  if (typeof name !== "string" || typeof sessionId !== "string" || typeof cwd !== "string") return undefined;
  if (typeof pid !== "number" || typeof startedAt !== "number" || typeof updatedAt !== "number") return undefined;
  if (status !== "running" && status !== "idle") return undefined;
  if (namesFile !== undefined && typeof namesFile !== "string") return undefined;
  return { version: 1, name, pid, sessionId, cwd, namesFile, status, startedAt, updatedAt };
}

function readRecordFile(file: string): MainAgentRecord | undefined {
  try {
    return parseRecord(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}

const isLive = (record: MainAgentRecord, now: number) => now - record.updatedAt < STALE_MS && isPidAlive(record.pid);

/** Live main agents sorted by name. Stale records are removed as they are found. */
export function listMainAgents(dir: string, now = Date.now()): MainAgentRecord[] {
  let files: string[];
  try {
    files = fs.readdirSync(path.join(dir, "agents")).filter((file) => file.endsWith(".json"));
  } catch {
    return [];
  }
  const live: MainAgentRecord[] = [];
  for (const file of files) {
    const full = path.join(dir, "agents", file);
    const record = readRecordFile(full);
    if (record && isLive(record, now)) live.push(record);
    else if (!record || now - record.updatedAt >= STALE_MS || !isPidAlive(record.pid)) removeStale(dir, full);
  }
  return live.sort((a, b) => a.name.localeCompare(b.name));
}

function removeStale(dir: string, file: string): void {
  try {
    fs.rmSync(file, { force: true });
    fs.rmSync(path.join(dir, "inbox", path.basename(file, ".json")), { recursive: true, force: true });
  } catch {
    /* Another process cleaned it first. */
  }
}

export function findMainAgent(dir: string, name: string): MainAgentRecord | undefined {
  const record = readRecordFile(recordFile(dir, name));
  return record && isLive(record, Date.now()) ? record : undefined;
}

/** Serialize every machine-wide name allocation, main and subagent alike. */
export async function withAgentNamesLock<T>(dir: string, fn: () => T | Promise<T>): Promise<T> {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const release = await acquireNamesLock(path.join(dir, "names"));
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Lowercase names held by live main agents and their delegation trees. Call under the names lock. */
export function takenAgentNames(dir: string, extraNamesFiles: Array<string | undefined> = []): Set<string> {
  const taken = new Set<string>();
  const files = new Set(extraNamesFiles.filter((file): file is string => !!file));
  for (const record of listMainAgents(dir)) {
    taken.add(record.name.toLowerCase());
    if (record.namesFile) files.add(record.namesFile);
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
    const current = request.preferred ? findMainAgent(dir, request.preferred) : undefined;
    const ownsPreferred = current?.sessionId === request.sessionId && current.pid === process.pid;
    const taken = takenAgentNames(dir, [request.namesFile]);
    let name: string | undefined;
    if (request.preferred && (ownsPreferred || !taken.has(request.preferred.toLowerCase()))) name = request.preferred;
    if (!name) {
      const available = AGENT_NAMES.filter((candidate) => !taken.has(candidate.toLowerCase()));
      if (available.length === 0)
        throw new Error(`All ${AGENT_NAMES.length} agent names are held by live agents on this machine.`);
      name = available[randomInt(available.length)];
    }
    const now = Date.now();
    const record: MainAgentRecord = {
      version: 1,
      name,
      pid: process.pid,
      sessionId: request.sessionId,
      cwd: request.cwd,
      ...(request.namesFile ? { namesFile: request.namesFile } : {}),
      status: request.status,
      startedAt: ownsPreferred && current ? current.startedAt : now,
      updatedAt: now,
    };
    writeAtomic(recordFile(dir, name), record);
    return record;
  });
}

/** Rewrite our record. Returns false when another live agent now holds the name. */
export function updateMainAgent(dir: string, record: MainAgentRecord): boolean {
  const current = readRecordFile(recordFile(dir, record.name));
  if (current && (current.pid !== record.pid || current.sessionId !== record.sessionId) && isLive(current, Date.now()))
    return false;
  record.updatedAt = Date.now();
  writeAtomic(recordFile(dir, record.name), record);
  return true;
}

export function releaseMainAgent(dir: string, record: MainAgentRecord): void {
  const file = recordFile(dir, record.name);
  const current = readRecordFile(file);
  if (current && current.pid === record.pid && current.sessionId === record.sessionId) fs.rmSync(file, { force: true });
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

function parseMessage(value: unknown): ExternalMessage | undefined {
  if (!isRecord(value)) return undefined;
  const { from, fromCwd, toSessionId, message, sentAt } = value;
  if (typeof from !== "string" || typeof fromCwd !== "string" || typeof toSessionId !== "string") return undefined;
  if (typeof message !== "string" || typeof sentAt !== "number") return undefined;
  return { from, fromCwd, toSessionId, message, sentAt };
}

/** Remove and return this session's pending messages in send order. Others' leftovers are discarded. */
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
      fs.rmSync(full, { force: true });
    } catch {
      continue;
    }
    if (parsed?.toSessionId === record.sessionId) messages.push(parsed);
  }
  return messages;
}
