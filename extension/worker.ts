import { connect, type Socket } from "node:net";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { channelPath } from "../runner/channel.js";
import { JsonlFramer } from "../runner/jsonl-framer.js";
import { parseWorkerEvent } from "../runner/events.js";
import { isRecord } from "../types/records.js";
import { decodeNestedBroadcast, forwardNestedBroadcast } from "./broadcast.js";
import { sendLeadMessage } from "./agent-messages.js";
import { refreshWorkerAllowance } from "./tool-registration.js";
import type { ExtensionState } from "./state.js";

export interface WorkerConnection {
  client: Socket;
  epoch: number;
  pending: Set<string>;
}

/** The worker owns the terminal. Only this connection carries commands and ordered lifecycle events. */
export function registerWorker(state: ExtensionState): void {
  const path = process.env.PI_SUBAGENT_CHANNEL;
  const key = process.env.PI_SUBAGENT_KEY;
  if ((!state.workerConnection && (!path || !key)) || state.currentDepth <= 0) return;
  delete process.env.PI_SUBAGENT_CHANNEL;
  delete process.env.PI_SUBAGENT_KEY;
  const { pi } = state;
  const interactive = process.env.PI_SUBAGENT_INTERACTIVE === "1";
  let socket: Socket | undefined;
  let closing = false;
  let epoch = state.workerConnection?.epoch ?? 0;
  let done: (() => void) | undefined;
  let turnActive = false;
  const pending = state.workerConnection?.pending ?? new Set<string>();
  const emit = (event: object) => {
    if (socket?.writable) socket.write(JSON.stringify(event) + "\n");
  };
  const answer = (id: string, command: string, error?: string) => {
    emit({ type: "response", id, command, success: !error, error });
  };
  const consumed = (id: string) => {
    if (pending.delete(id)) answer(id, "prompt");
  };
  function finish(ctx: ExtensionContext) {
    if (closing) return;
    closing = true;
    socket?.end();
    done?.();
    if (interactive) ctx.shutdown();
  }
  async function command(line: string, ctx: ExtensionContext) {
    const request = parseWorkerEvent(line);
    if (!request || closing) return;
    if (request.type === "finish") {
      // A user can start another turn between the settlement and the parent's reply.
      if (request.epoch === epoch && ctx.isIdle() && !ctx.hasPendingMessages()) {
        emit({ type: "finished" });
        finish(ctx);
      }
      return;
    }
    const { id, type, message, provider, modelId, level } = request;
    if (typeof id !== "string" || typeof type !== "string") return;
    try {
      if (type === "prompt" && typeof message === "string") {
        refreshWorkerAllowance(state, ctx);
        if (decodeNestedBroadcast(message)) {
          await forwardNestedBroadcast(state, message, ctx);
          answer(id, type);
          return;
        }
        pending.add(id);
        sendLeadMessage(pi, message, id, request.task === true);
        // An active run has already queued the message, but may not read it until a long tool call ends.
        // hasPendingMessages() ignores extension messages. Idle delivery is confirmed by message_start.
        if (turnActive && !ctx.isIdle()) consumed(id);
        return;
      }
      if (type === "set_model" && typeof provider === "string" && typeof modelId === "string") {
        const model = ctx.modelRegistry.find(provider, modelId);
        if (!model || !(await pi.setModel(model))) throw new Error(`Cannot select ${provider}/${modelId}`);
      } else if (
        type === "set_thinking_level" &&
        (level === "off" ||
          level === "minimal" ||
          level === "low" ||
          level === "medium" ||
          level === "high" ||
          level === "xhigh" ||
          level === "max")
      ) {
        pi.setThinkingLevel(level);
      } else throw new Error("Invalid worker command");
      answer(id, type);
    } catch (error) {
      pending.delete(id);
      answer(id, type, error instanceof Error ? error.message : String(error));
    }
  }
  function start(ctx: ExtensionContext) {
    if (socket) return;
    const previous = state.workerConnection;
    const client = previous?.client ?? (path ? connect(channelPath(path)) : undefined);
    if (!client) return;
    state.workerConnection = { client, epoch, pending };
    socket = client;
    state.workerOutput = client;
    if (previous) client.resume();
    const frames = new JsonlFramer((line) => void command(line, ctx));
    client.on("data", (chunk: Buffer) => frames.write(chunk));
    client.on("error", (error) => console.error("[pi-subagent] Worker channel:", error.message));
    client.on("close", () => {
      if (!closing) {
        ctx.abort();
        finish(ctx);
      }
    });
    if (!previous) emit({ key, pid: process.pid });
    emit({ type: "subagent_background", running: state.backgroundJobs.size + state.pendingCompletionDeliveries.size });
  }
  if (interactive) {
    pi.on("session_shutdown", ({ reason }) => {
      if (reason !== "reload" || !socket || !state.workerConnection) return;
      state.workerConnection.epoch = epoch;
      socket.pause();
      socket.removeAllListeners("data");
      socket.removeAllListeners("close");
      socket.removeAllListeners("error");
      socket.on("error", () => socket?.destroy());
    });
    pi.on("resources_discover", (_event, ctx) => {
      setImmediate(() => start(ctx));
    });
    pi.on("input", (event) => {
      if (event.source !== "interactive" || decodeNestedBroadcast(event.text)) return;
      if (closing) return { action: "handled" };
      epoch++;
      emit({ type: "user_steer" });
    });
    // Changing the session would detach the worker from its budget and saved identity.
    pi.on("session_before_switch", () => ({ cancel: true }));
    pi.on("session_before_fork", () => ({ cancel: true }));
  } else {
    // Print mode waits for this command instead of exiting after the first model turn.
    pi.registerCommand("pi-subagent-worker", {
      description: "Run the assigned worker until the supervisor releases it",
      handler: async (_args, ctx) =>
        new Promise<void>((resolve) => {
          done = resolve;
          start(ctx);
        }),
    });
  }
  pi.on("message_start", ({ message }) => {
    if (message.role === "custom" && isRecord(message.details) && typeof message.details.workerRequestId === "string")
      consumed(message.details.workerRequestId);
  });
  pi.on("turn_start", (event) => {
    turnActive = true;
    epoch++;
    emit(event);
  });
  pi.on("turn_end", (event) => emit({ type: event.type, message: event.message }));
  pi.on("message_end", (event) => {
    // Direct input stays in the worker's own session, including any attachments.
    if (event.message.role !== "user") emit(event);
  });
  pi.on("message_update", () => emit({ type: "message_update" }));
  pi.on("tool_execution_start", emit);
  pi.on("tool_execution_update", () => emit({ type: "tool_execution_update" }));
  pi.on("tool_execution_end", ({ type, toolName, toolCallId }) => emit({ type, toolName, toolCallId }));
  pi.on("agent_end", () => emit({ type: "agent_end" }));
  pi.on("agent_settled", (_event, ctx) => {
    turnActive = false;
    const current = epoch;
    setImmediate(() => {
      if (current === epoch && ctx.isIdle()) emit({ type: "agent_settled", epoch });
    });
  });
}
