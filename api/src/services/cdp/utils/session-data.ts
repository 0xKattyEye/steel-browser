import type { FastifyBaseLogger } from "fastify";
import type { CookieData, SessionData } from "../../context/types.js";
import type { PageStorage, PageStorageOutcome } from "../../../utils/context.js";

// Session end has 60s in total (managed-browser's endSession timeout) and still has
// to shut the browser down afterwards. Each source gets this long, all in parallel.
export const SESSION_DATA_TIMEOUT_MS = 20_000;

export type StepOutcome<T> =
  | { status: "ok"; value: T; ms: number }
  | { status: "failed"; error: string; ms: number }
  | { status: "timed_out"; ms: number };

export async function settleWithin<T>(
  work: () => Promise<T>,
  timeoutMs: number,
): Promise<StepOutcome<T>> {
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  let timer: NodeJS.Timeout | undefined;

  const attempt = (async () => work())().then(
    (value): StepOutcome<T> => ({ status: "ok", value, ms: elapsed() }),
    (err: unknown): StepOutcome<T> => ({
      status: "failed",
      error: err instanceof Error ? err.message : String(err),
      ms: elapsed(),
    }),
  );
  const deadline = new Promise<StepOutcome<T>>((resolve) => {
    timer = setTimeout(() => resolve({ status: "timed_out", ms: elapsed() }), timeoutMs);
  });

  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export type PageCounts = Record<PageStorageOutcome | "crashed", number>;

export interface PagesStorage {
  data: SessionData;
  pages: PageCounts;
}

export function emptyPageCounts(): PageCounts {
  return { ok: 0, gone: 0, failed: 0, timed_out: 0, crashed: 0 };
}

function hasEnumerableObjectProto(): boolean {
  for (const _ in Object.prototype) {
    return true;
  }
  return false;
}

function assignRecord(target: Record<string, string>, source: Record<string, string>): void {
  for (const key in source) {
    if (key === "__proto__") {
      Object.defineProperty(target, key, {
        value: source[key],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      target[key] = source[key];
    }
  }
}

export function mergePageStorage(results: PageStorage[], crashed = 0): PagesStorage {
  const localStorage: Record<string, Record<string, string>> = {};
  const sessionStorage: Record<string, Record<string, string>> = {};
  const indexedDB: NonNullable<SessionData["indexedDB"]> = {};
  const data: SessionData = { localStorage, sessionStorage, indexedDB };
  const pages = { ...emptyPageCounts(), crashed };
  const cleanProto = !hasEnumerableObjectProto();

  for (let r = 0; r < results.length; r++) {
    const { data: item, outcome } = results[r];
    pages[outcome]++;

    const itemLocal = item.localStorage;
    if (itemLocal) {
      for (const domain in itemLocal) {
        if (!cleanProto && !Object.hasOwn(itemLocal, domain)) {
          continue;
        }
        const source = itemLocal[domain];
        if (Object.hasOwn(localStorage, domain)) {
          assignRecord(localStorage[domain], source);
        } else {
          localStorage[domain] = { ...source };
        }
      }
    }

    const itemSession = item.sessionStorage;
    if (itemSession) {
      for (const domain in itemSession) {
        if (!cleanProto && !Object.hasOwn(itemSession, domain)) {
          continue;
        }
        const source = itemSession[domain];
        if (Object.hasOwn(sessionStorage, domain)) {
          assignRecord(sessionStorage[domain], source);
        } else {
          sessionStorage[domain] = { ...source };
        }
      }
    }

    const itemIdb = item.indexedDB;
    if (itemIdb) {
      for (const domain in itemIdb) {
        if (!cleanProto && !Object.hasOwn(itemIdb, domain)) {
          continue;
        }
        const entries = itemIdb[domain];
        if (Object.hasOwn(indexedDB, domain)) {
          const target = indexedDB[domain];
          for (let i = 0; i < entries.length; i++) {
            target.push(entries[i]);
          }
        } else {
          indexedDB[domain] = entries.slice();
        }
      }
    }
  }

  return { data, pages };
}

export interface SessionDataSources {
  cookies: () => Promise<CookieData[]>;
  disk: () => Promise<SessionData>;
  pages: () => Promise<PagesStorage>;
}

function summarize(name: string, outcome: StepOutcome<unknown>): string {
  if (outcome.status === "failed") return `${name}=failed(${outcome.ms}ms: ${outcome.error})`;
  return `${name}=${outcome.status}(${outcome.ms}ms)`;
}

function summarizePages(outcome: StepOutcome<PagesStorage>): string {
  if (outcome.status !== "ok") return summarize("pages", outcome);
  const counts = Object.entries(outcome.value.pages)
    .filter(([, count]) => count > 0)
    .map(([key, count]) => `${key}=${count}`)
    .join(" ");
  return `pages=ok(${outcome.ms}ms${counts ? `; ${counts}` : ""})`;
}

function pagesComplete(outcome: StepOutcome<PagesStorage>): boolean {
  if (outcome.status !== "ok") return false;
  const { gone, failed, timed_out, crashed } = outcome.value.pages;
  return gone + failed + timed_out + crashed === 0;
}

function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function mergeDomainMaps<T>(
  diskMap: Record<string, T> | undefined,
  pageMap: Record<string, T> | undefined,
): Record<string, T> {
  if (!diskMap && !pageMap) {
    return {};
  }
  if (!pageMap) {
    return { ...diskMap };
  }
  if (!diskMap) {
    return { ...pageMap };
  }
  const merged: Record<string, T> = {};
  const cleanProto = !hasEnumerableObjectProto();
  for (const domain in diskMap) {
    if (cleanProto || Object.hasOwn(diskMap, domain)) {
      setOwn(merged, domain, diskMap[domain]);
    }
  }
  for (const domain in pageMap) {
    if (cleanProto || Object.hasOwn(pageMap, domain)) {
      setOwn(merged, domain, pageMap[domain]);
    }
  }
  return merged;
}

// Live page storage wins over disk because Chrome writes localStorage to disk lazily.
export async function collectSessionData(
  sources: SessionDataSources,
  logger: FastifyBaseLogger,
  timeoutMs: number = SESSION_DATA_TIMEOUT_MS,
): Promise<SessionData> {
  const [cookies, disk, pages] = await Promise.all([
    settleWithin(sources.cookies, timeoutMs),
    settleWithin(sources.disk, timeoutMs),
    settleWithin(sources.pages, timeoutMs),
  ]);

  const fromDisk = disk.status === "ok" ? disk.value : {};
  const fromPages = pages.status === "ok" ? pages.value.data : {};

  const result: SessionData = {
    localStorage: mergeDomainMaps(fromDisk.localStorage, fromPages.localStorage),
    sessionStorage: mergeDomainMaps(fromDisk.sessionStorage, fromPages.sessionStorage),
    indexedDB: mergeDomainMaps(fromDisk.indexedDB, fromPages.indexedDB),
  };
  if (cookies.status === "ok") result.cookies = cookies.value;

  const steps = [
    summarize("cookies", cookies),
    summarize("disk", disk),
    summarizePages(pages),
  ].join(" ");

  if (cookies.status === "ok" && disk.status === "ok" && pagesComplete(pages)) {
    logger.info(`[CDPService] Session data dumped successfully: ${steps}`);
  } else {
    logger.warn(`[CDPService] Session data dumped partially: ${steps}`);
  }

  return result;
}
