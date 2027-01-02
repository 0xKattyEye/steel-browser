import { describe, expect, test } from "vitest";
import type { CDPSession } from "puppeteer-core";
import { locate, resolveLocator, type Scope } from "./targets.js";

function makeScope(nodes: unknown[], overrides?: Partial<CDPSession["send"]>) {
  let partialAxCalls = 0;
  const session = {
    send: async (method: string, params?: Record<string, unknown>) => {
      if (overrides) {
        return (overrides as (m: string, p?: Record<string, unknown>) => Promise<unknown>)(
          method,
          params,
        );
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes };
      }
      if (method === "Accessibility.getPartialAXTree") {
        partialAxCalls++;
        return {
          nodes: [
            {
              nodeId: "p1",
              backendDOMNodeId: (params as { backendNodeId: number }).backendNodeId,
              role: { type: "role", value: "button" },
              name: { type: "computedString", value: "Save" },
            },
          ],
        };
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "f1", loaderId: "l1" } } };
      }
      if (method === "Runtime.callFunctionOn") {
        if (params?.returnByValue === false) {
          return { result: { objectId: "arr-1" } };
        }
        return { result: { value: true } };
      }
      if (method === "Runtime.getProperties") {
        return { result: [{ name: "0", value: { objectId: "el-0" } }] };
      }
      if (method === "DOM.describeNode") {
        return { node: { backendNodeId: 101 } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-101" } };
      }
      return {};
    },
  } as unknown as CDPSession;

  const scope: Scope = {
    tab: { world: async () => 1 } as unknown as Scope["tab"],
    session,
    frameId: "f1",
    root: true,
    group: "g1",
  };
  return { scope, getPartialAxCalls: () => partialAxCalls };
}

describe("targets locate & resolveLocator", () => {
  test("preserves DFS order, role aliases, Unicode/zero-width normalization, and disconnected nodes", async () => {
    const nodes = [
      {
        nodeId: "__proto__",
        role: { type: "role", value: "RootWebArea" },
        name: { type: "computedString", value: "Root" },
        childIds: ["a", "b", "cycle"],
      },
      {
        nodeId: "a",
        parentId: "__proto__",
        backendDOMNodeId: 10,
        role: { type: "role", value: "Button" },
        name: { type: "computedString", value: "  Submit\u00a0\u200bOrder  " },
        childIds: ["a1"],
      },
      {
        nodeId: "a1",
        parentId: "a",
        backendDOMNodeId: 11,
        role: { type: "role", value: "button" },
        name: { type: "computedString", value: "\ufeffChild\u200dButton" },
        childIds: [],
      },
      {
        nodeId: "b",
        parentId: "__proto__",
        backendDOMNodeId: 12,
        ignored: true,
        role: { type: "role", value: "button" },
        name: { type: "computedString", value: "Ignored Button" },
        childIds: [],
      },
      {
        nodeId: "cycle",
        parentId: "__proto__",
        backendDOMNodeId: 13,
        role: { type: "role", value: "image" },
        name: { type: "computedString", value: "Logo" },
        childIds: ["__proto__"],
      },
      {
        nodeId: "orphan",
        parentId: "missing-parent",
        backendDOMNodeId: 14,
        role: { type: "role", value: "button" },
        name: { type: "computedString", value: "Orphan" },
        childIds: [],
      },
    ];

    const { scope } = makeScope(nodes);

    const buttons = await locate(scope, { role: "button" });
    expect(buttons).toEqual([
      { backendNodeId: 10, role: "Button", name: "Submit Order", visible: true },
      { backendNodeId: 11, role: "button", name: "ChildButton", visible: true },
      { backendNodeId: 14, role: "button", name: "Orphan", visible: true },
    ]);

    const exact = await locate(scope, { role: "button", name: "Submit Order", exact: true });
    expect(exact).toEqual([
      { backendNodeId: 10, role: "Button", name: "Submit Order", visible: true },
    ]);

    const substr = await locate(scope, { role: "button", name: "ORDER", exact: false });
    expect(substr).toEqual([
      { backendNodeId: 10, role: "Button", name: "Submit Order", visible: true },
    ]);

    const images = await locate(scope, { role: "img" });
    expect(images).toEqual([{ backendNodeId: 13, role: "image", name: "Logo", visible: true }]);
  });

  test("reuses initial AX node lookup when expect is provided in resolveLocator", async () => {
    const nodes = [
      {
        nodeId: "0",
        role: { value: "RootWebArea" },
        name: { value: "Page" },
        childIds: ["1"],
      },
      {
        nodeId: "1",
        parentId: "0",
        backendDOMNodeId: 101,
        role: { value: "button" },
        name: { value: "Save" },
        childIds: [],
      },
    ];
    const { scope, getPartialAxCalls } = makeScope(nodes);
    const element = await resolveLocator(
      scope,
      { role: "button", name: "Save" },
      { role: "button", name: "Save" },
    );
    expect(element.backendNodeId).toBe(101);
    expect(getPartialAxCalls()).toBe(1);
  });

  test("handles out-of-order parent references and reverse-ordered AX trees", async () => {
    const nodes = [
      {
        nodeId: "child",
        parentId: "parent",
        backendDOMNodeId: 2,
        role: { value: "button" },
        name: { value: "Leaf" },
        childIds: [],
      },
      {
        nodeId: "parent",
        role: { value: "RootWebArea" },
        name: { value: "Root" },
        childIds: ["child"],
      },
    ];
    const { scope } = makeScope(nodes);
    expect(await locate(scope, { role: "button" })).toEqual([
      { backendNodeId: 2, role: "button", name: "Leaf", visible: true },
    ]);
  });
});
