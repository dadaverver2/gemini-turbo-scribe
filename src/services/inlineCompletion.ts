import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType, keymap } from "@codemirror/view";
import { EditorActionService } from "./editorActions";
import { GeminiTurboSettings } from "../types";

const setGhostEffect = StateEffect.define<{ pos: number; text: string } | null>();

class GhostTextWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "gts-ghost-text";
    span.textContent = this.text;
    return span;
  }
}

const ghostField = StateField.define<{ pos: number; text: string } | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setGhostEffect)) return e.value;
    }
    if (tr.docChanged || tr.selection) return null;
    return value;
  },
  provide: (f) =>
    EditorView.decorations.from(f, (val): DecorationSet => {
      if (!val || !val.text) return Decoration.none;
      return Decoration.set([
        Decoration.widget({ widget: new GhostTextWidget(val.text), side: 1 }).range(val.pos)
      ]);
    })
});

export function createInlineCompletionExtension(
  editorActions: EditorActionService,
  getSettings: () => GeminiTurboSettings,
  hasApiKey: () => boolean
) {
  let timer: number | null = null;
  let seq = 0;

  const plugin = ViewPlugin.fromClass(
    class {
      update(update: ViewUpdate): void {
        if (!update.docChanged) return;
        const settings = getSettings();
        if (!settings.completionsEnabled || !hasApiKey()) return;

        if (timer !== null) window.clearTimeout(timer);
        const currentSeq = ++seq;
        const view = update.view;
        const pos = view.state.selection.main.head;
        const doc = view.state.doc.toString();
        if (pos < 10) return;

        const prefix = doc.slice(Math.max(0, pos - 1200), pos);
        const suffix = doc.slice(pos, pos + 300);

        timer = window.setTimeout(() => {
          void (async () => {
            try {
              const suggestion = await editorActions.generateInlineCompletion(prefix, suffix);
              if (currentSeq !== seq) return;
              const clean = suggestion.trimEnd();
              if (!clean) return;
              view.dispatch({ effects: setGhostEffect.of({ pos, text: clean }) });
            } catch {
              // Silently ignore background completion errors
            }
          })();
        }, Math.max(250, settings.completionsDelayMs));
      }

      destroy(): void {
        if (timer !== null) window.clearTimeout(timer);
      }
    }
  );

  const acceptKeymap = keymap.of([
    {
      key: "Tab",
      run(view) {
        const ghost = view.state.field(ghostField, false);
        if (!ghost || !ghost.text) return false;
        view.dispatch({
          changes: { from: ghost.pos, to: ghost.pos, insert: ghost.text },
          selection: { anchor: ghost.pos + ghost.text.length },
          effects: setGhostEffect.of(null)
        });
        return true;
      }
    },
    {
      key: "Escape",
      run(view) {
        const ghost = view.state.field(ghostField, false);
        if (!ghost) return false;
        view.dispatch({ effects: setGhostEffect.of(null) });
        return true;
      }
    }
  ]);

  return [ghostField, plugin, acceptKeymap];
}
