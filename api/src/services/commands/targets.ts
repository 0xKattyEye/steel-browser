import type { CDPSession, Protocol } from "puppeteer-core";
import {
  axString,
  holdsValue,
  ITEM_NODE_LIMIT,
  lostText,
  normalizeName,
  textSignature,
  type AXNode,
} from "./ax.js";
import { CommandError } from "./errors.js";
import { MOUSE_HELPERS, VISIBLE } from "./reads.js";
import { parseRef, type RefEntry, type RefTable } from "./refs.js";
import { hideSecrets, SECRET_VALUES, secretsWithin } from "./secrets.js";
import { bounded } from "./pointer.js";
import { findLoader, scanSecrets } from "./snapshot.js";
import type { Tab } from "./tabs.js";

const CHECK_TIMEOUT_MS = 5_000;

export const MAX_FRAME_DEPTH = 8;

const FRAME_TAGS = new Set(["IFRAME", "FRAME"]);

let handleGroups = 0;

export function handleGroup(): string {
  return `steel-command-${++handleGroups}`;
}

const SHOWN = `function () {
  const visible = ${VISIBLE};
  return this.map((element) => visible.call(element));
}`;

const LOCATE = `function (kind, value, exact) {
  const normalize = (text) => String(text == null ? "" : text).replace(/\\s+/g, " ").trim();
  const wanted = normalize(value);
  const lower = wanted.toLowerCase();
  const matches = (text) => {
    const candidate = normalize(text);
    if (!candidate) return false;
    return exact ? candidate === wanted : candidate.toLowerCase().includes(lower);
  };
  const helper = (element) => element.matches(${JSON.stringify(MOUSE_HELPERS)});
  if (kind === "css") return Array.from(document.querySelectorAll(value)).filter((element) => !helper(element));
  const elements = [];
  const collect = (root) => {
    for (const element of root.querySelectorAll("*")) {
      if (helper(element)) continue;
      elements.push(element);
      if (element.shadowRoot) collect(element.shadowRoot);
    }
  };
  collect(document);
  const skipped = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "TITLE"]);
  const textOf = (from, id) => {
    const root = from.getRootNode();
    const element = root.getElementById ? root.getElementById(id) : null;
    return element ? element.textContent : "";
  };
  switch (kind) {
    case "text":
      return elements.filter(
        (element) =>
          !skipped.has(element.tagName) &&
          matches(element.textContent) &&
          !Array.from(element.children).some((child) => matches(child.textContent)),
      );
    case "label": {
      const found = [];
      for (const element of elements) {
        if (element.tagName === "LABEL" && element.control && matches(element.textContent)) {
          found.push(element.control);
        } else if (matches(element.getAttribute("aria-label"))) {
          found.push(element);
        } else if (
          element.hasAttribute("aria-labelledby") &&
          matches(
            element
              .getAttribute("aria-labelledby")
              .split(/\\s+/)
              .map((id) => textOf(element, id))
              .join(" "),
          )
        ) {
          found.push(element);
        }
      }
      return Array.from(new Set(found));
    }
    case "placeholder":
    case "alt":
    case "title":
      return elements.filter((element) => matches(element.getAttribute(kind)));
    case "testid":
      return elements.filter((element) => element.getAttribute("data-testid") === value);
  }
  return [];
}`;

export interface Locator {
  role?: string;
  name?: string;
  text?: string;
  label?: string;
  placeholder?: string;
  alt?: string;
  title?: string;
  testid?: string;
  css?: string;
  exact?: boolean;
  nth?: number;
}

export type Target = string | Locator;

export type FrameTarget = Target | Target[];

export interface Expectation {
  role?: string;
  name?: string;
}

export interface Scope {
  tab: Tab;
  session: CDPSession;
  frameId: string;
  root: boolean;
  group: string;
}

export interface Element {
  tab: Tab;
  session: CDPSession;
  frameId: string;
  group: string;
  backendNodeId: number;
  objectId: string;
  contextId: number;
  label: string;
  recheck?: () => Promise<void>;
}

export interface Match {
  backendNodeId: number;
  role: string;
  name: string;
  visible: boolean;
}

export const LOCATOR_KINDS = [
  "role",
  "text",
  "label",
  "placeholder",
  "alt",
  "title",
  "testid",
  "css",
] as const;

export type LocatorKind = (typeof LOCATOR_KINDS)[number];

export function locatorKind(locator: Locator): LocatorKind {
  const kinds = LOCATOR_KINDS.filter((kind) => locator[kind] !== undefined);
  if (kinds.length !== 1) {
    throw new CommandError(
      "invalid_argument",
      `A locator needs exactly one of ${LOCATOR_KINDS.join(", ")}.`,
    );
  }
  return kinds[0];
}

export function describeTarget(target: Target): string {
  if (typeof target === "string") {
    return target;
  }
  const kind = locatorKind(target);
  const parts = [`${kind}=${JSON.stringify(target[kind])}`];
  if (target.name !== undefined) {
    parts.push(`name=${JSON.stringify(target.name)}`);
  }
  if (target.nth !== undefined) {
    parts.push(`nth=${target.nth}`);
  }
  return parts.join(" ");
}

export function asLocator(target: Target): Locator | null {
  if (typeof target !== "string") {
    return target;
  }
  return parseRef(target) ? null : { css: target };
}

export async function mainScope(tab: Tab, group: string): Promise<Scope> {
  const session = await tab.session();
  const { frameTree } = await session.send("Page.getFrameTree");
  return { tab, session, frameId: frameTree.frame.id, root: true, group };
}

export async function frameScope(
  tab: Tab,
  refs: RefTable,
  frame: string,
  group: string,
): Promise<Scope> {
  const ref = parseRef(frame);
  const entry = ref ? refs.get(ref) : undefined;
  if (!entry || entry.tabId !== tab.id || entry.role !== "Iframe") {
    throw new CommandError(
      "frame_not_found",
      `Frame ${frame} is not an iframe ref from a snapshot of tab ${tab.id}.`,
      "not_frame",
    );
  }
  const parent = tab.sessionByKey(entry.sessionKey);
  if (!parent) {
    throw new CommandError(
      "frame_not_found",
      `Frame ${frame} is no longer in the page.`,
      "missing",
    );
  }
  const { node } = await parent
    .send("DOM.describeNode", { backendNodeId: entry.backendNodeId, depth: 1 })
    .catch(() => ({ node: null }));
  const frameId = node?.contentDocument?.frameId ?? node?.frameId;
  if (!frameId) {
    throw new CommandError("frame_not_found", `Frame ${frame} has no document.`, "missing");
  }
  const child = tab.frameSession(frameId);
  return child
    ? { tab, session: child, frameId, root: true, group }
    : { tab, session: parent, frameId, root: false, group };
}

export async function enterFrame(scope: Scope, target: Target): Promise<Scope> {
  const locator = asLocator(target);
  if (!locator) {
    throw new CommandError(
      "invalid_argument",
      `Ref ${target} already names its frame. Pass it alone as frame, not in a list.`,
    );
  }
  const matches = await locate(scope, locator);
  const match = locator.nth === undefined ? sole(matches, locator) : pick(matches, locator);
  if (!match) {
    throw new CommandError(
      "frame_not_found",
      matches.length === 0
        ? `No frame matches ${describeTarget(locator)}.`
        : `Only ${matches.length} elements match ${describeTarget(locator)}.`,
      "missing",
    );
  }
  const { node } = await scope.session
    .send("DOM.describeNode", { backendNodeId: match.backendNodeId, depth: 1 })
    .catch(() => ({ node: null }));
  if (!node) {
    throw new CommandError(
      "frame_not_found",
      `The frame ${describeTarget(locator)} left the page.`,
      "missing",
    );
  }
  if (!FRAME_TAGS.has(node.nodeName)) {
    throw new CommandError(
      "frame_not_found",
      `${describeTarget(locator)} is a ${node.nodeName.toLowerCase()}, not an iframe.`,
      "not_frame",
    );
  }
  const frameId = node.contentDocument?.frameId ?? node.frameId;
  if (!frameId) {
    throw new CommandError(
      "frame_not_found",
      `The frame ${describeTarget(locator)} has no document yet.`,
      "missing",
    );
  }
  const child = scope.tab.frameSession(frameId);
  return child
    ? { tab: scope.tab, session: child, frameId, root: true, group: scope.group }
    : { tab: scope.tab, session: scope.session, frameId, root: false, group: scope.group };
}

export function frameMissing(error: unknown): boolean {
  return (
    error instanceof CommandError && error.code === "frame_not_found" && error.reason === "missing"
  );
}

export async function scopeOf(
  tab: Tab,
  session: CDPSession,
  frameId: string,
  group: string,
): Promise<Scope> {
  const { frameTree } = await session.send("Page.getFrameTree");
  return { tab, session, frameId, root: frameTree.frame.id === frameId, group };
}

export async function frameOwner(
  tab: Tab,
  session: CDPSession,
  frameId: string,
): Promise<{ session: CDPSession; frameId: string; backendNodeId: number } | null> {
  const { frameTree } = await session.send("Page.getFrameTree");
  if (frameTree.frame.id !== frameId) {
    const parent = parentFrame(frameTree, frameId);
    if (!parent) {
      throw new CommandError("frame_not_found", "The frame is no longer in the page.");
    }
    const { backendNodeId } = await session.send("DOM.getFrameOwner", { frameId });
    return { session, frameId: parent, backendNodeId };
  }
  const link = tab.parentOf(session);
  if (!link) {
    if (session.id() !== (await tab.session()).id()) {
      throw new CommandError("frame_not_found", "The frame lost track of its parent page.");
    }
    return null;
  }
  const { frameTree: outer } = await link.session.send("Page.getFrameTree");
  const { backendNodeId } = await link.session.send("DOM.getFrameOwner", { frameId: link.frameId });
  const { nodes } = await link.session
    .send("Accessibility.getPartialAXTree", { backendNodeId, fetchRelatives: true })
    .catch(() => ({ nodes: [] }));
  const document = nodes.find((node) => node.frameId)?.frameId;
  return {
    session: link.session,
    frameId: document ?? parentFrame(outer, link.frameId) ?? outer.frame.id,
    backendNodeId,
  };
}

type FrameNode = { frame: { id: string }; childFrames?: FrameNode[] };

function parentFrame(tree: FrameNode, frameId: string): string | null {
  for (const child of tree.childFrames ?? []) {
    if (child.frame.id === frameId) {
      return tree.frame.id;
    }
    const found = parentFrame(child, frameId);
    if (found) {
      return found;
    }
  }
  return null;
}

function invalidLocator(
  locator: Locator,
  kind: LocatorKind,
  details?: Protocol.Runtime.ExceptionDetails,
): string {
  if (kind === "css" && details) {
    const meant = LOCATOR_KINDS.find(
      (other) => other !== "css" && (locator.css ?? "").startsWith(`${other}=`),
    );
    return `The locator ${describeTarget(locator)} is not a valid CSS selector.${
      meant ? ` To find by ${meant}, use the locator {"${meant}": "..."}.` : ""
    }`;
  }
  const reason = details?.exception?.description ?? details?.text ?? "no result";
  return `The locator ${describeTarget(locator)} is not valid: ${reason.split("\n")[0]}`;
}

export async function locate(scope: Scope, locator: Locator): Promise<Match[]> {
  const kind = locatorKind(locator);
  if (kind === "role") {
    return byRole(scope, locator);
  }
  const contextId = await worldOf(scope);
  const { result, exceptionDetails } = await scope.session.send("Runtime.callFunctionOn", {
    functionDeclaration: LOCATE,
    executionContextId: contextId,
    arguments: [{ value: kind }, { value: locator[kind] }, { value: locator.exact === true }],
    returnByValue: false,
    objectGroup: scope.group,
  });
  if (exceptionDetails || !result.objectId) {
    throw new CommandError("invalid_argument", invalidLocator(locator, kind, exceptionDetails));
  }
  const { result: properties } = await scope.session.send("Runtime.getProperties", {
    objectId: result.objectId,
    ownProperties: true,
  });
  const { result: shown } = await scope.session.send("Runtime.callFunctionOn", {
    objectId: result.objectId,
    functionDeclaration: SHOWN,
    returnByValue: true,
  });
  const visible: boolean[] = Array.isArray(shown.value) ? shown.value : [];
  const matches: Match[] = [];
  for (const property of properties) {
    if (!isArrayIndex(property.name) || !property.value?.objectId) {
      continue;
    }
    const { node } = await scope.session.send("DOM.describeNode", {
      objectId: property.value.objectId,
    });
    matches.push({
      backendNodeId: node.backendNodeId,
      role: "",
      name: "",
      visible: visible[Number(property.name)] !== false,
    });
  }
  await scope.session
    .send("Runtime.releaseObject", { objectId: result.objectId })
    .catch(() => undefined);
  return matches;
}

export function pick<T>(matches: T[], locator: Locator): T | undefined {
  const nth = locator.nth ?? 0;
  return matches[nth < 0 ? matches.length + nth : nth];
}

function sole(matches: Match[], locator: Locator): Match | undefined {
  if (matches.length <= 1) {
    return matches[0];
  }
  const shown = matches.filter((match) => match.visible);
  if (shown.length === 1) {
    return shown[0];
  }
  throw new CommandError(
    "invalid_argument",
    `${describeTarget(locator)} matches ${matches.length} elements${
      shown.length === matches.length ? "" : `, ${shown.length} of them visible`
    }. Pass nth, use a more specific locator, or use a ref from a snapshot.`,
    "ambiguous",
  );
}

export async function resolveLocator(
  scope: Scope,
  locator: Locator,
  expect?: Expectation,
): Promise<Element> {
  const matches = await locate(scope, locator);
  const match = locator.nth === undefined ? sole(matches, locator) : pick(matches, locator);
  if (!match) {
    throw new CommandError(
      "element_not_found",
      matches.length === 0
        ? `No element matches ${describeTarget(locator)}.`
        : `Only ${matches.length} elements match ${describeTarget(locator)}.`,
    );
  }
  const element = await elementFor(scope, match.backendNodeId, describeTarget(locator));
  if (!element) {
    throw new CommandError(
      "element_not_found",
      `The element for ${describeTarget(locator)} left the page.`,
    );
  }
  const initial = await axNode(scope.session, match.backendNodeId);
  const name = initial?.name ?? "";
  element.recheck = async () => {
    const now = await axNode(scope.session, match.backendNodeId);
    if (now && now.name !== name) {
      throw new CommandError(
        "not_actionable",
        `${element.label} shows different content now. Find it again.`,
        "content_changed",
      );
    }
  };
  if (expect) {
    const current = initial;
    if (!fits(current, expect)) {
      throw new CommandError(
        "element_not_found",
        `${describeTarget(locator)} is ${await shownAs(
          element,
          current,
        )}, not what expect describes.`,
        "expect_mismatch",
      );
    }
  }
  return element;
}

export async function resolveRef(
  tab: Tab,
  entry: RefEntry,
  group: string,
  expect?: Expectation,
): Promise<Element> {
  const session = tab.sessionByKey(entry.sessionKey);
  if (!session) {
    throw stale(entry, "detached");
  }
  const { frameTree } = await session.send("Page.getFrameTree");
  const loaderId = findLoader(frameTree, entry.frameId);
  if (!loaderId || loaderId !== entry.loaderId) {
    throw stale(entry, "detached");
  }
  const scope = { tab, session, frameId: entry.frameId, root: true, group };
  const element = await elementFor(scope, entry.backendNodeId, `Ref ${entry.ref}`);
  if (!element) {
    throw stale(entry, "detached");
  }
  const unchanged = async () => {
    const now = await axNode(session, entry.backendNodeId);
    if (!now) {
      return null;
    }
    if (entry.axName !== null && now.name !== entry.axName) {
      throw stale(entry, "content_changed");
    }
    if (entry.item) {
      const text = await itemText(session, entry.item.backendNodeId, entry.frameId);
      if (text === null || lostText(entry.item.text, text)) {
        throw stale(entry, "content_changed");
      }
    }
    return now;
  };
  const current = await unchanged();
  element.recheck = async () => {
    await unchanged();
  };
  if (expect && !fits(current, expect)) {
    throw new CommandError(
      "stale_ref",
      `Ref ${entry.ref} is ${await shownAs(
        element,
        current,
      )}, not what expect describes. Take a new snapshot.`,
      "expect_mismatch",
    );
  }
  return element;
}

export async function elementFor(
  scope: Omit<Scope, "root">,
  backendNodeId: number,
  label: string,
): Promise<Element | null> {
  const { frameTree } = await scope.session.send("Page.getFrameTree");
  const loaderId = findLoader(frameTree, scope.frameId);
  if (!loaderId) {
    return null;
  }
  const executionContextId = await scope.tab.world(scope.session, scope.frameId, loaderId);
  try {
    const { object } = await scope.session.send("DOM.resolveNode", {
      backendNodeId,
      executionContextId,
      objectGroup: scope.group,
    });
    if (!object.objectId) {
      return null;
    }
    const { result } = await scope.session.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: "function () { return this.isConnected; }",
      returnByValue: true,
    });
    if (result.value !== true) {
      return null;
    }
    return {
      ...scope,
      backendNodeId,
      objectId: object.objectId,
      contextId: executionContextId,
      label,
    };
  } catch {
    return null;
  }
}

export async function callOn<T>(
  element: Element,
  functionDeclaration: string,
  args: unknown[] = [],
): Promise<T> {
  const { result, exceptionDetails } = await element.session.send("Runtime.callFunctionOn", {
    objectId: element.objectId,
    functionDeclaration,
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
  });
  if (exceptionDetails) {
    throw new CommandError(
      "internal_error",
      `A script on ${element.label} failed: ${
        exceptionDetails.exception?.description ?? exceptionDetails.text
      }`,
    );
  }
  return result.value as T;
}

export async function callIn<T>(
  scope: Scope,
  functionDeclaration: string,
  args: unknown[] = [],
  ready?: () => void,
): Promise<T> {
  const executionContextId = await worldOf(scope);
  ready?.();
  const { result, exceptionDetails } = await scope.session.send("Runtime.callFunctionOn", {
    executionContextId,
    functionDeclaration,
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
  });
  if (exceptionDetails) {
    throw new CommandError(
      "internal_error",
      `A script in tab ${scope.tab.id} failed: ${
        exceptionDetails.exception?.description ?? exceptionDetails.text
      }`,
    );
  }
  return result.value as T;
}

export async function axNode(
  session: CDPSession,
  backendNodeId: number,
): Promise<{ role: string; name: string } | null> {
  try {
    const { nodes } = await session.send("Accessibility.getPartialAXTree", {
      backendNodeId,
      fetchRelatives: false,
    });
    const node = nodes.find((candidate) => candidate.backendDOMNodeId === backendNodeId);
    return node && !node.ignored
      ? { role: axString(node.role), name: normalizeName(axString(node.name)) }
      : null;
  } catch {
    return null;
  }
}

async function worldOf(scope: Scope): Promise<number> {
  const { frameTree } = await scope.session.send("Page.getFrameTree");
  const loaderId = findLoader(frameTree, scope.frameId);
  if (!loaderId) {
    throw new CommandError("frame_not_found", "The frame has no document.", "missing");
  }
  return scope.tab.world(scope.session, scope.frameId, loaderId);
}

function isArrayIndex(name: string): boolean {
  const len = name.length;
  if (len === 0) {
    return false;
  }
  for (let i = 0; i < len; i++) {
    const c = name.charCodeAt(i);
    if (c < 48 || c > 57) {
      return false;
    }
  }
  return true;
}

function isWhitespaceCode(c: number): boolean {
  return (
    c === 32 ||
    (c >= 9 && c <= 13) ||
    c === 160 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000
  );
}

function isZeroWidthCode(c: number): boolean {
  return c === 0xfeff || c === 0x200b || c === 0x200c || c === 0x200d || c === 0x2060;
}

function collapseWhitespace(text: string): string {
  const len = text.length;
  if (len === 0) {
    return "";
  }
  let clean = true;
  let prevSpace = false;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if ((c - 0x21) >>> 0 <= 0x5d) {
      prevSpace = false;
      continue;
    }
    if (c === 32) {
      if (prevSpace || i === 0 || i === len - 1) {
        clean = false;
        break;
      }
      prevSpace = true;
      continue;
    }
    if (isWhitespaceCode(c)) {
      clean = false;
      break;
    }
    prevSpace = false;
  }
  if (clean) {
    return text;
  }
  let out = "";
  let inSpace = false;
  let chunkStart = 0;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if ((c - 0x21) >>> 0 <= 0x5d || (c !== 32 && !isWhitespaceCode(c))) {
      if (inSpace && out.length > 0) {
        out += " ";
      }
      inSpace = false;
      continue;
    }
    if (i > chunkStart) {
      out += text.slice(chunkStart, i);
    }
    chunkStart = i + 1;
    inSpace = true;
  }
  if (chunkStart < len) {
    out += text.slice(chunkStart);
  }
  return out;
}

function normalizeAxName(raw: string): string {
  const len = raw.length;
  if (len === 0) {
    return "";
  }
  let clean = true;
  let prevSpace = false;
  for (let i = 0; i < len; i++) {
    const c = raw.charCodeAt(i);
    if ((c - 0x21) >>> 0 <= 0x5d) {
      prevSpace = false;
      continue;
    }
    if (c === 32) {
      if (prevSpace || i === 0 || i === len - 1) {
        clean = false;
        break;
      }
      prevSpace = true;
      continue;
    }
    if (isWhitespaceCode(c) || isZeroWidthCode(c)) {
      clean = false;
      break;
    }
    prevSpace = false;
  }
  if (clean) {
    return raw;
  }
  let out = "";
  let inSpace = false;
  let chunkStart = 0;
  for (let i = 0; i < len; i++) {
    const c = raw.charCodeAt(i);
    if (isZeroWidthCode(c)) {
      if (i > chunkStart) {
        if (inSpace && out.length > 0) {
          out += " ";
        }
        inSpace = false;
        out += raw.slice(chunkStart, i);
      }
      chunkStart = i + 1;
      continue;
    }
    if ((c - 0x21) >>> 0 <= 0x5d || (c !== 32 && !isWhitespaceCode(c))) {
      if (inSpace && out.length > 0) {
        out += " ";
      }
      inSpace = false;
      continue;
    }
    if (i > chunkStart) {
      out += raw.slice(chunkStart, i);
    }
    chunkStart = i + 1;
    inSpace = true;
  }
  if (chunkStart < len) {
    out += raw.slice(chunkStart);
  }
  return out;
}

function matchAxRole(
  rawValue: Protocol.Accessibility.AXValue["value"] | undefined,
  wantedRole: string,
  skipCommonNonMatch: boolean,
): string | null {
  if (typeof rawValue === "string") {
    if (rawValue === wantedRole) {
      return rawValue;
    }
    if (
      skipCommonNonMatch &&
      (rawValue === "StaticText" ||
        rawValue === "InlineTextBox" ||
        rawValue === "generic" ||
        rawValue === "none" ||
        rawValue === "paragraph")
    ) {
      return null;
    }
    return ariaRole(rawValue) === wantedRole ? rawValue : null;
  }
  if (typeof rawValue === "number" || typeof rawValue === "boolean") {
    const s = String(rawValue);
    return ariaRole(s) === wantedRole ? s : null;
  }
  return wantedRole === "" ? "" : null;
}

// Synchronous DFS workspace buffers (never hold references to input nodes; safe across
// non-reentrant synchronous traversals on Node's single-threaded event loop).
let dfsVisitedGen = new Uint16Array(0);
let dfsStack = new Int32Array(0);
let dfsRoots = new Int32Array(0);
let dfsGeneration = 0;

function ensureDfsCapacity(size: number): void {
  if (dfsVisitedGen.length < size) {
    const cap = Math.max(size, dfsVisitedGen.length * 2, 1024);
    dfsVisitedGen = new Uint16Array(cap);
    dfsStack = new Int32Array(cap);
    dfsRoots = new Int32Array(cap);
  }
}

function nextDfsGeneration(cap: number): number {
  dfsGeneration++;
  if (dfsGeneration === 0 || dfsGeneration > 0xfffe) {
    dfsVisitedGen.fill(0, 0, cap);
    dfsGeneration = 1;
  }
  return dfsGeneration;
}

async function byRole(scope: Scope, locator: Locator): Promise<Match[]> {
  const { nodes } = await scope.session.send(
    "Accessibility.getFullAXTree",
    scope.root ? {} : { frameId: scope.frameId },
  );
  const n = nodes.length;
  if (n === 0) {
    return [];
  }

  const wantedRole = ariaRole(locator.role!);
  const skipCommonNonMatch =
    wantedRole !== "statictext" &&
    wantedRole !== "inlinetextbox" &&
    wantedRole !== "generic" &&
    wantedRole !== "none" &&
    wantedRole !== "paragraph";
  const hasNameFilter = locator.name !== undefined;
  const wantedName = hasNameFilter ? collapseWhitespace(locator.name!) : "";
  const exact = locator.exact === true;
  const wantedLower = hasNameFilter && !exact ? wantedName.toLowerCase() : "";
  const wantedLen = wantedName.length;

  ensureDfsCapacity(n);
  const visitedGen = dfsVisitedGen;
  const gen = nextDfsGeneration(n);

  // Single-pass null-prototype index construction + root collection.
  // When all non-root nodes appear after their parents (standard topological AX order),
  // maybeRootCount stays 0 and we skip the second 50k-node root scan completely.
  const indexByNodeId: Record<string, number | undefined> = Object.create(null);
  let rootCount = 0;
  let maybeRootCount = 0;
  for (let i = 0; i < n; i++) {
    const node = nodes[i];
    indexByNodeId[node.nodeId] = i;
    const parentId = node.parentId;
    if (!parentId) {
      dfsRoots[rootCount++] = i;
    } else if (indexByNodeId[parentId] === undefined) {
      dfsRoots[rootCount + maybeRootCount++] = i;
    }
  }

  let stack = dfsStack;
  let sp = 0;
  if (maybeRootCount === 0) {
    for (let k = rootCount - 1; k >= 0; k--) {
      stack[sp++] = dfsRoots[k];
    }
  } else {
    // Fall back to exact ascending nodes[] root scan when orphans/out-of-order nodes exist.
    sp = 0;
    for (let i = n - 1; i >= 0; i--) {
      const parentId = nodes[i].parentId;
      if (!parentId || indexByNodeId[parentId] === undefined) {
        stack[sp++] = i;
      }
    }
  }

  const matches: Match[] = [];
  let visitedCount = 0;

  while (sp > 0) {
    const idx = stack[--sp];
    if (visitedGen[idx] === gen) {
      continue;
    }
    visitedGen[idx] = gen;
    visitedCount++;

    const node = nodes[idx];
    if (!node.ignored && node.backendDOMNodeId !== undefined) {
      const rawRoleValue = node.role?.value;
      const matchedRole = matchAxRole(rawRoleValue, wantedRole, skipCommonNonMatch);
      if (matchedRole !== null) {
        const rawName = node.name?.value;
        const rawNameStr =
          typeof rawName === "string"
            ? rawName
            : typeof rawName === "number" || typeof rawName === "boolean"
            ? String(rawName)
            : "";
        const name = normalizeAxName(rawNameStr);
        if (
          !hasNameFilter ||
          (name.length >= wantedLen &&
            (exact ? name === wantedName : name.toLowerCase().includes(wantedLower)))
        ) {
          matches.push({
            backendNodeId: node.backendDOMNodeId,
            role: matchedRole,
            name,
            visible: true,
          });
        }
      }
    }

    const childIds = node.childIds;
    if (childIds !== undefined && childIds.length > 0) {
      const needed = sp + childIds.length;
      if (needed > stack.length) {
        const grown = new Int32Array(needed * 2);
        grown.set(stack);
        stack = grown;
        dfsStack = grown;
      }
      for (let j = childIds.length - 1; j >= 0; j--) {
        const childIdx = indexByNodeId[childIds[j]];
        if (childIdx !== undefined) {
          stack[sp++] = childIdx;
        }
      }
    }
  }

  if (visitedCount < n) {
    for (let i = 0; i < n; i++) {
      if (visitedGen[i] !== gen) {
        const node = nodes[i];
        if (node.ignored || node.backendDOMNodeId === undefined) {
          continue;
        }
        const matchedRole = matchAxRole(node.role?.value, wantedRole, skipCommonNonMatch);
        if (matchedRole === null) {
          continue;
        }
        const rawName = node.name?.value;
        const rawNameStr =
          typeof rawName === "string"
            ? rawName
            : typeof rawName === "number" || typeof rawName === "boolean"
            ? String(rawName)
            : "";
        const name = normalizeAxName(rawNameStr);
        if (
          !hasNameFilter ||
          (name.length >= wantedLen &&
            (exact ? name === wantedName : name.toLowerCase().includes(wantedLower)))
        ) {
          matches.push({
            backendNodeId: node.backendDOMNodeId,
            role: matchedRole,
            name,
            visible: true,
          });
        }
      }
    }
  }

  return matches;
}

function ariaRole(role: string): string {
  const lower = role.toLowerCase();
  return lower === "image" ? "img" : lower === "rootwebarea" ? "document" : lower;
}

function whitespace(text: string): string {
  return collapseWhitespace(text);
}

function fits(current: { role: string; name: string } | null, expect: Expectation): boolean {
  if (!current) {
    return false;
  }
  if (expect.role !== undefined && ariaRole(current.role) !== ariaRole(expect.role)) {
    return false;
  }
  if (expect.name !== undefined && whitespace(current.name) !== whitespace(expect.name)) {
    return false;
  }
  return true;
}

async function shownAs(
  element: Element,
  current: { role: string; name: string } | null,
): Promise<string> {
  if (!current) {
    return "not in the accessibility tree";
  }
  const scan = await scanSecrets(element.session);
  const secrets = [
    ...(await callOn<string[]>(element, SECRET_VALUES).catch(() => [])),
    ...scan.values,
  ];
  const within = [
    ...(await secretsWithin(element.session, element.backendNodeId)),
    ...scan.within(element.backendNodeId),
  ];
  return `${current.role} "${hideSecrets(hideSecrets(current.name, secrets), within, 1)}"`;
}

function stale(entry: RefEntry, reason: string): CommandError {
  const message =
    reason === "content_changed"
      ? `Ref ${entry.ref} now shows different content. Take a new snapshot.`
      : `Ref ${entry.ref} is no longer in the page. Take a new snapshot.`;
  return new CommandError("stale_ref", message, reason);
}

async function itemText(
  session: CDPSession,
  backendNodeId: number,
  frameId: string,
): Promise<string | null> {
  try {
    return await bounded(
      walkText(session, backendNodeId, frameId),
      CHECK_TIMEOUT_MS,
      () =>
        new CommandError("timeout", "The page did not answer the ref check in time.", "ref_check"),
    );
  } catch (error) {
    if (error instanceof CommandError) {
      throw error;
    }
    return null;
  }
}

async function walkText(
  session: CDPSession,
  backendNodeId: number,
  frameId: string,
): Promise<string | null> {
  const { nodes } = await session.send("Accessibility.getPartialAXTree", {
    backendNodeId,
    fetchRelatives: false,
  });
  const root = nodes.find((node) => node.backendDOMNodeId === backendNodeId);
  if (!root) {
    return null;
  }
  const collected: AXNode[] = [root];
  const seen = new Set([root.nodeId]);
  const queue: AXNode[] = [root];
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head];
    if (!node.childIds?.length || holdsValue(node)) {
      continue;
    }
    const { nodes: children } = await session.send("Accessibility.getChildAXNodes", {
      id: node.nodeId,
      frameId,
    });
    for (const child of children) {
      if (!seen.has(child.nodeId)) {
        seen.add(child.nodeId);
        collected.push(child);
        queue.push(child);
      }
    }
    if (collected.length > ITEM_NODE_LIMIT) {
      return null;
    }
  }
  return textSignature(collected);
}
