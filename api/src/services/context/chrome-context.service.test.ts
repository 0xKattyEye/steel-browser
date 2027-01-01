import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ChromeLocalStorageReader } from "../leveldb/localstorage.js";
import { ChromeSessionStorageReader } from "../leveldb/sessionstorage.js";
import { ChromeContextService } from "./chrome-context.service.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockLogger(): FastifyBaseLogger {
  return {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn().mockReturnThis(),
  } as unknown as FastifyBaseLogger;
}

describe("ChromeContextService", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("does not repopulate cache with stale data when an in-flight extraction resolves after invalidate()", async () => {
    const firstRead = createDeferred<Record<string, Record<string, string>>>();
    const readLocal = vi
      .spyOn(ChromeLocalStorageReader, "readLocalStorage")
      .mockImplementationOnce(() => firstRead.promise)
      .mockResolvedValueOnce({ "https://example.com": { token: "fresh" } });
    vi.spyOn(ChromeSessionStorageReader, "readSessionStorage").mockResolvedValue({});

    const service = new ChromeContextService(createMockLogger());

    const stalePromise = service.getSessionData("/tmp/profile-1");
    service.invalidate();

    firstRead.resolve({ "https://example.com": { token: "stale" } });
    await expect(stalePromise).resolves.toEqual({
      localStorage: { "https://example.com": { token: "stale" } },
    });

    // Subsequent call must extract fresh data rather than seeing the stale in-flight writeback
    const fresh = await service.getSessionData("/tmp/profile-1");
    expect(fresh).toEqual({
      localStorage: { "https://example.com": { token: "fresh" } },
    });
    expect(readLocal).toHaveBeenCalledTimes(2);
  });

  test("starts a new extraction instead of reusing an in-flight promise started before invalidate()", async () => {
    const staleRead = createDeferred<Record<string, Record<string, string>>>();
    const freshRead = createDeferred<Record<string, Record<string, string>>>();

    vi.spyOn(ChromeLocalStorageReader, "readLocalStorage")
      .mockImplementationOnce(() => staleRead.promise)
      .mockImplementationOnce(() => freshRead.promise);
    vi.spyOn(ChromeSessionStorageReader, "readSessionStorage").mockResolvedValue({});

    const service = new ChromeContextService(createMockLogger());

    const beforeInvalidate = service.getSessionData("/tmp/profile-2");
    service.invalidate();
    const afterInvalidate = service.getSessionData("/tmp/profile-2");

    freshRead.resolve({ "https://example.com": { state: "new" } });
    staleRead.resolve({ "https://example.com": { state: "old" } });

    await expect(beforeInvalidate).resolves.toEqual({
      localStorage: { "https://example.com": { state: "old" } },
    });
    await expect(afterInvalidate).resolves.toEqual({
      localStorage: { "https://example.com": { state: "new" } },
    });

    // Cache should retain the post-invalidation result, not be overwritten by the late stale completion
    const cached = await service.getSessionData("/tmp/profile-2");
    expect(cached).toEqual({
      localStorage: { "https://example.com": { state: "new" } },
    });
  });

  test("deduplicates concurrent calls within the same generation and caches within TTL", async () => {
    const read = createDeferred<Record<string, Record<string, string>>>();
    const readLocal = vi
      .spyOn(ChromeLocalStorageReader, "readLocalStorage")
      .mockImplementationOnce(() => read.promise);
    vi.spyOn(ChromeSessionStorageReader, "readSessionStorage").mockResolvedValue({});

    const service = new ChromeContextService(createMockLogger());

    const p1 = service.getSessionData("/tmp/profile-3");
    const p2 = service.getSessionData("/tmp/profile-3");
    expect(readLocal).toHaveBeenCalledTimes(1);

    read.resolve({ "https://example.com": { k: "v" } });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ localStorage: { "https://example.com": { k: "v" } } });
    expect(r2).toEqual({ localStorage: { "https://example.com": { k: "v" } } });

    const p3 = await service.getSessionData("/tmp/profile-3");
    expect(p3).toEqual({
      localStorage: { "https://example.com": { k: "v" } },
    });
    expect(readLocal).toHaveBeenCalledTimes(1);
  });

  test("returns empty session data when userDataDir is omitted", async () => {
    const service = new ChromeContextService(createMockLogger());
    await expect(service.getSessionData()).resolves.toEqual({
      localStorage: {},
      sessionStorage: {},
      indexedDB: {},
      cookies: [],
    });
  });
});
