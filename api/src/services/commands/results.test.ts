import { afterEach, describe, expect, test, vi } from "vitest";
import { within } from "./results.js";

function trackUnhandledRejections() {
  const reasons: unknown[] = [];
  const handler = (reason: unknown) => {
    reasons.push(reason);
  };
  process.on("unhandledRejection", handler);
  return {
    reasons,
    stop: () => process.off("unhandledRejection", handler),
  };
}

describe("within", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("suppresses unhandled rejections when ms <= 0", async () => {
    const tracker = trackUnhandledRejections();
    try {
      await expect(
        within(Promise.reject(new Error("already rejected")), 0),
      ).resolves.toBeUndefined();

      let rejectLate!: (err: Error) => void;
      const late = new Promise<string>((_resolve, reject) => {
        rejectLate = reject;
      });

      await expect(within(late, -5)).resolves.toBeUndefined();
      rejectLate(new Error("late rejection"));

      // Give Node a full macrotask turn to surface any unhandledRejection
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(tracker.reasons).toEqual([]);
    } finally {
      tracker.stop();
    }
  });

  test("treats NaN timeout as immediate expiry without unhandled rejection", async () => {
    const tracker = trackUnhandledRejections();
    try {
      await expect(
        within(Promise.reject(new Error("rejected with NaN timeout")), Number.NaN),
      ).resolves.toBeUndefined();

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(tracker.reasons).toEqual([]);
    } finally {
      tracker.stop();
    }
  });

  test("does not trigger unhandledRejection when a timed-out promise rejects later", async () => {
    const tracker = trackUnhandledRejections();
    try {
      let rejectLate!: (err: Error) => void;
      const late = new Promise<string>((_resolve, reject) => {
        rejectLate = reject;
      });

      await expect(within(late, 10)).resolves.toBeUndefined();
      rejectLate(new Error("target closed after timeout"));

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(tracker.reasons).toEqual([]);
    } finally {
      tracker.stop();
    }
  });

  test("does not overflow 32-bit timer limit for Infinity or very large finite timeouts", async () => {
    const slow = new Promise<string>((resolve) => {
      setTimeout(() => resolve("finished"), 30);
    });
    await expect(within(slow, Number.POSITIVE_INFINITY)).resolves.toBe("finished");

    const slowLarge = new Promise<string>((resolve) => {
      setTimeout(() => resolve("finished-large"), 30);
    });
    await expect(within(slowLarge, 2_147_483_648)).resolves.toBe("finished-large");
  });

  test("resolves or rejects with the underlying promise before deadline and clears its timer", async () => {
    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");

    await expect(within(Promise.resolve("ok"), 5_000)).resolves.toBe("ok");
    expect(clearSpy).toHaveBeenCalled();

    await expect(within(Promise.reject(new Error("boom")), 5_000)).rejects.toThrow("boom");
    expect(vi.getTimerCount()).toBe(0);
  });
});
