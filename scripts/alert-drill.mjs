import { ObservabilityService } from "../dist/application/observability/index.js";

const service = new ObservabilityService(
  {
    operationalSnapshot: async () => ({
      activeMatches: [],
      completedMatchDurationsSeconds: [],
      deliveryFailures: {},
      inactivityCancellations: 0,
      queue: {
        jobs: { oldestOverdueSeconds: 31, overdue: 1, pending: 1 },
        outbox: { backlog: 1, failed: 0, failedItems: [], oldestPendingSeconds: 61 },
      },
    }),
  },
  { bundleVersion: "drill", contentHash: "0".repeat(64), valid: false },
);
for (let index = 0; index < 20; index += 1) {
  service.recordWebhook({ duplicate: false, error: index < 2, latencyMs: 1 });
}
const alerts = await service.alerts();
const active = alerts.filter((alert) => alert.active).map((alert) => alert.code);
const expected = [
  "WEBHOOK_ERROR_RATE_HIGH",
  "OLDEST_OUTBOX_OVERDUE",
  "OLDEST_JOB_OVERDUE",
  "CONTENT_BUNDLE_INVALID",
];
if (JSON.stringify(active) !== JSON.stringify(expected)) throw new Error("Alert drill failed");
process.stdout.write(`${JSON.stringify({ active, alertDrill: "passed" })}\n`);
