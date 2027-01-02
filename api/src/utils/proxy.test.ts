import { describe, expect, it, vi } from "vitest";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";

vi.mock("../env.js", () => ({ env: {} }));

import { ProxyServer } from "./proxy.js";

describe("ProxyServer close", () => {
  async function listen(server: net.Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return (server.address() as net.AddressInfo).port;
  }

  async function tunnel(proxyPort: number, target: string, size: number) {
    const req = http.request({
      host: "127.0.0.1",
      port: proxyPort,
      method: "CONNECT",
      path: target,
      agent: false,
    });
    req.end();
    const [, socket] = (await once(req, "connect")) as [http.IncomingMessage, net.Socket];
    socket.on("error", () => undefined);
    let echoed = 0;
    socket.on("data", (chunk: Buffer) => {
      echoed += chunk.length;
    });
    socket.write(Buffer.alloc(size));
    await vi.waitFor(() => expect(echoed).toBe(size), { timeout: 5_000 });
  }

  it("settles bytes for the connections it force-closes", async () => {
    const echo = net.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.pipe(socket);
    });
    const echoPort = await listen(echo);
    const upstream = http.createServer();
    upstream.on("connect", (_req, client) => {
      client.on("error", () => undefined);
      const target = net.connect(echoPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        target.pipe(client).pipe(target);
      });
      target.on("error", () => client.destroy());
    });
    const upstreamPort = await listen(upstream);
    const server = new ProxyServer(`http://user:pass@127.0.0.1:${upstreamPort}`);
    await server.listen();

    try {
      await tunnel(server.port, "example.com:443", 1_000);
      const stats = server.getConnectionStats(server.getConnectionIds()[0])!;
      expect(stats.trgRxBytes).toBeGreaterThan(1_000);

      await new Promise<void>((resolve, reject) => {
        setTimeout(() => server.close(true).then(resolve, reject), 0);
      });

      expect({ tx: server.txBytes, rx: server.rxBytes }).toEqual({
        tx: stats.trgTxBytes,
        rx: stats.trgRxBytes,
      });
    } finally {
      await server.close(true).catch(() => undefined);
      upstream.close();
      echo.close();
    }
  });

  it("resolves close when a connection in the registry is already destroyed", async () => {
    const upstream = http.createServer();
    const upstreamPort = await listen(upstream);
    const server = new ProxyServer(`http://user:pass@127.0.0.1:${upstreamPort}`);
    await server.listen();

    let closePromise: Promise<void> | undefined;
    try {
      const req = http.request({
        host: "127.0.0.1",
        port: server.port,
        method: "CONNECT",
        path: "example.com:443",
        agent: false,
      });
      req.end();
      const [, socket] = (await once(req, "connect")) as [http.IncomingMessage, net.Socket];
      socket.on("error", () => undefined);

      // Destroy a socket and wait until its close event has already fired,
      // then keep it in the registry alongside the live socket.
      const destroyedSocket = new net.Socket();
      const destroyedClosed = once(destroyedSocket, "close");
      destroyedSocket.destroy();
      await destroyedClosed;
      server.connections.set(Number.MAX_SAFE_INTEGER, destroyedSocket);

      closePromise = server.close(true);
      const outcome = await Promise.race([
        closePromise.then(() => "closed"),
        new Promise<string>((resolve) => setTimeout(() => resolve("timed_out"), 1_000)),
      ]);
      expect(outcome).toBe("closed");
    } finally {
      server.connections.clear();
      await server.close(true).catch(() => undefined);
      upstream.close();
    }
  });

  it("resolves close triggered re-entrantly from connectionClosed while settling remaining bytes", async () => {
    const echo = net.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.pipe(socket);
    });
    const echoPort = await listen(echo);
    const upstream = http.createServer();
    upstream.on("connect", (_req, client) => {
      client.on("error", () => undefined);
      const target = net.connect(echoPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        target.pipe(client).pipe(target);
      });
      target.on("error", () => client.destroy());
    });
    const upstreamPort = await listen(upstream);
    const server = new ProxyServer(`http://user:pass@127.0.0.1:${upstreamPort}`);
    await server.listen();

    try {
      const first = http.request({
        host: "127.0.0.1",
        port: server.port,
        method: "CONNECT",
        path: "one.example:443",
        agent: false,
      });
      first.end();
      const [, firstSocket] = (await once(first, "connect")) as [http.IncomingMessage, net.Socket];
      firstSocket.on("error", () => undefined);

      await tunnel(server.port, "two.example:443", 1_000);
      const ids = server.getConnectionIds();
      expect(ids).toHaveLength(2);
      const firstStats = server.getConnectionStats(ids[0])!;
      const secondStats = server.getConnectionStats(ids[1])!;
      expect(secondStats.trgRxBytes).toBeGreaterThan(1_000);

      let resolveClose!: () => void;
      let rejectClose!: (err: unknown) => void;
      const closeDone = new Promise<void>((resolve, reject) => {
        resolveClose = resolve;
        rejectClose = reject;
      });

      server.once("connectionClosed", () => {
        server.close(true).then(resolveClose, rejectClose);
      });

      firstSocket.destroy();

      const outcome = await Promise.race([
        closeDone.then(() => "closed"),
        new Promise<string>((resolve) => setTimeout(() => resolve("timed_out"), 1_000)),
      ]);
      expect(outcome).toBe("closed");
      expect(server.txBytes).toBe((firstStats.trgTxBytes ?? 0) + (secondStats.trgTxBytes ?? 0));
      expect(server.rxBytes).toBe((firstStats.trgRxBytes ?? 0) + (secondStats.trgRxBytes ?? 0));
    } finally {
      server.removeAllListeners("connectionClosed");
      server.connections.clear();
      await server.close(true).catch(() => undefined);
      upstream.close();
      echo.close();
    }
  });

  it("removes temporary close listeners if super.close rejects", async () => {
    const server = new ProxyServer("http://user:pass@127.0.0.1:1");
    const socket = new net.Socket();
    server.connections.set(1, socket);
    const baselineCloseListeners = socket.listenerCount("close");

    const superClose = vi
      .spyOn(Object.getPrototypeOf(Object.getPrototypeOf(server)), "close")
      .mockRejectedValueOnce(new Error("close failed"));

    try {
      await expect(server.close(false)).rejects.toThrow("close failed");
      expect(socket.listenerCount("close")).toBe(baselineCloseListeners);
    } finally {
      superClose.mockRestore();
      server.connections.clear();
      socket.destroy();
    }
  });
});
