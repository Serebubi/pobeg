import type { ActiveMatchSummary, QueueStatus } from "../operator/index.js";

export interface OperationalSnapshot {
  readonly activeMatches: readonly (ActiveMatchSummary & { readonly phaseAgeSeconds: number })[];
  readonly completedMatchDurationsSeconds: readonly number[];
  readonly deliveryFailures: Readonly<Record<string, number>>;
  readonly inactivityCancellations: number;
  readonly queue: QueueStatus;
}

export interface OperationalMetricsSource {
  operationalSnapshot(now: Date): Promise<OperationalSnapshot>;
}

export interface ContentHealth {
  readonly bundleVersion: string;
  readonly contentHash: string;
  readonly valid: boolean;
}

interface WebhookObservation {
  readonly duplicate: boolean;
  readonly error: boolean;
  readonly occurredAt: number;
}

export interface AlertState {
  readonly code:
    | "CONTENT_BUNDLE_INVALID"
    | "OLDEST_JOB_OVERDUE"
    | "OLDEST_OUTBOX_OVERDUE"
    | "POSTGRESQL_UNAVAILABLE"
    | "WEBHOOK_ERROR_RATE_HIGH";
  readonly active: boolean;
  readonly observed: number | string;
  readonly threshold: number | string;
}

function label(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
}

function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
}

function average(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

export class ObservabilityService {
  readonly #content: ContentHealth;
  readonly #source: OperationalMetricsSource;
  readonly #startedAt = Date.now();
  readonly #webhooks: WebhookObservation[] = [];
  #lockWaitCount = 0;
  #lockWaitSeconds = 0;
  #revisionConflicts = 0;
  #webhookLatencyCount = 0;
  #webhookLatencySeconds = 0;
  #webhookTotal = 0;
  #webhookErrors = 0;
  #webhookDuplicates = 0;

  public constructor(source: OperationalMetricsSource, content: ContentHealth) {
    this.#source = source;
    this.#content = content;
  }

  public recordLockWait(milliseconds: number, conflict: boolean): void {
    this.#lockWaitCount += 1;
    this.#lockWaitSeconds += Math.max(0, milliseconds) / 1_000;
    if (conflict) this.#revisionConflicts += 1;
  }

  public recordDuplicateWebhook(): void {
    this.#webhookDuplicates += 1;
  }

  public recordWebhook(input: {
    readonly duplicate: boolean;
    readonly error: boolean;
    readonly latencyMs: number;
    readonly now?: Date;
  }): void {
    const occurredAt = (input.now ?? new Date()).getTime();
    this.#webhookTotal += 1;
    this.#webhookLatencyCount += 1;
    this.#webhookLatencySeconds += Math.max(0, input.latencyMs) / 1_000;
    if (input.error) this.#webhookErrors += 1;
    if (input.duplicate) this.#webhookDuplicates += 1;
    this.#webhooks.push({ duplicate: input.duplicate, error: input.error, occurredAt });
    this.#trimWebhookWindow(occurredAt);
  }

  public async alerts(now = new Date()): Promise<readonly AlertState[]> {
    this.#trimWebhookWindow(now.getTime());
    const requestCount = this.#webhooks.length;
    const errorCount = this.#webhooks.filter(({ error }) => error).length;
    const errorRate = requestCount === 0 ? 0 : errorCount / requestCount;
    let snapshot: OperationalSnapshot | null = null;
    try {
      snapshot = await this.#source.operationalSnapshot(now);
    } catch {
      // The database alert below intentionally contains no exception detail.
    }
    return [
      {
        active: requestCount > 0 && errorRate > 0.05,
        code: "WEBHOOK_ERROR_RATE_HIGH",
        observed: errorRate,
        threshold: 0.05,
      },
      {
        active: (snapshot?.queue.outbox.oldestPendingSeconds ?? 0) > 60,
        code: "OLDEST_OUTBOX_OVERDUE",
        observed: snapshot?.queue.outbox.oldestPendingSeconds ?? 0,
        threshold: 60,
      },
      {
        active: (snapshot?.queue.jobs.oldestOverdueSeconds ?? 0) > 30,
        code: "OLDEST_JOB_OVERDUE",
        observed: snapshot?.queue.jobs.oldestOverdueSeconds ?? 0,
        threshold: 30,
      },
      {
        active: !this.#content.valid,
        code: "CONTENT_BUNDLE_INVALID",
        observed: this.#content.valid ? "valid" : "invalid",
        threshold: "valid",
      },
      {
        active: snapshot === null,
        code: "POSTGRESQL_UNAVAILABLE",
        observed: snapshot === null ? "unavailable" : "available",
        threshold: "available",
      },
    ];
  }

  public async metrics(now = new Date()): Promise<string> {
    const snapshot = await this.#source.operationalSnapshot(now);
    const phases = new Map<string, { count: number; totalAge: number }>();
    for (const match of snapshot.activeMatches) {
      const phase = match.phase ?? "LOBBY";
      const current = phases.get(phase) ?? { count: 0, totalAge: 0 };
      phases.set(phase, {
        count: current.count + 1,
        totalAge: current.totalAge + match.phaseAgeSeconds,
      });
    }
    const lines = [
      "# TYPE pobeg_process_uptime_seconds gauge",
      `pobeg_process_uptime_seconds ${String(Math.max(0, (now.getTime() - this.#startedAt) / 1_000))}`,
      "# TYPE pobeg_webhook_requests_total counter",
      `pobeg_webhook_requests_total ${String(this.#webhookTotal)}`,
      "# TYPE pobeg_webhook_errors_total counter",
      `pobeg_webhook_errors_total ${String(this.#webhookErrors)}`,
      "# TYPE pobeg_webhook_duplicates_total counter",
      `pobeg_webhook_duplicates_total ${String(this.#webhookDuplicates)}`,
      "# TYPE pobeg_webhook_latency_seconds summary",
      `pobeg_webhook_latency_seconds_sum ${String(this.#webhookLatencySeconds)}`,
      `pobeg_webhook_latency_seconds_count ${String(this.#webhookLatencyCount)}`,
      "# TYPE pobeg_lock_wait_seconds summary",
      `pobeg_lock_wait_seconds_sum ${String(this.#lockWaitSeconds)}`,
      `pobeg_lock_wait_seconds_count ${String(this.#lockWaitCount)}`,
      "# TYPE pobeg_revision_conflicts_total counter",
      `pobeg_revision_conflicts_total ${String(this.#revisionConflicts)}`,
      "# TYPE pobeg_jobs_overdue gauge",
      `pobeg_jobs_overdue ${String(snapshot.queue.jobs.overdue)}`,
      "# TYPE pobeg_oldest_job_seconds gauge",
      `pobeg_oldest_job_seconds ${String(snapshot.queue.jobs.oldestOverdueSeconds)}`,
      "# TYPE pobeg_outbox_backlog gauge",
      `pobeg_outbox_backlog ${String(snapshot.queue.outbox.backlog)}`,
      "# TYPE pobeg_outbox_failures gauge",
      `pobeg_outbox_failures ${String(snapshot.queue.outbox.failed)}`,
      "# TYPE pobeg_oldest_outbox_seconds gauge",
      `pobeg_oldest_outbox_seconds ${String(snapshot.queue.outbox.oldestPendingSeconds)}`,
      "# TYPE pobeg_inactivity_cancellations_total counter",
      `pobeg_inactivity_cancellations_total ${String(snapshot.inactivityCancellations)}`,
      "# TYPE pobeg_match_duration_seconds gauge",
      `pobeg_match_duration_seconds{quantile="avg"} ${String(average(snapshot.completedMatchDurationsSeconds))}`,
      `pobeg_match_duration_seconds{quantile="p95"} ${String(percentile(snapshot.completedMatchDurationsSeconds, 0.95))}`,
      "# TYPE pobeg_content_bundle_valid gauge",
      `pobeg_content_bundle_valid{bundle_version="${label(this.#content.bundleVersion)}",content_hash="${label(this.#content.contentHash)}"} ${this.#content.valid ? "1" : "0"}`,
    ];
    for (const [phase, value] of [...phases].sort(([left], [right]) => left.localeCompare(right))) {
      lines.push(
        `pobeg_active_matches{phase="${label(phase)}"} ${String(value.count)}`,
        `pobeg_phase_duration_seconds{phase="${label(phase)}"} ${String(value.totalAge / value.count)}`,
      );
    }
    for (const [chatType, failures] of Object.entries(snapshot.deliveryFailures).sort()) {
      lines.push(
        `pobeg_delivery_failures_total{chat_type="${label(chatType)}"} ${String(failures)}`,
      );
    }
    return `${lines.join("\n")}\n`;
  }

  #trimWebhookWindow(now: number): void {
    const cutoff = now - 5 * 60 * 1_000;
    while ((this.#webhooks[0]?.occurredAt ?? Number.POSITIVE_INFINITY) < cutoff) {
      this.#webhooks.shift();
    }
  }
}
