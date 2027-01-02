import { describe, expect, test } from "vitest";
import { parseRef, RefTable, type RefEntry } from "./refs.js";

function makeEntry(ref: string, backendNodeId: number, frameId = "f1"): RefEntry {
  return {
    ref,
    tabId: "t1",
    frameId,
    sessionKey: "s1",
    loaderId: "l1",
    backendNodeId,
    role: "button",
    name: `btn-${ref}`,
    axName: `btn-${ref}`,
    item: null,
  };
}

describe("RefTable", () => {
  test("evicts least-recently committed refs when exceeding limit and cleans document refs", () => {
    const refs = new RefTable(3);
    refs.observe("t1", "f1", "s1", "l1", true);

    const r1 = refs.reserve({
      tabId: "t1",
      frameId: "f1",
      sessionKey: "s1",
      loaderId: "l1",
      backendNodeId: 1,
      role: "button",
      name: "one",
      axName: "one",
      item: null,
    });
    const r2 = refs.reserve({
      tabId: "t1",
      frameId: "f1",
      sessionKey: "s1",
      loaderId: "l1",
      backendNodeId: 2,
      role: "button",
      name: "two",
      axName: "two",
      item: null,
    });
    const r3 = refs.reserve({
      tabId: "t1",
      frameId: "f1",
      sessionKey: "s1",
      loaderId: "l1",
      backendNodeId: 3,
      role: "button",
      name: "three",
      axName: "three",
      item: null,
    });

    const e1 = makeEntry(r1, 1);
    const e2 = makeEntry(r2, 2);
    const e3 = makeEntry(r3, 3);
    refs.commit([e1, e2, e3]);
    expect(refs.get(r1)).toEqual(e1);
    expect(refs.get(r2)).toEqual(e2);
    expect(refs.get(r3)).toEqual(e3);

    // Re-commit e1 so e2 becomes the oldest entry, then add e4 to trigger eviction
    const e1Updated = { ...e1, name: "one-updated" };
    const e4 = makeEntry("e4", 4);
    refs.commit([e1Updated, e4]);

    expect(refs.get(r1)).toEqual(e1Updated);
    expect(refs.get(r2)).toBeUndefined();
    expect(refs.missing(r2)).toBe("evicted");
    expect(refs.get(r3)).toEqual(e3);
    expect(refs.get("e4")).toEqual(e4);

    // Evicted durable ref should be re-issued a new ref on reserve()
    const r2New = refs.reserve({
      tabId: "t1",
      frameId: "f1",
      sessionKey: "s1",
      loaderId: "l1",
      backendNodeId: 2,
      role: "button",
      name: "two",
      axName: "two",
      item: null,
    });
    expect(r2New).not.toBe(r2);
  });

  test("handles duplicate refs in a single commit and oversized commits above limit", () => {
    const refs = new RefTable(2);
    refs.observe("t1", "f1", "s1", "l1", true);
    const old = makeEntry("e1", 1);
    refs.commit([old]);
    expect(refs.get("e1")).toEqual(old);

    // Commit 4 distinct entries (> limit=2); all 4 are kept since all are in the current commit
    const batch = [makeEntry("e2", 2), makeEntry("e3", 3), makeEntry("e2", 2), makeEntry("e4", 4)];
    refs.commit(batch);
    expect(refs.get("e1")).toBeUndefined();
    expect(refs.get("e2")).toEqual(batch[2]);
    expect(refs.get("e3")).toEqual(batch[1]);
    expect(refs.get("e4")).toEqual(batch[3]);
  });

  test("retires entries safely and resists prototype key lookups", () => {
    const refs = new RefTable(10);
    refs.observe("t1", "f1", "s1", "l1", true);
    const r1 = refs.reserve({
      tabId: "t1",
      frameId: "f1",
      sessionKey: "s1",
      loaderId: "l1",
      backendNodeId: 1,
      role: "button",
      name: "one",
      axName: "one",
      item: null,
    });
    const r2 = refs.reserve({
      tabId: "t1",
      frameId: "f1",
      sessionKey: "s1",
      loaderId: "l1",
      backendNodeId: 2,
      role: "button",
      name: "two",
      axName: "two",
      item: null,
    });
    const e1 = makeEntry(r1, 1);
    refs.commit([e1]);
    expect(refs.get(r1)).toEqual(e1);

    refs.retire();
    expect(refs.get(r1)).toBeUndefined();
    expect(refs.missing(r1)).toBe("browser_restarted");
    expect(refs.missing(r2)).toBe("browser_restarted");
    expect(refs.missing("e9999")).toBe("unknown");
    expect(refs.get("__proto__")).toBeUndefined();
    expect(refs.get("constructor")).toBeUndefined();
    expect(refs.get("toString")).toBeUndefined();
  });
});

describe("parseRef", () => {
  test.each([
    ["e1", "e1"],
    ["e12345", "e12345"],
    ["ref=e1", "e1"],
    ["ref=e999", "e999"],
    ["  e42  ", "e42"],
    ["\t\n ref=e7 \r\n", "e7"],
    ["\u00a0e8\ufeff", "e8"],
    ["\u3000ref=e15\u2003", "e15"],
    ["\u200be15", null],
    ["", null],
    ["   ", null],
    ["e", null],
    ["ref=", null],
    ["ref=e", null],
    ["ref= e1", null],
    ["@e1", null],
    ["E1", null],
    ["REF=e1", null],
    ["e1a", null],
    ["button#submit", null],
    ["\u0001e1", null],
  ])("parseRef(%j) -> %j", (input, expected) => {
    expect(parseRef(input)).toBe(expected);
  });
});
