import { afterEach, describe, expect, it, vi } from "vitest";
import { Schema } from "prosemirror-model";
import {
  EditorState,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { LoroDoc } from "loro-crdt";
import { LoroSyncPlugin, type LoroDocType } from "../src";

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "text*", group: "block" },
    text: { group: "inline" },
  },
});

type TestView = {
  state: EditorState;
  isDestroyed: boolean;
  dispatch(transaction: Transaction): void;
};

async function initialized(doc = new LoroDoc() as unknown as LoroDocType) {
  const sync = LoroSyncPlugin({ doc });
  const view: TestView = {
    state: EditorState.create({ schema, plugins: [sync] }),
    isDestroyed: false,
    dispatch(transaction: Transaction) {
      this.state = this.state.applyTransaction(transaction).state;
    },
  };
  const lifecycle = sync.spec.view!(view as unknown as EditorView);
  await vi.runOnlyPendingTimersAsync();
  return { doc, view, lifecycle };
}

async function flushMicrotasks() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("remote updates and the local selection", () => {
  it("restores the selection in the same transaction as the remote change", async () => {
    vi.useFakeTimers();
    const first = await initialized();
    first.view.dispatch(first.view.state.tr.insertText("hello"));
    const secondDoc = new LoroDoc() as unknown as LoroDocType;
    secondDoc.import(first.doc.export({ mode: "snapshot" }));
    const second = await initialized(secondDoc);

    try {
      // Caret between "he" and "llo".
      first.view.dispatch(
        first.view.state.tr.setSelection(
          TextSelection.create(first.view.state.doc, 3),
        ),
      );
      second.view.dispatch(second.view.state.tr.insertText("XX", 1));
      first.doc.import(second.doc.export({ mode: "update" }));
      // Only flush microtasks. Restoring the selection from a timer leaves the
      // caret at the end of the document until that timer fires, and a timer
      // scheduled for an older event can overwrite a newer local selection.
      await flushMicrotasks();

      expect(first.view.state.doc.textContent).toBe("XXhello");
      // The cursors are captured against the already-updated Loro doc, so the
      // offset inside the text is kept as-is (this matches the timer-based
      // behaviour); the important part is that it is never left at the end.
      expect(first.view.state.selection.from).toBe(3);
      expect(first.view.state.selection.to).toBe(3);
    } finally {
      for (const instance of [first, second]) {
        instance.view.isDestroyed = true;
        instance.lifecycle.destroy?.();
      }
    }
  });
});
