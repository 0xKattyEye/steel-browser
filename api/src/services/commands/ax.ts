import type { Protocol } from "puppeteer-core";

export type AXNode = Protocol.Accessibility.AXNode;

export const ITEM_NODE_LIMIT = 500;

const ZERO_WIDTH = /[﻿​‌‍⁠]/g;
const SPECIAL_NAME_CHAR = /[ ​‌‍⁠]/;

export function axString(value: Protocol.Accessibility.AXValue | undefined): string {
  const raw = value?.value;
  if (typeof raw === "string") {
    return raw;
  }
  if (typeof raw === "number" || typeof raw === "boolean") {
    return String(raw);
  }
  return "";
}

export function normalizeName(name: string): string {
  if (!SPECIAL_NAME_CHAR.test(name)) {
    return name;
  }
  return name.replace(/ /g, " ").replace(ZERO_WIDTH, "");
}

export function lostText(before: string, after: string): boolean {
  const remaining = new Map<string, number>();
  for (const text of after ? after.split("\u0001") : []) {
    remaining.set(text, (remaining.get(text) ?? 0) + 1);
  }
  for (const text of before ? before.split("\u0001") : []) {
    const left = remaining.get(text) ?? 0;
    if (left === 0) {
      return true;
    }
    remaining.set(text, left - 1);
  }
  return false;
}

const VALUE_ROLES = new Set(["ColorWell", "Date", "DateTime", "InputTime", "slider", "spinbutton"]);

export function holdsValue(node: AXNode): boolean {
  const raw = node.role?.value;
  const role =
    typeof raw === "string"
      ? raw
      : typeof raw === "number" || typeof raw === "boolean"
      ? String(raw)
      : "";
  if (VALUE_ROLES.has(role)) {
    return true;
  }
  const props = node.properties;
  if (!props) {
    return false;
  }
  for (let i = 0; i < props.length; i++) {
    if (props[i].name === "editable") {
      return true;
    }
  }
  return false;
}

export function textSignature(nodes: AXNode[]): string {
  let parts: string[] | undefined;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (!node.ignored && axString(node.role) === "StaticText") {
      (parts ??= []).push(normalizeName(axString(node.name)));
    }
  }
  if (!parts) {
    return "";
  }
  if (parts.length > 1) {
    parts.sort();
  }
  return parts.join("\u0001");
}
