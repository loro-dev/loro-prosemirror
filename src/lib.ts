import { simpleDiff } from "lib0/diff";
import { equalityDeep } from "lib0/function";
import {
  type ContainerID,
  type Delta,
  isContainer,
  LoroDoc,
  type LoroEventBatch,
  LoroList,
  LoroMap,
  LoroText,
  LoroTree,
  type Value,
} from "loro-crdt";
import {
  type Attrs,
  Mark,
  Node,
  type ResolvedPos,
  Schema,
} from "prosemirror-model";
import {
  type EditorState,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import type { EditorView } from "prosemirror-view";

export type LoroChildrenListType = LoroList<
  LoroMap<LoroNodeContainerType> | LoroText
>;
export type LoroNodeContainerType = {
  [CHILDREN_KEY]: LoroChildrenListType;
  [ATTRIBUTES_KEY]: LoroMap;
  [NODE_NAME_KEY]: string;
};

export type LoroDocType = LoroDoc<{
  doc: LoroMap<LoroNodeContainerType>;
  data: LoroMap;
}>;
export type LoroNode = LoroMap<LoroNodeContainerType>;
export type LoroContainer =
  | LoroChildrenListType
  | LoroMap<LoroNodeContainerType>
  | LoroText
  | LoroTree;
export type LoroType = LoroContainer | Value;

// Mapping from a Loro Container ID to a ProseMirror non-text node
// or to the children of a ProseMirror text node.
//
// - For an non-text, it will be a LoroMap mapping to a Node
// - For a text, it will be a LoroText mapping to several Nodes.
//   (PM stores rich text as arrays of text nodes, each one with its marks,
//   and that's why we have some conversion utilities between both)
//
// So ContainerID should always be of a LoroMap or a LoroText.
// Anything else is considered an error.
//
// A PM non-text node, it has attributes and children, which represents as a
// LoroMap with a `"attributes": LoroMap` and a `"children": LoroList` inside
// of it. Both that attributes and children are just part of the parent LoroMap
// structure, which is mapped to an actual node.
//
// See also: https://prosemirror.net/docs/guide/#doc.data_structures
export type LoroNodeMapping = Map<ContainerID, Node | Node[]>;

export const ROOT_DOC_KEY = "doc";
export const ATTRIBUTES_KEY = "attributes";
export const CHILDREN_KEY = "children";
export const NODE_NAME_KEY = "nodeName";
/**
 * Maps PM non-text nodes to their corresponding Loro Container IDs.
 */
export const WEAK_NODE_TO_LORO_CONTAINER_MAPPING = new WeakMap<
  Node,
  ContainerID
>();

// A reconciliation visits the same LoroText from equality checks and the
// eventual update. Keep that expensive materialization local to one pass;
// never let a stale delta escape a mutation or a later transaction.
type DeltaCache = Map<ContainerID, Delta<string>[]>;

function cachedTextDelta(obj: LoroText, cache: DeltaCache): Delta<string>[] {
  const cached = cache.get(obj.id);
  if (cached != null) return cached;
  const delta = obj.toDelta();
  cache.set(obj.id, delta);
  return delta;
}

function invalidateTextDelta(obj: LoroText, cache: DeltaCache) {
  cache.delete(obj.id);
}

export function updateLoroToPmState(
  doc: LoroDocType,
  mapping: LoroNodeMapping,
  editorState: EditorState,
  containerId?: ContainerID,
  transactions?: readonly Transaction[],
  oldEditorState?: EditorState,
) {
  const node = editorState.doc;
  const map = containerId
    ? (doc.getContainerById(containerId) as LoroMap<LoroNodeContainerType>)
    : doc.getMap(ROOT_DOC_KEY);

  let isInit = false;
  if (map.get("nodeName") == null) {
    doc.commit();
    isInit = true;
    map.set("nodeName", node.type.name);
  }

  if (
    !tryUpdateLoroTextFromTransaction(
      doc,
      map,
      mapping,
      oldEditorState,
      editorState,
      transactions,
    )
  ) {
    updateLoroMap(map, node, mapping, new Map());
  }
  if (isInit) {
    doc.commit({ origin: "sys:init" });
  } else {
    doc.commit({ origin: "loroSyncPlugin" });
  }
}

export function createNodeFromLoroObj(
  schema: Schema,
  obj: LoroNode,
  mapping: LoroNodeMapping,
): Node;
export function createNodeFromLoroObj(
  schema: Schema,
  obj: LoroText,
  mapping: LoroNodeMapping,
): Node[];
export function createNodeFromLoroObj(
  schema: Schema,
  obj: LoroNode | LoroText,
  mapping: LoroNodeMapping,
): Node | Node[] | null {
  let retval: Node | Node[] | null = mapping.get(obj.id) ?? null;
  if (retval != null) {
    return retval;
  }

  if (obj instanceof LoroMap) {
    const attributes = getLoroMapAttributes(obj);
    const children = getLoroMapChildren(obj);

    const nodeName = obj.get("nodeName");
    if (nodeName == null || typeof nodeName !== "string") {
      throw new Error("Invalid nodeName");
    }

    const mappedChildren = children
      .toArray()
      .flatMap((child) => createNodeFromLoroObj(schema, child as any, mapping))
      .filter((n) => n !== null);

    try {
      retval = schema.node(nodeName, attributes.toJSON(), mappedChildren);
      WEAK_NODE_TO_LORO_CONTAINER_MAPPING.set(retval, obj.id);
    } catch (e) {
      // An error occurred while creating the node.
      // This is probably a result of a concurrent action.
      console.error(e);
    }
  } else if (obj instanceof LoroText) {
    retval = [];
    for (const delta of obj.toDelta()) {
      if (delta.insert == null) {
        continue;
      }

      try {
        const marks = [];
        for (const [markName, mark] of Object.entries(delta.attributes ?? {})) {
          const markAttrs = valueToAttrs(mark);
          marks.push(schema.mark(markName, markAttrs ?? undefined));
        }
        retval.push(schema.text(delta.insert, marks));
      } catch (e) {
        // An error occurred while creating the node.
        // This is probably a result of a concurrent action.
        console.error(e);
      }
    }
  } else {
    /* v8 ignore next */
    throw new Error("Invalid LoroType");
  }

  if (retval != null) {
    if (!Array.isArray(retval)) {
      WEAK_NODE_TO_LORO_CONTAINER_MAPPING.set(retval, obj.id);
    }
    mapping.set(obj.id, retval);
  } else {
    mapping.delete(obj.id);
  }

  return retval;
}

export function createLoroChild(
  parentList: LoroChildrenListType,
  pos: number | null,
  nodeOrNodeList: Node | Node[],
  mapping: LoroNodeMapping,
): LoroText | LoroMap {
  return Array.isArray(nodeOrNodeList)
    ? createLoroText(parentList, pos, nodeOrNodeList, mapping)
    : createLoroMap(parentList, pos, nodeOrNodeList, mapping);
}

export function createLoroText(
  parentList: LoroList,
  pos: number | null,
  nodes: Node[],
  mapping: LoroNodeMapping,
): LoroText {
  const obj = parentList
    .insertContainer(pos ?? parentList.length, new LoroText())
    .getAttached()!;

  const delta: Delta<string>[] = nodes.map((node) => ({
    insert: node.text!,
    attributes: nodeMarksToAttributes(node.marks),
  }));
  obj.applyDelta(delta);

  mapping.set(obj.id, nodes);
  return obj;
}

export function updateLoroText(
  obj: LoroText,
  nodes: Node[],
  mapping: LoroNodeMapping,
  cache: DeltaCache = new Map(),
) {
  mapping.set(obj.id, nodes);

  const before = cachedTextDelta(obj, cache);
  const str = before.map((part) => part.insert ?? "").join("");
  const content = nodes.map((p) => ({
    insert: p.text!,
    attributes: nodeMarksToAttributes(p.marks),
  }));
  const { insert, remove, index } = simpleDiff(
    str,
    content.map((c) => c.insert).join(""),
  );
  if (remove > 0) {
    invalidateTextDelta(obj, cache);
    obj.delete(index, remove);
  }
  if (insert.length) {
    invalidateTextDelta(obj, cache);
    obj.insert(index, insert);
  }

  // Only apply marks over the ranges where the LoroText still disagrees with
  // ProseMirror. Loro records every mark/unmark op it is asked to apply, even
  // ones that don't change the visible styles (they still carry meaning under
  // concurrent editing), so re-asserting the marks of the whole text on every
  // change would emit style ops on every keystroke. After the text diff above,
  // inserts already inherit the styles configured by `configLoroTextStyle`, so
  // typing, deleting, and plain pastes need no style ops at all.
  const styles = diffTextStyles(cachedTextDelta(obj, cache), content);
  if (styles != null) {
    invalidateTextDelta(obj, cache);
    obj.applyDelta(styles);
  }
}

/**
 * Computes the minimal delta that restyles `current` (what the LoroText
 * holds) as `content` (what ProseMirror wants). The text of both sides must
 * already be equal. Returns null when the styles already agree everywhere.
 */
function diffTextStyles(
  current: Delta<string>[],
  content: { insert: string; attributes: { [key: string]: Attrs } }[],
): Delta<string>[] | null {
  const styles: Delta<string>[] = [];
  let i = 0;
  let iUsed = 0;
  let j = 0;
  let jUsed = 0;
  while (i < current.length && j < content.length) {
    const currentRun = current[i];
    const contentRun = content[j];
    if (currentRun.insert == null) {
      i += 1;
      continue;
    }

    const length = Math.min(
      currentRun.insert.length - iUsed,
      contentRun.insert.length - jUsed,
    );
    if (length > 0) {
      const patch = attributesPatch(
        currentRun.attributes ?? {},
        contentRun.attributes,
      );
      styles.push(
        patch != null
          ? { retain: length, attributes: patch }
          : { retain: length },
      );
    }

    iUsed += length;
    if (iUsed === currentRun.insert.length) {
      i += 1;
      iUsed = 0;
    }
    jUsed += length;
    if (jUsed === contentRun.insert.length) {
      j += 1;
      jUsed = 0;
    }
  }

  while (styles.length > 0 && styles[styles.length - 1].attributes == null) {
    styles.pop();
  }
  return styles.length > 0 ? styles : null;
}

/**
 * Computes the attribute changes that turn `current` into `wanted`, or null
 * if they are already equal.
 */
function attributesPatch(
  current: { [key: string]: Value | Attrs },
  wanted: { [key: string]: Attrs },
): { [key: string]: Attrs | null } | null {
  let patch: { [key: string]: Attrs | null } | null = null;
  for (const [key, attrs] of Object.entries(wanted)) {
    if (!equalityDeep(current[key], attrs)) {
      patch = patch ?? {};
      patch[key] = attrs;
    }
  }
  for (const key of Object.keys(current)) {
    if (!(key in wanted) && current[key] != null) {
      patch = patch ?? {};
      patch[key] = null;
    }
  }
  return patch;
}

/**
 * The normal typing case is a single closed ReplaceStep inside one existing
 * text-only block. Updating that LoroText directly preserves its identity and
 * avoids the repeated `toDelta()` traversal that a whole-tree reconciliation
 * needs. Reject anything even slightly less regular before mutation.
 */
function tryUpdateLoroTextFromTransaction(
  doc: LoroDocType,
  root: LoroNode,
  mapping: LoroNodeMapping,
  oldEditorState: EditorState | undefined,
  editorState: EditorState,
  transactions: readonly Transaction[] | undefined,
): boolean {
  if (oldEditorState == null || transactions == null) return false;
  const changed = transactions.filter((tr) => tr.docChanged);
  if (changed.length !== 1 || changed[0].steps.length !== 1) return false;
  const transaction = changed[0];
  const step = transaction.steps[0];
  // Do not use `instanceof`: applications can bundle a second copy of
  // prosemirror-transform. ReplaceAroundStep has the same slice fields, so
  // use ProseMirror's serialized discriminator before inspecting it.
  if (
    step.toJSON().stepType !== "replace" ||
    !("from" in step) ||
    !("to" in step) ||
    !("slice" in step)
  )
    return false;
  const replace = step as typeof step & {
    from: number;
    to: number;
    slice: {
      openStart: number;
      openEnd: number;
      content: { content: readonly Node[] };
    };
  };
  if (replace.slice.openStart !== 0 || replace.slice.openEnd !== 0)
    return false;
  if (replace.slice.content.content.some((child) => !child.isText))
    return false;

  const oldPos = oldEditorState.doc.resolve(replace.from);
  const newPos = editorState.doc.resolve(replace.from);
  if (
    oldPos.depth !== newPos.depth ||
    !oldPos.parent.isTextblock ||
    !allText(oldPos.parent) ||
    !allText(newPos.parent) ||
    replace.to > oldPos.end(oldPos.depth) ||
    !sameAncestors(oldPos, newPos)
  )
    return false;

  for (let depth = 0; depth <= oldPos.depth; depth++) {
    const ancestor = oldPos.node(depth);
    const id =
      depth === 0 ? root.id : WEAK_NODE_TO_LORO_CONTAINER_MAPPING.get(ancestor);
    if (id == null || mapping.get(id) !== ancestor) return false;
  }
  const parentId = WEAK_NODE_TO_LORO_CONTAINER_MAPPING.get(oldPos.parent);
  if (parentId == null) return false;
  const parent = doc.getContainerById(parentId) as LoroNode | undefined;
  if (!(parent instanceof LoroMap)) return false;
  const oldTextNodes = oldPos.parent.content.content;
  const text = getLoroMapChildren(parent)
    .toArray()
    .find(
      (child) =>
        child instanceof LoroText &&
        mappedTextMatches(mapping.get(child.id), oldTextNodes),
    );
  if (!(text instanceof LoroText)) return false;

  const from = oldPos.parentOffset;
  const to = from + replace.to - replace.from;
  if (from < 0 || to < from || to > text.length) return false;
  const newTextNodes = newPos.parent.content.content;
  const markNames = markNamesForNodes(oldTextNodes, newTextNodes);
  text.applyDelta([
    ...(from === 0 ? [] : [{ retain: from }]),
    ...(to === from ? [] : [{ delete: to - from }]),
    ...replace.slice.content.content.map((child) => ({
      insert: child.text!,
      attributes: completeMarkAttributes(child.marks, markNames),
    })),
  ]);
  refreshChangedAncestorMappings(
    mapping,
    root,
    text.id,
    oldPos,
    newPos,
    newTextNodes,
  );
  return true;
}

function allText(node: Node): boolean {
  return node.content.content.every((child) => child.isText);
}

function sameAncestors(oldPos: ResolvedPos, newPos: ResolvedPos): boolean {
  for (let depth = 0; depth <= oldPos.depth; depth++) {
    const oldNode = oldPos.node(depth);
    const newNode = newPos.node(depth);
    if (oldNode.type !== newNode.type || !eqAttrs(oldNode.attrs, newNode.attrs))
      return false;
  }
  return true;
}

function mappedTextMatches(
  mapped: Node | Node[] | undefined,
  nodes: readonly Node[],
): boolean {
  return (
    Array.isArray(mapped) &&
    mapped.length === nodes.length &&
    mapped.every((node, index) => node === nodes[index])
  );
}

function refreshChangedAncestorMappings(
  mapping: LoroNodeMapping,
  root: LoroNode,
  textId: ContainerID,
  oldPos: ResolvedPos,
  newPos: ResolvedPos,
  newTextNodes: readonly Node[],
) {
  for (let depth = 0; depth <= oldPos.depth; depth++) {
    const oldNode = oldPos.node(depth);
    const newNode = newPos.node(depth);
    const id =
      depth === 0 ? root.id : WEAK_NODE_TO_LORO_CONTAINER_MAPPING.get(oldNode);
    if (id == null) continue;
    mapping.set(id, newNode);
    WEAK_NODE_TO_LORO_CONTAINER_MAPPING.set(newNode, id);
  }
  // The text container itself keeps its original Loro identity.
  mapping.set(textId, [...newTextNodes]);
}

function markNamesForNodes(
  ...nodeGroups: readonly (readonly Node[])[]
): Set<string> {
  const names = new Set<string>();
  for (const nodes of nodeGroups)
    for (const node of nodes)
      for (const mark of node.marks) names.add(mark.type.name);
  return names;
}

function completeMarkAttributes(
  marks: readonly Mark[],
  markNames: ReadonlySet<string>,
): { [key: string]: Attrs | null } {
  const attrs: { [key: string]: Attrs | null } = {};
  for (const name of markNames) attrs[name] = null;
  Object.assign(attrs, nodeMarksToAttributes(marks));
  return attrs;
}

function nodeMarksToAttributes(marks: readonly Mark[]): {
  [key: string]: Attrs;
} {
  const pattrs: { [key: string]: Attrs } = {};
  for (const mark of marks) {
    pattrs[mark.type.name] = mark.attrs;
  }
  return pattrs;
}

function valueToAttrs(value: Value | Attrs | null | undefined): Attrs | null {
  if (
    value != null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array)
  ) {
    return value as Attrs;
  }
  return null;
}

function eqLoroTextNodes(obj: LoroText, nodes: Node[], cache: DeltaCache) {
  const delta = cachedTextDelta(obj, cache);
  return (
    delta.length === nodes.length &&
    delta.every(
      (delta, i) =>
        delta.insert === nodes[i].text &&
        Object.keys(delta.attributes || {}).length === nodes[i].marks.length &&
        nodes[i].marks.every((mark) => {
          const attrs = valueToAttrs((delta.attributes || {})[mark.type.name]);
          return attrs != null && eqAttrs(attrs, mark.attrs);
        }),
    )
  );
}

// TODO: extract code about equality into a single file
/**
 * Whether the loro object is equal to the node.
 */
function eqLoroObjNode(
  obj: LoroType,
  node: Node | Node[],
  cache: DeltaCache,
): boolean {
  if (obj instanceof LoroMap) {
    if (Array.isArray(node) || !eqNodeName(obj, node)) {
      return false;
    }

    const loroChildren = getLoroMapChildren(obj);
    const normalizedContent = normalizeNodeContent(node);
    return (
      loroChildren.length === normalizedContent.length &&
      eqAttrs(getLoroMapAttributes(obj).toJSON(), node.attrs) &&
      normalizedContent.every((childNode, i) =>
        eqLoroObjNode(loroChildren.get(i)!, childNode, cache),
      )
    );
  }

  return (
    obj instanceof LoroText &&
    Array.isArray(node) &&
    eqLoroTextNodes(obj, node, cache)
  );
}

function eqAttrs(attrs1: Attrs, attrs2: Attrs) {
  const keys = Object.keys(attrs1).filter((key) => attrs1[key] !== null);
  let eq =
    keys.length ===
    Object.keys(attrs2).filter((key) => attrs2[key] !== null).length;
  for (let i = 0; eq && i < keys.length; i++) {
    const key = keys[i];
    const l = attrs1[key];
    const r = attrs2[key];
    eq =
      l === r ||
      (typeof l === "object" &&
        l !== null &&
        typeof r === "object" &&
        r !== null &&
        eqAttrs(l, r));
  }
  return eq;
}

function eqNodeName(obj: LoroMap, node: Node | Node[]): boolean {
  return !Array.isArray(node) && obj.get("nodeName") === node.type.name;
}

/**
 * Checks if two nodes (or arrays of nodes) are equal.
 * - If both are the same object, returns true.
 * - If both are single nodes, uses their .eq() method.
 * - If both are arrays, checks that they have the same length and each corresponding node is equal.
 */
function eqMappedNode(
  mapped: Node | Node[] | undefined,
  node: Node | Node[] | undefined,
): boolean {
  // If both are the same reference, they are equal
  if (mapped === node) {
    return true;
  }

  // If both are single nodes (not arrays), compare using .eq()
  if (!Array.isArray(mapped) && !Array.isArray(node) && node) {
    return mapped?.eq(node) ?? false;
  }

  // If both are arrays, check length and each element
  if (Array.isArray(mapped) && Array.isArray(node)) {
    if (mapped.length !== node.length) {
      return false;
    }
    for (let i = 0; i < mapped.length; i++) {
      if (!node[i].eq(mapped[i])) {
        return false;
      }
    }
    return true;
  }

  // Otherwise, not equal
  return false;
}

function normalizeNodeContent(node: Node): (Node | Node[])[] {
  const res: (Node | Node[])[] = [];
  let textNodes: Node[] | null = null;

  node.content.forEach((node, _offset, _i) => {
    if (node.isText) {
      if (textNodes == null) {
        textNodes = [];
        res.push(textNodes);
      }
      textNodes.push(node);
    } else {
      res.push(node);
      textNodes = null;
    }
  });

  return res;
}

function computeChildEqualityFactor(
  obj: LoroNode,
  node: Node,
  mapping: LoroNodeMapping,
  cache: DeltaCache,
): {
  factor: number;
  foundMappedChild: boolean;
} {
  const loroChildren = getLoroMapChildren(obj);
  const loroChildLength = loroChildren.length;

  const nodeChildren = normalizeNodeContent(node);
  const nodeChildLength = nodeChildren.length;

  const minLength = Math.min(loroChildLength, nodeChildLength);
  let left = 0;
  let right = 0;

  let foundMappedChild = false;
  for (; left < minLength; left++) {
    const leftLoro = loroChildren.get(left);
    const leftNode = nodeChildren[left];
    if (
      eqMappedNode(
        leftLoro != null && isContainer(leftLoro)
          ? mapping.get(leftLoro.id)
          : undefined,
        leftNode,
      )
    ) {
      foundMappedChild = true; // good match!
    } else if (
      leftLoro == null ||
      leftNode == null ||
      !eqLoroObjNode(leftLoro, leftNode, cache)
    ) {
      break;
    }
  }
  for (; left + right < minLength; right++) {
    const rightLoro = loroChildren.get(loroChildLength - right - 1);
    const rightNode = nodeChildren[nodeChildLength - right - 1];
    if (
      eqMappedNode(
        rightLoro != null && isContainer(rightLoro)
          ? mapping.get(rightLoro.id)
          : undefined,
        rightNode,
      )
    ) {
      foundMappedChild = true; // good match!
    } else if (
      rightLoro == null ||
      rightNode == null ||
      !eqLoroObjNode(rightLoro, rightNode, cache)
    ) {
      break;
    }
  }
  return {
    factor: left + right,
    foundMappedChild,
  };
}

export function createLoroMap(
  parentList: LoroChildrenListType,
  pos: number | null,
  node: Node,
  mapping: LoroNodeMapping,
): LoroMap {
  const obj = parentList
    .insertContainer(pos ?? parentList.length, new LoroMap())
    .getAttached()! as LoroNode;

  obj.set("nodeName", node.type.name);

  const attrs = getLoroMapAttributes(obj);
  for (const [key, value] of Object.entries(node.attrs)) {
    if (value !== null) {
      attrs.set(key, value);
    }
  }

  const children = getLoroMapChildren(obj);
  normalizeNodeContent(node).forEach((child, _i) =>
    createLoroChild(children, null, child, mapping),
  );

  WEAK_NODE_TO_LORO_CONTAINER_MAPPING.set(node, obj.id);
  mapping.set(obj.id, node);
  return obj;
}

export function updateLoroMap(
  obj: LoroNode,
  node: Node,
  mapping: LoroNodeMapping,
  cache: DeltaCache = new Map(),
) {
  mapping.set(obj.id, node);
  WEAK_NODE_TO_LORO_CONTAINER_MAPPING.set(node, obj.id);

  if (!eqNodeName(obj, node)) {
    throw new Error("node name mismatch!");
  }

  updateLoroMapAttributes(obj, node, mapping);
  updateLoroMapChildren(obj, node, mapping, cache);
}

export function getLoroMapAttributes(
  obj: LoroMap,
): LoroMap<{ [key: string]: string }> {
  return obj.getOrCreateContainer(ATTRIBUTES_KEY, new LoroMap());
}

export function updateLoroMapAttributes(
  obj: LoroMap,
  node: Node,
  _mapping: LoroNodeMapping,
): void {
  const attrs = getLoroMapAttributes(obj);
  const keys = new Set(attrs.keys());

  const pAttrs = node.attrs;
  for (const [key, value] of Object.entries(pAttrs)) {
    if (value !== null) {
      if (!equalityDeep(attrs.get(key), value)) {
        attrs.set(key, value);
      }
    } else {
      attrs.delete(key);
    }
    keys.delete(key);
  }

  // remove all keys that are no longer in pAttrs
  for (const key of keys) {
    attrs.delete(key);
  }
}

export function getLoroMapChildren(obj: LoroNode): LoroChildrenListType {
  return obj.getOrCreateContainer(CHILDREN_KEY, new LoroList());
}

export function updateLoroMapChildren(
  obj: LoroNode,
  node: Node,
  mapping: LoroNodeMapping,
  cache: DeltaCache = new Map(),
): void {
  const loroChildren = getLoroMapChildren(obj);
  const loroChildLength = loroChildren.length;

  const nodeChildren = normalizeNodeContent(node);
  const nodeChildLength = nodeChildren.length;

  const minLength = Math.min(nodeChildLength, loroChildLength);
  let left = 0;
  let right = 0;

  // find number of matching elements from left
  for (; left < minLength; left++) {
    const leftLoro = loroChildren.get(left);
    const leftNode = nodeChildren[left];
    if (leftLoro == null || leftNode == null) {
      break;
    }

    if (isContainer(leftLoro) && mapping.get(leftLoro.id) !== leftNode) {
      if (
        eqMappedNode(mapping.get(leftLoro.id), leftNode) ||
        eqLoroObjNode(leftLoro, leftNode, cache)
      ) {
        // We need to refresh all the mappings under this node
        if (!Array.isArray(leftNode)) {
          updateLoroMap(leftLoro as LoroNode, leftNode as Node, mapping, cache);
        }
      } else {
        break;
      }
    }
  }

  // find number of matching elements from right
  for (; right + left < minLength; right++) {
    const rightLoro = loroChildren.get(loroChildLength - right - 1);
    const rightNode = nodeChildren[nodeChildLength - right - 1];
    if (rightLoro == null || rightNode == null) {
      break;
    }

    if (isContainer(rightLoro) && mapping.get(rightLoro.id) !== rightNode) {
      if (
        eqMappedNode(mapping.get(rightLoro.id), rightNode) ||
        eqLoroObjNode(rightLoro, rightNode, cache)
      ) {
        // We need to refresh all the mappings under this node
        if (!Array.isArray(rightNode)) {
          updateLoroMap(
            rightLoro as LoroNode,
            rightNode as Node,
            mapping,
            cache,
          );
        }
      } else {
        break;
      }
    }
  }

  // try to compare and update
  while (
    loroChildLength - left - right > 0 &&
    nodeChildLength - left - right > 0
  ) {
    const leftLoro = loroChildren.get(left);
    const leftNode = nodeChildren[left];
    const rightLoro = loroChildren.get(loroChildLength - right - 1);
    const rightNode = nodeChildren[nodeChildLength - right - 1];

    if (leftLoro instanceof LoroText && Array.isArray(leftNode)) {
      if (!eqLoroTextNodes(leftLoro, leftNode, cache)) {
        updateLoroText(leftLoro, leftNode, mapping, cache);
      }
      left += 1;
    } else {
      let updateLeft =
        leftLoro instanceof LoroMap && eqNodeName(leftLoro, leftNode);
      let updateRight =
        rightLoro instanceof LoroMap && eqNodeName(rightLoro, rightNode);

      if (updateLeft && updateRight) {
        // decide which which element to update
        const leftEquality = computeChildEqualityFactor(
          leftLoro as LoroNode,
          leftNode as Node,
          mapping,
          cache,
        );
        const rightEquality = computeChildEqualityFactor(
          rightLoro as LoroNode,
          rightNode as Node,
          mapping,
          cache,
        );

        if (leftEquality.foundMappedChild && !rightEquality.foundMappedChild) {
          updateRight = false;
        } else if (
          rightEquality.foundMappedChild &&
          !leftEquality.foundMappedChild
        ) {
          updateLeft = false;
        } else if (leftEquality.factor < rightEquality.factor) {
          updateLeft = false;
        } else {
          updateRight = false;
        }
      }

      if (updateLeft) {
        updateLoroMap(leftLoro as LoroNode, leftNode as Node, mapping, cache);
        left += 1;
      } else if (updateRight) {
        updateLoroMap(rightLoro as LoroNode, rightNode as Node, mapping, cache);
        right += 1;
      } else {
        // recreate the element at left
        const child = loroChildren.get(left);
        if (isContainer(child)) {
          mapping.delete(child.id);
        }
        loroChildren.delete(left, 1);
        createLoroChild(loroChildren, left, leftNode, mapping);
        left += 1;
      }
    }
  }

  const loroDelLength = loroChildLength - left - right;
  if (
    loroChildLength === 1 &&
    nodeChildLength === 0 &&
    loroChildren.get(0) instanceof LoroText
  ) {
    // Only delete the content of the LoroText to retain remote changes on the same LoroText object
    // Otherwise, the LoroText object will be deleted and all the concurrent edits to the same LoroText object will be lost
    const loroText = loroChildren.get(0) as LoroText;
    mapping.delete(loroText.id);
    invalidateTextDelta(loroText, cache);
    loroText.delete(0, loroText.length);
  } else if (loroDelLength > 0) {
    loroChildren
      .toArray()
      .slice(left, left + loroDelLength)
      .filter(isContainer)
      .forEach((type) => mapping.delete((type as LoroContainer).id));
    loroChildren.delete(left, loroDelLength);
  }

  if (left + right < nodeChildLength) {
    nodeChildren
      .slice(left, nodeChildLength - right)
      .forEach((nodeChild, i) =>
        createLoroChild(loroChildren, left + i, nodeChild, mapping),
      );
  }
}

export function clearChangedNodes(
  doc: LoroDocType,
  event: LoroEventBatch,
  mapping: LoroNodeMapping,
) {
  for (const e of event.events) {
    const obj = doc.getContainerById(e.target);
    mapping.delete(obj!.id);

    let parentObj = obj!.parent();
    while (parentObj) {
      mapping.delete(parentObj!.id);
      parentObj = parentObj!.parent();
    }
  }
}

/**
 * Set a text selection between the given anchor and head positions. This
 * function will ignore out-of-bounds positions, and find a valid selection near
 * the given positions.
 */
export function safeSetSelection(
  view: EditorView,
  anchor: number,
  head?: number,
): void {
  const doc = view.state.doc;
  const docSize = doc.content.size;
  if (
    anchor < 0 ||
    anchor > docSize ||
    (head != null && (head < 0 || head > docSize))
  ) {
    return;
  }

  const $anchor = doc.resolve(anchor);
  const $head = head != null ? doc.resolve(head) : undefined;

  const selection = TextSelection.between($anchor, $head || $anchor);
  view.dispatch(view.state.tr.setSelection(selection));
}
