import { randomUUID } from "node:crypto";

import type { GameContentBundle } from "../content/content-bundle.js";
import {
  resolveDeadline,
  appendT14Artifacts,
  type AcceptedResolution,
  type MatchPhase,
  type MatchState,
  type GameEvent,
  type ResolutionContext,
  type ResolutionResult,
  type ScheduledJobIntent,
} from "../../domain/game/index.js";

export interface ClaimedScheduledJob {
  readonly expectedRevision: number;
  readonly id: string;
  readonly leaseToken: string;
  readonly matchId: string;
  readonly phase: MatchPhase;
  readonly type: ScheduledJobIntent["type"];
}

export type DeadlineCompletionCode = "APPLIED" | "NO_OP";

export interface DeadlineTransaction {
  completeJob(
    jobId: string,
    leaseToken: string,
    code: DeadlineCompletionCode,
    completedAt: Date,
  ): Promise<void>;
  loadClaimedJobForUpdate(jobId: string, leaseToken: string): Promise<ClaimedScheduledJob | null>;
  loadGameEvents(matchId: string): Promise<readonly GameEvent[]>;
  loadMatchForUpdate(matchId: string): Promise<MatchState | null>;
  persistAcceptedResolution(
    previousState: MatchState,
    resolution: AcceptedResolution,
  ): Promise<void>;
}

export interface DeadlineTransactionRepository {
  withDeadlineTransaction<T>(
    operation: (transaction: DeadlineTransaction) => Promise<T>,
  ): Promise<T>;
}

export interface HandleDeadlineInput {
  readonly jobId: string;
  readonly leaseToken: string;
}

export type HandleDeadlineResult = DeadlineCompletionCode | "LEASE_LOST";

export type DeadlineResolver = (
  state: MatchState,
  job: ClaimedScheduledJob,
  content: GameContentBundle,
  context: ResolutionContext,
) => ResolutionResult;

export interface HandleDeadlineDependencies {
  readonly content: GameContentBundle;
  readonly createResolutionContext?: () => ResolutionContext;
  readonly repository: DeadlineTransactionRepository;
  readonly resolver?: DeadlineResolver;
}

export class DeadlinePersistenceInvariantError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "DeadlinePersistenceInvariantError";
  }
}

function defaultResolutionContext(): ResolutionContext {
  return {
    createId: () => randomUUID(),
    now: new Date().toISOString(),
  };
}

const defaultResolver: DeadlineResolver = (state, job, content, context) =>
  resolveDeadline(state, job, content, context);

export class HandleDeadline {
  readonly #content: GameContentBundle;
  readonly #createResolutionContext: () => ResolutionContext;
  readonly #repository: DeadlineTransactionRepository;
  readonly #resolver: DeadlineResolver;

  public constructor(dependencies: HandleDeadlineDependencies) {
    this.#content = dependencies.content;
    this.#createResolutionContext =
      dependencies.createResolutionContext ?? defaultResolutionContext;
    this.#repository = dependencies.repository;
    this.#resolver = dependencies.resolver ?? defaultResolver;
  }

  public execute(input: HandleDeadlineInput): Promise<HandleDeadlineResult> {
    return this.#repository.withDeadlineTransaction(async (transaction) => {
      const job = await transaction.loadClaimedJobForUpdate(input.jobId, input.leaseToken);
      if (job === null) {
        return "LEASE_LOST";
      }

      const state = await transaction.loadMatchForUpdate(job.matchId);
      if (state === null) {
        throw new DeadlinePersistenceInvariantError(
          `Scheduled job ${job.id} references a missing match`,
        );
      }

      const context = this.#createResolutionContext();
      const completedAt = new Date(context.now);
      if (Number.isNaN(completedAt.valueOf())) {
        throw new TypeError("ResolutionContext.now must be a valid instant");
      }

      // This check is deliberately inside the same transaction and after matches FOR UPDATE.
      if (state.revision !== job.expectedRevision || state.phase !== job.phase) {
        await transaction.completeJob(job.id, job.leaseToken, "NO_OP", completedAt);
        return "NO_OP";
      }

      let result = this.#resolver(state, job, this.#content, context);
      if (!result.ok) {
        if (result.code !== "STALE_ACTION") {
          throw new DeadlinePersistenceInvariantError(
            `HandleDeadline unexpectedly rejected with ${result.code}`,
          );
        }

        await transaction.completeJob(job.id, job.leaseToken, "NO_OP", completedAt);
        return "NO_OP";
      }

      if (state.phase !== "DEBRIEF" && result.state.phase === "DEBRIEF") {
        const priorEvents = await transaction.loadGameEvents(state.id);
        result = appendT14Artifacts(
          state,
          result,
          [...priorEvents, ...result.events],
          this.#content,
          context,
        );
      }

      await transaction.persistAcceptedResolution(state, result);
      await transaction.completeJob(job.id, job.leaseToken, "APPLIED", completedAt);
      return "APPLIED";
    });
  }
}
