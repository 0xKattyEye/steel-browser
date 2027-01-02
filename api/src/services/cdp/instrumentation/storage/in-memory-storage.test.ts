import { TargetType } from "puppeteer-core";
import { describe, expect, it } from "vitest";
import { InMemoryStorage } from "./in-memory-storage.js";
import { BrowserEventType } from "../../../../types/enums.js";
import type { BrowserEventUnion, ConsoleEvent, RequestEvent } from "../types.js";

function makeConsoleEvent(timestamp: string, text: string, pageId = "page-1"): ConsoleEvent {
  return {
    type: BrowserEventType.Console,
    timestamp,
    pageId,
    targetType: TargetType.PAGE,
    console: { level: "log", text },
  };
}

describe("InMemoryStorage", () => {
  it("rejects negative or non-integer maxEvents values", () => {
    expect(() => new InMemoryStorage(-1)).toThrow(RangeError);
    expect(() => new InMemoryStorage(1.5)).toThrow(RangeError);
    expect(() => new InMemoryStorage(Number.NaN)).toThrow(RangeError);
    expect(() => new InMemoryStorage(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });

  it("retains zero events when maxEvents is 0", async () => {
    const storage = new InMemoryStorage(0);
    await storage.write(makeConsoleEvent("2027-01-01T00:00:01.000Z", "first"), {
      sessionId: "s1",
    });
    await storage.writeBatch([
      {
        event: makeConsoleEvent("2027-01-01T00:00:02.000Z", "second"),
        context: { sessionId: "s1" },
      },
    ]);

    const queryResult = await storage.query({});
    expect(queryResult.events).toEqual([]);
    expect(queryResult.total).toBe(0);
    expect(queryResult.hasMore).toBe(false);

    const stats = await storage.getStats();
    expect(stats.totalEvents).toBe(0);
    expect(stats.oldestEvent).toBeNull();
    expect(stats.newestEvent).toBeNull();
  });

  it("preserves event fields over overlapping context fields in query results", async () => {
    const storage = new InMemoryStorage(10);
    const event: RequestEvent = {
      type: BrowserEventType.Request,
      timestamp: "2027-01-01T00:00:05.000Z",
      pageId: "event-page",
      targetType: TargetType.PAGE,
      request: { method: "GET", url: "https://example.com" },
    };

    await storage.write(event, {
      sessionId: "session-1",
      orgId: "org-1",
      type: "wrong-type",
      pageId: "context-page",
      targetType: TargetType.SERVICE_WORKER,
      timestamp: "1999-01-01T00:00:00.000Z",
    });

    const result = await storage.query({ pageId: "event-page", targetType: TargetType.PAGE });
    expect(result.total).toBe(1);
    expect(result.events).toEqual([
      {
        sessionId: "session-1",
        orgId: "org-1",
        type: BrowserEventType.Request,
        timestamp: "2027-01-01T00:00:05.000Z",
        pageId: "event-page",
        targetType: TargetType.PAGE,
        request: { method: "GET", url: "https://example.com" },
      },
    ]);
  });

  it("computes oldestEvent and newestEvent without overflowing the call stack on large stores", async () => {
    const count = 200_000;
    const storage = new InMemoryStorage(count);
    const baseMs = Date.UTC(2027, 0, 1, 0, 0, 0);
    const oldestMs = baseMs;
    const newestMs = baseMs + count - 1;

    // Place the oldest and newest events near the front and fill the rest in between
    await storage.write(makeConsoleEvent(new Date(oldestMs).toISOString(), "oldest"), {});
    await storage.write(makeConsoleEvent(new Date(newestMs).toISOString(), "newest"), {});
    for (let i = 1; i < count - 1; i++) {
      const event: BrowserEventUnion = makeConsoleEvent(
        new Date(baseMs + i).toISOString(),
        `msg-${i}`,
      );
      await storage.write(event, {});
    }

    const stats = await storage.getStats();
    expect(stats.totalEvents).toBe(count);
    expect(stats.oldestEvent).toEqual(new Date(oldestMs));
    expect(stats.newestEvent).toEqual(new Date(newestMs));
  });

  it("trims to the newest events for positive maxEvents and ignores invalid timestamps in getStats", async () => {
    const storage = new InMemoryStorage(2);
    await storage.write(makeConsoleEvent("2027-01-01T00:00:01.000Z", "evicted"), {});
    await storage.write(makeConsoleEvent("2027-01-01T00:00:02.000Z", "kept-valid"), {});
    await storage.write(makeConsoleEvent("not-a-date", "kept-invalid"), {});

    const queryResult = await storage.query({});
    expect(queryResult.total).toBe(2);
    expect(queryResult.events.map((e) => e.timestamp)).toEqual(
      expect.arrayContaining(["2027-01-01T00:00:02.000Z", "not-a-date"]),
    );

    const stats = await storage.getStats();
    expect(stats.totalEvents).toBe(2);
    expect(stats.oldestEvent).toEqual(new Date("2027-01-01T00:00:02.000Z"));
    expect(stats.newestEvent).toEqual(new Date("2027-01-01T00:00:02.000Z"));
  });
});
