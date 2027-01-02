import { z } from "zod";
import { LOCATOR_KINDS } from "./targets.js";

export const DEPRECATED_HEADER = "x-steel-deprecated";

export type LegacyForm =
  | "eventsAfter"
  | "find"
  | "status"
  | "cancel"
  | "dblclick"
  | "keydown"
  | "keyup"
  | "ref"
  | "observe";

const SPELLED_REF = /^\s*@(e\d+)\s*$/;

const KINDS: ReadonlySet<unknown> = new Set(LOCATOR_KINDS);

export const legacyControlSchema = z.discriminatedUnion("command", [
  z.object({ command: z.literal("status"), execution: z.string().min(1) }).strict(),
  z.object({ command: z.literal("cancel"), execution: z.string().min(1) }).strict(),
]);

export type LegacyControl = z.infer<typeof legacyControlSchema>;

export interface LegacyRequest {
  body: unknown;
  forms: LegacyForm[];
  control?: unknown;
  mixed: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function upgradeFind(command: Record<string, unknown>): Record<string, unknown> {
  const { by, value, name, exact, ...rest } = command;
  if (rest.target !== undefined || !KINDS.has(by)) {
    return command;
  }
  return {
    ...rest,
    target: {
      [by as string]: value,
      ...(name !== undefined ? { name } : {}),
      ...(exact !== undefined ? { exact } : {}),
    },
  };
}

function isAsciiSpace(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d);
}

function isSpelledRef(value: string): boolean {
  if (!value.includes("@")) {
    return false;
  }
  const len = value.length;
  let i = 0;
  while (i < len) {
    const code = value.charCodeAt(i);
    if (code <= 0x20) {
      if (!isAsciiSpace(code)) {
        return false;
      }
      i++;
      continue;
    }
    if (code === 64) {
      if (i + 2 >= len || value.charCodeAt(i + 1) !== 101) {
        return false;
      }
      let j = i + 2;
      while (j < len) {
        const digit = value.charCodeAt(j);
        if (digit < 48 || digit > 57) {
          break;
        }
        j++;
      }
      if (j === i + 2) {
        return false;
      }
      while (j < len) {
        const tail = value.charCodeAt(j);
        if (tail <= 0x20) {
          if (!isAsciiSpace(tail)) {
            return false;
          }
          j++;
          continue;
        }
        if (tail > 0x7e) {
          return SPELLED_REF.test(value);
        }
        return false;
      }
      return true;
    }
    if (code > 0x7e) {
      return SPELLED_REF.test(value);
    }
    return false;
  }
  return false;
}

function bareRefString(value: string): string | undefined {
  if (!isSpelledRef(value)) {
    return undefined;
  }
  const match = SPELLED_REF.exec(value);
  return match ? match[1] : undefined;
}

function hasSpelledRef(value: unknown): boolean {
  if (typeof value === "string") {
    return isSpelledRef(value);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (typeof item === "string" && isSpelledRef(item)) {
        return true;
      }
    }
  }
  return false;
}

function upgradeRefs(
  command: Record<string, unknown>,
  forms: Set<LegacyForm>,
): Record<string, unknown> {
  let bare: Record<string, unknown> | undefined;
  for (const field of ["target", "source", "frame"] as const) {
    const value = command[field];
    if (typeof value === "string") {
      const unwrapped = bareRefString(value);
      if (unwrapped !== undefined) {
        (bare ??= {})[field] = unwrapped;
      }
    } else if (Array.isArray(value)) {
      let steps: unknown[] | undefined;
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        const unwrapped = typeof item === "string" ? bareRefString(item) : undefined;
        if (unwrapped !== undefined) {
          if (!steps) {
            steps = value.slice();
          }
          steps[i] = unwrapped;
        }
      }
      if (steps) {
        (bare ??= {})[field] = steps;
      }
    }
  }
  if (!bare) {
    return command;
  }
  forms.add("ref");
  return { ...command, ...bare };
}

function upgradeCommand(
  command: Record<string, unknown>,
  forms: Set<LegacyForm>,
): Record<string, unknown> {
  let upgraded = command;
  if (upgraded.command === "find" && "by" in upgraded) {
    forms.add("find");
    upgraded = upgradeFind(upgraded);
  }
  if (upgraded.command === "dblclick") {
    forms.add("dblclick");
    upgraded = { ...upgraded, command: "click", clicks: 2 };
  }
  if (upgraded.command === "keydown" || upgraded.command === "keyup") {
    forms.add(upgraded.command);
  }
  return upgradeRefs(upgraded, forms);
}

export function upgradeLegacy(body: unknown): LegacyRequest {
  if (!isRecord(body)) {
    return { body, forms: [], mixed: false };
  }
  const given = body.commands;
  const isList = Array.isArray(given);
  const list: unknown[] = isList ? given : given === undefined ? [] : [given];
  const len = list.length;

  let hasTopLevelLegacy = "eventsAfter" in body;
  if (!hasTopLevelLegacy && isRecord(body.observe) && body.observe.mode === "none") {
    hasTopLevelLegacy = true;
  }

  let hasControl = false;
  let hasLegacyCommand = false;
  for (let i = 0; i < len; i++) {
    const command = list[i];
    if (!isRecord(command)) {
      continue;
    }
    const kind = command.command;
    if (kind === "status" || kind === "cancel") {
      hasControl = true;
      break;
    }
    if (!hasLegacyCommand) {
      if (
        kind === "dblclick" ||
        kind === "keydown" ||
        kind === "keyup" ||
        (kind === "find" && "by" in command)
      ) {
        hasLegacyCommand = true;
      } else {
        const target = command.target;
        if (
          typeof target === "string"
            ? isSpelledRef(target)
            : Array.isArray(target) && hasSpelledRef(target)
        ) {
          hasLegacyCommand = true;
        } else {
          const source = command.source;
          if (
            source !== undefined &&
            (typeof source === "string"
              ? isSpelledRef(source)
              : Array.isArray(source) && hasSpelledRef(source))
          ) {
            hasLegacyCommand = true;
          } else {
            const frame = command.frame;
            if (
              frame !== undefined &&
              (typeof frame === "string"
                ? isSpelledRef(frame)
                : Array.isArray(frame) && hasSpelledRef(frame))
            ) {
              hasLegacyCommand = true;
            }
          }
        }
      }
    }
  }

  if (hasControl) {
    const forms = new Set<LegacyForm>();
    const rest: Record<string, unknown> = { ...body };
    if ("eventsAfter" in rest) {
      forms.add("eventsAfter");
      delete rest.eventsAfter;
    }
    if (isRecord(rest.observe) && rest.observe.mode === "none") {
      forms.add("observe");
      delete rest.observe;
    }
    for (let i = 0; i < len; i++) {
      const command = list[i];
      if (isRecord(command) && (command.command === "status" || command.command === "cancel")) {
        forms.add(command.command as LegacyForm);
      }
    }
    return {
      body: rest,
      forms: [...forms],
      control: len === 1 ? list[0] : undefined,
      mixed: len > 1,
    };
  }

  if (!hasTopLevelLegacy && !hasLegacyCommand) {
    return { body, forms: [], mixed: false };
  }

  const forms = new Set<LegacyForm>();
  const rest: Record<string, unknown> = { ...body };
  if ("eventsAfter" in rest) {
    forms.add("eventsAfter");
    delete rest.eventsAfter;
  }
  if (isRecord(rest.observe) && rest.observe.mode === "none") {
    forms.add("observe");
    delete rest.observe;
  }
  const commands = new Array<unknown>(len);
  for (let i = 0; i < len; i++) {
    const command = list[i];
    commands[i] = isRecord(command) ? upgradeCommand(command, forms) : command;
  }
  if (forms.size === 0) {
    return { body, forms: [], mixed: false };
  }
  if (given !== undefined) {
    rest.commands = isList ? commands : commands[0];
  }
  return { body: rest, forms: [...forms], mixed: false };
}

export function deprecationHeader(forms: LegacyForm[]): Record<string, string> {
  return forms.length > 0 ? { [DEPRECATED_HEADER]: forms.join(", ") } : {};
}
