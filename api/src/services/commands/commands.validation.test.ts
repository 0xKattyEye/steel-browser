import { describe, expect, test } from "vitest";
import { z } from "zod";
import { requestSchema } from "./commands.js";
import { checkChord, chordStroke } from "./keyboard.js";
import { upgradeLegacy, type LegacyForm } from "./legacy.js";
import { LOCATOR_KINDS, MAX_FRAME_DEPTH } from "./targets.js";

// Reference Zod schema matching the original requestSchema definition verbatim
// to verify 100% equivalence between the fast path and Zod error reporting.
const refTab = z
  .string()
  .regex(/^t\d+$/)
  .optional();
const refSnapshotOptions = {
  interactive: z.boolean().optional(),
  compact: z.boolean().optional(),
  depth: z.number().int().nonnegative().optional(),
};
const refFilled = z.string().regex(/\S/, "Must contain more than spaces.");
const refLocator = z
  .object({
    role: refFilled.optional(),
    name: refFilled.optional(),
    text: refFilled.optional(),
    label: refFilled.optional(),
    placeholder: refFilled.optional(),
    alt: refFilled.optional(),
    title: refFilled.optional(),
    testid: refFilled.optional(),
    css: refFilled.optional(),
    exact: z.boolean().optional(),
    nth: z.number().int().optional(),
  })
  .strict()
  .refine((value) => LOCATOR_KINDS.filter((kind) => value[kind] !== undefined).length === 1, {
    message: `A locator needs exactly one of ${LOCATOR_KINDS.join(", ")}.`,
  })
  .refine((value) => value.name === undefined || value.role !== undefined, {
    message: "name works only with role.",
  });
const refTarget = z.union([refFilled, refLocator]);
const refFrame = z.union([refTarget, z.array(refTarget).min(1).max(MAX_FRAME_DEPTH)]);
const refScoped = {
  tab: refTab,
  frame: refFrame.optional(),
  expect: z
    .object({ role: z.string().min(1).optional(), name: z.string().optional() })
    .strict()
    .optional(),
};
const refElement = { target: refTarget, ...refScoped };
function refStrict<T extends z.ZodRawShape>(shape: T) {
  return z.object(shape).strict();
}
const refKeyName = z.string().min(1);
const refCommands = [
  refStrict({ command: z.literal("navigate"), url: z.string().min(1), tab: refTab }),
  refStrict({ command: z.literal("back"), tab: refTab }),
  refStrict({ command: z.literal("forward"), tab: refTab }),
  refStrict({ command: z.literal("reload"), tab: refTab }),
  refStrict({ command: z.literal("snapshot"), tab: refTab, ...refSnapshotOptions }),
  refStrict({
    command: z.literal("click"),
    ...refElement,
    button: z.enum(["left", "right", "middle"]).optional(),
    clicks: z.number().int().min(1).max(3).optional(),
  }),
  refStrict({ command: z.literal("hover"), ...refElement }),
  refStrict({ command: z.literal("focus"), ...refElement }),
  refStrict({
    command: z.literal("type"),
    ...refElement,
    text: z.string(),
    clear: z.boolean().optional(),
    delay: z.number().int().min(0).max(1000).optional(),
  }),
  refStrict({ command: z.literal("fill"), ...refElement, value: z.string() }),
  refStrict({
    command: z.literal("press"),
    key: refKeyName,
    target: refTarget.optional(),
    ...refScoped,
  }),
  refStrict({
    command: z.literal("keyboard"),
    action: z.enum(["down", "up"]),
    key: refKeyName,
    tab: refTab,
  }),
  refStrict({ command: z.literal("release"), tab: refTab }),
  refStrict({
    command: z.literal("mouse"),
    action: z.enum(["move", "down", "up", "click", "wheel"]),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    button: z.enum(["left", "right", "middle"]).optional(),
    clicks: z.number().int().min(1).max(3).optional(),
    deltaX: z.number().finite().optional(),
    deltaY: z.number().finite().optional(),
    tab: refTab,
  }),
  refStrict({
    command: z.literal("select"),
    ...refElement,
    values: z.union([z.string(), z.array(z.string()).min(1).max(1000)]),
  }),
  refStrict({ command: z.literal("check"), ...refElement }),
  refStrict({
    command: z.literal("upload"),
    ...refElement,
    files: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(1000)]),
  }),
  refStrict({
    command: z.literal("drag"),
    source: refTarget,
    target: refTarget,
    tab: refTab,
    frame: refFrame.optional(),
  }),
  refStrict({ command: z.literal("uncheck"), ...refElement }),
  refStrict({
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
    target: refTarget.optional(),
    attribute: z.string().min(1).optional(),
    ...refScoped,
  }),
  refStrict({
    command: z.literal("is"),
    what: z.enum(["visible", "enabled", "checked"]),
    ...refElement,
  }),
  refStrict({
    command: z.literal("wait"),
    target: refTarget.optional(),
    state: z.enum(["visible", "hidden", "attached", "detached"]).optional(),
    text: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
    load: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
    ms: z.number().int().min(0).max(30_000).optional(),
    download: z.literal(true).optional(),
    timeout: z.number().int().min(0).max(50_000).optional(),
    ...refScoped,
  }),
  refStrict({
    command: z.literal("screenshot"),
    target: refTarget.optional(),
    fullPage: z.boolean().optional(),
    format: z.enum(["png", "jpeg", "webp"]).optional(),
    quality: z.number().int().min(0).max(100).optional(),
    ...refScoped,
  }),
  refStrict({
    command: z.literal("eval"),
    script: z.string().min(1),
    timeout: z.number().int().min(0).max(50_000).optional(),
    tab: refTab,
  }),
  refStrict({
    command: z.literal("pdf"),
    tab: refTab,
    landscape: z.boolean().optional(),
    printBackground: z.boolean().optional(),
  }),
  refStrict({
    command: z.literal("scroll"),
    direction: z.enum(["up", "down", "left", "right"]).optional(),
    amount: z.number().min(1).optional(),
    target: refTarget.optional(),
    ...refScoped,
  }),
  refStrict({
    command: z.literal("find"),
    target: refTarget,
    tab: refTab,
    frame: refFrame.optional(),
  }),
  refStrict({
    command: z.literal("tab"),
    action: z.enum(["list", "new", "close"]),
    tab: refTab,
    url: z.string().min(1).optional(),
  }),
  refStrict({
    command: z.literal("dialog"),
    dialog: z.string().regex(/^d-\d+$/),
    action: z.enum(["accept", "dismiss"]),
    text: z.string().optional(),
  }),
] as const;

const refOldKeys = [
  refStrict({ command: z.literal("keydown"), key: refKeyName, tab: refTab }),
  refStrict({ command: z.literal("keyup"), key: refKeyName, tab: refTab }),
] as const;

const refChecked = z
  .discriminatedUnion("command", [...refCommands, ...refOldKeys])
  .superRefine((command, ctx) => {
    const scoped = command as { target?: unknown; source?: unknown; frame?: unknown };
    const refIn = (v: unknown) => (typeof v === "string" && /^e\d+$/.test(v) ? v : null);
    if (scoped.frame !== undefined) {
      const ref = refIn(scoped.target) ?? refIn(scoped.source);
      if (ref) {
        ctx.addIssue({ code: "custom", message: `Ref ${ref} already knows its frame.` });
        return;
      }
      const nested = Array.isArray(scoped.frame)
        ? scoped.frame.map(refIn).find((v) => v !== null)
        : undefined;
      if (nested) {
        ctx.addIssue({ code: "custom", message: `Ref ${nested} already names its frame.` });
        return;
      }
    }
    if (command.command === "find" && refIn(command.target)) {
      ctx.addIssue({ code: "custom", message: "find needs a locator or a CSS selector." });
    } else if (command.command === "get") {
      const needs = new Set(["text", "html", "value", "attr", "count", "box", "locator"]);
      if (command.target === undefined && needs.has(command.what)) {
        ctx.addIssue({ code: "custom", message: `get ${command.what} needs a target.` });
      } else if (
        command.what === "count" &&
        command.target !== undefined &&
        refIn(command.target)
      ) {
        ctx.addIssue({ code: "custom", message: "get count needs a locator or a CSS selector." });
      } else if (command.what === "attr" && command.target !== undefined && !command.attribute) {
        ctx.addIssue({ code: "custom", message: "get attr needs an attribute name." });
      }
    } else if (command.command === "wait") {
      const count = ["target", "text", "url", "load", "ms", "download"].filter(
        (m) => (command as Record<string, unknown>)[m] !== undefined,
      ).length;
      if (count !== 1) {
        ctx.addIssue({ code: "custom", message: "wait needs exactly one mode." });
      } else if (command.state !== undefined && command.target === undefined) {
        ctx.addIssue({ code: "custom", message: "state works only with target." });
      }
    } else if (command.command === "mouse") {
      if ((command.x === undefined) !== (command.y === undefined)) {
        ctx.addIssue({ code: "custom", message: "Pass x and y together." });
      } else if (
        (command.action === "move" || command.action === "click" || command.action === "wheel") &&
        command.x === undefined
      ) {
        ctx.addIssue({ code: "custom", message: `mouse ${command.action} needs x and y.` });
      }
    } else if (
      command.command === "press" ||
      command.command === "keyboard" ||
      command.command === "keydown" ||
      command.command === "keyup"
    ) {
      const mods = checkChord(command.key);
      const single = command.command !== "press";
      if (mods < 0) {
        ctx.addIssue({ code: "custom", message: "invalid key" });
      } else if (single && mods !== 0) {
        ctx.addIssue({ code: "custom", message: "takes one key" });
      }
    } else if (
      command.command === "dialog" &&
      command.text !== undefined &&
      command.action !== "accept"
    ) {
      ctx.addIssue({ code: "custom", message: "text works only with accept." });
    }
  });

const referenceSchema = z
  .object({
    after: z.string().min(1).optional(),
    commands: z.preprocess(
      (value) => (value === undefined || Array.isArray(value) ? value : [value]),
      z.array(refChecked).min(1).max(50),
    ),
    observe: z
      .object({
        mode: z.enum(["snapshot", "diff"]),
        base: z.string().min(1).optional(),
        tab: refTab,
        ...refSnapshotOptions,
      })
      .strict()
      .optional(),
  })
  .strict();

describe("requestSchema fast-path differential equivalence", () => {
  class CustomBody {
    commands = [{ command: "snapshot" }];
  }

  const cases: Array<[string, unknown]> = [
    // All 31 commands valid
    ["navigate", { commands: [{ command: "navigate", url: "https://example.com", tab: "t1" }] }],
    ["back", { commands: [{ command: "back", tab: "t2" }] }],
    ["forward", { commands: [{ command: "forward" }] }],
    ["reload", { commands: [{ command: "reload", tab: "t0" }] }],
    [
      "snapshot",
      {
        after: "e5",
        observe: {
          mode: "diff",
          base: "s1",
          tab: "t1",
          interactive: true,
          compact: false,
          depth: 0,
        },
        commands: [{ command: "snapshot", depth: -0 }],
      },
    ],
    [
      "click full",
      {
        commands: [
          {
            command: "click",
            target: { role: "button", name: "Submit", exact: true, nth: 0 },
            tab: "t1",
            frame: ["iframe#outer", { css: "iframe.inner" }],
            expect: { role: "button", name: "" },
            button: "left",
            clicks: 2,
          },
        ],
      },
    ],
    ["hover", { commands: [{ command: "hover", target: "@e1" }] }],
    ["focus", { commands: [{ command: "focus", target: { text: "Hello\u00a0World" } }] }],
    [
      "type",
      { commands: [{ command: "type", target: "@e2", text: "abc", clear: true, delay: 500 }] },
    ],
    ["fill", { commands: [{ command: "fill", target: { label: "Email" }, value: "a@b.c" }] }],
    [
      "press",
      { commands: [{ command: "press", key: "Control+Shift+Enter", target: "@e3", tab: "t1" }] },
    ],
    ["keyboard", { commands: [{ command: "keyboard", action: "down", key: "Shift", tab: "t1" }] }],
    ["keydown", { commands: [{ command: "keydown", key: "Enter" }] }],
    ["keyup", { commands: [{ command: "keyup", key: "Escape" }] }],
    ["release", { commands: [{ command: "release", tab: "t9" }] }],
    [
      "mouse move",
      {
        commands: [
          { command: "mouse", action: "move", x: 10.5, y: -20, deltaX: 0, deltaY: 1.5, tab: "t1" },
        ],
      },
    ],
    ["mouse down", { commands: [{ command: "mouse", action: "down", button: "right" }] }],
    ["select str", { commands: [{ command: "select", target: "@e4", values: "US" }] }],
    [
      "select arr",
      { commands: [{ command: "select", target: { css: "select" }, values: ["a", "b"] }] },
    ],
    ["check", { commands: [{ command: "check", target: "@e5" }] }],
    ["uncheck", { commands: [{ command: "uncheck", target: "@e6" }] }],
    ["upload str", { commands: [{ command: "upload", target: "@e7", files: "a.txt" }] }],
    ["upload arr", { commands: [{ command: "upload", target: "@e7", files: ["a.txt", "b.pdf"] }] }],
    [
      "drag",
      {
        commands: [
          {
            command: "drag",
            source: "@e8",
            target: { testid: "drop" },
            tab: "t1",
            frame: "iframe",
          },
        ],
      },
    ],
    ["get title no target", { commands: [{ command: "get", what: "title" }] }],
    ["get url no target", { commands: [{ command: "get", what: "url" }] }],
    [
      "get attr",
      { commands: [{ command: "get", what: "attr", target: "@e9", attribute: "href" }] },
    ],
    ["get count css", { commands: [{ command: "get", what: "count", target: "li.item" }] }],
    ["get html ref", { commands: [{ command: "get", what: "html", target: "@e10" }] }],
    ["is visible", { commands: [{ command: "is", what: "visible", target: "@e11" }] }],
    [
      "wait target",
      { commands: [{ command: "wait", target: "@e12", state: "visible", timeout: 5000 }] },
    ],
    ["wait text", { commands: [{ command: "wait", text: "Ready" }] }],
    ["wait ms", { commands: [{ command: "wait", ms: 0 }] }],
    ["wait download", { commands: [{ command: "wait", download: true, timeout: 30000 }] }],
    ["wait load", { commands: [{ command: "wait", load: "networkidle" }] }],
    ["wait url", { commands: [{ command: "wait", url: "https://example.com/done" }] }],
    [
      "screenshot",
      { commands: [{ command: "screenshot", fullPage: true, format: "webp", quality: 80 }] },
    ],
    [
      "eval",
      { commands: [{ command: "eval", script: "document.title", timeout: 1000, tab: "t1" }] },
    ],
    ["pdf", { commands: [{ command: "pdf", landscape: true, printBackground: false, tab: "t1" }] }],
    [
      "scroll",
      { commands: [{ command: "scroll", direction: "down", amount: 250.5, target: "@e13" }] },
    ],
    ["find", { commands: [{ command: "find", target: { role: "link" }, frame: "iframe" }] }],
    ["tab", { commands: [{ command: "tab", action: "new", url: "https://example.com" }] }],
    [
      "dialog",
      { commands: [{ command: "dialog", dialog: "d-42", action: "accept", text: "yes" }] },
    ],
    ["single command object", { command: "snapshot", tab: "t1" }],
    [
      "null-proto objects",
      Object.assign(Object.create(null), {
        commands: [Object.assign(Object.create(null), { command: "snapshot" })],
      }),
    ],
    [
      "non-enum prop ignored",
      (() => {
        const cmd: Record<string, unknown> = { command: "snapshot" };
        Object.defineProperty(cmd, "hidden", { value: 1, enumerable: false });
        return { commands: [cmd] };
      })(),
    ],

    // Invalid cases verifying exact Zod error parity
    ["unknown command", { commands: [{ command: "teleport" }] }],
    ["unknown top-level key", { commands: [{ command: "snapshot" }], extra: 1 }],
    ["unknown command key", { commands: [{ command: "click", target: "a", bogus: true }] }],
    [
      "unknown observe key",
      { commands: [{ command: "snapshot" }], observe: { mode: "diff", bogus: 1 } },
    ],
    [
      "unknown expect key",
      { commands: [{ command: "click", target: "a", expect: { role: "button", x: 1 } }] },
    ],
    ["unknown locator key", { commands: [{ command: "click", target: { css: "a", extra: 1 } }] }],
    ["locator 0 kinds", { commands: [{ command: "click", target: { exact: true } }] }],
    ["locator 2 kinds", { commands: [{ command: "click", target: { css: "a", text: "b" } }] }],
    [
      "locator name without role",
      { commands: [{ command: "click", target: { css: "a", name: "b" } }] },
    ],
    [
      "locator whitespace unicode",
      { commands: [{ command: "click", target: { css: "\u00a0\u3000\ufeff" } }] },
    ],
    [
      "locator control char non-space",
      { commands: [{ command: "click", target: { css: "\x01" } }] },
    ],
    ["locator NaN nth", { commands: [{ command: "click", target: { css: "a", nth: NaN } }] }],
    ["locator float nth", { commands: [{ command: "click", target: { css: "a", nth: 1.5 } }] }],
    [
      "locator unsafe int nth",
      { commands: [{ command: "click", target: { css: "a", nth: Number.MAX_SAFE_INTEGER + 1 } }] },
    ],
    [
      "frame ref in array",
      { commands: [{ command: "click", target: "a", frame: ["iframe", "e1"] }] },
    ],
    ["frame ref with target", { commands: [{ command: "click", target: "e1", frame: "iframe" }] }],
    [
      "drag ref with frame",
      { commands: [{ command: "drag", source: "e1", target: "a", frame: "iframe" }] },
    ],
    ["frame empty array", { commands: [{ command: "click", target: "a", frame: [] }] }],
    [
      "frame too deep",
      {
        commands: [
          { command: "click", target: "a", frame: Array(MAX_FRAME_DEPTH + 1).fill("iframe") },
        ],
      },
    ],
    ["sparse commands", { commands: new Array(2) }],
    ["sparse frame", { commands: [{ command: "click", target: "a", frame: new Array(1) }] }],
    ["sparse values", { commands: [{ command: "select", target: "a", values: new Array(1) }] }],
    ["sparse files", { commands: [{ command: "upload", target: "a", files: new Array(1) }] }],
    ["empty commands", { commands: [] }],
    [
      "too many commands",
      { commands: Array.from({ length: 51 }, () => ({ command: "snapshot" })) },
    ],
    ["missing commands", {}],
    ["empty after", { after: "", commands: [{ command: "snapshot" }] }],
    ["bad tab id", { commands: [{ command: "snapshot", tab: "tab1" }] }],
    ["bad dialog id", { commands: [{ command: "dialog", dialog: "d-", action: "accept" }] }],
    [
      "dialog text dismiss",
      { commands: [{ command: "dialog", dialog: "d-1", action: "dismiss", text: "hi" }] },
    ],
    [
      "press modifier on keyboard",
      { commands: [{ command: "keyboard", action: "down", key: "Control+a" }] },
    ],
    ["press unknown key", { commands: [{ command: "press", key: "NotARealKey" }] }],
    ["mouse x without y", { commands: [{ command: "mouse", action: "move", x: 1 }] }],
    ["mouse move no coords", { commands: [{ command: "mouse", action: "move" }] }],
    ["wait two modes", { commands: [{ command: "wait", ms: 10, text: "x" }] }],
    ["wait zero modes", { commands: [{ command: "wait" }] }],
    ["wait state without target", { commands: [{ command: "wait", ms: 10, state: "visible" }] }],
    ["wait download false", { commands: [{ command: "wait", download: false }] }],
    ["get count with ref", { commands: [{ command: "get", what: "count", target: "e1" }] }],
    ["get attr missing attribute", { commands: [{ command: "get", what: "attr", target: "e1" }] }],
    ["get text missing target", { commands: [{ command: "get", what: "text" }] }],
    ["find with ref", { commands: [{ command: "find", target: "e1" }] }],
    ["select empty values", { commands: [{ command: "select", target: "a", values: [] }] }],
    ["upload empty file string", { commands: [{ command: "upload", target: "a", files: [""] }] }],
    ["Date body", new Date()],
    ["class instance body", new CustomBody()],
    ["inherited command prop", Object.create({ command: "snapshot" })],
    ["explicit undefined after", { after: undefined, commands: [{ command: "snapshot" }] }],
  ];

  test.each(cases)("matches Zod reference for %s", (_label, input) => {
    const actual = requestSchema.safeParse(input);
    const expected = referenceSchema.safeParse(input);
    expect(actual.success).toBe(expected.success);
    if (actual.success && expected.success) {
      expect(actual.data).toEqual(expected.data);
    } else if (!actual.success && !expected.success) {
      expect(actual.error.issues.length).toBe(expected.error.issues.length);
      expect(actual.error.issues.map((i) => i.path)).toEqual(
        expected.error.issues.map((i) => i.path),
      );
      expect(actual.error.issues.map((i) => i.code)).toEqual(
        expected.error.issues.map((i) => i.code),
      );
    }
  });

  test("falls back cleanly when Object.prototype has an enumerable property", () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.__steelTestPolluted = 1;
    try {
      const validInput = { commands: [{ command: "snapshot" }] };
      expect(requestSchema.safeParse(validInput).success).toBe(
        referenceSchema.safeParse(validInput).success,
      );
      const badInput = { commands: [{ command: "snapshot", __steelTestPolluted: 1 }] };
      expect(requestSchema.safeParse(badInput).success).toBe(
        referenceSchema.safeParse(badInput).success,
      );
    } finally {
      delete proto.__steelTestPolluted;
    }
  });
});

describe("upgradeLegacy differential equivalence", () => {
  const SPELLED_REF = /^\s*@(e\d+)\s*$/;
  const KINDS = new Set<string>(LOCATOR_KINDS);
  const CONTROL = new Set<unknown>(["status", "cancel"]);

  function refUpgradeLegacy(body: unknown) {
    const isRecord = (v: unknown): v is Record<string, unknown> =>
      typeof v === "object" && v !== null && !Array.isArray(v);
    const bareRef = (v: unknown) =>
      (typeof v === "string" ? v.match(SPELLED_REF)?.[1] : undefined) ?? v;
    if (!isRecord(body)) return { body, forms: [] as LegacyForm[], mixed: false };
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
    const given = rest.commands;
    const list: unknown[] = Array.isArray(given) ? given : given === undefined ? [] : [given];
    const controls = list.filter((c) => isRecord(c) && CONTROL.has(c.command));
    if (controls.length > 0) {
      for (const c of controls) forms.add((c as { command: LegacyForm }).command);
      return {
        body: rest,
        forms: [...forms],
        control: list.length === 1 ? list[0] : undefined,
        mixed: list.length > 1,
      };
    }
    const commands = list.map((c) => {
      if (!isRecord(c)) return c;
      let u = c;
      if (u.command === "find" && "by" in u) {
        forms.add("find");
        const { by, value, name, exact, ...r } = u;
        if (r.target === undefined && KINDS.has(by as string)) {
          u = {
            ...r,
            target: {
              [by as string]: value,
              ...(name !== undefined ? { name } : {}),
              ...(exact !== undefined ? { exact } : {}),
            },
          };
        }
      }
      if (u.command === "dblclick") {
        forms.add("dblclick");
        u = { ...u, command: "click", clicks: 2 };
      }
      if (u.command === "keydown" || u.command === "keyup") forms.add(u.command);
      const bare: Record<string, unknown> = {};
      for (const field of ["target", "source", "frame"]) {
        const val = u[field];
        if (Array.isArray(val)) {
          const steps = val.map(bareRef);
          if (steps.some((s, idx) => s !== val[idx])) bare[field] = steps;
        } else if (bareRef(val) !== val) {
          bare[field] = bareRef(val);
        }
      }
      if (Object.keys(bare).length > 0) {
        forms.add("ref");
        u = { ...u, ...bare };
      }
      return u;
    });
    if (forms.size === 0) return { body, forms: [], mixed: false };
    if (given !== undefined) rest.commands = Array.isArray(given) ? commands : commands[0];
    return { body: rest, forms: [...forms], mixed: false };
  }

  const legacyCases: Array<[string, unknown]> = [
    [
      "modern batch",
      {
        commands: [
          { command: "click", target: "e1" },
          { command: "fill", target: { css: "input" }, value: "hi" },
        ],
      },
    ],
    ["non-object body", "raw"],
    ["eventsAfter", { eventsAfter: 10, commands: [{ command: "snapshot" }] }],
    ["observe none", { commands: [{ command: "snapshot" }], observe: { mode: "none" } }],
    ["control status", { commands: [{ command: "status", execution: "e1" }] }],
    [
      "control cancel mixed",
      {
        eventsAfter: 5,
        commands: [{ command: "cancel", execution: "e1" }, { command: "snapshot" }],
      },
    ],
    [
      "find with by",
      { commands: [{ command: "find", by: "role", value: "button", name: "Go", exact: true }] },
    ],
    ["find with invalid by", { commands: [{ command: "find", by: "bogus", value: "x" }] }],
    ["dblclick", { commands: [{ command: "dblclick", target: "e1" }] }],
    [
      "keydown keyup",
      {
        commands: [
          { command: "keydown", key: "Shift" },
          { command: "keyup", key: "Shift" },
        ],
      },
    ],
    [
      "spelled refs ascii",
      { commands: [{ command: "click", target: "@e1", frame: ["  @e2  ", "\t@e30\n"] }] },
    ],
    [
      "spelled refs unicode",
      {
        commands: [
          { command: "drag", source: "\u00a0@e12\u3000", target: "e4", frame: "\ufeff@e99" },
        ],
      },
    ],
    [
      "near-miss refs",
      {
        commands: [{ command: "click", target: "@e", frame: "@e1x", source: "email@example.com" }],
      },
    ],
  ];

  test.each(legacyCases)("matches legacy reference for %s", (_label, body) => {
    expect(upgradeLegacy(body)).toEqual(refUpgradeLegacy(body));
  });
});

describe("keyboard checkChord and chordStroke equivalence", () => {
  const chords = [
    "",
    "a",
    "A",
    "\t",
    "+",
    "😀",
    "Enter",
    "enter",
    "RETURN",
    "Escape",
    "esc",
    "ArrowDown",
    "F5",
    "Control+a",
    "Ctrl+Shift+Enter",
    "cmd+option+ArrowUp",
    "Control++",
    "Control+",
    "+a",
    "Control+NotAKey",
    "NotAKey",
  ];

  test.each(chords)("checkChord matches chordStroke for %j", (chord) => {
    const checked = checkChord(chord);
    try {
      const res = chordStroke(chord);
      expect(checked).toBe(res.modifiers);
    } catch {
      expect(checked).toBe(-1);
    }
  });
});
