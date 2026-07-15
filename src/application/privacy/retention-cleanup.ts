const RELAY_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

export interface RetentionCleanupRepository {
  cleanupExpiredRelayData(cutoff: Date, now: Date): Promise<number>;
}

export interface RetentionCleanupOptions {
  readonly clock?: () => Date;
  readonly intervalMs?: number;
  readonly repository: RetentionCleanupRepository;
}

export class RetentionCleanup {
  readonly #clock: () => Date;
  readonly #intervalMs: number;
  readonly #repository: RetentionCleanupRepository;
  #nextRunAt = 0;

  public constructor(options: RetentionCleanupOptions) {
    this.#clock = options.clock ?? (() => new Date());
    this.#intervalMs = options.intervalMs ?? 60 * 60 * 1_000;
    this.#repository = options.repository;
  }

  public async runOnce(): Promise<number> {
    const now = this.#clock();
    if (now.getTime() < this.#nextRunAt) return 0;
    this.#nextRunAt = now.getTime() + this.#intervalMs;
    return this.#repository.cleanupExpiredRelayData(
      new Date(now.getTime() - RELAY_RETENTION_MS),
      now,
    );
  }
}
