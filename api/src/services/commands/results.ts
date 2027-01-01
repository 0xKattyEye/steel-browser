import { CommandError, type CommandEffect } from "./errors.js";
import type { CommandResult, ErrorInfo } from "./records.js";

const MAX_TIMEOUT_MS = 2_147_483_647;

export function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  if (Number.isNaN(ms) || ms <= 0) {
    void promise.catch(() => undefined);
    return Promise.resolve(undefined);
  }
  if (!Number.isFinite(ms)) {
    return promise;
  }
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const timeout = new Promise<undefined>((resolve) => {
    if (ms <= MAX_TIMEOUT_MS) {
      timer = setTimeout(resolve, ms, undefined);
      return;
    }
    const deadline = performance.now() + ms;
    const schedule = () => {
      if (stopped) return;
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        resolve(undefined);
        return;
      }
      timer = setTimeout(schedule, Math.min(remaining, MAX_TIMEOUT_MS));
    };
    schedule();
  });
  return Promise.race([promise, timeout]).finally(() => {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

export function combine(results: { effect: CommandEffect }[]): CommandEffect {
  if (results.some((result) => result.effect === "unknown")) {
    return "unknown";
  }
  return results.some((result) => result.effect === "applied") ? "applied" : "none";
}

export function errorInfo(error: unknown): ErrorInfo {
  if (error instanceof CommandError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.reason ? { reason: error.reason } : {}),
    };
  }
  return { code: "internal_error", message: (error as Error).message ?? String(error) };
}

export function failed(error: unknown, effectOnCrash: CommandEffect): CommandResult {
  return {
    ok: false,
    effect: error instanceof CommandError ? error.effect : effectOnCrash,
    error: errorInfo(error),
  };
}

export function navigationError(error: unknown, url: string, timeoutMs: number): CommandError {
  if (error instanceof CommandError) {
    return error;
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return new CommandError(
      "timeout",
      `${url} did not finish loading within ${timeoutMs / 1000} seconds.`,
      "navigation",
      "unknown",
    );
  }
  const message = (error as Error).message ?? String(error);
  const net = message.match(/net::(ERR_[A-Z_]+)/)?.[1];
  return new CommandError(
    "navigation_failed",
    `Navigation to ${url} failed: ${net ?? message}`,
    net,
    net ? "applied" : "unknown",
  );
}
