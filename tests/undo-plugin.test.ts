import { LoroDoc, LoroText } from "loro-crdt";
import { EditorState, TextSelection } from "prosemirror-state";
import { describe, expect, it, vi } from "vitest";
import {
  LoroSyncPlugin,
  LoroUndoPlugin,
  loroUndoPluginKey,
  type LoroDocType,
} from "../src";
import { schema } from "./schema";

describe("LoroUndoPlugin", () => {
  it("skips WASM cursor conversion and state churn on non-doc transactions", () => {
    const doc = new LoroDoc() as LoroDocType;
    let state = EditorState.create({
      schema,
      doc: schema.node("doc", null, [
        schema.node("paragraph", null, [schema.text("hello world")]),
      ]),
      plugins: [LoroSyncPlugin({ doc }), LoroUndoPlugin({ doc })],
    });

    // First edit initializes the Loro doc (`origin: "sys:init"`, excluded from undo);
    // second edit is a normal user edit recorded in UndoManager.
    state = state.apply(state.tr.insertText("!", 12));
    state = state.apply(state.tr.insertText("?", 13));
    const undoStateBefore = loroUndoPluginKey.getState(state);
    expect(undoStateBefore?.canUndo).toBe(true);

    const getCursorSpy = vi.spyOn(LoroText.prototype, "getCursor");

    // Selection-only and metadata-only transactions must not allocate WASM cursors
    // or replace the plugin state object when canUndo/canRedo are unchanged.
    const nextSelection = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, 2, 6)),
    );
    expect(getCursorSpy).not.toHaveBeenCalled();
    expect(loroUndoPluginKey.getState(nextSelection)).toBe(undoStateBefore);

    const nextMeta = nextSelection.apply(
      nextSelection.tr.setMeta("presence", { peers: [] }),
    );
    expect(getCursorSpy).not.toHaveBeenCalled();
    expect(loroUndoPluginKey.getState(nextMeta)).toBe(undoStateBefore);

    // A document-mutating transaction still captures pre-edit cursors for undo.
    nextMeta.apply(nextMeta.tr.insertText("x", 3));
    expect(getCursorSpy).toHaveBeenCalled();

    getCursorSpy.mockRestore();
  });
});
