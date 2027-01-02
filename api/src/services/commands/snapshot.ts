import type { CDPSession, Protocol } from "puppeteer-core";
import { axString, holdsValue, ITEM_NODE_LIMIT, normalizeName, type AXNode } from "./ax.js";
import type { ItemSignature, RefEntry, RefTable } from "./refs.js";
import { within } from "./results.js";
import { hideSecrets, SECRET_MASK, secretMask } from "./secrets.js";

type DomCapture = Protocol.DOMSnapshot.CaptureSnapshotResponse;
type DomDocument = Protocol.DOMSnapshot.DocumentSnapshot;

export const CONTROL_ROLES = new Set([
  "button",
  "checkbox",
  "ColorWell",
  "combobox",
  "Date",
  "DateTime",
  "DisclosureTriangle",
  "InputTime",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

const NAMED_ROLES = new Set([
  "article",
  "cell",
  "columnheader",
  "gridcell",
  "heading",
  "listitem",
  "main",
  "navigation",
  "region",
  "rowheader",
]);

const NATIVE_CONTROLS = new Set([
  "a",
  "button",
  "details",
  "input",
  "select",
  "summary",
  "textarea",
]);

const ITEM_ROLES = new Set(["row", "LayoutTableRow", "listitem", "option", "treeitem", "article"]);

const NOISE_ROLES = new Set(["ListMarker", "LineBreak"]);

const WRAPPER_ROLES = new Set(["LabelText", "Legend"]);

const CONTEXT_DEPTH = 4;

const CONTEXT_LIMIT = 400;

const SIGNED_ITEM_NODES = ITEM_NODE_LIMIT / 2;

const STYLES = ["cursor", "visibility", "-webkit-text-security"];

const CURSOR = 0;

const VISIBILITY = 1;

const TEXT_SECURITY = 2;

const AFFORDANCE_TEXT = 100;

const MAX_FRAME_DEPTH = 4;

const SILENT_FRAME = "(did not answer)";

export interface SnapshotOptions {
  interactive?: boolean;
  compact?: boolean;
  depth?: number;
}

export interface FrameHandle {
  tabId: string;
  frameId: string;
  session: CDPSession;
  sessionKey: string;
  root: boolean;
}

export interface FrameResolver {
  child(parent: FrameHandle, frameId: string): FrameHandle;
  readMs: number;
}

interface Affordance {
  kind: "clickable" | "editable" | "focusable";
  hints: string[];
  text: string;
  toggle?: { role: "radio" | "checkbox"; checked: string };
}

interface DomFacts {
  affordances: Map<number, Affordance>;
  secrets: Set<number>;
  hasSecrets: boolean;
  hide: (text: string) => string;
}

interface Outline {
  role: string;
  name: string;
  value?: string;
  level?: number;
  checked?: string;
  expanded?: boolean;
  selected?: boolean;
  disabled?: boolean;
  required?: boolean;
  backendNodeId?: number;
  children: Outline[];
  size: number;
  ref?: string;
  entry?: Omit<RefEntry, "ref">;
  affordance?: Affordance;
  frame?: Outline[];
  echo?: string | null;
}

interface Built {
  roots: Outline[];
  byIndex: Array<Outline | undefined>;
  parents: Int32Array;
  roles: string[];
  backendIndex: Map<number, number>;
  childOffsets: Int32Array;
  childLengths: Int32Array;
  childEdges: Int32Array;
}

const INDENTS = Array.from({ length: 64 }, (_, depth) => "  ".repeat(depth));

export async function takeSnapshot(
  main: FrameHandle,
  frames: FrameResolver,
  refs: RefTable,
  options: SnapshotOptions = {},
  current: () => boolean = () => true,
): Promise<string> {
  const roots = await readFrame(main, frames, refs, new Map(), 0);
  const lines: string[] = [];
  const committed: RefEntry[] = [];
  for (const root of roots) {
    emit(root, 0, options, lines, committed);
  }
  if (current()) {
    refs.commit(committed);
  }
  const output = lines.join("\n").trim();
  return output || (options.interactive ? "(no interactive elements)" : "(empty page)");
}

export async function refsFor(
  frame: FrameHandle,
  refs: RefTable,
  backendNodeIds: number[],
  secrets: string[] = [],
  within = new Map<number, string[]>(),
  current: () => boolean = () => true,
): Promise<Array<{ ref: string; role: string; name: string }>> {
  const { frameTree } = await frame.session.send("Page.getFrameTree");
  const loaderId = findLoader(frameTree, frame.frameId);
  refs.observe(frame.tabId, frame.frameId, frame.sessionKey, loaderId, false);
  const { nodes: axNodes } = await frame.session.send(
    "Accessibility.getFullAXTree",
    frame.root ? {} : { frameId: frame.frameId },
  );
  const built = outline(axNodes);
  const itemText = itemTextReader(
    axNodes,
    built.roles,
    built.childOffsets,
    built.childLengths,
    built.childEdges,
  );
  const repeated = repeatReader(
    built.parents,
    built.roles,
    built.childOffsets,
    built.childLengths,
    built.childEdges,
  );
  const valueInside = valueReader(
    axNodes,
    built.childOffsets,
    built.childLengths,
    built.childEdges,
  );
  const hide = secretMask(secrets);
  const entries = backendNodeIds.map((backendNodeId): RefEntry => {
    const index = built.backendIndex.get(backendNodeId);
    const node = index === undefined ? undefined : built.byIndex[index];
    const entry = {
      tabId: frame.tabId,
      frameId: frame.frameId,
      sessionKey: frame.sessionKey,
      loaderId,
      backendNodeId,
      role: node?.role || "generic",
      name: hideSecrets(hide(node?.name ?? ""), within.get(backendNodeId) ?? [], 1),
      axName:
        index === undefined
          ? null
          : valueInside(index)
          ? null
          : normalizeName(axString(axNodes[index].name)),
      item:
        index === undefined
          ? null
          : itemSignature(built.parents, built.roles, axNodes, index, itemText, repeated),
    };
    return { ...entry, ref: refs.reserve(entry) };
  });
  if (current()) {
    refs.commit(entries);
  }
  return entries.map(({ ref, role, name }) => ({ ref, role, name }));
}

export function findLoader(tree: Protocol.Page.FrameTree, frameId: string): string | null {
  if (tree.frame.id === frameId) {
    return tree.frame.loaderId || null;
  }
  for (const child of tree.childFrames ?? []) {
    const loader = findLoader(child, frameId);
    if (loader) {
      return loader;
    }
  }
  return null;
}

async function readFrame(
  frame: FrameHandle,
  frames: FrameResolver,
  refs: RefTable,
  captures: Map<string, Promise<DomCapture | null>>,
  depth: number,
): Promise<Outline[]> {
  const { frameTree } = await frame.session.send("Page.getFrameTree");
  const loaderId = findLoader(frameTree, frame.frameId);
  refs.observe(frame.tabId, frame.frameId, frame.sessionKey, loaderId, depth === 0);
  const { nodes: axNodes } = await frame.session.send(
    "Accessibility.getFullAXTree",
    frame.root ? {} : { frameId: frame.frameId },
  );
  const built = outline(axNodes);
  const facts = readDom(await capture(frame, captures), frame.frameId);
  const byIndex = built.byIndex;
  const len = byIndex.length;
  if (facts.affordances.size > 0 || facts.secrets.size > 0) {
    const affordances = facts.affordances;
    const hasAffordances = affordances.size > 0;
    const secrets = facts.secrets;
    const hasSecretNodes = secrets.size > 0;
    for (let i = 0; i < len; i++) {
      const node = byIndex[i];
      if (!node || node.backendNodeId === undefined) {
        continue;
      }
      if (hasAffordances) {
        const affordance = affordances.get(node.backendNodeId);
        if (affordance) {
          node.affordance = affordance;
          if (affordance.toggle && (node.role === "LabelText" || node.role === "generic")) {
            node.role = affordance.toggle.role;
            node.name ||= affordance.text;
            node.checked = affordance.toggle.checked;
          }
        }
      }
      if (hasSecretNodes && secrets.has(node.backendNodeId)) {
        if (node.value) {
          node.value = SECRET_MASK;
        }
        node.children = [];
        node.size = 0;
      }
    }
  }
  if (facts.secrets.size > 0) {
    hideSecretsAbove(axNodes, built, facts);
  }
  if (facts.hasSecrets) {
    const hide = facts.hide;
    for (let i = 0; i < len; i++) {
      const node = byIndex[i];
      if (node) {
        if (node.name) {
          node.name = hide(node.name);
        }
        if (node.value && node.value !== SECRET_MASK) {
          node.value = hide(node.value);
        }
        if (node.affordance && node.affordance.text) {
          node.affordance.text = hide(node.affordance.text);
        }
      }
    }
  }
  const itemText = itemTextReader(
    axNodes,
    built.roles,
    built.childOffsets,
    built.childLengths,
    built.childEdges,
  );
  const repeated = repeatReader(
    built.parents,
    built.roles,
    built.childOffsets,
    built.childLengths,
    built.childEdges,
  );
  const valueInside = valueReader(
    axNodes,
    built.childOffsets,
    built.childLengths,
    built.childEdges,
  );
  let iframeNodes: Outline[] | undefined;
  for (let index = 0; index < len; index++) {
    const node = byIndex[index];
    if (!node || node.backendNodeId === undefined || !wantsRef(node)) {
      continue;
    }
    const entry: Omit<RefEntry, "ref"> = {
      tabId: frame.tabId,
      frameId: frame.frameId,
      sessionKey: frame.sessionKey,
      loaderId,
      backendNodeId: node.backendNodeId,
      role: node.role,
      name: node.name,
      axName: valueInside(index) ? null : normalizeName(axString(axNodes[index].name)),
      item: itemSignature(built.parents, built.roles, axNodes, index, itemText, repeated),
    };
    node.entry = entry;
    node.ref = refs.reserve(entry);
    if (depth < MAX_FRAME_DEPTH && node.role === "Iframe") {
      (iframeNodes ??= []).push(node);
    }
  }
  if (iframeNodes) {
    for (const node of iframeNodes) {
      const childId = await childFrameId(frame.session, node.backendNodeId!);
      if (childId) {
        const read = await within(
          readFrame(frames.child(frame, childId), frames, refs, captures, depth + 1).catch(
            () => null,
          ),
          frames.readMs,
        );
        if (read === undefined) {
          node.value = SILENT_FRAME;
        } else if (read) {
          node.frame = read;
        }
      }
    }
  }
  return built.roots;
}

function wantsRef(node: Outline): boolean {
  return (
    CONTROL_ROLES.has(node.role) ||
    node.role === "Iframe" ||
    (NAMED_ROLES.has(node.role) && node.name !== "") ||
    node.affordance !== undefined
  );
}

function hideSecretsAbove(axNodes: AXNode[], built: Built, facts: DomFacts) {
  axNodes.forEach((node, index) => {
    const secret =
      node.backendDOMNodeId !== undefined && facts.secrets.has(node.backendDOMNodeId)
        ? axString(node.value)
        : "";
    if (!secret) {
      return;
    }
    for (let parent = built.parents[index]; parent >= 0; parent = built.parents[parent]) {
      const above = built.byIndex[parent];
      if (above?.name.includes(secret)) {
        above.name = above.name.split(secret).join(SECRET_MASK);
      }
    }
  });
}

function capture(
  frame: FrameHandle,
  captures: Map<string, Promise<DomCapture | null>>,
): Promise<DomCapture | null> {
  let pending = captures.get(frame.sessionKey);
  if (!pending) {
    pending = frame.session
      .send("DOMSnapshot.captureSnapshot", { computedStyles: STYLES })
      .catch(() => null);
    captures.set(frame.sessionKey, pending);
  }
  return pending;
}

async function childFrameId(session: CDPSession, backendNodeId: number): Promise<string | null> {
  try {
    const { node } = await session.send("DOM.describeNode", { backendNodeId, depth: 1 });
    return node.contentDocument?.frameId ?? node.frameId ?? null;
  } catch {
    return null;
  }
}

function outline(axNodes: AXNode[]): Built {
  const n = axNodes.length;
  const idToIndex = new Map<string, number>();
  let maxEdges = 0;
  for (let i = 0; i < n; i++) {
    const node = axNodes[i];
    idToIndex.set(node.nodeId, i);
    const kids = node.childIds;
    if (kids) {
      maxEdges += kids.length;
    }
  }

  const childOffsets = new Int32Array(n);
  const childLengths = new Int32Array(n);
  const childEdges = new Int32Array(maxEdges);
  const parents = new Int32Array(n).fill(-1);
  const referenced = new Uint8Array(n);
  const roles = new Array<string>(n);
  const byIndex = new Array<Outline | undefined>(n);
  const backendIndex = new Map<number, number>();

  let cursor = 0;
  for (let i = 0; i < n; i++) {
    const node = axNodes[i];
    const backendId = node.backendDOMNodeId;
    if (backendId !== undefined && !backendIndex.has(backendId)) {
      backendIndex.set(backendId, i);
    }
    const rawRole = axString(node.role);
    roles[i] = rawRole;
    const role = rawRole === "IframePresentational" ? "Iframe" : rawRole;
    if (role && role !== "InlineTextBox" && (!node.ignored || role === "RootWebArea")) {
      const item: Outline = {
        role,
        name: axString(node.name),
        value: shownValue(node.value),
        backendNodeId: backendId,
        children: [],
        size: 0,
      };
      applyStates(item, node.properties);
      byIndex[i] = item;
    }

    childOffsets[i] = cursor;
    const kids = node.childIds;
    if (kids && kids.length > 0) {
      const startPos = cursor;
      for (let j = 0; j < kids.length; j++) {
        const child = idToIndex.get(kids[j]);
        if (child !== undefined) {
          childEdges[cursor++] = child;
          parents[child] = i;
          referenced[child] = 1;
        }
      }
      childLengths[i] = cursor - startPos;
    }
  }

  for (let i = 0; i < n; i++) {
    const node = byIndex[i];
    if (node) {
      joinText(node, childOffsets[i], childLengths[i], byIndex, childLengths, childEdges);
    }
  }

  const expand = (start: number, len: number, into: Outline[]) => {
    const end = start + len;
    for (let e = start; e < end; e++) {
      const idx = childEdges[e];
      const node = byIndex[idx];
      if (node) {
        into.push(node);
      } else {
        const clen = childLengths[idx];
        if (clen > 0) {
          expand(childOffsets[idx], clen, into);
        }
      }
    }
  };

  for (let i = 0; i < n; i++) {
    const node = byIndex[i];
    if (node) {
      const len = childLengths[i];
      node.size = len;
      if (len > 0) {
        expand(childOffsets[i], len, node.children);
      }
    }
  }

  const roots: Outline[] = [];
  for (let i = 0; i < n; i++) {
    if (referenced[i] === 0) {
      const node = byIndex[i];
      if (node) {
        roots.push(node);
      } else {
        const len = childLengths[i];
        if (len > 0) {
          expand(childOffsets[i], len, roots);
        }
      }
    }
  }

  return { roots, byIndex, parents, roles, backendIndex, childOffsets, childLengths, childEdges };
}

function joinText(
  parent: Outline,
  start: number,
  len: number,
  byIndex: Array<Outline | undefined>,
  childLengths: Int32Array,
  childEdges: Int32Array,
) {
  if (len === 0) {
    return;
  }
  const end = start + len;
  let i = start;
  while (i < end) {
    const first = childEdges[i];
    if (byIndex[first]?.role !== "StaticText") {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < end && byIndex[childEdges[j]]?.role === "StaticText") {
      j++;
    }
    if (j - i > 1) {
      let name = byIndex[first]!.name;
      for (let k = i + 1; k < j; k++) {
        const idx = childEdges[k];
        name += byIndex[idx]!.name;
        byIndex[idx] = undefined;
        childLengths[idx] = 0;
      }
      byIndex[first]!.name = name;
    }
    i = j;
  }
  if (len === 1) {
    const only = childEdges[start];
    if (byIndex[only]?.role === "StaticText" && byIndex[only]!.name === parent.name) {
      byIndex[only] = undefined;
      childLengths[only] = 0;
    }
  }
}

function shownValue(value: Protocol.Accessibility.AXValue | undefined): string | undefined {
  const raw = value?.value;
  if (typeof raw === "number") {
    return String(raw);
  }
  return typeof raw === "string" && raw !== "" ? raw : undefined;
}

function applyStates(target: Outline, properties: Protocol.Accessibility.AXProperty[] | undefined) {
  if (!properties || properties.length === 0) {
    return;
  }
  for (let i = 0; i < properties.length; i++) {
    const { name, value } = properties[i];
    const raw = value.value;
    if (name === "level" && typeof raw === "number") {
      target.level = raw;
    } else if (name === "checked" && raw !== undefined) {
      target.checked = typeof raw === "string" || typeof raw === "boolean" ? String(raw) : "false";
    } else if (
      (name === "expanded" || name === "selected" || name === "disabled" || name === "required") &&
      typeof raw === "boolean"
    ) {
      target[name] = raw;
    }
  }
}

function valueReader(
  axNodes: AXNode[],
  childOffsets: Int32Array,
  childLengths: Int32Array,
  childEdges: Int32Array,
): (index: number) => boolean {
  const n = axNodes.length;
  const ownValue = new Uint8Array(n);
  const hasValueSub = new Uint8Array(n);
  let anyValue = false;
  for (let i = 0; i < n; i++) {
    if (holdsValue(axNodes[i])) {
      ownValue[i] = 1;
      hasValueSub[i] = 1;
      anyValue = true;
    }
  }
  if (!anyValue) {
    return () => false;
  }
  for (let i = 0; i < n; i++) {
    if (hasValueSub[i] === 0 && childLengths[i] > 0) {
      const start = childOffsets[i];
      const end = start + childLengths[i];
      for (let e = start; e < end; e++) {
        if (hasValueSub[childEdges[e]] === 1) {
          hasValueSub[i] = 1;
          break;
        }
      }
    }
  }
  const memo = new Map<number, boolean>();
  const stack: number[] = [];
  return (index) => {
    if (hasValueSub[index] === 0) {
      return false;
    }
    const cached = memo.get(index);
    if (cached !== undefined) {
      return cached;
    }
    const len = childLengths[index];
    if (len === 0) {
      memo.set(index, false);
      return false;
    }
    stack.length = 0;
    const start = childOffsets[index];
    for (let e = start; e < start + len; e++) {
      stack.push(childEdges[e]);
    }
    let found = false;
    for (let seen = 0; stack.length > 0 && !found; seen++) {
      const idx = stack.pop()!;
      found = seen >= SIGNED_ITEM_NODES || ownValue[idx] === 1;
      const clen = childLengths[idx];
      if (clen > 0) {
        const cstart = childOffsets[idx];
        for (let e = cstart; e < cstart + clen; e++) {
          stack.push(childEdges[e]);
        }
      }
    }
    memo.set(index, found);
    return found;
  };
}

function itemTextReader(
  axNodes: AXNode[],
  roles: string[],
  childOffsets: Int32Array,
  childLengths: Int32Array,
  childEdges: Int32Array,
): (index: number) => string | null {
  const memo = new Map<number, string | null>();
  return (index) => {
    const cached = memo.get(index);
    if (cached !== undefined) {
      return cached;
    }
    let count = 0;
    let parts: string[] | undefined;
    const stack = [index];
    while (stack.length > 0 && count <= SIGNED_ITEM_NODES) {
      const idx = stack.pop()!;
      const node = axNodes[idx];
      count++;
      if (!node.ignored && roles[idx] === "StaticText") {
        (parts ??= []).push(normalizeName(axString(node.name)));
      }
      if (holdsValue(node)) {
        continue;
      }
      const clen = childLengths[idx];
      if (clen > 0) {
        const cstart = childOffsets[idx];
        for (let e = cstart; e < cstart + clen; e++) {
          stack.push(childEdges[e]);
        }
      }
    }
    let text: string | null;
    if (count > SIGNED_ITEM_NODES) {
      text = null;
    } else if (!parts) {
      text = "";
    } else {
      if (parts.length > 1) {
        parts.sort();
      }
      text = parts.join("\u0001");
    }
    memo.set(index, text);
    return text;
  };
}

function repeatReader(
  parents: Int32Array,
  roles: string[],
  childOffsets: Int32Array,
  childLengths: Int32Array,
  childEdges: Int32Array,
): (index: number) => boolean {
  const shapes = new Map<number, string>();
  const shape = (index: number): string => {
    let known = shapes.get(index);
    if (known === undefined) {
      const len = childLengths[index];
      if (len < 2) {
        known = "";
      } else {
        const start = childOffsets[index];
        known = roles[index];
        for (let e = start; e < start + len; e++) {
          known += `,${roles[childEdges[e]]}`;
        }
      }
      shapes.set(index, known);
    }
    return known;
  };
  const counts = new Map<number, Map<string, number>>();
  return (index) => {
    const own = shape(index);
    const parent = parents[index];
    if (own === "" || parent < 0) {
      return false;
    }
    let tally = counts.get(parent);
    if (!tally) {
      tally = new Map();
      const start = childOffsets[parent];
      const end = start + childLengths[parent];
      for (let e = start; e < end; e++) {
        const sibling = childEdges[e];
        const key = shape(sibling);
        tally.set(key, (tally.get(key) ?? 0) + 1);
      }
      counts.set(parent, tally);
    }
    return (tally.get(own) ?? 0) >= 2;
  };
}

function itemSignature(
  parents: Int32Array,
  roles: string[],
  axNodes: AXNode[],
  index: number,
  itemText: (index: number) => string | null,
  repeated: (index: number) => boolean,
): ItemSignature | null {
  return (
    listItem(parents, roles, axNodes, index, itemText, repeated) ??
    ownSignature(roles, axNodes, index, itemText)
  );
}

function ownSignature(
  roles: string[],
  axNodes: AXNode[],
  index: number,
  itemText: (index: number) => string | null,
): ItemSignature | null {
  const node = axNodes[index];
  const role = roles[index];
  if (
    node.backendDOMNodeId === undefined ||
    normalizeName(axString(node.name)) !== "" ||
    CONTROL_ROLES.has(role) ||
    role === "Iframe" ||
    role === "IframePresentational"
  ) {
    return null;
  }
  const text = itemText(index);
  return text ? { backendNodeId: node.backendDOMNodeId, text } : null;
}

function listItem(
  parents: Int32Array,
  roles: string[],
  axNodes: AXNode[],
  index: number,
  itemText: (index: number) => string | null,
  repeated: (index: number) => boolean,
): ItemSignature | null {
  for (let current = index; current >= 0; current = parents[current]) {
    const backendNodeId = axNodes[current].backendDOMNodeId;
    if (ITEM_ROLES.has(roles[current]) && backendNodeId !== undefined) {
      const text = itemText(current);
      if (text !== null) {
        return { backendNodeId, text };
      }
      break;
    }
  }
  const own = itemText(index);
  if (own === null) {
    return null;
  }
  let current = parents[index];
  for (let level = 0; current >= 0 && level < CONTEXT_DEPTH; level++) {
    const backendNodeId = axNodes[current].backendDOMNodeId;
    const text = itemText(current);
    if (text === null) {
      return null;
    }
    const distinct = backendNodeId !== undefined && text !== "" && text !== own;
    if (distinct && repeated(current)) {
      return { backendNodeId, text };
    }
    if (text.length > CONTEXT_LIMIT) {
      return null;
    }
    current = parents[current];
  }
  return null;
}

export interface SecretScan {
  values: string[];
  within(backendNodeId: number): string[];
}

export async function scanSecrets(session: CDPSession): Promise<SecretScan> {
  const capture = await session
    .send("DOMSnapshot.captureSnapshot", { computedStyles: STYLES })
    .catch(() => null);
  const views = (capture?.documents ?? []).map(
    (document) => new DomView(document, capture!.strings),
  );
  const fields: Array<{ dom: DomView; node: number; value: string }> = [];
  for (const dom of views) {
    dom.collectSecretFields(fields);
  }
  return {
    values: fields.map((field) => field.value),
    within: (backendNodeId) => {
      for (const dom of views) {
        const root = dom.nodeOf(backendNodeId);
        if (root >= 0) {
          const rootEnd = dom.end(root);
          const matched: string[] = [];
          for (let i = 0; i < fields.length; i++) {
            const field = fields[i];
            if (field.dom === dom && field.node >= root && field.node < rootEnd) {
              matched.push(field.value);
            }
          }
          return matched;
        }
      }
      return [];
    },
  };
}

export async function secretsIn(session: CDPSession): Promise<string[]> {
  return (await scanSecrets(session)).values;
}

const TAG_OTHER = 0;
const TAG_BODY = 1;
const TAG_A = 2;
const TAG_BUTTON = 3;
const TAG_INPUT = 4;
const TAG_SELECT = 5;
const TAG_TEXTAREA = 6;
const TAG_LABEL = 7;

const ATTR_OTHER = 0;
const ATTR_HIDDEN = 1;
const ATTR_ARIA_HIDDEN = 2;
const ATTR_TYPE = 3;
const ATTR_CONTENTEDITABLE = 4;
const ATTR_ROLE = 5;
const ATTR_ONCLICK = 6;
const ATTR_TABINDEX = 7;
const ATTR_HREF = 8;

function readDom(capture: DomCapture | null, frameId: string): DomFacts {
  const facts: DomFacts = {
    affordances: new Map(),
    secrets: new Set(),
    hasSecrets: false,
    hide: (text) => text,
  };
  const document = capture?.documents.find((doc) => capture.strings[doc.frameId] === frameId);
  if (!capture || !document) {
    return facts;
  }
  const dom = new DomView(document, capture.strings);
  const size = dom.size;
  const hidden = new Uint8Array(size);
  const values: string[] = [];
  let body = -1;
  const parents = document.nodes.parentIndex;
  const nodeTypes = document.nodes.nodeType;
  const attributes = document.nodes.attributes;
  const backendIds = document.nodes.backendNodeId;

  for (let node = 0; node < size; node++) {
    const parent = parents?.[node] ?? -1;
    let isHidden = parent >= 0 && hidden[parent] === 1;
    const pairs = attributes?.[node];
    const hasPairs = pairs !== undefined && pairs.length > 0;

    if (!isHidden && hasPairs) {
      for (let j = 0; j + 1 < pairs.length; j += 2) {
        const aid = dom.attrId(pairs[j]);
        if (aid === ATTR_HIDDEN || (aid === ATTR_ARIA_HIDDEN && dom.isTrueStr(pairs[j + 1]))) {
          isHidden = true;
          break;
        }
      }
    }
    if (isHidden) {
      hidden[node] = 1;
    }

    if (nodeTypes?.[node] !== 1) {
      continue;
    }

    const tid = dom.tagId(node);
    if (body < 0 && tid === TAG_BODY) {
      body = node;
    }

    const backendNodeId = backendIds?.[node];
    if (backendNodeId === undefined) {
      continue;
    }

    if (tid === TAG_INPUT || tid === TAG_TEXTAREA) {
      let isSecret = dom.concealed(node);
      if (!isSecret && hasPairs) {
        for (let j = 0; j + 1 < pairs.length; j += 2) {
          if (dom.attrId(pairs[j]) === ATTR_TYPE) {
            if (dom.isPasswordStr(pairs[j + 1])) {
              isSecret = true;
            }
            break;
          }
        }
      }
      if (isSecret) {
        facts.secrets.add(backendNodeId);
        const value = dom.inputValue(node);
        if (value) {
          values.push(value);
        }
      }
    } else if (dom.concealed(node) && hasPairs) {
      for (let j = 0; j + 1 < pairs.length; j += 2) {
        if (dom.attrId(pairs[j]) === ATTR_CONTENTEDITABLE) {
          if (dom.editableKind(pairs[j + 1]) === 2) {
            facts.secrets.add(backendNodeId);
            const value = dom.textContent(node);
            if (value) {
              values.push(value);
            }
          }
          break;
        }
      }
    }
  }

  facts.hide = secretMask(values);
  facts.hasSecrets = values.length > 0;
  if (body < 0) {
    return facts;
  }
  const bodyEnd = dom.end(body);
  for (let node = body + 1; node < bodyEnd; node++) {
    if (hidden[node] === 0) {
      const backendNodeId = backendIds?.[node];
      if (backendNodeId !== undefined) {
        const affordance = affordanceOf(dom, node, facts.hide);
        if (affordance) {
          facts.affordances.set(backendNodeId, affordance);
        }
      }
    }
  }
  return facts;
}

function affordanceOf(
  dom: DomView,
  node: number,
  hide: (text: string) => string,
): Affordance | null {
  const pointer = dom.isPointerCursor(node);
  const pairs = dom.attributesOf(node);
  if (!pointer && (!pairs || pairs.length === 0)) {
    return null;
  }
  const tid = dom.tagId(node);
  if (
    tid === TAG_A ||
    tid === TAG_BUTTON ||
    tid === TAG_INPUT ||
    tid === TAG_SELECT ||
    tid === TAG_TEXTAREA ||
    (tid === TAG_OTHER && NATIVE_CONTROLS.has(dom.tag(node)))
  ) {
    return null;
  }
  let onclick = false;
  let focusable = false;
  let editable = false;
  if (pairs) {
    for (let j = 0; j + 1 < pairs.length; j += 2) {
      const aid = dom.attrId(pairs[j]);
      if (aid === ATTR_ROLE) {
        if (dom.isControlRoleStr(pairs[j + 1])) {
          return null;
        }
      } else if (aid === ATTR_ONCLICK) {
        onclick = true;
      } else if (aid === ATTR_TABINDEX) {
        if (dom.str(pairs[j + 1]) !== "-1") {
          focusable = true;
        }
      } else if (aid === ATTR_CONTENTEDITABLE) {
        if (dom.editableKind(pairs[j + 1]) === 1) {
          editable = true;
        }
      }
    }
  }
  if (!onclick && !focusable && !editable) {
    if (!pointer) {
      return null;
    }
    const parent = dom.parent(node);
    if (parent >= 0 && dom.isPointerCursor(parent)) {
      return null;
    }
  }
  const box = dom.box(node);
  if (!box || box[2] === 0 || box[3] === 0) {
    return null;
  }
  const hints: string[] = [];
  if (pointer) hints.push("cursor:pointer");
  if (onclick) hints.push("onclick");
  if (focusable) hints.push("tabindex");
  if (editable) hints.push("contenteditable");
  const affordance: Affordance = {
    kind: pointer || onclick ? "clickable" : editable ? "editable" : "focusable",
    hints,
    text: hide(dom.textWithin(node, AFFORDANCE_TEXT)).slice(0, AFFORDANCE_TEXT),
  };
  const toggle = dom.concealedToggle(node);
  if (toggle) {
    affordance.toggle = toggle;
  }
  return affordance;
}

// String-value classification codes for L1-resident lookup tables
const STR_CLASS_NONE = 0;
const STR_CLASS_UNINTERESTING = 1;
const STR_CLASS_TRUE = 2; // exact "true"
const STR_CLASS_EMPTY = 3; // ""
const STR_CLASS_PLAINTEXT_ONLY = 4; // "plaintext-only"
const STR_CLASS_PASSWORD = 5; // "password"
const STR_CLASS_RADIO = 6; // "radio"
const STR_CLASS_CHECKBOX = 7; // "checkbox"
const STR_CLASS_CONTROL_ROLE_BASE = 8; // >= 8 means CONTROL_ROLES.has(lower)

class DomView {
  readonly size: number;
  private readonly layoutOf: Int32Array;
  private endsArr: Int32Array | null = null;
  private lastChild: Int32Array | null = null;
  private prevSibling: Int32Array | null = null;
  private readonly checked: Set<number>;
  private readonly values: Map<number, number>;
  private readonly tagIdByStr: Uint8Array;
  private readonly attrIdByStr: Uint8Array;
  private readonly strClass: Uint8Array;
  private readonly concealedStr: Int8Array;
  private readonly tagCache: string[];
  private pointerStrIdx: number;
  private backendIndex: Map<number, number> | null = null;
  private nodeOfCalls = 0;
  private toggleIndexed = false;
  private nodeToggleRole!: Uint8Array;
  private firstToggle!: Int32Array;
  private subtreeToggle!: Int32Array;
  private concealedToggleCache!: Int8Array;
  private textIndexed = false;
  private textStart!: Int32Array;
  private textEnd!: Int32Array;
  private textValues!: string[];
  private textConcealed!: Uint8Array;

  constructor(
    private readonly document: DomDocument,
    private readonly strings: string[],
  ) {
    const parents = document.nodes.parentIndex ?? [];
    this.size = parents.length;
    const layoutOf = new Int32Array(this.size).fill(-1);
    const layoutNodes = document.layout.nodeIndex;
    for (let layout = 0; layout < layoutNodes.length; layout++) {
      const node = layoutNodes[layout];
      if (layoutOf[node] < 0) {
        layoutOf[node] = layout;
      }
    }
    this.layoutOf = layoutOf;
    const checkedIndices = document.nodes.inputChecked?.index;
    this.checked =
      checkedIndices && checkedIndices.length > 0 ? new Set(checkedIndices) : new Set();
    const values = new Map<number, number>();
    const inputIndex = document.nodes.inputValue?.index;
    const inputValue = document.nodes.inputValue?.value;
    if (inputIndex && inputValue) {
      for (let i = 0; i < inputIndex.length; i++) {
        values.set(inputIndex[i], inputValue[i]);
      }
    }
    const textIndex = document.nodes.textValue?.index;
    const textValue = document.nodes.textValue?.value;
    if (textIndex && textValue) {
      for (let i = 0; i < textIndex.length; i++) {
        values.set(textIndex[i], textValue[i]);
      }
    }
    this.values = values;
    const strLen = strings.length;
    this.tagIdByStr = new Uint8Array(strLen);
    this.attrIdByStr = new Uint8Array(strLen);
    this.strClass = new Uint8Array(strLen);
    this.concealedStr = new Int8Array(strLen);
    this.tagCache = [];
    this.pointerStrIdx = -2;
  }

  private ensureTreeLinks(): { ends: Int32Array; lastChild: Int32Array; prevSibling: Int32Array } {
    if (this.endsArr && this.lastChild && this.prevSibling) {
      return { ends: this.endsArr, lastChild: this.lastChild, prevSibling: this.prevSibling };
    }
    const parents = this.document.nodes.parentIndex ?? [];
    const ends = new Int32Array(this.size);
    const lastChild = new Int32Array(this.size).fill(-1);
    const prevSibling = new Int32Array(this.size).fill(-1);
    for (let node = 0; node < this.size; node++) {
      const parent = parents[node];
      if (parent >= 0 && parent < this.size) {
        prevSibling[node] = lastChild[parent];
        lastChild[parent] = node;
      }
    }
    for (let node = this.size - 1; node >= 0; node--) {
      ends[node] = Math.max(ends[node], node + 1);
      const parent = parents[node];
      if (parent >= 0) {
        ends[parent] = Math.max(ends[parent], ends[node]);
      }
    }
    this.endsArr = ends;
    this.lastChild = lastChild;
    this.prevSibling = prevSibling;
    return { ends, lastChild, prevSibling };
  }

  inputValue(node: number): string {
    const value = this.values.get(node);
    return value === undefined ? "" : this.string(value);
  }

  nodeOf(backendNodeId: number): number {
    const ids = this.document.nodes.backendNodeId;
    if (!ids) {
      return -1;
    }
    if (this.backendIndex) {
      return this.backendIndex.get(backendNodeId) ?? -1;
    }
    if (++this.nodeOfCalls < 128) {
      return ids.indexOf(backendNodeId);
    }
    const index = new Map<number, number>();
    for (let i = 0; i < ids.length; i++) {
      if (!index.has(ids[i])) {
        index.set(ids[i], i);
      }
    }
    this.backendIndex = index;
    return index.get(backendNodeId) ?? -1;
  }

  concealed(node: number): boolean {
    const layout = this.layoutOf[node];
    if (layout < 0) {
      return false;
    }
    const strIdx = this.document.layout.styles[layout]?.[TEXT_SECURITY];
    if (strIdx === undefined || strIdx < 0) {
      return false;
    }
    if (strIdx < this.concealedStr.length) {
      let c = this.concealedStr[strIdx];
      if (c === 0) {
        const s = this.strings[strIdx] ?? "";
        c = s && s !== "none" ? 1 : -1;
        this.concealedStr[strIdx] = c;
      }
      return c > 0;
    }
    const s = this.string(strIdx);
    return !!s && s !== "none";
  }

  isPointerCursor(node: number): boolean {
    const layout = this.layoutOf[node];
    if (layout < 0) {
      return false;
    }
    const strIdx = this.document.layout.styles[layout]?.[CURSOR];
    if (strIdx === undefined || strIdx < 0) {
      return false;
    }
    if (this.pointerStrIdx === -2) {
      this.pointerStrIdx = -1;
      for (let i = 0; i < this.strings.length; i++) {
        if (this.strings[i] === "pointer") {
          this.pointerStrIdx = i;
          break;
        }
      }
    }
    if (this.pointerStrIdx >= 0) {
      return strIdx === this.pointerStrIdx;
    }
    return this.string(strIdx) === "pointer";
  }

  textContent(node: number): string {
    const { ends } = this.ensureTreeLinks();
    let text = "";
    const nodeTypes = this.document.nodes.nodeType;
    const nodeValues = this.document.nodes.nodeValue;
    const end = ends[node];
    for (let inner = node + 1; inner < end; inner++) {
      if (nodeTypes?.[inner] === 3) {
        text += this.string(nodeValues?.[inner]);
      }
    }
    return text;
  }

  end(node: number): number {
    return this.ensureTreeLinks().ends[node];
  }

  parent(node: number): number {
    return this.document.nodes.parentIndex?.[node] ?? -1;
  }

  attributesOf(node: number): number[] | undefined {
    return this.document.nodes.attributes?.[node];
  }

  tagId(node: number): number {
    const strIdx = this.document.nodes.nodeName?.[node];
    if (strIdx === undefined || strIdx < 0) {
      return TAG_OTHER;
    }
    if (strIdx < this.tagIdByStr.length) {
      let id = this.tagIdByStr[strIdx];
      if (id === 0) {
        id = classifyTag((this.strings[strIdx] ?? "").toLowerCase());
        this.tagIdByStr[strIdx] = id;
      }
      return id;
    }
    return classifyTag(this.tag(node));
  }

  attrId(strIdx: number): number {
    if (strIdx < 0) {
      return ATTR_OTHER;
    }
    if (strIdx < this.attrIdByStr.length) {
      let id = this.attrIdByStr[strIdx];
      if (id === 0) {
        id = classifyAttr((this.strings[strIdx] ?? "").toLowerCase());
        this.attrIdByStr[strIdx] = id;
      }
      return id;
    }
    return classifyAttr(this.string(strIdx).toLowerCase());
  }

  private strClassOf(strIdx: number): number {
    if (strIdx < 0 || strIdx >= this.strClass.length) {
      return STR_CLASS_NONE;
    }
    let cls = this.strClass[strIdx];
    if (cls === 0) {
      const raw = this.strings[strIdx] ?? "";
      const lower = raw.toLowerCase();
      if (raw === "true") {
        cls = STR_CLASS_TRUE;
      } else if (raw === "") {
        cls = STR_CLASS_EMPTY;
      } else if (lower === "plaintext-only") {
        cls = STR_CLASS_PLAINTEXT_ONLY;
      } else if (lower === "password") {
        cls = STR_CLASS_PASSWORD;
      } else if (lower === "radio") {
        cls = STR_CLASS_RADIO;
      } else if (lower === "checkbox") {
        cls = STR_CLASS_CHECKBOX;
      } else if (lower && CONTROL_ROLES.has(lower)) {
        cls = STR_CLASS_CONTROL_ROLE_BASE;
      } else {
        cls = STR_CLASS_UNINTERESTING;
      }
      this.strClass[strIdx] = cls;
    }
    return cls;
  }

  isTrueStr(strIdx: number): boolean {
    if (strIdx < 0 || strIdx >= this.strClass.length) {
      return this.string(strIdx) === "true";
    }
    return this.strClassOf(strIdx) === STR_CLASS_TRUE;
  }

  isPasswordStr(strIdx: number): boolean {
    if (strIdx < 0 || strIdx >= this.strClass.length) {
      return this.string(strIdx).toLowerCase() === "password";
    }
    return this.strClassOf(strIdx) === STR_CLASS_PASSWORD;
  }

  isControlRoleStr(strIdx: number): boolean {
    if (strIdx < 0 || strIdx >= this.strClass.length) {
      const lower = this.string(strIdx).toLowerCase();
      return !!lower && CONTROL_ROLES.has(lower);
    }
    return this.strClassOf(strIdx) >= STR_CLASS_CONTROL_ROLE_BASE;
  }

  editableKind(strIdx: number): number {
    // 0 = not editable, 2 = "" | "true" | "plaintext-only"
    if (strIdx < 0) {
      return 0;
    }
    if (strIdx < this.strClass.length) {
      const cls = this.strClassOf(strIdx);
      return cls === STR_CLASS_TRUE || cls === STR_CLASS_EMPTY || cls === STR_CLASS_PLAINTEXT_ONLY
        ? 2
        : 0;
    }
    const lower = this.string(strIdx).toLowerCase();
    return lower === "" || lower === "true" || lower === "plaintext-only" ? 2 : 0;
  }

  str(index: number | undefined): string {
    return index === undefined || index < 0 ? "" : this.strings[index] ?? "";
  }

  tag(node: number): string {
    const strIdx = this.document.nodes.nodeName?.[node];
    if (strIdx === undefined || strIdx < 0) {
      return "";
    }
    return (this.tagCache[strIdx] ??= (this.strings[strIdx] ?? "").toLowerCase());
  }

  style(node: number, slot: number): string | null {
    const layout = this.layoutOf[node];
    return layout < 0 ? null : this.string(this.document.layout.styles[layout]?.[slot]);
  }

  box(node: number): number[] | null {
    const layout = this.layoutOf[node];
    return layout < 0 ? null : this.document.layout.bounds[layout] ?? null;
  }

  private ensureTextIndex() {
    if (this.textIndexed) {
      return;
    }
    this.textIndexed = true;
    const { lastChild, prevSibling } = this.ensureTreeLinks();
    const size = this.size;
    const textStart = new Int32Array(size);
    const textEnd = new Int32Array(size);
    const textValues: string[] = [];
    let textConcealed = new Uint8Array(64);
    let textCount = 0;
    const nodeTypes = this.document.nodes.nodeType;
    const nodeValues = this.document.nodes.nodeValue;

    for (let u = 0; u < size; u++) {
      textStart[u] = textCount;
      if (nodeTypes?.[u] === 3 && this.layoutOf[u] >= 0) {
        const value = this.string(nodeValues?.[u]);
        if (value.length > 0) {
          const isConc = this.concealed(u) || this.concealed(this.parent(u));
          if (!isConc || value.trim().length > 0) {
            if (textCount === textConcealed.length) {
              const grown = new Uint8Array(textConcealed.length * 2);
              grown.set(textConcealed);
              textConcealed = grown;
            }
            textValues.push(value);
            textConcealed[textCount] = isConc ? 1 : 0;
            textEnd[u] = 1;
            textCount++;
          }
        }
      }
    }

    if (textCount > 0) {
      for (let u = size - 1; u >= 0; u--) {
        const c = lastChild[u];
        if (c < 0) {
          textEnd[u] += textStart[u];
        } else {
          let count = textEnd[u];
          for (let cur = c; cur >= 0; cur = prevSibling[cur]) {
            count += textEnd[cur] - textStart[cur];
          }
          textEnd[u] = textStart[u] + count;
        }
      }
    }

    this.textStart = textStart;
    this.textEnd = textEnd;
    this.textValues = textValues;
    this.textConcealed = textConcealed;
  }

  textWithin(node: number, limit: number): string {
    this.ensureTextIndex();
    const start = this.textStart[node];
    const end = this.textEnd[node];
    if (start === end) {
      return "";
    }
    const values = this.textValues;
    const concealed = this.textConcealed;
    if (end - start === 1 && concealed[start] === 0) {
      return values[start].trim();
    }
    const maxLen = limit * 10;
    let len = 0;
    let text = "";
    let endsWithMask = false;
    for (let r = start; r < end && len <= maxLen; r++) {
      if (concealed[r] === 0) {
        const value = values[r];
        text += value;
        len += value.length;
        endsWithMask = false;
      } else if (!endsWithMask) {
        text += SECRET_MASK;
        len += SECRET_MASK.length;
        endsWithMask = true;
      }
    }
    return text.trim();
  }

  private ensureToggleIndex() {
    if (this.toggleIndexed) {
      return;
    }
    this.toggleIndexed = true;
    const { lastChild, prevSibling } = this.ensureTreeLinks();
    const size = this.size;
    const nodeToggleRole = new Uint8Array(size);
    const firstToggle = new Int32Array(size).fill(-1);
    const subtreeToggle = new Int32Array(size).fill(-1);
    const concealedCache = new Int8Array(size);
    const nodeTypes = this.document.nodes.nodeType;
    const attrs = this.document.nodes.attributes;

    for (let u = size - 1; u >= 0; u--) {
      let role = 0;
      let ctrl = false;
      if (nodeTypes?.[u] === 1) {
        const tid = this.tagId(u);
        const pairs = attrs?.[u];
        if (tid === TAG_INPUT) {
          if (pairs) {
            for (let j = 0; j + 1 < pairs.length; j += 2) {
              if (this.attrId(pairs[j]) === ATTR_TYPE) {
                const cls = this.strClassOf(pairs[j + 1]);
                if (cls === STR_CLASS_RADIO) {
                  role = 1;
                } else if (cls === STR_CLASS_CHECKBOX) {
                  role = 2;
                }
                break;
              }
            }
          }
          if (role === 0) {
            ctrl = true;
          }
        } else if (tid === TAG_BUTTON || tid === TAG_SELECT || tid === TAG_TEXTAREA) {
          ctrl = true;
        } else if (tid === TAG_A) {
          if (pairs) {
            for (let j = 0; j + 1 < pairs.length; j += 2) {
              if (this.attrId(pairs[j]) === ATTR_HREF) {
                ctrl = true;
                break;
              }
            }
          }
        } else if (pairs) {
          for (let j = 0; j + 1 < pairs.length; j += 2) {
            if (this.attrId(pairs[j]) === ATTR_ROLE) {
              if (this.isControlRoleStr(pairs[j + 1])) {
                ctrl = true;
              }
              break;
            }
          }
        }
      }
      nodeToggleRole[u] = role;
      let first = role ? u : -1;
      let st = ctrl ? -2 : role ? u : -1;
      const child = lastChild[u];
      if (child >= 0) {
        for (let c = child; c >= 0; c = prevSibling[c]) {
          const fc = firstToggle[c];
          if (fc >= 0) {
            first = fc;
          }
          if (st !== -2) {
            const cs = subtreeToggle[c];
            if (cs === -2 || (cs >= 0 && st >= 0)) {
              st = -2;
            } else if (cs >= 0) {
              st = cs;
            }
          }
        }
      }
      firstToggle[u] = first;
      subtreeToggle[u] = st;
    }

    this.nodeToggleRole = nodeToggleRole;
    this.firstToggle = firstToggle;
    this.subtreeToggle = subtreeToggle;
    this.concealedToggleCache = concealedCache;
  }

  concealedToggle(node: number): Affordance["toggle"] | null {
    this.ensureToggleIndex();
    const label = this.tagId(node) === TAG_LABEL;
    let found = -1;
    if (label) {
      found = this.firstToggle[node];
    } else {
      const candidate = this.subtreeToggle[node];
      if (candidate < 0) {
        return null;
      }
      const p1 = this.parent(candidate);
      if (p1 !== node && (p1 < 0 || this.parent(p1) !== node)) {
        return null;
      }
      found = candidate;
    }
    if (found < 0) {
      return null;
    }
    let concealed = this.concealedToggleCache[found];
    if (concealed === 0) {
      const isConc =
        this.layoutOf[found] < 0 ||
        this.style(found, VISIBILITY) === "hidden" ||
        this.hasAttrId(found, ATTR_HIDDEN);
      concealed = isConc ? 1 : -1;
      this.concealedToggleCache[found] = concealed;
    }
    if (concealed < 0) {
      return null;
    }
    const role = this.nodeToggleRole[found] === 1 ? "radio" : "checkbox";
    return { role, checked: this.checked.has(found) ? "true" : "false" };
  }

  collectSecretFields(fields: Array<{ dom: DomView; node: number; value: string }>) {
    const nodeTypes = this.document.nodes.nodeType;
    const attrs = this.document.nodes.attributes;
    const size = this.size;
    for (let node = 0; node < size; node++) {
      if (nodeTypes?.[node] !== 1) {
        continue;
      }
      const tid = this.tagId(node);
      const pairs = attrs?.[node];
      if (tid === TAG_INPUT || tid === TAG_TEXTAREA) {
        let isSecret = this.concealed(node);
        if (!isSecret && pairs) {
          for (let j = 0; j + 1 < pairs.length; j += 2) {
            if (this.attrId(pairs[j]) === ATTR_TYPE) {
              if (this.isPasswordStr(pairs[j + 1])) {
                isSecret = true;
              }
              break;
            }
          }
        }
        if (isSecret) {
          const value = this.inputValue(node);
          if (value) {
            fields.push({ dom: this, node, value });
          }
        }
      } else if (this.concealed(node) && pairs) {
        for (let j = 0; j + 1 < pairs.length; j += 2) {
          if (this.attrId(pairs[j]) === ATTR_CONTENTEDITABLE) {
            if (this.editableKind(pairs[j + 1]) === 2) {
              const value = this.textContent(node);
              if (value) {
                fields.push({ dom: this, node, value });
              }
            }
            break;
          }
        }
      }
    }
  }

  private hasAttrId(node: number, targetId: number): boolean {
    const pairs = this.document.nodes.attributes?.[node];
    if (!pairs) {
      return false;
    }
    for (let j = 0; j + 1 < pairs.length; j += 2) {
      if (this.attrId(pairs[j]) === targetId) {
        return true;
      }
    }
    return false;
  }

  private string(index: number | undefined): string {
    return index === undefined || index < 0 ? "" : this.strings[index] ?? "";
  }
}

function classifyTag(lower: string): number {
  switch (lower) {
    case "body":
      return TAG_BODY;
    case "a":
      return TAG_A;
    case "button":
      return TAG_BUTTON;
    case "input":
      return TAG_INPUT;
    case "select":
      return TAG_SELECT;
    case "textarea":
      return TAG_TEXTAREA;
    case "label":
      return TAG_LABEL;
    default:
      return TAG_OTHER;
  }
}

function classifyAttr(lower: string): number {
  switch (lower) {
    case "hidden":
      return ATTR_HIDDEN;
    case "aria-hidden":
      return ATTR_ARIA_HIDDEN;
    case "type":
      return ATTR_TYPE;
    case "contenteditable":
      return ATTR_CONTENTEDITABLE;
    case "role":
      return ATTR_ROLE;
    case "onclick":
      return ATTR_ONCLICK;
    case "tabindex":
      return ATTR_TABINDEX;
    case "href":
      return ATTR_HREF;
    default:
      return ATTR_OTHER;
  }
}

function echoKey(text: string): string {
  return normalizeName(text)
    .trim()
    .replace(/[\s:*]+$/, "")
    .toLowerCase();
}

function echoOf(node: Outline): string {
  if (node.echo === undefined) {
    const key = echoKey(node.name);
    node.echo = key || null;
  }
  return node.echo ?? "";
}

const WORD = /[\p{L}\p{N}]/u;

function containsWords(whole: string, part: string): boolean {
  if (!WORD.test(part)) {
    return true;
  }
  for (let at = whole.indexOf(part); at !== -1; at = whole.indexOf(part, at + 1)) {
    if (!WORD.test(whole[at - 1] ?? "") && !WORD.test(whole[at + part.length] ?? "")) {
      return true;
    }
  }
  return false;
}

function echoes(node: Outline, parent?: Outline, before?: Outline, after?: Outline): boolean {
  const text = echoOf(node);
  if (!text) {
    return false;
  }
  if (parent?.name && containsWords(echoOf(parent), text)) {
    return true;
  }
  if (before?.ref !== undefined && before.role !== "StaticText" && echoOf(before) === text) {
    return true;
  }
  return after?.ref !== undefined && after.role !== "StaticText" && echoOf(after) === text;
}

function emit(
  node: Outline,
  indent: number,
  options: SnapshotOptions,
  lines: string[],
  committed: RefEntry[],
  parent?: Outline,
  before?: Outline,
  after?: Outline,
): boolean {
  const role = node.role;
  if (NOISE_ROLES.has(role)) {
    return false;
  }
  if (role === "StaticText" && echoes(node, parent, before, after)) {
    return false;
  }
  const children = node.children;
  const emitChildren = (into: Outline | undefined, depth: number) => {
    let any = false;
    const lastIdx = children.length - 1;
    for (let i = 0; i <= lastIdx; i++) {
      if (
        emit(children[i], depth, options, lines, committed, into, children[i - 1], children[i + 1])
      ) {
        any = true;
      }
    }
    return any;
  };
  if (
    (role === "generic" && !node.ref && node.size <= 1) ||
    (role === "StaticText" && normalizeName(node.name).trim() === "") ||
    (WRAPPER_ROLES.has(role) && !node.ref && !node.name)
  ) {
    return emitChildren(parent, indent);
  }
  if (options.depth !== undefined && indent > options.depth) {
    return false;
  }
  if (role === "RootWebArea" || role === "WebArea" || (options.interactive && !node.ref)) {
    return emitChildren(parent, indent);
  }
  const start = lines.length;
  const value = node.value && node.value !== node.name ? node.value : undefined;
  lines.push(lineOf(node, indent, options, value));
  if (node.entry && node.ref) {
    committed.push({ ...node.entry, ref: node.ref });
  }
  let kept = node.ref !== undefined || value !== undefined;
  if (node.frame) {
    for (let i = 0; i < node.frame.length; i++) {
      if (emit(node.frame[i], indent + 1, options, lines, committed)) {
        kept = true;
      }
    }
  }
  if (emitChildren(node, indent + 1)) {
    kept = true;
  }
  if (options.compact && !kept) {
    lines.length = start;
  }
  return kept;
}

function lineOf(
  node: Outline,
  indent: number,
  options: SnapshotOptions,
  value: string | undefined,
): string {
  const prefix = indent < INDENTS.length ? INDENTS[indent] : "  ".repeat(indent);
  let line = `${prefix}- ${node.role}`;
  const display = node.name || (options.interactive ? node.affordance?.text ?? "" : "");
  if (display) {
    line += ` ${JSON.stringify(normalizeName(display))}`;
  }
  let marks = "";
  if (node.level !== undefined) {
    marks += `level=${node.level}, `;
  }
  if (node.checked !== undefined) {
    marks += `checked=${node.checked}, `;
  }
  if (node.expanded !== undefined) {
    marks += `expanded=${node.expanded}, `;
  }
  if (node.selected) {
    marks += "selected, ";
  }
  if (node.disabled) {
    marks += "disabled, ";
  }
  if (node.required) {
    marks += "required, ";
  }
  if (node.ref) {
    marks += `ref=${node.ref}, `;
  }
  if (marks.length > 0) {
    line += ` [${marks.slice(0, -2)}]`;
  }
  if (node.affordance) {
    line += ` ${node.affordance.kind} [${node.affordance.hints.join(", ")}]`;
  }
  return value === undefined ? line : `${line}: ${value.replace(/\r\n|\r|\n/g, "\\n")}`;
}
