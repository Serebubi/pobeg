import type { ClaimedScheduledJob, HandleDeadline } from "../../application/deadlines/index.js";

export interface ClaimScheduledJobsOptions {
  readonly leaseDurationMs: number;
  readonly limit: number;
  readonly now: Date;
}

export interface ScheduledJobClaimer {
  claimDueScheduledJobs(
    options: ClaimScheduledJobsOptions,
  ): Promise<readonly ClaimedScheduledJob[]>;
}

export interface ScheduledJobsWorkerOptions {
  readonly batchSize?: number;
  readonly clock?: () => Date;
  readonly handleDeadline: Pick<HandleDeadline, "execute">;
  readonly leaseDurationMs?: number;
  readonly onError?: (error: unknown, job: ClaimedScheduledJob) => void;
  readonly repository: ScheduledJobClaimer;
}

export class ScheduledJobsWorker {
  readonly #batchSize: number;
  readonly #clock: () => Date;
  readonly #handleDeadline: Pick<HandleDeadline, "execute">;
  readonly #leaseDurationMs: number;
  readonly #onError: (error: unknown, job: ClaimedScheduledJob) => void;
  readonly #repository: ScheduledJobClaimer;

  public constructor(options: ScheduledJobsWorkerOptions) {
    this.#batchSize = options.batchSize ?? 10;
    this.#clock = options.clock ?? (() => new Date());
    this.#handleDeadline = options.handleDeadline;
    this.#leaseDurationMs = options.leaseDurationMs ?? 30_000;
    this.#onError = options.onError ?? (() => undefined);
    this.#repository = options.repository;
  }

  public async runOnce(): Promise<number> {
    const jobs = await this.#repository.claimDueScheduledJobs({
      leaseDurationMs: this.#leaseDurationMs,
      limit: this.#batchSize,
      now: this.#clock(),
    });

    for (const job of jobs) {
      try {
        await this.#handleDeadline.execute({ jobId: job.id, leaseToken: job.leaseToken });
      } catch (error) {
        // A failed attempt deliberately retains its lease. It becomes recoverable after expiry.
        this.#onError(error, job);
      }
    }

    return jobs.length;
  }
}
