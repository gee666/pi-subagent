import { randomUUID, randomBytes } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlFramer } from "./jsonl-framer.js";
import { parseWorkerEvent } from "./events.js";

// Linux abstract sockets have no filesystem entry. Environment values cannot contain NUL.
export function channelPath(value: string): string {
  return value.startsWith("@") ? "\0" + value.slice(1) : value;
}

/** One authenticated worker per attempt. Never use a terminal as a control stream. */
export function openWorkerChannel(
  onLine: (line: string) => void,
  ready: (pid: number) => void,
  fail: (error: Error) => void,
) {
  const key = randomBytes(32).toString("hex");
  const name = `pi-${randomUUID()}`;
  const path =
    process.platform === "win32"
      ? `\\\\.\\pipe\\${name}`
      : process.platform === "linux"
        ? "@" + name
        : join(Buffer.byteLength(tmpdir()) > 60 ? "/tmp" : tmpdir(), name);
  let worker: Socket | undefined;
  const clients = new Set<Socket>();
  const pending: string[] = [];
  const server = createServer((socket) => {
    clients.add(socket);
    socket.setTimeout(5000, () => socket.destroy());
    const frame = new JsonlFramer((line) => {
      if (socket.destroyed) return;
      if (worker === socket) return onLine(line);
      const hello = parseWorkerEvent(line);
      if (
        worker ||
        hello?.key !== key ||
        typeof hello.pid !== "number" ||
        !Number.isSafeInteger(hello.pid) ||
        hello.pid <= 1
      ) {
        socket.destroy();
        return;
      }
      worker = socket;
      socket.setTimeout(0);
      ready(hello.pid);
      for (const command of pending.splice(0)) socket.write(command);
    });
    socket.on("data", (chunk: Buffer) => {
      if ((worker && worker !== socket) || (!worker && socket.bytesRead > 4096 && !chunk.includes(10)))
        return socket.destroy();
      frame.write(chunk);
    });
    socket.on("end", () => frame.end());
    socket.on("error", (error) => {
      if (socket === worker) fail(error);
    });
    socket.on("close", () => clients.delete(socket));
  });
  server.on("error", fail);
  server.listen(channelPath(path));
  return {
    env: { PI_SUBAGENT_CHANNEL: path, PI_SUBAGENT_KEY: key },
    send(command: Record<string, unknown>): boolean {
      const line = JSON.stringify(command) + "\n";
      if (!worker) pending.push(line);
      else if (!worker.writable) return false;
      else worker.write(line);
      return true;
    },
    close() {
      server.close();
      for (const client of clients) client.destroy();
    },
  };
}
