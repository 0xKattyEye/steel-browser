import type { CDPSession } from "puppeteer-core";
import { describe, expect, it } from "vitest";
import { holdsValue, normalizeName, textSignature, type AXNode } from "./ax.js";
import { RefTable } from "./refs.js";
import {
  refsFor,
  scanSecrets,
  takeSnapshot,
  type FrameHandle,
  type FrameResolver,
} from "./snapshot.js";

interface DomSpec {
  id?: string;
  tag: string;
  text?: string;
  attrs?: Record<string, string>;
  cursor?: string;
  visibility?: string;
  textSecurity?: string;
  layout?: boolean;
  checked?: boolean;
  inputValue?: string;
  children?: DomSpec[];
}

function buildPage(spec: DomSpec, axNodes: AXNode[]) {
  const strings: string[] = [];
  const strMap = new Map<string, number>();
  const intern = (value: string): number => {
    let idx = strMap.get(value);
    if (idx === undefined) {
      idx = strings.length;
      strings.push(value);
      strMap.set(value, idx);
    }
    return idx;
  };

  const parentIndex: number[] = [];
  const nodeType: number[] = [];
  const nodeName: number[] = [];
  const nodeValue: number[] = [];
  const backendNodeId: number[] = [];
  const attributes: number[][] = [];
  const layoutNodeIndex: number[] = [];
  const layoutStyles: number[][] = [];
  const layoutBounds: number[][] = [];
  const inputChecked: number[] = [];
  const inputValueIndex: number[] = [];
  const inputValueValues: number[] = [];
  const ids = new Map<string, number>();

  const add = (parent: number, node: DomSpec): number => {
    const id = parentIndex.length;
    const backendId = 100 + id;
    if (node.id) {
      ids.set(node.id, backendId);
    }
    parentIndex.push(parent);
    nodeType.push(1);
    nodeName.push(intern(node.tag.toUpperCase()));
    nodeValue.push(-1);
    backendNodeId.push(backendId);
    const pairs: number[] = [];
    for (const [key, value] of Object.entries(node.attrs ?? {})) {
      pairs.push(intern(key), intern(value));
    }
    attributes.push(pairs);
    if (node.layout !== false) {
      layoutNodeIndex.push(id);
      layoutStyles.push([
        intern(node.cursor ?? "auto"),
        intern(node.visibility ?? "visible"),
        intern(node.textSecurity ?? "none"),
      ]);
      layoutBounds.push([0, id * 20, 120, 24]);
    }
    if (node.checked) {
      inputChecked.push(id);
    }
    if (node.inputValue !== undefined) {
      inputValueIndex.push(id);
      inputValueValues.push(intern(node.inputValue));
    }
    for (const child of node.children ?? []) {
      add(id, child);
    }
    if (node.text !== undefined) {
      const textId = parentIndex.length;
      parentIndex.push(id);
      nodeType.push(3);
      nodeName.push(intern("#text"));
      nodeValue.push(intern(node.text));
      backendNodeId.push(200 + textId);
      attributes.push([]);
      if (node.layout !== false) {
        layoutNodeIndex.push(textId);
        layoutStyles.push([intern("auto"), intern("visible"), intern(node.textSecurity ?? "none")]);
        layoutBounds.push([0, textId * 20, 100, 18]);
      }
    }
    return id;
  };

  const htmlNode: DomSpec = { tag: "html", children: [{ tag: "body", children: [spec] }] };
  add(-1, htmlNode);

  const domCapture = {
    strings,
    documents: [
      {
        frameId: intern("main-frame"),
        nodes: {
          parentIndex,
          nodeType,
          nodeName,
          nodeValue,
          backendNodeId,
          attributes,
          inputChecked: { index: inputChecked },
          inputValue: { index: inputValueIndex, value: inputValueValues },
        },
        layout: {
          nodeIndex: layoutNodeIndex,
          styles: layoutStyles,
          bounds: layoutBounds,
        },
      },
    ],
  };

  const session = {
    id: () => "session-1",
    send: async (method: string) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "main-frame", loaderId: "loader-1" } } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: axNodes };
      }
      if (method === "DOMSnapshot.captureSnapshot") {
        return domCapture;
      }
      return {};
    },
    on: () => {},
    off: () => {},
  } as unknown as CDPSession;

  const frame: FrameHandle = {
    tabId: "t1",
    frameId: "main-frame",
    session,
    sessionKey: "session-1",
    root: true,
  };

  const frames: FrameResolver = {
    child: () => {
      throw new Error("unexpected child frame");
    },
    readMs: 1000,
  };

  return { frame, frames, session, ids };
}

describe("ax helpers", () => {
  it("normalizes non-breaking spaces and zero-width characters while preserving plain text", () => {
    const plain = "Primary Submit Button";
    expect(normalizeName(plain)).toBe(plain);
    expect(normalizeName("Hello\u00a0World\u200b\u200c\u200d\ufeff\u2060!")).toBe("Hello World!");
  });

  it("detects editable or value-bearing nodes and builds sorted text signatures", () => {
    const editable: AXNode = {
      nodeId: "1",
      ignored: false,
      role: { type: "role", value: "textbox" },
      properties: [{ name: "editable", value: { type: "boolean", value: true } }],
    };
    const slider: AXNode = {
      nodeId: "2",
      ignored: false,
      role: { type: "role", value: "slider" },
    };
    const plain: AXNode = {
      nodeId: "3",
      ignored: false,
      role: { type: "role", value: "button" },
      properties: [{ name: "disabled", value: { type: "boolean", value: false } }],
    };

    expect(holdsValue(editable)).toBe(true);
    expect(holdsValue(slider)).toBe(true);
    expect(holdsValue(plain)).toBe(false);

    const nodes: AXNode[] = [
      {
        nodeId: "a",
        ignored: false,
        role: { type: "role", value: "StaticText" },
        name: { type: "computedString", value: "beta\u00a0" },
      },
      {
        nodeId: "b",
        ignored: true,
        role: { type: "role", value: "StaticText" },
        name: { type: "computedString", value: "ignored" },
      },
      {
        nodeId: "c",
        ignored: false,
        role: { type: "role", value: "StaticText" },
        name: { type: "computedString", value: "alpha" },
      },
      {
        nodeId: "d",
        ignored: false,
        role: { type: "role", value: "button" },
        name: { type: "computedString", value: "click" },
      },
    ];
    expect(textSignature(nodes)).toBe("alpha\u0001beta ");
    expect(textSignature([plain])).toBe("");
  });
});

describe("snapshot DOM and AXTree processing", () => {
  it("preserves concealed toggle rules for labels, direct/wrapped toggles, and disqualifying controls", async () => {
    const dom: DomSpec = {
      tag: "div",
      children: [
        // Direct concealed checkbox -> promoted on generic div
        {
          id: "alpha",
          tag: "div",
          cursor: "pointer",
          text: "Alpha",
          attrs: { onclick: "a()" },
          children: [
            { tag: "input", attrs: { type: "checkbox", hidden: "" }, layout: false, checked: true },
          ],
        },
        // Grandchild concealed radio -> promoted
        {
          id: "beta",
          tag: "div",
          cursor: "pointer",
          text: "Beta",
          attrs: { onclick: "b()" },
          children: [
            {
              tag: "span",
              children: [
                { tag: "input", attrs: { type: "radio" }, visibility: "hidden", checked: false },
              ],
            },
          ],
        },
        // Two concealed checkboxes under non-label -> NOT promoted
        {
          id: "gamma",
          tag: "div",
          cursor: "pointer",
          text: "Gamma",
          attrs: { onclick: "c()" },
          children: [
            { tag: "input", attrs: { type: "checkbox" }, layout: false },
            { tag: "input", attrs: { type: "radio" }, layout: false },
          ],
        },
        // Label with two checkboxes -> first concealed checkbox wins
        {
          id: "delta",
          tag: "label",
          cursor: "pointer",
          attrs: { onclick: "d()" },
          children: [
            { tag: "input", attrs: { type: "checkbox" }, layout: false, checked: true },
            { tag: "input", attrs: { type: "radio" }, layout: false },
          ],
        },
        // Concealed checkbox paired with a button control -> NOT promoted
        {
          id: "epsilon",
          tag: "div",
          cursor: "pointer",
          text: "Epsilon",
          attrs: { onclick: "e()" },
          children: [
            { tag: "input", attrs: { type: "checkbox" }, layout: false },
            { tag: "button", text: "Go" },
          ],
        },
        // Too deep (depth 3 under card) -> NOT promoted
        {
          id: "zeta",
          tag: "div",
          cursor: "pointer",
          text: "Zeta",
          attrs: { onclick: "f()" },
          children: [
            {
              tag: "div",
              children: [
                {
                  tag: "span",
                  children: [{ tag: "input", attrs: { type: "checkbox" }, layout: false }],
                },
              ],
            },
          ],
        },
      ],
    };

    const probe = buildPage(dom, []);
    const axNodes: AXNode[] = [
      {
        nodeId: "1",
        ignored: false,
        role: { type: "role", value: "RootWebArea" },
        childIds: ["3", "4", "5", "6", "7", "8"],
      },
      {
        nodeId: "3",
        ignored: false,
        role: { type: "role", value: "generic" },
        backendDOMNodeId: probe.ids.get("alpha"),
      },
      {
        nodeId: "4",
        ignored: false,
        role: { type: "role", value: "generic" },
        backendDOMNodeId: probe.ids.get("beta"),
      },
      {
        nodeId: "5",
        ignored: false,
        role: { type: "role", value: "generic" },
        backendDOMNodeId: probe.ids.get("gamma"),
      },
      {
        nodeId: "6",
        ignored: false,
        role: { type: "role", value: "LabelText" },
        backendDOMNodeId: probe.ids.get("delta"),
      },
      {
        nodeId: "7",
        ignored: false,
        role: { type: "role", value: "generic" },
        backendDOMNodeId: probe.ids.get("epsilon"),
      },
      {
        nodeId: "8",
        ignored: false,
        role: { type: "role", value: "generic" },
        backendDOMNodeId: probe.ids.get("zeta"),
      },
    ];
    void probe;

    const { frame, frames } = buildPage(dom, axNodes);
    const snapshot = await takeSnapshot(frame, frames, new RefTable());
    expect(snapshot).toContain(
      '- checkbox "Alpha" [checked=true, ref=e1] clickable [cursor:pointer, onclick]',
    );
    expect(snapshot).toContain(
      '- radio "Beta" [checked=false, ref=e2] clickable [cursor:pointer, onclick]',
    );
    expect(snapshot).toContain("- generic [ref=e3] clickable [cursor:pointer, onclick]");
    expect(snapshot).toContain(
      "- checkbox [checked=true, ref=e4] clickable [cursor:pointer, onclick]",
    );
    expect(snapshot).toContain("- generic [ref=e5] clickable [cursor:pointer, onclick]");
    expect(snapshot).toContain("- generic [ref=e6] clickable [cursor:pointer, onclick]");
  });

  it("collects affordance text across empty, hidden, concealed, and oversized subtrees", async () => {
    const longText = "word ".repeat(260);
    const dom: DomSpec = {
      tag: "div",
      children: [
        {
          id: "empty",
          tag: "div",
          attrs: { onclick: "empty()" },
          children: [
            { tag: "span", attrs: { hidden: "" }, text: "invisible", layout: false },
            { tag: "span", text: "   ", layout: true },
          ],
        },
        {
          id: "mixed",
          tag: "div",
          attrs: { onclick: "mixed()" },
          children: [
            { tag: "span", text: "  hello", textSecurity: "disc" },
            { tag: "span", text: "   ", textSecurity: "disc" },
            { tag: "span", text: "world  " },
          ],
        },
        {
          id: "long",
          tag: "div",
          attrs: { onclick: "long()" },
          children: [
            { tag: "span", text: longText },
            { tag: "span", text: "tail-should-not-appear" },
          ],
        },
        {
          id: "secret",
          tag: "div",
          attrs: { onclick: "secret()" },
          children: [
            { tag: "span", text: "prefix " },
            { tag: "span", text: "MySecretValue999", textSecurity: "disc" },
            { tag: "span", text: " suffix" },
          ],
        },
      ],
    };

    const probe = buildPage(dom, []);
    const axNodes: AXNode[] = [
      {
        nodeId: "1",
        ignored: false,
        role: { type: "role", value: "RootWebArea" },
        childIds: ["2"],
      },
      {
        nodeId: "2",
        ignored: false,
        role: { type: "role", value: "generic" },
        childIds: ["3", "4", "5", "6"],
      },
      {
        nodeId: "3",
        ignored: false,
        role: { type: "role", value: "generic" },
        backendDOMNodeId: probe.ids.get("empty"),
      },
      {
        nodeId: "4",
        ignored: false,
        role: { type: "role", value: "generic" },
        backendDOMNodeId: probe.ids.get("mixed"),
      },
      {
        nodeId: "5",
        ignored: false,
        role: { type: "role", value: "generic" },
        backendDOMNodeId: probe.ids.get("long"),
      },
      {
        nodeId: "6",
        ignored: false,
        role: { type: "role", value: "generic" },
        backendDOMNodeId: probe.ids.get("secret"),
      },
    ];
    void probe;

    const { frame, frames } = buildPage(dom, axNodes);
    const snapshot = await takeSnapshot(frame, frames, new RefTable(), { interactive: true });
    expect(snapshot).toContain('- generic "••••••••world"');
    expect(snapshot).not.toContain("invisible");
    expect(snapshot).toContain('- generic "prefix •••••••• suffix"');
    expect(snapshot).not.toContain("MySecretValue999");
  });

  it("handles nested clickable chains in linear time without dropping text or toggles", async () => {
    let node: DomSpec = { tag: "input", attrs: { type: "checkbox" }, layout: false, checked: true };
    for (let depth = 0; depth < 200; depth++) {
      node = {
        tag: "div",
        cursor: "pointer",
        attrs: { onclick: `d${depth}()` },
        text: depth % 40 === 0 ? `L${depth} ` : undefined,
        children: [node],
      };
    }
    const axNodes: AXNode[] = [
      {
        nodeId: "1",
        ignored: false,
        role: { type: "role", value: "RootWebArea" },
        childIds: ["2"],
      },
      {
        nodeId: "2",
        ignored: false,
        role: { type: "role", value: "button" },
        name: { type: "computedString", value: "Leaf" },
        backendDOMNodeId: 103,
      },
    ];
    const { frame, frames } = buildPage(node, axNodes);
    const started = performance.now();
    const snapshot = await takeSnapshot(frame, frames, new RefTable());
    expect(performance.now() - started).toBeLessThan(200);
    expect(snapshot).toContain('- button "Leaf"');
  });

  it("handles scanSecrets within() for both sparse and repeated lookups and refsFor()", async () => {
    const children: DomSpec[] = [];
    for (let i = 0; i < 80; i++) {
      children.push({
        tag: "div",
        children: [
          { tag: "input", attrs: { type: "password" }, inputValue: `pw-${i}-secret` },
          { tag: "button", text: `Btn ${i}` },
        ],
      });
    }
    children[0].id = "row0";
    const dom: DomSpec = { tag: "main", children };
    const probe = buildPage(dom, []);
    const row0Id = probe.ids.get("row0")!;
    const axNodes: AXNode[] = [
      {
        nodeId: "1",
        ignored: false,
        role: { type: "role", value: "RootWebArea" },
        childIds: ["2"],
      },
      {
        nodeId: "2",
        ignored: false,
        role: { type: "role", value: "button" },
        name: { type: "computedString", value: "Btn 0" },
        backendDOMNodeId: row0Id,
      },
    ];
    const { frame, frames, session } = buildPage(dom, axNodes);

    const scan = await scanSecrets(session);
    expect(scan.values).toHaveLength(80);
    expect(scan.within(row0Id)).toEqual(["pw-0-secret"]);
    // Trigger >128 lookups to exercise lazy index creation path
    for (let i = 0; i < 140; i++) {
      expect(scan.within(row0Id)).toEqual(["pw-0-secret"]);
    }
    expect(scan.within(999_999)).toEqual([]);

    const refs = new RefTable();
    const found = await refsFor(frame, refs, [row0Id], scan.values);
    expect(found).toEqual([{ ref: "e1", role: "button", name: "Btn 0" }]);
  });
});
