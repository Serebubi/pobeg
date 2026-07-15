import { describe, expect, it, vi } from "vitest";

import { ReadinessService } from "../../src/application/health/readiness-service.js";

describe("ReadinessService", () => {
  it("reports ready when its dependency succeeds", async () => {
    const check = vi.fn().mockResolvedValue(undefined);
    const service = new ReadinessService({ check });

    await expect(service.evaluate()).resolves.toEqual({ status: "ready" });
    expect(check).toHaveBeenCalledOnce();
  });

  it("reports not_ready without exposing dependency errors", async () => {
    const check = vi.fn().mockRejectedValue(new Error("sensitive connection detail"));
    const service = new ReadinessService({ check });

    await expect(service.evaluate()).resolves.toEqual({ status: "not_ready" });
  });
});
