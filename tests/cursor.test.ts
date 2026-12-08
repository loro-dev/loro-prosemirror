import { describe, expect, test } from "vitest";

import { LoroDoc } from "loro-crdt";
import { TextSelection } from "prosemirror-state";

import {
  convertPmSelectionToCursors,
  cursorToAbsolutePosition,
} from "../src/cursor/common";
import {
  updateLoroToPmState,
  type LoroDocType,
  type LoroNodeMapping,
} from "../src/lib";
import type { LoroSyncPluginState } from "../src/sync-plugin-key";

import { schema } from "./schema";
import { createEditorState } from "./utils";

describe("convertPmSelectionToCursors", () => {
  test("binds the cursor to the copy of a duplicated block the caret is in", () => {
    const loroDoc: LoroDocType = new LoroDoc();
    const mapping: LoroNodeMapping = new Map();
    let editorState = createEditorState(schema, {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Hello world" }],
        },
      ],
    });
    updateLoroToPmState(loroDoc, mapping, editorState);

    // Insert the paragraph a second time as the very same node object, as
    // copy-dragging a block or a "duplicate block" command does.
    const paragraph = editorState.doc.child(0);
    editorState = editorState.apply(
      editorState.tr.insert(editorState.doc.content.size, paragraph),
    );
    expect(editorState.doc.child(0)).toBe(editorState.doc.child(1));
    updateLoroToPmState(loroDoc, mapping, editorState);

    const loroState = { doc: loroDoc, mapping } as LoroSyncPluginState;
    // Caret after "Hello" in the first copy, then in the second copy
    for (const caret of [6, 19]) {
      const selection = TextSelection.create(editorState.doc, caret);
      const { anchor } = convertPmSelectionToCursors(
        editorState.doc,
        selection,
        loroState,
      );
      expect(anchor).toBeDefined();
      const [pos] = cursorToAbsolutePosition(anchor!, loroDoc, mapping);
      expect(pos).toBe(caret);
    }
  });
});
