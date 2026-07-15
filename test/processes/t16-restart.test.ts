import { describe, expect, it, vi } from "vitest";

import { DeliverOutbox, type OutboxRepository } from "../../src/application/outbox/index.js";
import { runWorker } from "../../src/processes/worker/run-worker.js";

describe("T16 restart and graceful shutdown", () => {
  it("finishes an in-flight processor before graceful shutdown resolves", async () => {
    let finish: () => void = () => undefined;
    const inFlight = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let markEntered: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const controller = new AbortController();
    const worker = runWorker({
      dependency: { check: () => Promise.resolve() },
      logger: { info: vi.fn(), error: vi.fn() } as never,
      pollIntervalMs: 1,
      processors: [
        {
          runOnce: async () => {
            markEntered();
            await inFlight;
            return 1;
          },
        },
      ],
      signal: controller.signal,
    });
    await entered;
    controller.abort();
    let stopped = false;
    void worker.then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(stopped).toBe(false);
    finish();
    await worker;
    expect(stopped).toBe(true);
  });

  it("delivers a committed pending outbox row after a fresh worker starts", async () => {
    let sentAt: Date | null = null;
    const row = {
      attempts: 1,
      audience: "public",
      dedupeKey: "restart:1",
      id: "outbox-1",
      leaseToken: "lease-1",
      matchId: "match-1",
      method: "sendMessage",
      payload: { text: "committed" },
    };
    const repository: OutboxRepository = {
      claimDueOutbox: () => Promise.resolve(sentAt === null ? [row] : []),
      isOutboxClaimCurrent: () => Promise.resolve(sentAt === null),
      markOutboxFailed: () => Promise.resolve(false),
      markOutboxForRetry: () => Promise.resolve(false),
      markOutboxSent: (_id, _lease, at) => {
        sentAt = at;
        return Promise.resolve(true);
      },
    };
    const send = vi.fn().mockResolvedValue({ message_id: 1 });

    await new DeliverOutbox({ repository, sender: { send } }).runOnce();

    expect(send).toHaveBeenCalledOnce();
    expect(sentAt).toBeInstanceOf(Date);
  });
});
