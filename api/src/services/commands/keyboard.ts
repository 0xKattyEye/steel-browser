import type { CDPSession, Protocol } from "puppeteer-core";
import { _keyDefinitions, type KeyInput } from "puppeteer-core/internal/common/USKeyboardLayout.js";
import { dialogHint } from "./dialogs.js";
import { CommandError } from "./errors.js";
import { sendOrDialog, type InputContext } from "./pointer.js";

const ALIASES_LOWER = new Map<string, KeyInput>([
  ["esc", "Escape"],
  ["return", "Enter"],
  ["up", "ArrowUp"],
  ["down", "ArrowDown"],
  ["left", "ArrowLeft"],
  ["right", "ArrowRight"],
  ["del", "Delete"],
  ["ins", "Insert"],
  ["pgup", "PageUp"],
  ["pgdn", "PageDown"],
  ["ctrl", "Control"],
  ["cmd", "Meta"],
  ["command", "Meta"],
  ["option", "Alt"],
]);

const NAMED_ENTRIES = (Object.keys(_keyDefinitions) as KeyInput[]).filter(
  (name) => name.length > 1,
);

const EXACT_NAMED = new Map<string, KeyInput>(NAMED_ENTRIES.map((name) => [name, name]));

const NAMED = new Map<string, KeyInput>(NAMED_ENTRIES.map((name) => [name.toLowerCase(), name]));

const MODIFIER_BITS = new Map<string, number>([
  ["alt", 1],
  ["option", 1],
  ["control", 2],
  ["ctrl", 2],
  ["meta", 4],
  ["cmd", 4],
  ["command", 4],
  ["shift", 8],
]);

const SHIFT = 8;

export interface KeyStroke {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
  location?: number;
}

function keyStroke(name: string, modifiers: number): KeyStroke {
  let known: KeyInput | undefined;
  if (name.length === 1) {
    known = name === "\t" ? "Tab" : (name as KeyInput);
  } else {
    known = EXACT_NAMED.get(name);
    if (!known) {
      const lower = name.toLowerCase();
      known = ALIASES_LOWER.get(lower) ?? NAMED.get(lower);
    }
  }
  const definition = known ? _keyDefinitions[known] : undefined;
  if (!definition) {
    if (name.length !== 1 && [...name].length !== 1) {
      throw new CommandError(
        "invalid_argument",
        `${JSON.stringify(
          name,
        )} is not a key name. Use names like Enter, Tab, Escape, ArrowDown, F5, or a single character.`,
      );
    }
    return { key: name, code: "", keyCode: 0, ...(modifiers & ~SHIFT ? {} : { text: name }) };
  }
  const shifted = (modifiers & SHIFT) !== 0;
  const physical = shifted
    ? (definition.code && _keyDefinitions[definition.code as KeyInput]) || definition
    : undefined;
  const key = (shifted && physical?.shiftKey) || definition.key || "";
  const text =
    (shifted && physical?.shiftText) || definition.text || (key.length === 1 ? key : undefined);
  return {
    key,
    code: definition.code ?? "",
    keyCode: (shifted && physical?.shiftKeyCode) || definition.keyCode || 0,
    ...(text !== undefined && !(modifiers & ~SHIFT) ? { text } : {}),
    ...(definition.location ? { location: definition.location } : {}),
  };
}

function isValidSingleKey(name: string): boolean {
  if (name.length === 1) {
    return true;
  }
  if (EXACT_NAMED.has(name)) {
    return true;
  }
  const lower = name.toLowerCase();
  return ALIASES_LOWER.has(lower) || NAMED.has(lower) || [...name].length === 1;
}

export function checkChord(input: string): number {
  if (input.length === 0) {
    return -1;
  }
  if (input.length === 1) {
    return 0;
  }
  let plus = input.indexOf("+");
  if (plus <= 0 || plus === input.length - 1) {
    return isValidSingleKey(input) ? 0 : -1;
  }
  let modifiers = 0;
  let start = 0;
  const last = input.length - 1;
  while (plus > start && plus < last) {
    const bit = MODIFIER_BITS.get(input.slice(start, plus).toLowerCase());
    if (!bit) {
      return isValidSingleKey(start === 0 ? input : input.slice(start)) ? modifiers : -1;
    }
    modifiers |= bit;
    start = plus + 1;
    plus = input.indexOf("+", start);
  }
  const tail = input.slice(start);
  return isValidSingleKey(tail) ? modifiers : -1;
}

export function chordStroke(chord: string, held = 0): { stroke: KeyStroke; modifiers: number } {
  if (chord.length <= 1) {
    return { stroke: keyStroke(chord, held), modifiers: held };
  }
  let plus = chord.indexOf("+");
  if (plus <= 0 || plus === chord.length - 1) {
    return { stroke: keyStroke(chord, held), modifiers: held };
  }
  let modifiers = 0;
  let start = 0;
  const last = chord.length - 1;
  while (plus > start && plus < last) {
    const bit = MODIFIER_BITS.get(chord.slice(start, plus).toLowerCase());
    if (!bit) {
      return {
        stroke: keyStroke(start === 0 ? chord : chord.slice(start), modifiers | held),
        modifiers: modifiers | held,
      };
    }
    modifiers |= bit;
    start = plus + 1;
    plus = chord.indexOf("+", start);
  }
  const combined = modifiers | held;
  return { stroke: keyStroke(chord.slice(start), combined), modifiers: combined };
}

export const ONE_KEY = "takes one key. Hold each modifier with its own keyboard down.";

const DIALOG_KEYS = new Map([
  ["Enter", true],
  ["Escape", false],
]);

export function dialogAnswer(chord: string): boolean | undefined {
  const { stroke, modifiers } = chordStroke(chord);
  return modifiers === 0 ? DIALOG_KEYS.get(stroke.key) : undefined;
}

export function modifierBit(key: string): number {
  return MODIFIER_BITS.get(key.toLowerCase()) ?? 0;
}

export function strokeEvent(
  stroke: KeyStroke,
  modifiers: number,
): Omit<Protocol.Input.DispatchKeyEventRequest, "type"> {
  return {
    key: stroke.key,
    code: stroke.code,
    windowsVirtualKeyCode: stroke.keyCode,
    ...(stroke.location ? { location: stroke.location, isKeypad: stroke.location === 3 } : {}),
    ...(modifiers ? { modifiers } : {}),
  };
}

export function sendKey(
  context: InputContext,
  session: CDPSession,
  params: Protocol.Input.DispatchKeyEventRequest,
): Promise<boolean> {
  context.touch();
  return send(context, session, "Input.dispatchKeyEvent", { ...params });
}

export async function press(
  context: InputContext,
  session: CDPSession,
  chord: string,
): Promise<boolean> {
  const { stroke, modifiers } = chordStroke(chord, context.modifiers());
  const common = strokeEvent(stroke, modifiers);
  const up: Protocol.Input.DispatchKeyEventRequest = { ...common, type: "keyUp" };
  context.touch();
  const down = await send(context, session, "Input.dispatchKeyEvent", {
    ...common,
    ...(stroke.text === undefined
      ? { type: "rawKeyDown" }
      : { type: "keyDown", text: stroke.text, unmodifiedText: stroke.text }),
  }).catch((error: unknown) => {
    void session.send("Input.dispatchKeyEvent", up).catch(() => undefined);
    throw error;
  });
  if (down) {
    context.holdKey({ session, keyUp: up });
    return true;
  }
  return send(context, session, "Input.dispatchKeyEvent", { ...up });
}

export function insertText(
  context: InputContext,
  session: CDPSession,
  text: string,
): Promise<boolean> {
  context.touch();
  return send(context, session, "Input.insertText", { text });
}

export async function typeText(
  context: InputContext,
  session: CDPSession,
  text: string,
  delay = 0,
): Promise<boolean> {
  let typed = 0;
  const normalized = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
  const characters = [...normalized];
  for (const character of characters) {
    if (context.halted()) {
      throw new CommandError(
        "cancelled",
        "Typing stopped because the execution ended.",
        "halted",
        typed > 0 ? "applied" : "none",
      );
    }
    const opened = await press(context, session, character);
    typed++;
    if (opened && typed < characters.length) {
      throw new CommandError(
        "dialog_pending",
        `A dialog opened after ${typed} of ${
          characters.length
        } characters. ${dialogHint()} Then type the rest.`,
        "during_type",
        "applied",
      );
    }
    if (opened) {
      return true;
    }
    if (delay > 0) {
      await context.pause(delay);
    }
  }
  return false;
}

function send(
  context: InputContext,
  session: CDPSession,
  method: "Input.dispatchKeyEvent" | "Input.insertText",
  params: Record<string, unknown>,
): Promise<boolean> {
  return sendOrDialog(
    context,
    session.send(method, params as never),
    () =>
      new CommandError(
        "timeout",
        "The page did not take the keyboard input in time.",
        "input",
        "unknown",
      ),
    "unknown",
    "keyboard",
  );
}
