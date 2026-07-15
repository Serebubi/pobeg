import { randomUUID } from "node:crypto";

import { and, desc, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";

import {
  DeadlinePersistenceInvariantError,
  type ClaimedScheduledJob,
  type DeadlineCompletionCode,
  type DeadlineTransaction,
  type DeadlineTransactionRepository,
} from "../../application/deadlines/index.js";
import type {
  ClaimOutboxOptions,
  OutboxDelivery,
  OutboxPermanentFailureInput,
  OutboxRepository,
  OutboxRetryInput,
} from "../../application/outbox/index.js";
import {
  isMatchPhase,
  isObserverWorkflowMetadata,
  type ScheduledJobIntent,
} from "../../domain/game/index.js";
import type { ClaimScheduledJobsOptions } from "../../processes/worker/scheduled-jobs-worker.js";
import {
  PostgresActionTransaction,
  type Database,
  type DatabaseTransaction,
} from "./postgres-action-repository.js";
import * as schema from "./schema.js";

type CreateLeaseToken = () => string;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inviteLink(result: unknown): string | null {
  return isRecord(result) && typeof result["invite_link"] === "string"
    ? result["invite_link"]
    : null;
}

function isT13PublicPanel(row: typeof schema.outbox.$inferSelect): boolean {
  const metadata = row.payload["_pobeg"];
  return (
    row.audience === "public" &&
    row.method === "sendMessage" &&
    isRecord(metadata) &&
    metadata["kind"] === "T13_PUBLIC_PANEL"
  );
}

function telegramMessageId(result: unknown): number | null {
  if (!isRecord(result)) return null;
  const messageId = result["message_id"];
  return typeof messageId === "number" && Number.isSafeInteger(messageId) ? messageId : null;
}

async function latestT13PublicMessageId(
  transaction: DatabaseTransaction,
  matchId: string,
): Promise<number | null> {
  const rows = await transaction
    .select({ payload: schema.outbox.payload, resultJson: schema.outbox.resultJson })
    .from(schema.outbox)
    .where(
      and(
        eq(schema.outbox.matchId, matchId),
        eq(schema.outbox.audience, "public"),
        isNotNull(schema.outbox.sentAt),
      ),
    )
    .orderBy(desc(schema.outbox.sentAt), desc(schema.outbox.createdAt))
    .limit(50);
  for (const row of rows) {
    const metadata = row.payload["_pobeg"];
    if (isRecord(metadata) && metadata["kind"] === "T13_PUBLIC_PANEL") {
      const messageId = telegramMessageId(row.resultJson);
      if (messageId !== null) return messageId;
    }
  }
  return null;
}

function observerStatusFor(kind: string) {
  if (kind === "OBSERVER_UNBAN") return "PENDING_CREATE" as const;
  if (kind === "OBSERVER_INVITE_CREATE") return "ACTIVE" as const;
  if (kind === "OBSERVER_INVITE_REVOKE") return "REVOKED" as const;
  return null;
}

async function appendObserverWorkflowEvent(
  transaction: DatabaseTransaction,
  outboxRow: typeof schema.outbox.$inferSelect,
  kind: "OBSERVER_UNBAN" | "OBSERVER_INVITE_CREATE" | "OBSERVER_INVITE_REVOKE",
  playerId: string,
  occurredAt: Date,
): Promise<void> {
  const [match] = await transaction
    .select()
    .from(schema.matches)
    .where(eq(schema.matches.id, outboxRow.matchId))
    .for("update")
    .limit(1);
  if (match === undefined || match.revision < 1) return;
  const status = observerStatusFor(kind);
  if (status === null) return;
  const sequence = match.stateJson.eventSequence + 1;
  const penaltyRoom = match.stateJson.penaltyRoom;
  await transaction
    .update(schema.matches)
    .set({
      stateJson: {
        ...match.stateJson,
        eventSequence: sequence,
        penaltyRoom: {
          ...penaltyRoom,
          observerInvites: (penaltyRoom.observerInvites ?? []).map((invite) =>
            invite.playerId === playerId ? { ...invite, status } : invite,
          ),
        },
      },
      updatedAt: occurredAt,
    })
    .where(eq(schema.matches.id, match.id));
  const eventType =
    kind === "OBSERVER_UNBAN"
      ? "OBSERVER_UNBANNED"
      : kind === "OBSERVER_INVITE_CREATE"
        ? "OBSERVER_INVITE_CREATED"
        : "OBSERVER_INVITE_REVOKED";
  await transaction.insert(schema.gameEvents).values({
    audience: "system",
    eventId: randomUUID(),
    matchId: match.id,
    occurredAt,
    payload: { outboxId: outboxRow.id, playerId },
    revision: match.revision,
    sequence,
    targetPlayerId: playerId,
    type: eventType,
  });
}

async function playerDirectMessageChatId(
  transaction: DatabaseTransaction,
  matchId: string,
  playerId: string,
): Promise<string | null> {
  const [row] = await transaction
    .select({ dmChatId: schema.users.dmChatId })
    .from(schema.matchPlayers)
    .innerJoin(schema.users, eq(schema.users.id, schema.matchPlayers.userId))
    .where(
      and(eq(schema.matchPlayers.matchId, matchId), eq(schema.matchPlayers.playerId, playerId)),
    )
    .limit(1);
  return row?.dmChatId?.toString() ?? null;
}

async function continueSuccessfulWorkflow(
  transaction: DatabaseTransaction,
  outboxRow: typeof schema.outbox.$inferSelect,
  result: unknown,
  sentAt: Date,
): Promise<void> {
  const metadata = outboxRow.payload["_pobeg"];
  if (!isObserverWorkflowMetadata(metadata)) return;

  if (metadata.kind === "PENALTY_REPLY_PUBLIC") {
    const playerIds = Array.isArray(metadata.playerIds) ? metadata.playerIds : [];
    for (const playerId of playerIds) {
      if (typeof playerId !== "string") continue;
      const chatId = await playerDirectMessageChatId(transaction, outboxRow.matchId, playerId);
      if (chatId === null) continue;
      await transaction
        .insert(schema.outbox)
        .values({
          audience: `player:${playerId}`,
          availableAt: sentAt,
          dedupeKey: `${outboxRow.dedupeKey}:penalty:${playerId}`,
          id: randomUUID(),
          matchId: outboxRow.matchId,
          method: "sendMessage",
          payload: {
            chat_id: chatId,
            ...(typeof outboxRow.payload["parse_mode"] === "string"
              ? { parse_mode: outboxRow.payload["parse_mode"] }
              : {}),
            text: outboxRow.payload["text"],
          },
        })
        .onConflictDoNothing({ target: schema.outbox.dedupeKey });
    }
    return;
  }

  const playerId = metadata.playerId;
  const expiresAt = metadata.expiresAt;
  if (typeof playerId !== "string" || typeof expiresAt !== "string") return;

  if (metadata.kind === "PENALTY_BAN") {
    if (metadata.thenUnban !== true) return;
    await transaction
      .insert(schema.outbox)
      .values({
        audience: "system",
        availableAt: sentAt,
        dedupeKey: `match:${outboxRow.matchId}:t12:observer:${playerId}:unban`,
        id: randomUUID(),
        matchId: outboxRow.matchId,
        method: "unbanChatMember",
        payload: {
          _pobeg: { expiresAt, kind: "OBSERVER_UNBAN", playerId },
          chat_id: outboxRow.payload["chat_id"],
          only_if_banned: true,
          user_id: outboxRow.payload["user_id"],
        },
      })
      .onConflictDoNothing({ target: schema.outbox.dedupeKey });
    return;
  }

  if (metadata.kind === "OBSERVER_UNBAN") {
    await appendObserverWorkflowEvent(transaction, outboxRow, metadata.kind, playerId, sentAt);
    await transaction
      .insert(schema.outbox)
      .values({
        audience: "system",
        availableAt: sentAt,
        dedupeKey: `match:${outboxRow.matchId}:t12:observer:${playerId}:create`,
        id: randomUUID(),
        matchId: outboxRow.matchId,
        method: "createChatInviteLink",
        payload: {
          _pobeg: { expiresAt, kind: "OBSERVER_INVITE_CREATE", playerId },
          chat_id: outboxRow.payload["chat_id"],
          expire_date: Math.floor(Date.parse(expiresAt) / 1_000),
          member_limit: 1,
          name: `pobeg:${outboxRow.matchId}:${playerId}`.slice(0, 32),
        },
      })
      .onConflictDoNothing({ target: schema.outbox.dedupeKey });
    return;
  }

  if (metadata.kind === "OBSERVER_INVITE_CREATE") {
    const link = inviteLink(result);
    if (link === null) {
      throw new DeadlinePersistenceInvariantError(
        `Invite workflow ${outboxRow.id} completed without invite_link`,
      );
    }
    await appendObserverWorkflowEvent(transaction, outboxRow, metadata.kind, playerId, sentAt);
    const chatId = await playerDirectMessageChatId(transaction, outboxRow.matchId, playerId);
    if (chatId !== null) {
      await transaction
        .insert(schema.outbox)
        .values({
          audience: `player:${playerId}`,
          availableAt: sentAt,
          dedupeKey: `match:${outboxRow.matchId}:t12:observer:${playerId}:dm`,
          id: randomUUID(),
          matchId: outboxRow.matchId,
          method: "sendMessage",
          payload: {
            chat_id: chatId,
            text: `Персональная одноразовая ссылка наблюдателя (действует до ${expiresAt}):\n${link}`,
          },
        })
        .onConflictDoNothing({ target: schema.outbox.dedupeKey });
    }
    await transaction
      .insert(schema.outbox)
      .values({
        audience: "system",
        availableAt: new Date(expiresAt),
        dedupeKey: `match:${outboxRow.matchId}:t12:observer:${playerId}:revoke`,
        id: randomUUID(),
        matchId: outboxRow.matchId,
        method: "revokeChatInviteLink",
        payload: {
          _pobeg: { expiresAt, kind: "OBSERVER_INVITE_REVOKE", playerId },
          chat_id: outboxRow.payload["chat_id"],
          invite_link: link,
        },
      })
      .onConflictDoNothing({ target: schema.outbox.dedupeKey });
    return;
  }

  await appendObserverWorkflowEvent(transaction, outboxRow, metadata.kind, playerId, sentAt);
}

function validateClaimOptions(options: {
  readonly leaseDurationMs: number;
  readonly limit: number;
}): void {
  if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 100) {
    throw new TypeError("Worker claim limit must be an integer between 1 and 100");
  }

  if (!Number.isSafeInteger(options.leaseDurationMs) || options.leaseDurationMs < 1) {
    throw new TypeError("Worker lease duration must be a positive integer");
  }
}

function parseClaimedJob(
  row: typeof schema.scheduledJobs.$inferSelect,
  leaseToken: string,
): ClaimedScheduledJob {
  const supportedTypes: readonly ScheduledJobIntent["type"][] = [
    "PHASE_DEADLINE",
    "EXCLUSION_ARBITER_DEADLINE",
    "PRESSURE_DEADLINE",
    "REVEAL_STEP",
    "RIOT_DISCUSSION_DEADLINE",
    "RIOT_VOTE_DEADLINE",
    "RETURN_DEADLINE",
  ];
  if (
    !supportedTypes.includes(row.type as ScheduledJobIntent["type"]) ||
    !isMatchPhase(row.phase)
  ) {
    throw new DeadlinePersistenceInvariantError(`Unsupported scheduled job ${row.id}`);
  }

  return {
    expectedRevision: row.expectedRevision,
    id: row.id,
    leaseToken,
    matchId: row.matchId,
    phase: row.phase,
    type: row.type as ScheduledJobIntent["type"],
  };
}

class PostgresDeadlineTransaction implements DeadlineTransaction {
  readonly #matchTransaction: PostgresActionTransaction;
  readonly #transaction: DatabaseTransaction;

  public constructor(transaction: DatabaseTransaction) {
    this.#matchTransaction = new PostgresActionTransaction(transaction);
    this.#transaction = transaction;
  }

  public async completeJob(
    jobId: string,
    leaseToken: string,
    code: DeadlineCompletionCode,
    completedAt: Date,
  ): Promise<void> {
    const completed = await this.#transaction
      .update(schema.scheduledJobs)
      .set({
        completedAt,
        completionCode: code,
        leaseExpiresAt: null,
        leaseToken: null,
      })
      .where(
        and(
          eq(schema.scheduledJobs.id, jobId),
          eq(schema.scheduledJobs.leaseToken, leaseToken),
          isNull(schema.scheduledJobs.completedAt),
        ),
      )
      .returning({ id: schema.scheduledJobs.id });

    if (completed.length !== 1) {
      throw new DeadlinePersistenceInvariantError(`Lease for scheduled job ${jobId} was lost`);
    }
  }

  public async loadClaimedJobForUpdate(
    jobId: string,
    leaseToken: string,
  ): Promise<ClaimedScheduledJob | null> {
    const [row] = await this.#transaction
      .select()
      .from(schema.scheduledJobs)
      .where(
        and(
          eq(schema.scheduledJobs.id, jobId),
          eq(schema.scheduledJobs.leaseToken, leaseToken),
          isNull(schema.scheduledJobs.completedAt),
        ),
      )
      .for("update")
      .limit(1);

    return row === undefined ? null : parseClaimedJob(row, leaseToken);
  }

  public loadMatchForUpdate(matchId: string) {
    return this.#matchTransaction.loadMatchForUpdate(matchId);
  }

  public loadGameEvents(matchId: string) {
    return this.#matchTransaction.loadGameEvents(matchId);
  }

  public persistAcceptedResolution(
    ...parameters: Parameters<PostgresActionTransaction["persistAcceptedResolution"]>
  ) {
    return this.#matchTransaction.persistAcceptedResolution(...parameters);
  }
}

export class PostgresWorkerRepository implements DeadlineTransactionRepository, OutboxRepository {
  readonly #createLeaseToken: CreateLeaseToken;
  readonly #database: Database;

  public constructor(database: Database, createLeaseToken: CreateLeaseToken = randomUUID) {
    this.#createLeaseToken = createLeaseToken;
    this.#database = database;
  }

  public claimDueScheduledJobs(
    options: ClaimScheduledJobsOptions,
  ): Promise<readonly ClaimedScheduledJob[]> {
    validateClaimOptions(options);
    const leaseExpiresAt = new Date(options.now.getTime() + options.leaseDurationMs);

    return this.#database.transaction(async (transaction) => {
      const rows = await transaction
        .select()
        .from(schema.scheduledJobs)
        .where(
          and(
            isNull(schema.scheduledJobs.completedAt),
            lte(schema.scheduledJobs.runAt, options.now),
            or(
              isNull(schema.scheduledJobs.leaseExpiresAt),
              lte(schema.scheduledJobs.leaseExpiresAt, options.now),
            ),
          ),
        )
        .orderBy(schema.scheduledJobs.runAt, schema.scheduledJobs.id)
        .limit(options.limit)
        .for("update", { skipLocked: true });

      const claims: ClaimedScheduledJob[] = [];
      for (const row of rows) {
        const leaseToken = this.#createLeaseToken();
        await transaction
          .update(schema.scheduledJobs)
          .set({
            attempts: sql`${schema.scheduledJobs.attempts} + 1`,
            leaseExpiresAt,
            leaseToken,
          })
          .where(eq(schema.scheduledJobs.id, row.id));
        claims.push(parseClaimedJob(row, leaseToken));
      }

      return claims;
    });
  }

  public claimDueOutbox(options: ClaimOutboxOptions): Promise<readonly OutboxDelivery[]> {
    validateClaimOptions(options);
    const leaseExpiresAt = new Date(options.now.getTime() + options.leaseDurationMs);

    return this.#database.transaction(async (transaction) => {
      const rows = await transaction
        .select()
        .from(schema.outbox)
        .where(
          and(
            isNull(schema.outbox.sentAt),
            isNull(schema.outbox.failedAt),
            lte(schema.outbox.availableAt, options.now),
            or(
              isNull(schema.outbox.leaseExpiresAt),
              lte(schema.outbox.leaseExpiresAt, options.now),
            ),
          ),
        )
        .orderBy(schema.outbox.availableAt, schema.outbox.id)
        .limit(options.limit)
        .for("update", { skipLocked: true });

      const deliveries: OutboxDelivery[] = [];
      const claimedT13Panels = new Set<string>();
      for (const row of rows) {
        const t13PublicPanel = isT13PublicPanel(row);
        if (t13PublicPanel && claimedT13Panels.has(row.matchId)) continue;
        if (t13PublicPanel) claimedT13Panels.add(row.matchId);
        const leaseToken = this.#createLeaseToken();
        await transaction
          .update(schema.outbox)
          .set({
            attempts: sql`${schema.outbox.attempts} + 1`,
            leaseExpiresAt,
            leaseToken,
          })
          .where(eq(schema.outbox.id, row.id));
        const phasePanelMessageId = t13PublicPanel
          ? await latestT13PublicMessageId(transaction, row.matchId)
          : null;
        deliveries.push({
          attempts: row.attempts + 1,
          audience: row.audience,
          dedupeKey: row.dedupeKey,
          id: row.id,
          leaseToken,
          matchId: row.matchId,
          method: phasePanelMessageId === null ? row.method : "editMessageText",
          payload:
            phasePanelMessageId === null
              ? row.payload
              : { ...row.payload, message_id: phasePanelMessageId },
        });
      }

      return deliveries;
    });
  }

  public async isOutboxClaimCurrent(id: string, leaseToken: string): Promise<boolean> {
    const [row] = await this.#database
      .select({ id: schema.outbox.id })
      .from(schema.outbox)
      .where(
        and(
          eq(schema.outbox.id, id),
          eq(schema.outbox.leaseToken, leaseToken),
          isNull(schema.outbox.sentAt),
          isNull(schema.outbox.failedAt),
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  public markOutboxSent(
    id: string,
    leaseToken: string,
    sentAt: Date,
    result?: unknown,
  ): Promise<boolean> {
    return this.#database.transaction(async (transaction) => {
      const [outboxRow] = await transaction
        .select()
        .from(schema.outbox)
        .where(
          and(
            eq(schema.outbox.id, id),
            eq(schema.outbox.leaseToken, leaseToken),
            isNull(schema.outbox.sentAt),
            isNull(schema.outbox.failedAt),
          ),
        )
        .for("update")
        .limit(1);
      if (outboxRow === undefined) return false;

      const rows = await transaction
        .update(schema.outbox)
        .set({
          lastError: null,
          lastErrorAt: null,
          leaseExpiresAt: null,
          leaseToken: null,
          resultJson: result,
          sentAt,
        })
        .where(
          and(
            eq(schema.outbox.id, id),
            eq(schema.outbox.leaseToken, leaseToken),
            isNull(schema.outbox.sentAt),
            isNull(schema.outbox.failedAt),
          ),
        )
        .returning({ id: schema.outbox.id });
      if (rows.length !== 1) return false;
      await continueSuccessfulWorkflow(transaction, outboxRow, result, sentAt);
      return true;
    });
  }

  public async markOutboxForRetry(input: OutboxRetryInput): Promise<boolean> {
    const rows = await this.#database
      .update(schema.outbox)
      .set({
        availableAt: input.availableAt,
        lastError: input.error.slice(0, 1_000),
        lastErrorAt: input.failedAt,
        leaseExpiresAt: null,
        leaseToken: null,
      })
      .where(
        and(
          eq(schema.outbox.id, input.id),
          eq(schema.outbox.leaseToken, input.leaseToken),
          isNull(schema.outbox.sentAt),
          isNull(schema.outbox.failedAt),
        ),
      )
      .returning({ id: schema.outbox.id });
    return rows.length === 1;
  }

  public markOutboxFailed(input: OutboxPermanentFailureInput): Promise<boolean> {
    return this.#database.transaction(async (transaction) => {
      const [outboxRow] = await transaction
        .select()
        .from(schema.outbox)
        .where(
          and(
            eq(schema.outbox.id, input.id),
            eq(schema.outbox.leaseToken, input.leaseToken),
            isNull(schema.outbox.sentAt),
            isNull(schema.outbox.failedAt),
          ),
        )
        .for("update")
        .limit(1);
      if (outboxRow === undefined) {
        return false;
      }

      const [match] = await transaction
        .select()
        .from(schema.matches)
        .where(eq(schema.matches.id, outboxRow.matchId))
        .for("update")
        .limit(1);
      if (match === undefined) {
        throw new DeadlinePersistenceInvariantError(
          `Outbox ${outboxRow.id} cannot append a delivery failure event`,
        );
      }

      if (match.revision < 1) {
        const failed = await transaction
          .update(schema.outbox)
          .set({
            failedAt: input.failedAt,
            failureCode: input.failureCode,
            failureDetail: input.detail.slice(0, 1_000),
            lastError: input.detail.slice(0, 1_000),
            lastErrorAt: input.failedAt,
            leaseExpiresAt: null,
            leaseToken: null,
          })
          .where(
            and(eq(schema.outbox.id, input.id), eq(schema.outbox.leaseToken, input.leaseToken)),
          )
          .returning({ id: schema.outbox.id });
        return failed.length === 1;
      }

      const sequence = match.stateJson.eventSequence + 1;
      const workflow = outboxRow.payload["_pobeg"];
      const observerPlayerId =
        isObserverWorkflowMetadata(workflow) &&
        workflow.kind !== "PENALTY_REPLY_PUBLIC" &&
        typeof workflow.playerId === "string"
          ? workflow.playerId
          : null;
      await transaction
        .update(schema.matches)
        .set({
          stateJson: {
            ...match.stateJson,
            eventSequence: sequence,
            ...(observerPlayerId === null
              ? {}
              : {
                  penaltyRoom: {
                    ...match.stateJson.penaltyRoom,
                    observerInvites: (match.stateJson.penaltyRoom.observerInvites ?? []).map(
                      (invite) =>
                        invite.playerId === observerPlayerId
                          ? { ...invite, status: "FAILED" as const }
                          : invite,
                    ),
                  },
                }),
          },
          updatedAt: input.failedAt,
        })
        .where(eq(schema.matches.id, match.id));
      await transaction.insert(schema.gameEvents).values({
        audience: "system",
        eventId: input.eventId,
        matchId: match.id,
        occurredAt: input.failedAt,
        payload: {
          deliveryAudience: outboxRow.audience,
          failureCode: input.failureCode,
          outboxId: outboxRow.id,
          statusCode: input.statusCode,
        },
        revision: match.revision,
        sequence,
        type: "DELIVERY_FAILED",
      });

      const failed = await transaction
        .update(schema.outbox)
        .set({
          failedAt: input.failedAt,
          failureCode: input.failureCode,
          failureDetail: input.detail.slice(0, 1_000),
          lastError: input.detail.slice(0, 1_000),
          lastErrorAt: input.failedAt,
          leaseExpiresAt: null,
          leaseToken: null,
        })
        .where(and(eq(schema.outbox.id, input.id), eq(schema.outbox.leaseToken, input.leaseToken)))
        .returning({ id: schema.outbox.id });
      return failed.length === 1;
    });
  }

  public withDeadlineTransaction<T>(
    operation: (transaction: DeadlineTransaction) => Promise<T>,
  ): Promise<T> {
    return this.#database.transaction((transaction) =>
      operation(new PostgresDeadlineTransaction(transaction)),
    );
  }
}
