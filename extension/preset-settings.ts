import type { ModelSwitch } from "../runner/options.js";
import type { SubagentModelSettings } from "../storage/name-records.js";
import type { ExtensionState } from "./state.js";

/**
 * A worker launched with an intelligence preset follows that preset's current settings, so a
 * corrected or changed preset reaches existing workers. Workers without a preset, or whose preset
 * no longer exists, keep the model they started with.
 */
export function currentPresetSettings(
  state: ExtensionState,
  worker: SubagentModelSettings,
): Required<SubagentModelSettings> | undefined {
  const preset = worker.intelligence
    ? state.intelligencePresets?.find((item) => item.name === worker.intelligence)
    : undefined;
  if (!preset) return undefined;
  return {
    provider: preset.provider,
    model: `${preset.provider}/${preset.model}`,
    thinking: preset.thinking,
    intelligence: preset.name,
  };
}

/** Saved models are `provider/id`, with or without a separate provider field. */
export function sameModelSettings(worker: SubagentModelSettings, preset: Required<SubagentModelSettings>): boolean {
  const model =
    worker.provider && !worker.model?.startsWith(`${worker.provider}/`)
      ? `${worker.provider}/${worker.model}`
      : worker.model;
  return model === preset.model && worker.thinking === preset.thinking;
}

export function modelSwitch(preset: Required<SubagentModelSettings>): ModelSwitch {
  return {
    provider: preset.provider,
    modelId: preset.model.slice(preset.provider.length + 1),
    thinking: preset.thinking,
  };
}
