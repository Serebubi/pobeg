import { setTimeout as delay } from "node:timers/promises";

import pino from "pino";
import { describe, expect, it, vi } from "vitest";

import { runWorker } from "../../src/processes/worker/run-worker.js";

describe("worker process", () => {
  it("checks PostgreSQL, starts, and stops on abort", async () => {
    const check = vi.fn().mockResolvedValue(undefined);
    const abortController = new AbortController();
    const logger = pino({ enabled: false });

    const worker = runWorker({
      dependency: { check },
      logger,
      signal: abortController.signal,
    });
    await vi.waitFor(() => {
      expect(check).toHaveBeenCalledOnce();
    });
    await expect(Promise.race([worker.then(() => "stopped"), delay(25, "running")])).resolves.toBe(
      "running",
    );
    abortController.abort();

    await expect(worker).resolves.toBeUndefined();
  });

  it("does not start when PostgreSQL is unavailable", async () => {
    const abortController = new AbortController();
    const expectedError = new Error("database unavailable");

    await expect(
      runWorker({
        dependency: { check: vi.fn().mockRejectedValue(expectedError) },
        logger: pino({ enabled: false }),
        signal: abortController.signal,
      }),
    ).rejects.toBe(expectedError);
  });
});
