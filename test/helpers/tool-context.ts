import type { ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createFauxCore } from "@earendil-works/pi-ai";
import { hostDouble } from "./host-double.js";

/** A model registry that knows every requested model, so launch validation passes. */
export function anyModelRegistry(): ExtensionContext["modelRegistry"] {
  return hostDouble<ExtensionContext["modelRegistry"]>({
    find: (provider, id) => createFauxCore({ provider, models: [{ id }] }).getModel(),
    getAll: () => [],
  });
}

export function toolContext(members: Partial<ExtensionToolContext>): ExtensionToolContext {
  return hostDouble<ExtensionToolContext>({
    tools: [],
    modelRegistry: anyModelRegistry(),
    async executeTool(name) {
      throw new Error(`Unexpected nested tool execution in test: ${name}`);
    },
    ...members,
  });
}
