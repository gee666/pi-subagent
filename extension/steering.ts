import { setTimeout as delay } from "node:timers/promises";
import { readNamesRegistry, updateNameRecord } from "../names.js";
import { readWorkerStops } from "../storage/worker-stops.js";
import { assertChildCanReceiveMessage } from "./child-ownership.js";
import type { SessionContext } from "./contracts.js";
import { assertLaunchModels } from "./model-validation.js";
import { currentPresetSettings, modelSwitch, sameModelSettings } from "./preset-settings.js";
import { schedulerFor } from "./scheduler.js";
import type { ExtensionState } from "./state.js";

const POLL_MS = 50;
export const RETRY_AFTER_FIX = "Message the subagent again after the fix.";

/**
 * Deliver to a live worker. A worker that is finishing refuses messages, so keep offering this one until
 * the worker takes it or exits. False means it has exited and released its name: resume it instead.
 */
export async function steerWorker(
  state: ExtensionState,
  ctx: SessionContext,
  name: string,
  message: string,
  checkCurrent: () => void,
): Promise<boolean> {
  const namesFile = state.currentNamesFile;
  const startedAt = Date.now();
  const running = () => [...state.activeSubagents.values()].find((item) => item.name === name)?.handle;
  const finishing = () =>
    !schedulerFor(state)
      .snapshot()
      .some((item) => item.name === name) &&
    (state.activeResumeNames.has(name) || [...state.backgroundJobs.values()].some((job) => job.names.includes(name)));
  const pause = async () => {
    await delay(POLL_MS);
    checkCurrent();
    assertChildCanReceiveMessage(state, name);
    if (namesFile && (readWorkerStops(namesFile).get(name) ?? 0) >= startedAt)
      throw new Error(`Subagent "${name}" was stopped. The message was not sent.`);
  };

  for (let handle = running(); handle || finishing(); handle = running()) {
    if (handle) {
      const saved = namesFile ? readNamesRegistry(namesFile).agents[name] : undefined;
      const preset = saved && currentPresetSettings(state, saved);
      let ready = true;
      if (saved && preset) {
        assertLaunchModels(
          ctx.modelRegistry,
          [{ model: preset, preset: preset.intelligence }],
          state.intelligencePresetsFile,
          RETRY_AFTER_FIX,
        );
        if (!sameModelSettings(saved, preset)) {
          ready = (await handle.setModel?.(modelSwitch(preset))) === true;
          if (ready) await updateNameRecord(namesFile, name, preset);
          else if (!handle.isSettling?.())
            throw new Error(`Subagent "${name}" could not switch to ${preset.model}. The message was not sent.`);
        }
      }
      if (ready && (await handle.steer(message)) !== false) return true;
      if (!handle.isSettling?.())
        throw new Error(
          `Subagent "${name}" has not confirmed the message. It may still arrive, so do not send it again unless the subagent's next report shows it was missed.`,
        );
    }
    await pause();
  }
  return false;
}
