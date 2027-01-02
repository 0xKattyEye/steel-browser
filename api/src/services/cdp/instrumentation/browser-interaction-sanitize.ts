import type { BrowserInteractionEvent } from "./types.js";

export const BROWSER_INTERACTION_SOURCE = "steel-browser-interaction";
export const MAX_BROWSER_INTERACTION_TEXT_LENGTH = 256;

const ALLOWED_ACTIONS = new Set([
  "click",
  "doubleClick",
  "keyPress",
  "input",
  "change",
  "submit",
  "scroll",
  "drag",
]);

function isUnicodeWhitespaceCode(c: number): boolean {
  return (
    c === 0x00a0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

export interface BrowserInteractionWirePayload {
  source?: unknown;
  timestamp?: unknown;
  interaction?: unknown;
}

export function truncateBrowserInteractionText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const len = value.length;
  if (len === 0) return undefined;

  const maxLen = MAX_BROWSER_INTERACTION_TEXT_LENGTH;
  const probeLen = len <= maxLen ? len : maxLen + 1;

  // Single-pass O(min(N, 257)) clean fast path: zero allocations for strings
  // without leading/trailing/collapsed/non-ASCII whitespace.
  let prevSpace = false;
  for (let i = 0; i < probeLen; i++) {
    const c = value.charCodeAt(i);
    if ((c - 0x21) >>> 0 <= 0x5d) {
      prevSpace = false;
      continue;
    }
    if (c === 32) {
      if (prevSpace || i === 0 || i === len - 1) {
        return truncateSlow(value, len, maxLen);
      }
      prevSpace = true;
      continue;
    }
    if (c >= 9 && c <= 13) {
      return truncateSlow(value, len, maxLen);
    }
    if (c >= 128 && isUnicodeWhitespaceCode(c)) {
      return truncateSlow(value, len, maxLen);
    }
    prevSpace = false;
  }

  // If we scanned past maxLen characters without seeing any whitespace, the
  // normalized string is guaranteed to exceed maxLen regardless of the rest.
  return len > maxLen ? `${value.slice(0, maxLen - 3)}...` : value;
}

function truncateSlow(value: string, len: number, maxLen: number): string | undefined {
  const limit = maxLen - 3;
  const stopAt = maxLen + 1;
  let out = "";
  let outLen = 0;
  let inSpace = false;
  let chunkStart = 0;

  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i);
    if (c === 32 || (c >= 9 && c <= 13) || (c >= 128 && isUnicodeWhitespaceCode(c))) {
      if (i > chunkStart) {
        const remaining = stopAt - outLen;
        const take = i - chunkStart;
        if (inSpace && outLen > 0) {
          if (remaining <= 1) {
            out += " ";
            outLen = stopAt;
            break;
          }
          const copy = take > remaining - 1 ? remaining - 1 : take;
          out += " " + value.slice(chunkStart, chunkStart + copy);
          outLen += 1 + copy;
        } else {
          const copy = take > remaining ? remaining : take;
          out += value.slice(chunkStart, chunkStart + copy);
          outLen += copy;
        }
        if (outLen >= stopAt) {
          break;
        }
      }
      chunkStart = i + 1;
      inSpace = true;
    }
  }

  if (outLen < stopAt && chunkStart < len) {
    const remaining = stopAt - outLen;
    const take = len - chunkStart;
    if (inSpace && outLen > 0) {
      const copy = take > remaining - 1 ? remaining - 1 : take;
      out += " " + value.slice(chunkStart, chunkStart + copy);
      outLen += 1 + copy;
    } else {
      const copy = take > remaining ? remaining : take;
      out += value.slice(chunkStart, chunkStart + copy);
      outLen += copy;
    }
  }

  if (outLen === 0) return undefined;
  return outLen > maxLen ? `${out.slice(0, limit)}...` : out;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optionalString(value: unknown): string | undefined {
  return truncateBrowserInteractionText(value);
}

export function toRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function sanitizeTarget(value: unknown): BrowserInteractionEvent["interaction"]["target"] {
  const target = toRecord(value);
  if (!target) return undefined;

  const attributes = toRecord(target.attributes);
  const selector = toRecord(target.selector);
  const boundingBox = toRecord(target.boundingBox);

  let box: { x: number; y: number; width: number; height: number } | undefined;
  if (boundingBox) {
    const x = optionalNumber(boundingBox.x);
    const y = optionalNumber(boundingBox.y);
    const width = optionalNumber(boundingBox.width);
    const height = optionalNumber(boundingBox.height);
    if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
      box = { x, y, width, height };
    }
  }

  return {
    tagName: optionalString(target.tagName),
    role: optionalString(target.role),
    accessibleName: optionalString(target.accessibleName),
    text: optionalString(target.text),
    attributes: attributes
      ? {
          id: optionalString(attributes.id),
          name: optionalString(attributes.name),
          type: optionalString(attributes.type),
          href: optionalString(attributes.href),
          ariaLabel: optionalString(attributes.ariaLabel),
          placeholder: optionalString(attributes.placeholder),
          title: optionalString(attributes.title),
          testId: optionalString(attributes.testId),
        }
      : undefined,
    selector: selector
      ? {
          css: optionalString(selector.css),
          id: optionalString(selector.id),
          testId: optionalString(selector.testId),
          name: optionalString(selector.name),
          aria: optionalString(selector.aria),
        }
      : undefined,
    boundingBox: box,
  };
}

export function sanitizeInteractionPayload(
  payload: unknown,
): BrowserInteractionEvent["interaction"] | null {
  const parsed = toRecord(payload);
  const interaction = toRecord(parsed?.interaction);
  if (!interaction) return null;

  const action = interaction.action;
  const eventType = interaction.eventType;

  if (typeof action !== "string" || !ALLOWED_ACTIONS.has(action)) return null;
  if (typeof eventType !== "string") return null;

  const pointer = toRecord(interaction.pointer);
  const keyboard = toRecord(interaction.keyboard);
  const value = toRecord(interaction.value);
  const page = toRecord(interaction.page);

  let sanitizedPointer: BrowserInteractionEvent["interaction"]["pointer"];
  if (pointer) {
    const startX = optionalNumber(pointer.startX);
    const startY = optionalNumber(pointer.startY);
    const endX = optionalNumber(pointer.endX);
    const endY = optionalNumber(pointer.endY);
    if (startX !== undefined || startY !== undefined || endX !== undefined || endY !== undefined) {
      sanitizedPointer = {
        startX,
        startY,
        endX,
        endY,
        button: optionalNumber(pointer.button),
      };
    } else {
      const x = optionalNumber(pointer.x);
      const y = optionalNumber(pointer.y);
      if (x !== undefined && y !== undefined) {
        sanitizedPointer = {
          x,
          y,
          button: optionalNumber(pointer.button),
          clickCount: optionalNumber(pointer.clickCount),
        };
      }
    }
  }

  return {
    action: action as BrowserInteractionEvent["interaction"]["action"],
    eventType,
    target: sanitizeTarget(interaction.target),
    endTarget: action === "drag" ? sanitizeTarget(interaction.endTarget) : undefined,
    endTimestamp:
      action === "drag" && typeof interaction.endTimestamp === "string"
        ? interaction.endTimestamp
        : undefined,
    pointer: sanitizedPointer,
    keyboard: keyboard
      ? {
          key: optionalString(keyboard.key),
          code: optionalString(keyboard.code),
        }
      : undefined,
    value: value
      ? {
          inputType: optionalString(value.inputType),
          valueLength: optionalNumber(value.valueLength),
          text: optionalString(value.text),
          redacted: value.redacted === true ? true : undefined,
          checked: typeof value.checked === "boolean" ? value.checked : undefined,
        }
      : undefined,
    page: page
      ? {
          url: optionalString(page.url),
          title: optionalString(page.title),
        }
      : undefined,
  };
}
