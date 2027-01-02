import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CookieData, SessionData } from "../../context/types.js";
import {
  collectSessionData,
  emptyPageCounts,
  mergePageStorage,
  settleWithin,
  type PageCounts,
  type PagesStorage,
  type SessionDataSources,
} from "./session-data.js";

const logger = () =>
  ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  }) as unknown as FastifyBaseLogger & {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
  };

const never = <T>() => new Promise<T>(() => {});

const cookie = { name: "sid", value: "fixture", domain: "example.com" } as CookieData;

const disk: SessionData = {
  localStorage: { "example.com": { theme: "dark", fromDisk: "1" } },
  sessionStorage: { "example.com": { step: "1" } },
};

const pageData: SessionData = {
  localStorage: { "example.com": { theme: "light" }, "other.com": { a: "1" } },
  sessionStorage: {},
  indexedDB: {},
};

const pagesRead = (counts: Partial<PageCounts> = { ok: 1 }): PagesStorage => ({
  data: pageData,
  pages: { ...emptyPageCounts(), ...counts },
});

function sources(overrides: Partial<SessionDataSources> = {}): SessionDataSources {
  return {
    cookies: async () => [cookie],
    disk: async () => disk,
    pages: async () => pagesRead(),
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("settleWithin", () => {
  it("returns the value when work finishes in time", async () => {
    await expect(settleWithin(async () => 42, 1_000)).resolves.toMatchObject({
      status: "ok",
      value: 42,
    });
  });

  it("reports a synchronous throw as a failure instead of rejecting", async () => {
    const outcome = await settleWithin(() => {
      throw new Error("boom");
    }, 1_000);

    expect(outcome).toMatchObject({ status: "failed", error: "boom" });
  });

  it("gives up on work that never settles", async () => {
    vi.useFakeTimers();
    const pending = settleWithin(never, 500);

    await vi.advanceTimersByTimeAsync(500);

    await expect(pending).resolves.toMatchObject({ status: "timed_out" });
  });

  it("clears its timer when work finishes first", async () => {
    vi.useFakeTimers();
    await settleWithin(async () => "done", 500);

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("mergePageStorage", () => {
  it("merges storage across pages and counts each outcome", () => {
    const empty = { localStorage: {}, sessionStorage: {}, indexedDB: {} };

    const merged = mergePageStorage(
      [
        { data: { ...empty, localStorage: { "a.com": { x: "1" } } }, outcome: "ok" },
        { data: { ...empty, localStorage: { "a.com": { y: "2" } } }, outcome: "ok" },
        { data: empty, outcome: "gone" },
        { data: empty, outcome: "timed_out" },
      ],
      1,
    );

    expect(merged.data.localStorage).toEqual({ "a.com": { x: "1", y: "2" } });
    expect(merged.pages).toEqual({ ok: 2, gone: 1, failed: 0, timed_out: 1, crashed: 1 });
  });

  it("matches reference quadratic spread semantics without mutating caller inputs", () => {
    const page1 = {
      outcome: "ok" as const,
      data: {
        localStorage: { "a.com": { a: "1", b: "2" }, "only1.com": { k: "v" } },
        sessionStorage: { "a.com": { s1: "x" } },
        indexedDB: {
          "a.com": [{ id: 1, name: "db1", data: [{ id: 1, name: "s", records: [] }] }],
        },
      },
    };
    const page2 = {
      outcome: "ok" as const,
      data: {
        localStorage: { "a.com": { b: "override", c: "3" } },
        sessionStorage: { "a.com": { s2: "y" } },
        indexedDB: {
          "a.com": [{ id: 2, name: "db2", data: [] }],
        },
      },
    };
    const page3 = {
      outcome: "failed" as const,
      data: {
        localStorage: { "a.com": { d: "4" } },
        sessionStorage: { "a.com": { s1: "z" } },
        indexedDB: { "a.com": [] },
      },
    };

    const snapshot = JSON.stringify([page1, page2, page3]);
    const merged = mergePageStorage([page1, page2, page3], 2);

    expect(merged.data.localStorage).toEqual({
      "a.com": { a: "1", b: "override", c: "3", d: "4" },
      "only1.com": { k: "v" },
    });
    expect(Object.keys(merged.data.localStorage!["a.com"])).toEqual(["a", "b", "c", "d"]);
    expect(merged.data.sessionStorage).toEqual({ "a.com": { s1: "z", s2: "y" } });
    expect(merged.data.indexedDB).toEqual({
      "a.com": [
        { id: 1, name: "db1", data: [{ id: 1, name: "s", records: [] }] },
        { id: 2, name: "db2", data: [] },
      ],
    });
    expect(merged.pages).toEqual({ ok: 2, gone: 0, failed: 1, timed_out: 0, crashed: 2 });

    // Mutating merged result must not affect inputs, and inputs remain unchanged.
    expect(JSON.stringify([page1, page2, page3])).toBe(snapshot);
    merged.data.localStorage!["a.com"].a = "mutated";
    merged.data.indexedDB!["a.com"].push({ id: 3, name: "db3", data: [] });
    expect(page1.data.localStorage["a.com"].a).toBe("1");
    expect(page1.data.indexedDB["a.com"]).toHaveLength(1);
  });

  it("preserves __proto__ as an own data property and handles prototype-key domains safely", () => {
    const protoRecord = JSON.parse('{"__proto__":"p1","a":"1"}') as Record<string, string>;
    const protoRecord2 = JSON.parse('{"__proto__":"p2","b":"2"}') as Record<string, string>;
    const nullProtoDomains: Record<string, Record<string, string>> = Object.create(null);
    nullProtoDomains["toString"] = { x: "1" };

    const merged = mergePageStorage([
      {
        data: { localStorage: { "a.com": protoRecord }, sessionStorage: {}, indexedDB: {} },
        outcome: "ok",
      },
      {
        data: { localStorage: { "a.com": protoRecord2 }, sessionStorage: {}, indexedDB: {} },
        outcome: "ok",
      },
      {
        data: { localStorage: nullProtoDomains, sessionStorage: {}, indexedDB: {} },
        outcome: "ok",
      },
    ]);

    const aRec = merged.data.localStorage!["a.com"];
    expect(Object.hasOwn(aRec, "__proto__")).toBe(true);
    expect(aRec["__proto__"]).toBe("p2");
    expect(Object.getPrototypeOf(aRec)).toBe(Object.prototype);
    expect(aRec.a).toBe("1");
    expect(aRec.b).toBe("2");
    expect(Object.hasOwn(merged.data.localStorage!, "toString")).toBe(true);
    expect((merged.data.localStorage as Record<string, Record<string, string>>).toString).toEqual({
      x: "1",
    });
  });

  it("falls back safely when Object.prototype has an enumerable property", () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.__steelSessionTestPolluted = "bad";
    try {
      const merged = mergePageStorage([
        {
          data: { localStorage: { "a.com": { k: "v" } }, sessionStorage: {}, indexedDB: {} },
          outcome: "ok",
        },
      ]);
      expect(merged.data.localStorage).toEqual({ "a.com": { k: "v" } });
    } finally {
      delete proto.__steelSessionTestPolluted;
    }
  });

  it("handles undefined optional storage maps and empty indexedDB arrays cleanly", () => {
    const merged = mergePageStorage([
      { data: { localStorage: { "a.com": { k: "1" } } } as unknown as SessionData, outcome: "ok" },
      {
        data: { sessionStorage: { "b.com": { s: "2" } } } as unknown as SessionData,
        outcome: "ok",
      },
    ]);
    expect(merged.data).toEqual({
      localStorage: { "a.com": { k: "1" } },
      sessionStorage: { "b.com": { s: "2" } },
      indexedDB: {},
    });
  });
});

describe("collectSessionData", () => {
  it("merges every source, with live page storage winning over disk", async () => {
    const log = logger();

    const result = await collectSessionData(sources(), log, 1_000);

    expect(result).toEqual({
      cookies: [cookie],
      localStorage: {
        "example.com": { theme: "light" },
        "other.com": { a: "1" },
      },
      sessionStorage: { "example.com": { step: "1" } },
      indexedDB: {},
    });
    expect(log.info).toHaveBeenCalledWith(
      expect.stringMatching(/^\[CDPService\] Session data dumped successfully: cookies=ok/),
    );
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("keeps disk and page storage when the cookie read hangs", async () => {
    vi.useFakeTimers();
    const log = logger();

    const pending = collectSessionData(sources({ cookies: never }), log, 20_000);
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await pending;

    expect(result.cookies).toBeUndefined();
    expect(result.localStorage).toEqual({
      "example.com": { theme: "light" },
      "other.com": { a: "1" },
    });
    expect(result.sessionStorage).toEqual({ "example.com": { step: "1" } });
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("dumped partially: cookies=timed_out("),
    );
  });

  it("keeps cookies and page storage when the disk read hangs", async () => {
    vi.useFakeTimers();
    const log = logger();

    const pending = collectSessionData(sources({ disk: never }), log, 20_000);
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await pending;

    expect(result.cookies).toEqual([cookie]);
    expect(result.localStorage).toEqual(pageData.localStorage);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("disk=timed_out("));
  });

  it("finishes by the deadline even when every source hangs", async () => {
    vi.useFakeTimers();
    const log = logger();

    const pending = collectSessionData({ cookies: never, disk: never, pages: never }, log, 20_000);
    await vi.advanceTimersByTimeAsync(20_000);

    await expect(pending).resolves.toEqual({
      localStorage: {},
      sessionStorage: {},
      indexedDB: {},
    });
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringMatching(/cookies=timed_out\(.*disk=timed_out\(.*pages=timed_out\(/),
    );
  });

  it("keeps storage when the cookie read fails because the browser is gone", async () => {
    const log = logger();

    const result = await collectSessionData(
      sources({
        cookies: async () => {
          throw new Error("Protocol error (Target.attachToTarget): No target with given id found");
        },
      }),
      log,
      1_000,
    );

    expect(result.cookies).toBeUndefined();
    expect(result.sessionStorage).toEqual({ "example.com": { step: "1" } });
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("cookies=failed("));
  });

  it("reports the save as partial when a page closed before it was read", async () => {
    const log = logger();

    await collectSessionData(
      sources({ pages: async () => pagesRead({ ok: 1, gone: 1 }) }),
      log,
      1_000,
    );

    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringMatching(/dumped partially: .*pages=ok\(\d+ms; ok=1 gone=1\)$/),
    );
  });

  it("reports the save as partial when a page timed out or had crashed", async () => {
    const log = logger();

    await collectSessionData(
      sources({ pages: async () => pagesRead({ timed_out: 1, crashed: 2 }) }),
      log,
      1_000,
    );

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("timed_out=1 crashed=2"));
  });

  it("counts a session with no web pages as complete", async () => {
    const log = logger();

    await collectSessionData(sources({ pages: async () => mergePageStorage([]) }), log, 1_000);

    expect(log.info).toHaveBeenCalledWith(expect.stringMatching(/pages=ok\(\d+ms\)$/));
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("never logs storage or cookie values", async () => {
    vi.useFakeTimers();
    const log = logger();

    const pending = collectSessionData(sources({ disk: never }), log, 100);
    await vi.advanceTimersByTimeAsync(100);
    await pending;

    const logged = JSON.stringify([log.info.mock.calls, log.warn.mock.calls]);
    expect(logged).not.toContain("fixture");
    expect(logged).not.toContain("light");
  });
});
