import { describe, expect, it } from "vitest";
import { safeStringify } from "./safe-json.js";

describe("safeStringify", () => {
  it("preserves shared non-circular object references", () => {
    const shared = { status: 200, ok: true };

    expect(safeStringify({ before: shared, after: shared })).toBe(
      '{"before":{"status":200,"ok":true},"after":{"status":200,"ok":true}}',
    );
    expect(safeStringify([shared, shared])).toBe(
      '[{"status":200,"ok":true},{"status":200,"ok":true}]',
    );
  });

  it("preserves shared references across nested branches", () => {
    const leaf = { id: "node-1" };
    const payload = {
      left: { nested: [leaf] },
      right: { item: leaf },
    };

    expect(safeStringify(payload)).toBe(
      '{"left":{"nested":[{"id":"node-1"}]},"right":{"item":{"id":"node-1"}}}',
    );
  });

  it("replaces direct and indirect circular references with [Circular]", () => {
    const direct: Record<string, unknown> = { name: "root" };
    direct.self = direct;
    expect(safeStringify(direct)).toBe('{"name":"root","self":"[Circular]"}');

    const a: Record<string, unknown> = { name: "a" };
    const b: Record<string, unknown> = { name: "b", a };
    a.b = b;
    expect(safeStringify(a)).toBe('{"name":"a","b":{"name":"b","a":"[Circular]"}}');

    const arr: unknown[] = [1];
    arr.push(arr);
    expect(safeStringify(arr)).toBe('[1,"[Circular]"]');
  });

  it("handles shared objects that each contain a circular reference", () => {
    const shared: Record<string, unknown> = { id: 1 };
    shared.self = shared;

    expect(safeStringify({ first: shared, second: shared })).toBe(
      '{"first":{"id":1,"self":"[Circular]"},"second":{"id":1,"self":"[Circular]"}}',
    );
  });
});
