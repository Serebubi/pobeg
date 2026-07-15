import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { loadDatabaseUrl, loadEnvironment } from "../../src/config/environment.js";
import { testEnvironment, validEnvironmentSource } from "../fixtures/environment.js";

describe("loadEnvironment", () => {
  it("loads and normalizes the required environment", () => {
    expect(loadEnvironment(validEnvironmentSource)).toEqual(testEnvironment);
  });

  it("rejects missing required values without echoing their contents", () => {
    const source = { ...validEnvironmentSource, BOT_TOKEN: "" };

    expect(() => loadEnvironment(source)).toThrow("Missing required environment variable");
    expect(() => loadEnvironment(source)).not.toThrow(/test-bot-token/u);
  });

  it("requires HTTPS for production webhook URLs", () => {
    const source = { ...validEnvironmentSource, NODE_ENV: "production" };

    expect(() => loadEnvironment(source)).toThrow("must use HTTPS");
  });

  it("rejects placeholder secrets in production without echoing them", () => {
    const source = {
      ...validEnvironmentSource,
      BOT_TOKEN: "replace-with-a-production-bot-token",
      NODE_ENV: "production",
      WEBHOOK_BASE_URL: "https://game.example.test",
    };

    expect(() => loadEnvironment(source)).toThrow("must not use placeholder");
    expect(() => loadEnvironment(source)).not.toThrow(/replace-with-a-production-bot-token/u);
  });

  it("accepts every valid TCP port", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 65_535 }), (port) => {
        const source = { ...validEnvironmentSource, PORT: String(port) };
        expect(loadEnvironment(source).port).toBe(port);
      }),
    );
  });

  it("rejects ports outside the valid integer range", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.integer({ max: 0 }), fc.integer({ min: 65_536 }), fc.double({ noNaN: true })),
        (port) => {
          const source = { ...validEnvironmentSource, PORT: String(port) };
          expect(() => loadEnvironment(source)).toThrow("PORT must be an integer");
        },
      ),
    );
  });
});

describe("loadDatabaseUrl", () => {
  it("accepts PostgreSQL URLs", () => {
    expect(loadDatabaseUrl(validEnvironmentSource)).toBe(
      "postgresql://test:test@127.0.0.1:5432/test",
    );
  });

  it("rejects non-PostgreSQL URLs", () => {
    const source = { ...validEnvironmentSource, DATABASE_URL: "https://example.com" };

    expect(() => loadDatabaseUrl(source)).toThrow("Invalid protocol");
  });
});
