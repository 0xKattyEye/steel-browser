import Fastify from "fastify";
import { describe, expect, test } from "vitest";
import customBodyParser from "./custom-body-parser.js";

describe("custom body parser", () => {
  test("answers invalid JSON with 400", async () => {
    const app = Fastify();
    await app.register(customBodyParser);
    app.post("/echo", async (request) => request.body);

    const invalid = await app.inject({
      method: "POST",
      url: "/echo",
      headers: { "content-type": "application/json" },
      payload: "{bad",
    });
    const valid = await app.inject({
      method: "POST",
      url: "/echo",
      headers: { "content-type": "application/json" },
      payload: '{"ok":true}',
    });

    expect(invalid.statusCode).toBe(400);
    expect(valid.json()).toEqual({ ok: true });
    await app.close();
  });

  test("skips JSON parsing on session release endpoints", async () => {
    const app = Fastify();
    await app.register(customBodyParser);
    app.post("/v1/sessions/release", async (request) => ({ body: request.body }));
    app.post("/v1/sessions/:sessionId/release", async (request) => ({
      id: (request.params as { sessionId: string }).sessionId,
      body: request.body,
    }));
    app.post("/sessions/release", async (request) => ({ body: request.body }));
    app.post("/sessions/:sessionId/release", async (request) => ({
      id: (request.params as { sessionId: string }).sessionId,
      body: request.body,
    }));

    for (const url of [
      "/v1/sessions/release",
      "/v1/sessions/release?force=true",
      "/v1/sessions/sess-123/release",
      "/v1/sessions/sess-123/release?reason=done",
      "/sessions/release",
      "/sessions/sess-123/release",
    ]) {
      const response = await app.inject({
        method: "POST",
        url,
        headers: { "content-type": "application/json" },
        payload: "",
      });
      expect(response.statusCode, url).toBe(200);
      expect(response.json().body, url).toBeNull();
    }

    await app.close();
  });

  test("parses JSON and rejects invalid payloads on non-release routes containing '/release'", async () => {
    const app = Fastify();
    await app.register(customBodyParser);
    app.post("/v1/sessions", async (request) => request.body);
    app.post("/v1/sessions/:sessionId", async (request) => request.body);
    app.post("/v1/sessions/release-status", async (request) => request.body);
    app.post("/v1/sessions/release/audit", async (request) => request.body);
    app.post("/release", async (request) => request.body);

    for (const url of [
      "/v1/sessions?redirect=/release",
      "/v1/sessions/sess-123?next=/release",
      "/v1/sessions/release-status",
      "/v1/sessions/release/audit",
      "/release",
    ]) {
      const valid = await app.inject({
        method: "POST",
        url,
        headers: { "content-type": "application/json" },
        payload: '{"ok":true}',
      });
      expect(valid.statusCode, `valid ${url}`).toBe(200);
      expect(valid.json(), `valid body ${url}`).toEqual({ ok: true });

      const invalid = await app.inject({
        method: "POST",
        url,
        headers: { "content-type": "application/json" },
        payload: "{bad",
      });
      expect(invalid.statusCode, `invalid ${url}`).toBe(400);
    }

    await app.close();
  });
});
