import { randomUUID } from "node:crypto";

import { and, count, desc, eq, isNotNull, isNull, lte, min, or, sql } from "drizzle-orm";

import type {
  ActiveMatchSummary,
  OperatorAction,
  OperatorAuditInput,
  OperatorAuditRecord,
  OperatorMutationCode,
  OperatorRepository,
  QueueStatus,
} from "../../application/operator/index.js";
import type { ContentManifest } from "../../application/content/content-bundle.js";
import type {
  OperationalMetricsSource,
  OperationalSnapshot,
} from "../../application/observability/index.js";
import type { MatchState } from "../../domain/game/index.js";
import { encodeMatchState } from "./match-snapshot-codec.js";
import {
  PostgresActionTransaction,
  type Database,
  type DatabaseTransaction,
} from "./postgres-action-repository.js";
import * as schema from "./schema.js";

const GLOBAL_CONTROLS_ID = "global";

function ageSeconds(now: Date, instant: Date | null | undefined): number {
  return instant === null || instant === undefined
    ? 0
    : Math.max(0, Math.floor((now.getTime() - instant.getTime()) / 1_000));
}

async function insertEmergencyOutbox(
  transaction: DatabaseTransaction,
  state: MatchState,
  reason: string,
): Promise<void> {
  await transaction
    .insert(schema.outbox)
    .values({
      audience: "public",
      dedupeKey: `match:${state.id}:operator-emergency-termination`,
      id: randomUUID(),
      matchId: state.id,
      method: "sendMessage",
      payload: {
        chat_id: state.groupChatId,
        text: `Партия аварийно завершена оператором. Причина: ${reason}`,
      },
    })
    .onConflictDoNothing({ target: schema.outbox.dedupeKey });
}

export class PostgresOperatorRepository implements OperatorRepository, OperationalMetricsSource {
  readonly #database: Database;

  public constructor(database: Database) {
    this.#database = database;
  }

  public activateBundle(
    version: string,
    hash: string,
    manifest: ContentManifest,
  ): Promise<OperatorMutationCode> {
    return this.#database.transaction(async (transaction) => {
      const [existing] = await transaction
        .select({ active: schema.contentBundles.active, hash: schema.contentBundles.hash })
        .from(schema.contentBundles)
        .where(eq(schema.contentBundles.version, version))
        .for("update")
        .limit(1);
      if (existing !== undefined && existing.hash !== hash) return "REJECTED";
      if (existing?.active === true) return "NO_OP";

      await transaction
        .update(schema.contentBundles)
        .set({ active: false })
        .where(eq(schema.contentBundles.active, true));
      if (existing === undefined) {
        await transaction.insert(schema.contentBundles).values({
          active: true,
          hash,
          manifestJson: { ...manifest },
          version,
        });
      } else {
        await transaction
          .update(schema.contentBundles)
          .set({ active: true, manifestJson: { ...manifest } })
          .where(eq(schema.contentBundles.version, version));
      }
      return "APPLIED";
    });
  }

  public emergencyTerminate(
    matchId: string,
    reason: string,
    now: Date,
  ): Promise<OperatorMutationCode> {
    return this.#database.transaction(async (transaction) => {
      const matchTransaction = new PostgresActionTransaction(transaction);
      const state = await matchTransaction.loadMatchForUpdate(matchId);
      if (state === null) return "NOT_FOUND";
      if (state.status !== "ACTIVE" && state.status !== "LOBBY") return "NO_OP";

      const eventId = randomUUID();
      const abortedState: MatchState = {
        ...state,
        deadlineAt: null,
        eventSequence: state.eventSequence + 1,
        nextRevealAt: null,
        phase: null,
        phaseIteration: 0,
        revision: state.revision + 1,
        statsEligibility: false,
        status: "ABORTED",
      };
      const encoded = encodeMatchState(abortedState);
      await transaction
        .update(schema.matches)
        .set({
          deadlineAt: null,
          phase: null,
          revision: abortedState.revision,
          stateJson: encoded.snapshot,
          status: "ABORTED",
          updatedAt: now,
        })
        .where(eq(schema.matches.id, matchId));
      await transaction.insert(schema.gameEvents).values({
        audience: "public",
        eventId,
        matchId,
        occurredAt: now,
        payload: { reason, source: "operator" },
        revision: abortedState.revision,
        sequence: abortedState.eventSequence,
        type: "MATCH_CANCELLED",
      });
      await transaction
        .update(schema.scheduledJobs)
        .set({
          completedAt: now,
          completionCode: "EMERGENCY_TERMINATED",
          leaseExpiresAt: null,
          leaseToken: null,
        })
        .where(
          and(eq(schema.scheduledJobs.matchId, matchId), isNull(schema.scheduledJobs.completedAt)),
        );
      await transaction
        .update(schema.callbackTokens)
        .set({ consumedAt: now, resultJson: { code: "STALE_ACTION" } })
        .where(
          and(eq(schema.callbackTokens.matchId, matchId), isNull(schema.callbackTokens.consumedAt)),
        );
      await transaction
        .delete(schema.activePlayerClaims)
        .where(eq(schema.activePlayerClaims.matchId, matchId));
      await insertEmergencyOutbox(transaction, abortedState, reason);
      return "APPLIED";
    });
  }

  public async exportDebrief(matchId: string) {
    const [row] = await this.#database
      .select({ projection: schema.matchDebriefs.projectionJson })
      .from(schema.matchDebriefs)
      .where(eq(schema.matchDebriefs.matchId, matchId))
      .limit(1);
    return row?.projection ?? null;
  }

  public async isAdmissionsOpen(): Promise<boolean> {
    const [row] = await this.#database
      .select({ open: schema.runtimeControls.admissionsOpen })
      .from(schema.runtimeControls)
      .where(eq(schema.runtimeControls.id, GLOBAL_CONTROLS_ID))
      .limit(1);
    return row?.open ?? true;
  }

  public async listActiveMatches(): Promise<readonly ActiveMatchSummary[]> {
    const rows = await this.#database
      .select({
        bundleVersion: schema.matches.bundleVersion,
        createdAt: schema.matches.createdAt,
        deadlineAt: schema.matches.deadlineAt,
        id: schema.matches.id,
        phase: schema.matches.phase,
        playerCount: sql<number>`(
          select count(*)::int from ${schema.matchPlayers}
          where ${schema.matchPlayers.matchId} = ${schema.matches.id}
        )`,
        revision: schema.matches.revision,
        status: schema.matches.status,
      })
      .from(schema.matches)
      .where(or(eq(schema.matches.status, "LOBBY"), eq(schema.matches.status, "ACTIVE")))
      .orderBy(schema.matches.createdAt);
    return rows.map((row) => ({
      bundleVersion: row.bundleVersion,
      createdAt: row.createdAt.toISOString(),
      deadlineAt: row.deadlineAt?.toISOString() ?? null,
      id: row.id,
      phase: row.phase,
      playerCount: row.playerCount,
      revision: row.revision,
      status: row.status as "ACTIVE" | "LOBBY",
    }));
  }

  public registerLoadedBundle(
    version: string,
    hash: string,
    manifest: ContentManifest,
  ): Promise<OperatorMutationCode> {
    return this.#database.transaction(async (transaction) => {
      const [existingRows, activeRows] = await Promise.all([
        transaction
          .select({ hash: schema.contentBundles.hash })
          .from(schema.contentBundles)
          .where(eq(schema.contentBundles.version, version))
          .limit(1),
        transaction
          .select({ version: schema.contentBundles.version })
          .from(schema.contentBundles)
          .where(eq(schema.contentBundles.active, true))
          .limit(1),
      ]);
      const existing = existingRows[0];
      const active = activeRows[0];
      if (existing !== undefined) return existing.hash === hash ? "NO_OP" : "REJECTED";
      await transaction.insert(schema.contentBundles).values({
        active: active === undefined,
        hash,
        manifestJson: { ...manifest },
        version,
      });
      return "APPLIED";
    });
  }

  public async listAudit(limit: number): Promise<readonly OperatorAuditRecord[]> {
    const rows = await this.#database
      .select()
      .from(schema.operatorAuditEvents)
      .orderBy(desc(schema.operatorAuditEvents.occurredAt))
      .limit(limit);
    return rows.map((row) => ({
      action: row.action as OperatorAction,
      authorized: row.authorized,
      id: row.id,
      occurredAt: row.occurredAt,
      ...(row.reason === null ? {} : { reason: row.reason }),
      requestId: row.requestId,
      resultCode: row.resultCode,
      ...(row.targetId === null ? {} : { targetId: row.targetId }),
      ...(row.targetType === null ? {} : { targetType: row.targetType }),
    }));
  }

  public async operationalSnapshot(now: Date): Promise<OperationalSnapshot> {
    const deliveryType = sql<string>`case
      when ${schema.outbox.audience} like 'player:%' then 'private'
      when ${schema.outbox.audience} = 'public' then 'supergroup'
      else 'system'
    end`;
    const [queue, activeRows, completedRows, cancellationRows, deliveryRows] = await Promise.all([
      this.queueStatus(now),
      this.#database
        .select({
          bundleVersion: schema.matches.bundleVersion,
          createdAt: schema.matches.createdAt,
          deadlineAt: schema.matches.deadlineAt,
          id: schema.matches.id,
          phase: schema.matches.phase,
          playerCount: sql<number>`(
            select count(*)::int from ${schema.matchPlayers}
            where ${schema.matchPlayers.matchId} = ${schema.matches.id}
          )`,
          revision: schema.matches.revision,
          status: schema.matches.status,
          updatedAt: schema.matches.updatedAt,
        })
        .from(schema.matches)
        .where(or(eq(schema.matches.status, "LOBBY"), eq(schema.matches.status, "ACTIVE"))),
      this.#database
        .select({ createdAt: schema.matches.createdAt, updatedAt: schema.matches.updatedAt })
        .from(schema.matches)
        .where(eq(schema.matches.status, "COMPLETED")),
      this.#database
        .select({ count: count() })
        .from(schema.gameEvents)
        .where(
          and(
            eq(schema.gameEvents.type, "MATCH_CANCELLED"),
            sql`${schema.gameEvents.payload}->>'reason' = 'PENDING_EXCEEDS_REMAINING_SLOTS'`,
          ),
        ),
      this.#database
        .select({ chatType: deliveryType, count: count() })
        .from(schema.outbox)
        .where(isNotNull(schema.outbox.failedAt))
        .groupBy(deliveryType),
    ]);
    return {
      activeMatches: activeRows.map((row) => ({
        bundleVersion: row.bundleVersion,
        createdAt: row.createdAt.toISOString(),
        deadlineAt: row.deadlineAt?.toISOString() ?? null,
        id: row.id,
        phase: row.phase,
        phaseAgeSeconds: ageSeconds(now, row.updatedAt),
        playerCount: row.playerCount,
        revision: row.revision,
        status: row.status as "ACTIVE" | "LOBBY",
      })),
      completedMatchDurationsSeconds: completedRows.map(({ createdAt, updatedAt }) =>
        Math.max(0, (updatedAt.getTime() - createdAt.getTime()) / 1_000),
      ),
      deliveryFailures: Object.fromEntries(
        deliveryRows.map(({ chatType, count: failures }) => [chatType, failures]),
      ),
      inactivityCancellations: cancellationRows[0]?.count ?? 0,
      queue,
    };
  }

  public async queueStatus(now: Date): Promise<QueueStatus> {
    const [[jobs], [overdueJobs], [outbox], [failedOutbox], failedItems] = await Promise.all([
      this.#database
        .select({ count: count(), oldest: min(schema.scheduledJobs.runAt) })
        .from(schema.scheduledJobs)
        .where(isNull(schema.scheduledJobs.completedAt)),
      this.#database
        .select({ count: count(), oldest: min(schema.scheduledJobs.runAt) })
        .from(schema.scheduledJobs)
        .where(and(isNull(schema.scheduledJobs.completedAt), lte(schema.scheduledJobs.runAt, now))),
      this.#database
        .select({ count: count(), oldest: min(schema.outbox.createdAt) })
        .from(schema.outbox)
        .where(and(isNull(schema.outbox.sentAt), isNull(schema.outbox.failedAt))),
      this.#database
        .select({ count: count() })
        .from(schema.outbox)
        .where(isNotNull(schema.outbox.failedAt)),
      this.#database
        .select({
          attempts: schema.outbox.attempts,
          audience: schema.outbox.audience,
          failureCode: schema.outbox.failureCode,
          id: schema.outbox.id,
          matchId: schema.outbox.matchId,
          method: schema.outbox.method,
        })
        .from(schema.outbox)
        .where(isNotNull(schema.outbox.failedAt))
        .orderBy(desc(schema.outbox.failedAt))
        .limit(50),
    ]);
    return {
      jobs: {
        oldestOverdueSeconds: ageSeconds(now, overdueJobs?.oldest),
        overdue: overdueJobs?.count ?? 0,
        pending: jobs?.count ?? 0,
      },
      outbox: {
        backlog: outbox?.count ?? 0,
        failed: failedOutbox?.count ?? 0,
        failedItems: failedItems.map(({ audience, ...item }) => ({
          ...item,
          chatType: audience.startsWith("player:")
            ? "private"
            : audience === "public"
              ? "supergroup"
              : "system",
        })),
        oldestPendingSeconds: ageSeconds(now, outbox?.oldest),
      },
    };
  }

  public async recordAudit(input: OperatorAuditInput): Promise<void> {
    await this.#database.insert(schema.operatorAuditEvents).values({
      action: input.action,
      authorized: input.authorized,
      id: randomUUID(),
      occurredAt: input.occurredAt,
      reason: input.reason,
      requestId: input.requestId,
      resultCode: input.resultCode,
      targetId: input.targetId,
      targetType: input.targetType,
    });
  }

  public async retryOutbox(id: string, now: Date): Promise<OperatorMutationCode> {
    return this.#database.transaction(async (transaction) => {
      const [row] = await transaction
        .select({ failedAt: schema.outbox.failedAt, sentAt: schema.outbox.sentAt })
        .from(schema.outbox)
        .where(eq(schema.outbox.id, id))
        .for("update")
        .limit(1);
      if (row === undefined) return "NOT_FOUND";
      if (row.sentAt !== null || row.failedAt === null) return "NO_OP";
      await transaction
        .update(schema.outbox)
        .set({
          availableAt: now,
          failedAt: null,
          failureCode: null,
          failureDetail: null,
          lastError: null,
          lastErrorAt: null,
          leaseExpiresAt: null,
          leaseToken: null,
        })
        .where(eq(schema.outbox.id, id));
      return "APPLIED";
    });
  }

  public async setAdmissions(
    open: boolean,
    reason: string | null,
    now: Date,
  ): Promise<OperatorMutationCode> {
    const [current] = await this.#database
      .select({
        open: schema.runtimeControls.admissionsOpen,
        reason: schema.runtimeControls.reason,
      })
      .from(schema.runtimeControls)
      .where(eq(schema.runtimeControls.id, GLOBAL_CONTROLS_ID))
      .limit(1);
    if (current?.open === open && current.reason === reason) return "NO_OP";
    await this.#database
      .insert(schema.runtimeControls)
      .values({ admissionsOpen: open, id: GLOBAL_CONTROLS_ID, reason, updatedAt: now })
      .onConflictDoUpdate({
        set: { admissionsOpen: open, reason, updatedAt: now },
        target: schema.runtimeControls.id,
      });
    return "APPLIED";
  }
}
