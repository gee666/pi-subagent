import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "../agents.js";
import { SUBAGENT_FALLBACK_MODEL_ENV } from "../runner/constants.js";
import type { SubagentModelSettings } from "../storage/name-records.js";

type Registry = Pick<ExtensionContext["modelRegistry"], "find" | "getAll">;

/** A configuration mistake the caller can fix before anything is launched. */
export class SubagentModelError extends Error {}

export interface ModelProblem {
  model: string;
  /** Present when the provider exists but has no such model. */
  suggestion?: string;
  unknownProvider: boolean;
}

function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++)
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    previous = current;
  }
  return previous[b.length];
}

function closest(value: string, candidates: string[]): string | undefined {
  let best: { candidate: string; cost: number } | undefined;
  for (const candidate of new Set(candidates)) {
    const cost = distance(value.toLowerCase(), candidate.toLowerCase());
    if (!best || cost < best.cost) best = { candidate, cost };
  }
  return best && best.cost <= Math.max(2, Math.floor(value.length / 4)) ? best.candidate : undefined;
}

function check(registry: Registry, provider: string, id: string): ModelProblem | undefined {
  if (registry.find(provider, id)) return undefined;
  const models = registry.getAll();
  const providerModels = models.filter((model) => model.provider === provider).map((model) => model.id);
  if (!providerModels.length)
    return {
      model: `${provider}/${id}`,
      suggestion: closest(
        provider,
        models.map((model) => model.provider),
      ),
      unknownProvider: true,
    };
  return { model: `${provider}/${id}`, suggestion: closest(id, providerModels), unknownProvider: false };
}

/**
 * Pi starts a known provider with an unknown model id anyway, and every request then fails.
 * Retrying extensions can turn that into a worker that never runs, so catch it before launch.
 * A bare model pattern is left to Pi, which exits at once when nothing matches.
 */
export function findModelProblem(
  registry: Registry,
  spec: { provider?: string; model?: string },
): ModelProblem | undefined {
  const model = spec.model;
  if (!model) return undefined;
  if (spec.provider) {
    const id = model.startsWith(`${spec.provider}/`) ? model.slice(spec.provider.length + 1) : model;
    return check(registry, spec.provider, id);
  }
  // Provider IDs may contain slashes: accept any split that names a known model.
  const splits: Array<[string, string]> = [];
  for (let index = model.indexOf("/"); index > 0; index = model.indexOf("/", index + 1))
    splits.push([model.slice(0, index), model.slice(index + 1)]);
  if (!splits.length || splits.some(([provider, id]) => registry.find(provider, id))) return undefined;
  const known = splits.find(([provider]) => registry.getAll().some((entry) => entry.provider === provider));
  return known ? check(registry, known[0], known[1]) : undefined;
}

export function describeModelProblem(problem: ModelProblem): string {
  const hint = problem.suggestion ? ` Did you mean "${problem.suggestion}"?` : "";
  return `${problem.unknownProvider ? "unknown provider in" : "unknown model"} ${problem.model}.${hint}`;
}

interface LaunchModel {
  model: SubagentModelSettings;
  preset?: string;
  agent?: Pick<AgentConfig, "name" | "model" | "filePath">;
}

/** Reject the whole call before names or slots are reserved, pointing at the file to fix. */
export function assertLaunchModels(registry: Registry, launches: LaunchModel[], presetsFile: string | undefined): void {
  const problems = new Map<string, string>();
  for (const { model, preset, agent } of launches) {
    const problem = findModelProblem(registry, model);
    if (!problem) continue;
    const field = problem.unknownProvider ? "provider" : "model";
    const where = preset
      ? `Intelligence preset "${preset}" uses an ${describeModelProblem(problem)} Fix its "${field}" under "subagents-models" in ${presetsFile ?? "your pi-subagent.json"}.`
      : agent?.filePath && agent.model && model.model === agent.model
        ? `Agent "${agent.name}" uses an ${describeModelProblem(problem)} Fix "model" in ${agent.filePath}.`
        : `The subagent model is an ${describeModelProblem(problem)} Check ${SUBAGENT_FALLBACK_MODEL_ENV} or the --model flag.`;
    problems.set(where, where);
  }
  if (!problems.size) return;
  throw new SubagentModelError(
    [
      ...problems.values(),
      "Nothing was launched and no slots were reserved. Settings are re-read on every launch, so launch again after the fix.",
    ].join("\n"),
  );
}
