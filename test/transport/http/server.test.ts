import { describe, expect, it, vi } from "vitest";

import { ReadinessService } from "../../../src/application/health/readiness-service.js";
import { buildHttpServer } from "../../../src/transport/http/server.js";

describe("HTTP health endpoints", () => {
  it("answers liveness without checking external dependencies", async () => {
    const check = vi.fn().mockRejectedValue(new Error("database unavailable"));
    const server = buildHttpServer({ readiness: new ReadinessService({ check }) });

    const response = await server.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ service: "web", status: "ok" });
    expect(check).not.toHaveBeenCalled();
    await server.close();
  });

  it("answers readiness when PostgreSQL is reachable", async () => {
    const check = vi.fn().mockResolvedValue(undefined);
    const server = buildHttpServer({ readiness: new ReadinessService({ check }) });

    const response = await server.inject({ method: "GET", url: "/ready" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ service: "web", status: "ready" });
    await server.close();
  });

  it("returns 503 readiness without leaking an error", async () => {
    const check = vi.fn().mockRejectedValue(new Error("postgresql://secret@example.invalid/db"));
    const server = buildHttpServer({ readiness: new ReadinessService({ check }) });

    const response = await server.inject({ method: "GET", url: "/ready" });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ service: "web", status: "not_ready" });
    expect(response.body).not.toContain("secret");
    await server.close();
  });
});

describe("Telegram webhook", () => {
  it("rejects an invalid secret before invoking persistence", async () => {
    const handle = vi.fn().mockResolvedValue({ code: "APPLIED" });
    const server = buildHttpServer({
      readiness: new ReadinessService({ check: vi.fn().mockResolvedValue(undefined) }),
      telegram: { handler: { handle }, secret: "correct-secret" },
    });

    const response = await server.inject({
      headers: { "x-telegram-bot-api-secret-token": "wrong-secret" },
      method: "POST",
      payload: { message: { text: "/newgame" }, update_id: 7001 },
      url: "/telegram/webhook",
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ ok: false });
    expect(handle).not.toHaveBeenCalled();
    await server.close();
  });

  it("accepts an authenticated Telegram update", async () => {
    const handle = vi.fn().mockResolvedValue({ code: "IGNORED" });
    const server = buildHttpServer({
      readiness: new ReadinessService({ check: vi.fn().mockResolvedValue(undefined) }),
      telegram: { handler: { handle }, secret: "correct-secret" },
    });
    const update = { message: { text: "свободное сообщение" }, update_id: 7002 };

    const response = await server.inject({
      headers: { "x-telegram-bot-api-secret-token": "correct-secret" },
      method: "POST",
      payload: update,
      url: "/telegram/webhook",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(handle).toHaveBeenCalledWith(update);
    await server.close();
  });
});
