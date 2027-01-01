import { EventEmitter } from "node:events";
import type { CDPSession, Protocol } from "puppeteer-core";
import { TargetType } from "puppeteer-core";
import { describe, expect, test, vi } from "vitest";
import { BrowserEventType } from "../../../types/index.js";
import type { BrowserLogger } from "./browser-logger.js";
import { attachNetworkEvents } from "./network-events.js";

const MAX_BODY_SIZE = 1_048_576;

function createMockSession() {
  const emitter = new EventEmitter();
  const send = vi.fn();
  return Object.assign(emitter, { send }) as unknown as CDPSession & {
    send: ReturnType<typeof vi.fn>;
  };
}

function createMockLogger() {
  const record = vi.fn();
  return {
    record,
    logger: {
      record,
      resetContext: vi.fn(),
      setContext: vi.fn(),
      getContext: vi.fn(() => ({})),
    } as unknown as BrowserLogger,
  };
}

function emitResponse(
  session: CDPSession,
  requestId: string,
  mimeType: string,
  encodedDataLength = 128,
) {
  const url = `https://example.com/${requestId}`;
  session.emit("Network.requestWillBeSent", {
    requestId,
    request: { method: "GET", url },
    type: "Fetch",
  } as Protocol.Network.RequestWillBeSentEvent);

  session.emit("Network.responseReceived", {
    requestId,
    response: {
      status: 200,
      url,
      mimeType,
    },
  } as Protocol.Network.ResponseReceivedEvent);

  session.emit("Network.loadingFinished", {
    requestId,
    encodedDataLength,
  } as Protocol.Network.LoadingFinishedEvent);
}

describe("attachNetworkEvents", () => {
  test("logs response bodies for RFC 6838 +json, +xml, and JavaScript MIME types", async () => {
    const mimes = [
      "application/problem+json",
      "application/vnd.api+json; charset=utf-8",
      "application/ld+json",
      "application/atom+xml",
      "application/rss+xml; charset=UTF-8",
      "application/soap+xml",
      "image/svg+xml",
      "application/javascript",
      "application/ecmascript",
    ];

    const session = createMockSession();
    const { logger, record } = createMockLogger();
    for (let i = 0; i < mimes.length; i++) {
      session.send.mockResolvedValueOnce({
        body: `body-${i}`,
        base64Encoded: false,
      });
    }

    attachNetworkEvents(session, logger, "page-1", TargetType.PAGE, {
      dangerouslyLogRequestDetails: true,
    });

    mimes.forEach((mime, i) => emitResponse(session, `req-${i}`, mime));

    await vi.waitFor(() => {
      expect(session.send).toHaveBeenCalledTimes(mimes.length);
      const bodyEvents = record.mock.calls.filter(
        ([event]) => event.type === BrowserEventType.ResponseBody,
      );
      expect(bodyEvents).toHaveLength(mimes.length);
    });
  });

  test("ignores binary and non-matching prefix MIME types", () => {
    const mimes = [
      "image/png",
      "application/octet-stream",
      "application/jsonp",
      "application/xml-binary",
    ];

    const session = createMockSession();
    const { logger } = createMockLogger();

    attachNetworkEvents(session, logger, "page-1", TargetType.PAGE, {
      dangerouslyLogRequestDetails: true,
    });

    mimes.forEach((mime, i) => emitResponse(session, `req-bin-${i}`, mime));

    expect(session.send).not.toHaveBeenCalled();
  });

  test("drops decompressed text bodies that exceed MAX_BODY_SIZE", async () => {
    const session = createMockSession();
    const { logger, record } = createMockLogger();
    const oversized = "a".repeat(MAX_BODY_SIZE + 1);
    session.send.mockResolvedValueOnce({
      body: oversized,
      base64Encoded: false,
    });

    attachNetworkEvents(session, logger, "page-1", TargetType.PAGE, {
      dangerouslyLogRequestDetails: true,
    });

    // Compressed transfer size is well below MAX_BODY_SIZE
    emitResponse(session, "req-gzip", "application/json", 2048);

    await vi.waitFor(() => {
      expect(session.send).toHaveBeenCalledWith("Network.getResponseBody", {
        requestId: "req-gzip",
      });
    });
    await Promise.resolve();

    const bodyEvents = record.mock.calls.filter(
      ([event]) => event.type === BrowserEventType.ResponseBody,
    );
    expect(bodyEvents).toHaveLength(0);
  });

  test("enforces MAX_BODY_SIZE on decoded UTF-8 and base64 bodies while keeping exact-limit bodies", async () => {
    const session = createMockSession();
    const { logger, record } = createMockLogger();

    // 400,000 3-byte UTF-8 chars => 400,000 JS code units (< 1MB), but 1,200,000 UTF-8 bytes (> 1MB)
    const oversizedUtf8 = "中".repeat(400_000);
    const oversizedBase64 = Buffer.alloc(MAX_BODY_SIZE + 1, 0x61).toString("base64");
    const exactBase64 = Buffer.alloc(MAX_BODY_SIZE, 0x61).toString("base64");

    session.send
      .mockResolvedValueOnce({ body: oversizedUtf8, base64Encoded: false })
      .mockResolvedValueOnce({ body: oversizedBase64, base64Encoded: true })
      .mockResolvedValueOnce({ body: exactBase64, base64Encoded: true });

    attachNetworkEvents(session, logger, "page-1", TargetType.PAGE, {
      dangerouslyLogRequestDetails: true,
    });

    emitResponse(session, "req-utf8", "text/plain", 1024);
    emitResponse(session, "req-b64-over", "text/plain", 1024);
    emitResponse(session, "req-b64-exact", "text/plain", 1024);

    await vi.waitFor(() => {
      expect(session.send).toHaveBeenCalledTimes(3);
    });
    await vi.waitFor(() => {
      const bodyEvents = record.mock.calls.filter(
        ([event]) => event.type === BrowserEventType.ResponseBody,
      );
      expect(bodyEvents).toHaveLength(1);
      expect(bodyEvents[0][0].responseBody).toEqual({
        requestId: "req-b64-exact",
        body: exactBase64,
        base64Encoded: true,
      });
    });
  });

  test("keeps standard text, JSON, and XML logging working and skips when dangerouslyLogRequestDetails is false", async () => {
    const session = createMockSession();
    const { logger, record } = createMockLogger();
    session.send.mockResolvedValueOnce({ body: '{"ok":true}', base64Encoded: false });

    attachNetworkEvents(session, logger, "page-1", TargetType.PAGE, {
      dangerouslyLogRequestDetails: true,
    });
    emitResponse(session, "req-json", "application/json; charset=utf-8", 64);

    await vi.waitFor(() => {
      const bodyEvents = record.mock.calls.filter(
        ([event]) => event.type === BrowserEventType.ResponseBody,
      );
      expect(bodyEvents).toHaveLength(1);
    });

    const disabledSession = createMockSession();
    const { logger: disabledLogger } = createMockLogger();
    attachNetworkEvents(disabledSession, disabledLogger, "page-1", TargetType.PAGE);
    emitResponse(disabledSession, "req-disabled", "application/json", 64);
    expect(disabledSession.send).not.toHaveBeenCalled();
  });
});
