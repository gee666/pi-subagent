import { CustomEditor, type ExtensionContext, type SessionStartEvent } from "@earendil-works/pi-coding-agent";

/**
 * Run `beforeEscape` whenever Pi's main editor handles its interrupt key.
 *
 * Pi calls the editor's `onEscape` only while the editor has focus and no autocomplete menu is
 * open. Overlays, dialogs, and selectors therefore keep their own Escape. Raw terminal input sees
 * every key regardless of focus, which is why it is not used here. Editors installed by other
 * extensions are wrapped, not replaced. Install at session_start: replacing the editor moves focus.
 */
export function installEditorEscapeHook(
  ctx: ExtensionContext,
  reason: SessionStartEvent["reason"],
  beforeEscape: () => void,
): void {
  const previous = ctx.ui.getEditorComponent();
  ctx.ui.setEditorComponent((tui, theme, keybindings) => {
    const editor =
      previous?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
    // Pi resets custom editors on reload, transfers only their text, and does not repopulate
    // history afterwards. Seed our own replacement; a previous factory owns its history.
    if (!previous && reason === "reload") {
      for (const entry of ctx.sessionManager.getBranch()) {
        if (entry.type !== "message" || entry.message.role !== "user") continue;
        const content = entry.message.content;
        const text =
          typeof content === "string"
            ? content
            : content.map((block) => (block.type === "text" ? block.text : "")).join("");
        if (text) editor.addToHistory?.(text);
      }
    }
    // Pi assigns its handler after the factory returns, and only when none is set, so report none
    // until one is assigned. Pi's handler delegates to the default editor, where compaction and
    // retries swap in their own abort.
    let handler: unknown = Reflect.get(editor, "onEscape");
    const wrapped = () => {
      try {
        beforeEscape();
      } finally {
        if (typeof handler === "function") Reflect.apply(handler, editor, []);
      }
    };
    Object.defineProperty(editor, "onEscape", {
      configurable: true,
      get: () => (typeof handler === "function" ? wrapped : undefined),
      set: (next: unknown) => {
        handler = next;
      },
    });
    return editor;
  });
}
