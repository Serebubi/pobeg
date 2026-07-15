import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { startWebServer } from "../../src/processes/web/start-web-server.js";

const servers: { close(): Promise<void> }[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.close()));
});

describe("web process", () => {
  it("starts an HTTP listener and serves health", async () => {
    const dependency = { check: vi.fn().mockResolvedValue(undefined) };
    const server = await startWebServer({
      dependency,
      environment: { host: "127.0.0.1", port: 0 },
    });
    servers.push(server);
    const address = server.server.address() as AddressInfo;

    const response = await fetch(`http://127.0.0.1:${String(address.port)}/health`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ service: "web", status: "ok" });
  });
});
