import type { DetailBudget } from "./detail-budget.js";

export interface DetailChildRef {
  name?: string;
  agent: string;
  intelligence?: string;
  status: "running" | "success" | "error";
  task: string;
}

export type DetailEvent =
  | { type: "message"; label: string; text: string; at?: number; isError?: boolean; children?: DetailChildRef[] }
  | { type: "thinking"; text: string }
  | { type: "text"; text: string; assistantTurn?: number }
  | { type: "tool"; name: string; preview: string; arguments: string; isError?: boolean; result?: string }
  | { type: "children"; toolName: string; children: DetailChildRef[] };

export interface DetailBlock {
  kind: "task" | "resume";
  index: number;
  prompt: string;
  at?: number;
  /** Actual settings recorded for this task or resume, not the parent's model. */
  model?: string;
  thinkingLevel?: string;
  /** Preset recorded for this task, never inferred from model settings or later resumes. */
  intelligence?: string;
  events: DetailEvent[];
}

export interface DetailUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  turns: number;
}

export interface SubagentDetail {
  name: string;
  agent: string;
  /** Original preset label from the name registry or first task's session metadata. */
  intelligence?: string;
  model?: string;
  thinkingLevel?: string;
  tools?: string[];
  budget?: DetailBudget;
  createdAt?: number;
  sessionDir: string;
  sessionFile?: string;
  /** Working directory from the session header; absent until the worker has started. */
  cwd?: string;
  forkCount: number;
  blocks: DetailBlock[];
  usage: DetailUsage;
  toolCallCount: number;
  notes: string[];
}
