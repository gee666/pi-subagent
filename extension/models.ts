import type { SessionContext } from "./contracts.js";

export function formatModelFlag(model: SessionContext["model"]): string | undefined {
  if (!model?.id || !model?.provider) return undefined;
  return `${model.provider}/${model.id}`;
}
