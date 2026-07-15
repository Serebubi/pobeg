import { describe, expect, it, vi } from "vitest";

import { RetentionCleanup } from "../../src/application/privacy/index.js";

describe("RetentionCleanup", () => {
  it("uses the normative 30-day cutoff and does not run more than hourly", async () => {
    const cleanupExpiredRelayData = vi.fn().mockResolvedValue(2);
    const now = new Date("2026-07-16T12:00:00.000Z");
    const cleanup = new RetentionCleanup({
      clock: () => now,
      repository: { cleanupExpiredRelayData },
    });

    await expect(cleanup.runOnce()).resolves.toBe(2);
    await expect(cleanup.runOnce()).resolves.toBe(0);
    expect(cleanupExpiredRelayData).toHaveBeenCalledWith(new Date("2026-06-16T12:00:00.000Z"), now);
  });
});
