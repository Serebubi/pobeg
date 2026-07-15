import { describe, expect, it } from "vitest";

import {
  ObservabilityService,
  type OperationalSnapshot,
} from "../../src/application/observability/index.js";

function snapshot(overrides: Partial<OperationalSnapshot> = {}): OperationalSnapshot {
  return {
    activeMatches: [
      {
        bundleVersion: "1.0.0",
        createdAt: "2026-07-16T00:00:00.000Z",
        deadlineAt: null,
        id: "match-safe",
        phase: "ESCAPE_STAGE_1",
        phaseAgeSeconds: 12,
        playerCount: 6,
        revision: 4,
        status: "ACTIVE",
      },
    ],
    completedMatchDurationsSeconds: [1_500, 1_800],
    deliveryFailures: { private: 2, supergroup: 1 },
    inactivityCancellations: 3,
    queue: {
      jobs: { oldestOverdueSeconds: 31, overdue: 1, pending: 2 },
      outbox: { backlog: 4, failed: 2, failedItems: [], oldestPendingSeconds: 61 },
    },
    ...overrides,
  };
}

describe("ObservabilityService", () => {
  it("renders vendor-neutral metrics for every T16 signal", async () => {
    const service = new ObservabilityService(
      { operationalSnapshot: () => Promise.resolve(snapshot()) },
      { bundleVersion: "1.0.0", contentHash: "a".repeat(64), valid: true },
    );
    service.recordWebhook({ duplicate: true, error: false, latencyMs: 25 });
    service.recordLockWait(10, true);

    const metrics = await service.metrics(new Date("2026-07-16T00:05:00.000Z"));

    for (const name of [
      "pobeg_webhook_requests_total",
      "pobeg_webhook_duplicates_total",
      "pobeg_lock_wait_seconds",
      "pobeg_revision_conflicts_total",
      "pobeg_jobs_overdue",
      "pobeg_outbox_backlog",
      "pobeg_active_matches",
      "pobeg_phase_duration_seconds",
      "pobeg_match_duration_seconds",
      "pobeg_inactivity_cancellations_total",
      "pobeg_delivery_failures_total",
      "pobeg_content_bundle_valid",
    ]) {
      expect(metrics).toContain(name);
    }
  });

  it("fires the exact local alert drill thresholds and hides database errors", async () => {
    const service = new ObservabilityService(
      { operationalSnapshot: () => Promise.resolve(snapshot()) },
      { bundleVersion: "1.0.0", contentHash: "b".repeat(64), valid: false },
    );
    for (let index = 0; index < 20; index += 1) {
      service.recordWebhook({ duplicate: false, error: index < 2, latencyMs: 1 });
    }

    const alerts = await service.alerts();

    expect(alerts.filter(({ active }) => active).map(({ code }) => code)).toEqual([
      "WEBHOOK_ERROR_RATE_HIGH",
      "OLDEST_OUTBOX_OVERDUE",
      "OLDEST_JOB_OVERDUE",
      "CONTENT_BUNDLE_INVALID",
    ]);

    const unavailable = new ObservabilityService(
      { operationalSnapshot: async () => Promise.reject(new Error("postgresql://secret")) },
      { bundleVersion: "1.0.0", contentHash: "c".repeat(64), valid: true },
    );
    await expect(unavailable.alerts()).resolves.toContainEqual(
      expect.objectContaining({ active: true, code: "POSTGRESQL_UNAVAILABLE" }),
    );
  });
});
