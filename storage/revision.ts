import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord } from "./values.js";

export function readRevision(directory: string, revision: number): unknown {
  const file = path.join(directory, `state-${revision}.json`);
  return JSON.parse(fs.readFileSync(fs.statSync(file).isDirectory() ? path.join(file, "state") : file, "utf8"));
}

/** Publish a complete, immutable revision. Contending writers retry instead of overwriting a winner. */
export function publishRevision(directory: string, revision: number, state: object): boolean {
  const destination = path.join(directory, `state-${revision}.json`);
  const staging = path.join(directory, "tmp", `${process.pid}-${randomUUID()}`);
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  const candidate = path.join(staging, "state");
  try {
    fs.writeFileSync(candidate, JSON.stringify(state), { flag: "wx", mode: 0o600, flush: true });
    try {
      fs.linkSync(candidate, destination);
    } catch (error) {
      if (!isRecord(error)) throw error;
      if (error.code === "EEXIST") return false;
      if (error.code !== "ENOTSUP" && error.code !== "EOPNOTSUPP") throw error;
      // Windows accessing WSL via UNC cannot create hard links. Atomic rename of a
      // nonempty directory, unlike a file, cannot replace another writer's revision.
      try {
        fs.renameSync(staging, destination);
      } catch (conflict) {
        if (fs.existsSync(destination)) return false;
        throw conflict;
      }
    }
    return true;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
