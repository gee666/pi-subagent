import type { ExtensionUIContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { EditorComponent, EditorTheme, TUI } from "@earendil-works/pi-tui";
import { hostDouble } from "./host-double.js";

type EditorFactory = NonNullable<ReturnType<ExtensionUIContext["getEditorComponent"]>>;

/**
 * Pi's editor slot as seen by extensions. Another extension's editor is already installed, and
 * `escape()` wires and presses Escape like Pi's interactive mode: it assigns its own handler only
 * when the built editor reports none, then calls whichever handler the editor exposes.
 */
export function editorSlot() {
  let text = "";
  let piEscapes = 0;
  const history: string[] = [];
  const base = (): EditorComponent & { actionHandlers: Map<string, () => void> } => ({
    actionHandlers: new Map(),
    getText: () => text,
    setText(value) {
      text = value;
    },
    handleInput() {},
    render: () => [],
    invalidate() {},
    addToHistory(value) {
      history.push(value);
    },
  });
  let factory: EditorFactory | undefined = base;
  const ui: Pick<ExtensionUIContext, "getEditorComponent" | "setEditorComponent" | "getEditorText"> = {
    getEditorComponent: () => factory,
    setEditorComponent(next) {
      factory = next;
    },
    getEditorText: () => text,
  };
  return {
    ui,
    history,
    get piEscapes() {
      return piEscapes;
    },
    setText(value: string) {
      text = value;
    },
    escape() {
      if (!factory) throw new Error("no editor installed");
      const editor = factory(hostDouble<TUI>({}), hostDouble<EditorTheme>({}), hostDouble<KeybindingsManager>({}));
      if (!Reflect.get(editor, "onEscape")) Reflect.set(editor, "onEscape", () => piEscapes++);
      const handler: unknown = Reflect.get(editor, "onEscape");
      if (typeof handler === "function") Reflect.apply(handler, editor, []);
    },
  };
}
