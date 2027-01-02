import { createHash } from "node:crypto";
import { z } from "zod";
import { toJsonSchema } from "../../utils/schema.js";
import { checkChord, ONE_KEY } from "./keyboard.js";
import { parseRef } from "./refs.js";
import { LOCATOR_KINDS, MAX_FRAME_DEPTH } from "./targets.js";

const MAX_COMMANDS = 50;
const MAX_ITEMS = 1000;

const tab = z
  .string()
  .regex(/^t\d+$/)
  .optional();

const snapshotOptions = {
  interactive: z.boolean().optional(),
  compact: z.boolean().optional(),
  depth: z.number().int().nonnegative().optional(),
};

const RE_FILLED = /\S/;

const filled = z.string().regex(RE_FILLED, "Must contain more than spaces.");

function hasExactlyOneLocatorKind(value: Record<string, unknown>): boolean {
  let count = 0;
  for (let i = 0; i < LOCATOR_KINDS.length; i++) {
    if (value[LOCATOR_KINDS[i]] !== undefined) {
      if (++count > 1) {
        return false;
      }
    }
  }
  return count === 1;
}

const locator = z
  .object({
    role: filled.optional(),
    name: filled.optional(),
    text: filled.optional(),
    label: filled.optional(),
    placeholder: filled.optional(),
    alt: filled.optional(),
    title: filled.optional(),
    testid: filled.optional(),
    css: filled.optional(),
    exact: z.boolean().optional(),
    nth: z.number().int().optional(),
  })
  .strict()
  .refine(hasExactlyOneLocatorKind, {
    message: `A locator needs exactly one of ${LOCATOR_KINDS.join(", ")}.`,
  })
  .refine((value) => value.name === undefined || value.role !== undefined, {
    message: "name works only with role.",
  });

const target = z.union([filled, locator]);

const frame = z.union([target, z.array(target).min(1).max(MAX_FRAME_DEPTH)]);

const scoped = {
  tab,
  frame: frame.optional(),
  expect: z
    .object({ role: z.string().min(1).optional(), name: z.string().optional() })
    .strict()
    .optional(),
};

const element = { target, ...scoped };

function strict<T extends z.ZodRawShape>(shape: T) {
  return z.object(shape).strict();
}

const keyName = z.string().min(1);

const COMMANDS = [
  strict({ command: z.literal("navigate"), url: z.string().min(1), tab }),
  strict({ command: z.literal("back"), tab }),
  strict({ command: z.literal("forward"), tab }),
  strict({ command: z.literal("reload"), tab }),
  strict({ command: z.literal("snapshot"), tab, ...snapshotOptions }),
  strict({
    command: z.literal("click"),
    ...element,
    button: z.enum(["left", "right", "middle"]).optional(),
    clicks: z.number().int().min(1).max(3).optional(),
  }),
  strict({ command: z.literal("hover"), ...element }),
  strict({ command: z.literal("focus"), ...element }),
  strict({
    command: z.literal("type"),
    ...element,
    text: z.string(),
    clear: z.boolean().optional(),
    delay: z.number().int().min(0).max(1000).optional(),
  }),
  strict({ command: z.literal("fill"), ...element, value: z.string() }),
  strict({ command: z.literal("press"), key: keyName, target: target.optional(), ...scoped }),
  strict({ command: z.literal("keyboard"), action: z.enum(["down", "up"]), key: keyName, tab }),
  strict({ command: z.literal("release"), tab }),
  strict({
    command: z.literal("mouse"),
    action: z.enum(["move", "down", "up", "click", "wheel"]),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    button: z.enum(["left", "right", "middle"]).optional(),
    clicks: z.number().int().min(1).max(3).optional(),
    deltaX: z.number().finite().optional(),
    deltaY: z.number().finite().optional(),
    tab,
  }),
  strict({
    command: z.literal("select"),
    ...element,
    values: z.union([z.string(), z.array(z.string()).min(1).max(MAX_ITEMS)]),
  }),
  strict({ command: z.literal("check"), ...element }),
  strict({
    command: z.literal("upload"),
    ...element,
    files: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(MAX_ITEMS)]),
  }),
  strict({
    command: z.literal("drag"),
    source: target,
    target,
    tab,
    frame: frame.optional(),
  }),
  strict({ command: z.literal("uncheck"), ...element }),
  strict({
    command: z.literal("get"),
    what: z.enum([
      "text",
      "html",
      "markdown",
      "value",
      "attr",
      "title",
      "url",
      "count",
      "box",
      "locator",
    ]),
    target: target.optional(),
    attribute: z.string().min(1).optional(),
    ...scoped,
  }),
  strict({
    command: z.literal("is"),
    what: z.enum(["visible", "enabled", "checked"]),
    ...element,
  }),
  strict({
    command: z.literal("wait"),
    target: target.optional(),
    state: z.enum(["visible", "hidden", "attached", "detached"]).optional(),
    text: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
    load: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
    ms: z.number().int().min(0).max(30_000).optional(),
    download: z.literal(true).optional(),
    timeout: z.number().int().min(0).max(50_000).optional(),
    ...scoped,
  }),
  strict({
    command: z.literal("screenshot"),
    target: target.optional(),
    fullPage: z.boolean().optional(),
    format: z.enum(["png", "jpeg", "webp"]).optional(),
    quality: z.number().int().min(0).max(100).optional(),
    ...scoped,
  }),
  strict({
    command: z.literal("eval"),
    script: z.string().min(1),
    timeout: z.number().int().min(0).max(50_000).optional(),
    tab,
  }),
  strict({
    command: z.literal("pdf"),
    tab,
    landscape: z.boolean().optional(),
    printBackground: z.boolean().optional(),
  }),
  strict({
    command: z.literal("scroll"),
    direction: z.enum(["up", "down", "left", "right"]).optional(),
    amount: z.number().min(1).optional(),
    target: target.optional(),
    ...scoped,
  }),
  strict({
    command: z.literal("find"),
    target,
    tab,
    frame: frame.optional(),
  }),
  strict({
    command: z.literal("tab"),
    action: z.enum(["list", "new", "close"]),
    tab,
    url: z.string().min(1).optional(),
  }),
  strict({
    command: z.literal("dialog"),
    dialog: z.string().regex(/^d-\d+$/),
    action: z.enum(["accept", "dismiss"]),
    text: z.string().optional(),
  }),
] as const;

const OLD_KEYS = [
  strict({ command: z.literal("keydown"), key: keyName, tab }),
  strict({ command: z.literal("keyup"), key: keyName, tab }),
] as const;

export const commandSchema = z.discriminatedUnion("command", COMMANDS);

const acceptedSchema = z.discriminatedUnion("command", [...COMMANDS, ...OLD_KEYS]);

export type Command = z.infer<typeof acceptedSchema>;

const NEEDS_TARGET = new Set(["text", "html", "value", "attr", "count", "box", "locator"]);

const WAIT_MODES = ["target", "text", "url", "load", "ms", "download"] as const;

const POINTED = new Set(["move", "click", "wheel"]);

function refIn(value: unknown): string | null {
  return typeof value === "string" ? parseRef(value) : null;
}

function keyProblem(key: string, single?: string): string | undefined {
  const modifiers = checkChord(key);
  if (modifiers < 0) {
    return `${JSON.stringify(
      key,
    )} is not a key name. Use names like Enter, Tab, Escape, ArrowDown, F5, or a single character.`;
  }
  return single && modifiers !== 0 ? `${single} ${ONE_KEY}` : undefined;
}

function frameProblem(command: Command): string | undefined {
  const scoped = command as { target?: unknown; source?: unknown; frame?: unknown };
  if (scoped.frame === undefined) {
    return undefined;
  }
  const ref = refIn(scoped.target) ?? refIn(scoped.source);
  if (ref) {
    return `Ref ${ref} already knows its frame. Pass frame only with a locator.`;
  }
  const nested = Array.isArray(scoped.frame)
    ? scoped.frame.map(refIn).find((value) => value !== null)
    : undefined;
  return nested
    ? `Ref ${nested} already names its frame. Pass it alone as frame, not in a list.`
    : undefined;
}

function commandProblem(command: Command): string | undefined {
  const framed = frameProblem(command);
  if (framed) {
    return framed;
  }
  switch (command.command) {
    case "find":
      return refIn(command.target) ? "find needs a locator or a CSS selector." : undefined;
    case "get":
      if (command.target === undefined) {
        return NEEDS_TARGET.has(command.what) ? `get ${command.what} needs a target.` : undefined;
      }
      if (command.what === "count" && refIn(command.target)) {
        return "get count needs a locator or a CSS selector.";
      }
      return command.what === "attr" && !command.attribute
        ? "get attr needs an attribute name."
        : undefined;
    case "wait":
      if (WAIT_MODES.filter((mode) => command[mode] !== undefined).length !== 1) {
        return "wait needs exactly one of target, text, url, load, ms, or download.";
      }
      return command.state !== undefined && command.target === undefined
        ? "state works only with target."
        : undefined;
    case "mouse":
      if ((command.x === undefined) !== (command.y === undefined)) {
        return "Pass x and y together.";
      }
      return POINTED.has(command.action) && command.x === undefined
        ? `mouse ${command.action} needs x and y.`
        : undefined;
    case "press":
      return keyProblem(command.key);
    case "keyboard":
      return keyProblem(command.key, `keyboard ${command.action}`);
    case "keydown":
    case "keyup":
      return keyProblem(command.key, command.command);
    case "dialog":
      return command.text !== undefined && command.action !== "accept"
        ? "text works only with accept."
        : undefined;
    default:
      return undefined;
  }
}

const checkedCommand = acceptedSchema.superRefine((command, ctx) => {
  const problem = commandProblem(command);
  if (problem) {
    ctx.addIssue({ code: "custom", message: problem });
  }
});

const commandList = z.array(checkedCommand).min(1).max(MAX_COMMANDS);

const baseRequestSchema = z
  .object({
    after: z.string().min(1).optional(),
    commands: z.preprocess(
      (value) => (value === undefined || Array.isArray(value) ? value : [value]),
      commandList,
    ),
    observe: z
      .object({
        mode: z.enum(["snapshot", "diff"]),
        base: z.string().min(1).optional(),
        tab,
        ...snapshotOptions,
      })
      .strict()
      .optional(),
  })
  .strict();

const baseSafeParse = baseRequestSchema.safeParse.bind(baseRequestSchema);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isFilledString(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code > 0x20 && code < 0x7f) {
      return true;
    }
    if (code <= 0x20) {
      if (code !== 0x20 && (code < 0x09 || code > 0x0d)) {
        return true;
      }
    } else {
      return RE_FILLED.test(value);
    }
  }
  return false;
}

function isTabId(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 2 || value.charCodeAt(0) !== 116) {
    return false;
  }
  for (let i = 1; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) {
      return false;
    }
  }
  return true;
}

function isDialogId(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length < 3 ||
    value.charCodeAt(0) !== 100 ||
    value.charCodeAt(1) !== 45
  ) {
    return false;
  }
  for (let i = 2; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) {
      return false;
    }
  }
  return true;
}

function isSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function hasEnumerableObjectProto(): boolean {
  for (const _ in Object.prototype) {
    return true;
  }
  return false;
}

function validateLocator(value: Record<string, unknown>): boolean {
  let kinds = 0;
  let hasRole = false;
  let hasName = false;
  for (const key in value) {
    const field = value[key];
    switch (key) {
      case "role":
        if (!isFilledString(field)) return false;
        if (field !== undefined) {
          hasRole = true;
          kinds++;
        }
        break;
      case "name":
        if (!isFilledString(field)) return false;
        if (field !== undefined) hasName = true;
        break;
      case "text":
      case "label":
      case "placeholder":
      case "alt":
      case "title":
      case "testid":
      case "css":
        if (!isFilledString(field)) return false;
        if (field !== undefined) kinds++;
        break;
      case "exact":
        if (field !== undefined && typeof field !== "boolean") return false;
        break;
      case "nth":
        if (field !== undefined && !isSafeInt(field)) return false;
        break;
      default:
        return false;
    }
    if (kinds > 1) {
      return false;
    }
  }
  return kinds === 1 && (!hasName || hasRole);
}

function validateTarget(value: unknown): boolean {
  if (typeof value === "string") {
    return isFilledString(value);
  }
  if (isPlainObject(value)) {
    return validateLocator(value);
  }
  return false;
}

function validateFrame(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (typeof value === "string") {
    return isFilledString(value) && parseRef(value) === null;
  }
  if (isPlainObject(value)) {
    return validateLocator(value);
  }
  if (!Array.isArray(value)) {
    return false;
  }
  const len = value.length;
  if (len < 1 || len > MAX_FRAME_DEPTH) {
    return false;
  }
  for (let i = 0; i < len; i++) {
    const step = value[i];
    if (typeof step === "string") {
      if (!isFilledString(step) || parseRef(step) !== null) {
        return false;
      }
    } else if (!isPlainObject(step) || !validateLocator(step)) {
      return false;
    }
  }
  return true;
}

function validateExpect(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (!isPlainObject(value)) {
    return false;
  }
  for (const key in value) {
    const field = value[key];
    if (key === "role") {
      if (field !== undefined && (typeof field !== "string" || field.length === 0)) {
        return false;
      }
    } else if (key === "name") {
      if (field !== undefined && typeof field !== "string") {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

function validateStringArray(value: unknown, nonEmptyItems: boolean): boolean {
  if (!Array.isArray(value)) {
    return false;
  }
  const len = value.length;
  if (len < 1 || len > MAX_ITEMS) {
    return false;
  }
  for (let i = 0; i < len; i++) {
    const item = value[i];
    if (typeof item !== "string" || (nonEmptyItems && item.length === 0)) {
      return false;
    }
  }
  return true;
}

function isButton(value: unknown): boolean {
  return value === "left" || value === "right" || value === "middle";
}

function validateKey(key: unknown, single: boolean): boolean {
  if (typeof key !== "string" || key.length === 0) {
    return false;
  }
  const modifiers = checkChord(key);
  return modifiers >= 0 && (!single || modifiers === 0);
}

function validateCommand(value: unknown): boolean {
  if (!isPlainObject(value)) {
    return false;
  }
  const command = value.command;

  let hasTarget = false;
  let hasFrame = false;
  let hasSource = false;
  let hasFillVal = false;
  let hasTextVal = false;
  let hasValues = false;
  let hasFiles = false;
  let hasScript = false;
  let hasDialog = false;
  let targetVal: unknown;
  let sourceVal: unknown;
  let urlVal: unknown;
  let keyVal: unknown;
  let actionVal: unknown;
  let whatVal: unknown;
  let attrVal: unknown;
  let stateVal: unknown;
  let waitModes = 0;
  let mouseX: unknown;
  let mouseY: unknown;
  let dialogTextVal: unknown;

  for (const key in value) {
    const field = value[key];
    switch (key) {
      case "command":
        break;
      case "tab":
        if (field !== undefined && !isTabId(field)) return false;
        break;
      case "target":
        hasTarget = true;
        targetVal = field;
        if (command === "wait") waitModes++;
        if (field !== undefined && !validateTarget(field)) return false;
        break;
      case "frame":
        if (field !== undefined) hasFrame = true;
        if (!validateFrame(field)) return false;
        break;
      case "expect":
        if (!validateExpect(field)) return false;
        break;
      case "url":
        urlVal = field;
        if (command === "wait") waitModes++;
        if (command === "navigate") {
          if (typeof field !== "string" || field.length === 0) return false;
        } else if (command === "tab") {
          if (field !== undefined && (typeof field !== "string" || field.length === 0)) {
            return false;
          }
        } else if (command === "wait") {
          if (field !== undefined && (typeof field !== "string" || field.length === 0)) {
            return false;
          }
        } else {
          return false;
        }
        break;
      case "text":
        hasTextVal = true;
        if (command === "type") {
          if (typeof field !== "string") return false;
        } else if (command === "wait") {
          waitModes++;
          if (field !== undefined && (typeof field !== "string" || field.length === 0)) {
            return false;
          }
        } else if (command === "dialog") {
          dialogTextVal = field;
          if (field !== undefined && typeof field !== "string") return false;
        } else {
          return false;
        }
        break;
      case "value":
        if (command !== "fill" || typeof field !== "string") return false;
        hasFillVal = true;
        break;
      case "values":
        if (command !== "select") return false;
        if (typeof field !== "string" && !validateStringArray(field, false)) return false;
        hasValues = true;
        break;
      case "files":
        if (command !== "upload") return false;
        if (typeof field === "string") {
          if (field.length === 0) return false;
        } else if (!validateStringArray(field, true)) {
          return false;
        }
        hasFiles = true;
        break;
      case "button":
        if (command !== "click" && command !== "mouse") return false;
        if (field !== undefined && !isButton(field)) return false;
        break;
      case "clicks":
        if (command !== "click" && command !== "mouse") return false;
        if (field !== undefined && (!isSafeInt(field) || field < 1 || field > 3)) return false;
        break;
      case "clear":
        if (command !== "type") return false;
        if (field !== undefined && typeof field !== "boolean") return false;
        break;
      case "delay":
        if (command !== "type") return false;
        if (field !== undefined && (!isSafeInt(field) || field < 0 || field > 1000)) return false;
        break;
      case "key":
        if (
          command !== "press" &&
          command !== "keyboard" &&
          command !== "keydown" &&
          command !== "keyup"
        ) {
          return false;
        }
        keyVal = field;
        if (typeof field !== "string" || field.length === 0) return false;
        break;
      case "action":
        actionVal = field;
        if (command === "keyboard") {
          if (field !== "down" && field !== "up") return false;
        } else if (command === "mouse") {
          if (
            field !== "move" &&
            field !== "down" &&
            field !== "up" &&
            field !== "click" &&
            field !== "wheel"
          ) {
            return false;
          }
        } else if (command === "tab") {
          if (field !== "list" && field !== "new" && field !== "close") return false;
        } else if (command === "dialog") {
          if (field !== "accept" && field !== "dismiss") return false;
        } else {
          return false;
        }
        break;
      case "x":
        if (command !== "mouse") return false;
        mouseX = field;
        if (field !== undefined && !isFiniteNumber(field)) return false;
        break;
      case "y":
        if (command !== "mouse") return false;
        mouseY = field;
        if (field !== undefined && !isFiniteNumber(field)) return false;
        break;
      case "deltaX":
      case "deltaY":
        if (command !== "mouse") return false;
        if (field !== undefined && !isFiniteNumber(field)) return false;
        break;
      case "source":
        if (command !== "drag") return false;
        hasSource = true;
        sourceVal = field;
        if (!validateTarget(field)) return false;
        break;
      case "what":
        if (command === "get") {
          whatVal = field;
          if (
            field !== "text" &&
            field !== "html" &&
            field !== "markdown" &&
            field !== "value" &&
            field !== "attr" &&
            field !== "title" &&
            field !== "url" &&
            field !== "count" &&
            field !== "box" &&
            field !== "locator"
          ) {
            return false;
          }
        } else if (command === "is") {
          if (field !== "visible" && field !== "enabled" && field !== "checked") return false;
        } else {
          return false;
        }
        break;
      case "attribute":
        if (command !== "get") return false;
        attrVal = field;
        if (field !== undefined && (typeof field !== "string" || field.length === 0)) return false;
        break;
      case "state":
        if (command !== "wait") return false;
        stateVal = field;
        if (
          field !== undefined &&
          field !== "visible" &&
          field !== "hidden" &&
          field !== "attached" &&
          field !== "detached"
        ) {
          return false;
        }
        break;
      case "load":
        if (command !== "wait") return false;
        waitModes++;
        if (
          field !== undefined &&
          field !== "load" &&
          field !== "domcontentloaded" &&
          field !== "networkidle"
        ) {
          return false;
        }
        break;
      case "ms":
        if (command !== "wait") return false;
        waitModes++;
        if (field !== undefined && (!isSafeInt(field) || field < 0 || field > 30_000)) return false;
        break;
      case "download":
        if (command !== "wait") return false;
        waitModes++;
        if (field !== undefined && field !== true) return false;
        break;
      case "timeout":
        if (command !== "wait" && command !== "eval") return false;
        if (field !== undefined && (!isSafeInt(field) || field < 0 || field > 50_000)) return false;
        break;
      case "fullPage":
        if (command !== "screenshot") return false;
        if (field !== undefined && typeof field !== "boolean") return false;
        break;
      case "format":
        if (command !== "screenshot") return false;
        if (field !== undefined && field !== "png" && field !== "jpeg" && field !== "webp") {
          return false;
        }
        break;
      case "quality":
        if (command !== "screenshot") return false;
        if (field !== undefined && (!isSafeInt(field) || field < 0 || field > 100)) return false;
        break;
      case "script":
        if (command !== "eval" || typeof field !== "string" || field.length === 0) return false;
        hasScript = true;
        break;
      case "landscape":
      case "printBackground":
        if (command !== "pdf") return false;
        if (field !== undefined && typeof field !== "boolean") return false;
        break;
      case "direction":
        if (command !== "scroll") return false;
        if (
          field !== undefined &&
          field !== "up" &&
          field !== "down" &&
          field !== "left" &&
          field !== "right"
        ) {
          return false;
        }
        break;
      case "amount":
        if (command !== "scroll") return false;
        if (field !== undefined && (!isFiniteNumber(field) || field < 1)) return false;
        break;
      case "interactive":
      case "compact":
        if (command !== "snapshot") return false;
        if (field !== undefined && typeof field !== "boolean") return false;
        break;
      case "depth":
        if (command !== "snapshot") return false;
        if (field !== undefined && (!isSafeInt(field) || field < 0)) return false;
        break;
      case "dialog":
        if (command !== "dialog" || !isDialogId(field)) return false;
        hasDialog = true;
        break;
      default:
        return false;
    }
  }

  if (hasFrame) {
    if (refIn(targetVal) !== null || refIn(sourceVal) !== null) {
      return false;
    }
  }

  switch (command) {
    case "click":
    case "hover":
    case "focus":
    case "check":
    case "uncheck":
      return hasTarget;
    case "fill":
      return hasTarget && hasFillVal;
    case "type":
      return hasTarget && hasTextVal;
    case "select":
      return hasTarget && hasValues;
    case "upload":
      return hasTarget && hasFiles;
    case "press":
      return keyVal !== undefined && validateKey(keyVal, false);
    case "keyboard":
    case "keydown":
    case "keyup":
      return keyVal !== undefined && validateKey(keyVal, true);
    case "mouse":
      if ((mouseX === undefined) !== (mouseY === undefined)) return false;
      return (
        (actionVal !== "move" && actionVal !== "click" && actionVal !== "wheel") ||
        mouseX !== undefined
      );
    case "drag":
      return hasSource && hasTarget;
    case "navigate":
      return urlVal !== undefined;
    case "get":
      if (targetVal === undefined) {
        return !NEEDS_TARGET.has(whatVal as string);
      }
      if (whatVal === "count" && refIn(targetVal) !== null) return false;
      return whatVal !== "attr" || Boolean(attrVal);
    case "is":
      return whatVal !== undefined && hasTarget;
    case "wait":
      if (waitModes !== 1) return false;
      return stateVal === undefined || targetVal !== undefined;
    case "eval":
      return hasScript;
    case "find":
      return hasTarget && refIn(targetVal) === null;
    case "tab":
      return actionVal !== undefined;
    case "dialog":
      return (
        hasDialog &&
        actionVal !== undefined &&
        (dialogTextVal === undefined || actionVal === "accept")
      );
    case "snapshot":
    case "back":
    case "forward":
    case "reload":
    case "release":
    case "screenshot":
    case "pdf":
    case "scroll":
      return true;
    default:
      return false;
  }
}

function validateObserve(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (!isPlainObject(value)) {
    return false;
  }
  let hasMode = false;
  for (const key in value) {
    const field = value[key];
    switch (key) {
      case "mode":
        if (field !== "snapshot" && field !== "diff") return false;
        hasMode = true;
        break;
      case "base":
        if (field !== undefined && (typeof field !== "string" || field.length === 0)) return false;
        break;
      case "tab":
        if (field !== undefined && !isTabId(field)) return false;
        break;
      case "interactive":
      case "compact":
        if (field !== undefined && typeof field !== "boolean") return false;
        break;
      case "depth":
        if (field !== undefined && (!isSafeInt(field) || field < 0)) return false;
        break;
      default:
        return false;
    }
  }
  return hasMode;
}

function validateRequestFast(value: unknown): CommandRequest | null {
  if (!isPlainObject(value) || hasEnumerableObjectProto()) {
    return null;
  }
  let afterVal: string | undefined;
  let observeVal: CommandRequest["observe"];
  let hasCommands = false;
  for (const key in value) {
    switch (key) {
      case "after": {
        const field = value.after;
        if (field !== undefined) {
          if (typeof field !== "string" || field.length === 0) return null;
          afterVal = field;
        }
        break;
      }
      case "commands":
        hasCommands = true;
        break;
      case "observe": {
        const field = value.observe;
        if (!validateObserve(field)) return null;
        observeVal = field as CommandRequest["observe"];
        break;
      }
      default:
        return null;
    }
  }

  if (!hasCommands) {
    return null;
  }
  const rawCommands = value.commands;
  let commands: unknown[];
  if (Array.isArray(rawCommands)) {
    const len = rawCommands.length;
    if (len < 1 || len > MAX_COMMANDS) {
      return null;
    }
    for (let i = 0; i < len; i++) {
      if (!validateCommand(rawCommands[i])) {
        return null;
      }
    }
    commands = rawCommands;
  } else {
    if (!validateCommand(rawCommands)) {
      return null;
    }
    commands = [rawCommands];
  }

  const result: Record<string, unknown> = { commands };
  if (afterVal !== undefined) {
    result.after = afterVal;
  }
  if (observeVal !== undefined) {
    result.observe = observeVal;
  }
  return result as CommandRequest;
}

export const requestSchema = Object.defineProperty(baseRequestSchema, "safeParse", {
  value(data: unknown, params?: Parameters<typeof baseSafeParse>[1]) {
    if (!params && data !== null && typeof data === "object") {
      const fast = validateRequestFast(data);
      if (fast !== null) {
        return { success: true as const, data: fast };
      }
    }
    return baseSafeParse(data, params);
  },
});

export type CommandRequest = z.infer<typeof requestSchema>;

export const publishedRequestSchema = requestSchema.extend({
  commands: z.union([commandSchema, z.array(commandSchema).min(1).max(MAX_COMMANDS)]),
});

export const COMMANDS_API_VERSION = 1;

export function requestJsonSchema() {
  const ids = z.registry<{ id: string }>();
  ids.add(commandSchema, { id: "Command" });
  const { $schema, definitions, ...request } = toJsonSchema(publishedRequestSchema, {
    target: "draft-07",
    metadata: ids,
  });
  return {
    $schema,
    $ref: "#/definitions/CommandRequest",
    definitions: { ...(definitions as object), CommandRequest: request },
  };
}

const MUTATING = new Set([
  "navigate",
  "back",
  "forward",
  "reload",
  "click",
  "hover",
  "focus",
  "type",
  "fill",
  "press",
  "select",
  "check",
  "uncheck",
  "scroll",
  "screenshot",
  "upload",
  "drag",
  "keyboard",
  "keydown",
  "keyup",
  "mouse",
  "release",
  "eval",
  "dialog",
]);

export function isMutating(command: Command): boolean {
  if (command.command === "tab") {
    return command.action !== "list";
  }
  return MUTATING.has(command.command);
}

export function commandHash(commands: Command[]): string {
  return createHash("sha256").update(JSON.stringify({ commands })).digest("hex");
}

export function scopedKey(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}
