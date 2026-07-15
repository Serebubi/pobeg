import { and, count, eq, max, type ExtractTablesWithRelations } from "drizzle-orm";
import type { PostgresJsDatabase, PostgresJsTransaction } from "drizzle-orm/postgres-js";

import {
  ActionPersistenceInvariantError,
  type ActionReceipt,
  type ActionTransaction,
  type ActionTransactionRepository,
} from "../../application/actions/index.js";
import {
  addProfileCounters,
  type AcceptedResolution,
  type GameEvent,
  type MatchState,
} from "../../domain/game/index.js";
import {
  decodeMatchState,
  encodeMatchState,
  type StoredMatchPlayer,
} from "./match-snapshot-codec.js";
import * as schema from "./schema.js";

export type Database = PostgresJsDatabase<typeof schema>;
export type DatabaseTransaction = PostgresJsTransaction<
  typeof schema,
  ExtractTablesWithRelations<typeof schema>
>;

export class OptimisticRevisionConflictError extends Error {
  public readonly actualRevision: number;
  public readonly expectedRevision: number;
  public readonly matchId: string;

  public constructor(matchId: string, expectedRevision: number, actualRevision: number) {
    super(
      `Match ${matchId} revision changed while locked: expected ${String(expectedRevision)}, ` +
        `received ${String(actualRevision)}`,
    );
    this.actualRevision = actualRevision;
    this.expectedRevision = expectedRevision;
    this.matchId = matchId;
    this.name = "OptimisticRevisionConflictError";
  }
}

function dateFromInstant(value: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) {
    throw new TypeError(`Invalid persisted instant: ${value}`);
  }

  return date;
}

function assertSnapshotColumns(row: typeof schema.matches.$inferSelect, state: MatchState): void {
  const deadlineAt = row.deadlineAt?.toISOString() ?? null;
  if (
    state.id !== row.id ||
    state.groupChatId !== row.chatId.toString() ||
    state.status !== row.status ||
    state.phase !== row.phase ||
    state.revision !== row.revision ||
    state.deadlineAt !== deadlineAt ||
    state.bundleVersion !== row.bundleVersion ||
    state.contentHash !== row.contentHash
  ) {
    throw new ActionPersistenceInvariantError(
      "Match columns do not agree with the persisted public snapshot",
    );
  }
}

function assertAcceptedResolution(previousState: MatchState, resolution: AcceptedResolution): void {
  const nextState = resolution.state;
  if (nextState.id !== previousState.id || nextState.revision !== previousState.revision + 1) {
    throw new ActionPersistenceInvariantError(
      "An accepted resolution must increment exactly one revision of the locked match",
    );
  }

  const expectedFirstSequence = previousState.eventSequence + 1;
  resolution.events.forEach((event, index) => {
    const expectedSequence = expectedFirstSequence + index;
    if (
      event.matchId !== previousState.id ||
      event.revision !== nextState.revision ||
      event.sequence !== expectedSequence
    ) {
      throw new ActionPersistenceInvariantError(
        "Accepted resolution events must be contiguous and belong to the new revision",
      );
    }
  });

  const expectedFinalSequence = previousState.eventSequence + resolution.events.length;
  if (nextState.eventSequence !== expectedFinalSequence) {
    throw new ActionPersistenceInvariantError(
      "Snapshot eventSequence must equal the last appended event sequence",
    );
  }

  if (
    resolution.jobs.some(
      (job) =>
        job.matchId !== nextState.id ||
        job.expectedRevision !== nextState.revision ||
        job.phase !== nextState.phase,
    )
  ) {
    throw new ActionPersistenceInvariantError(
      "Scheduled jobs must target the phase and revision produced by the resolution",
    );
  }

  if (
    (resolution.callbackIntents ?? []).some(
      (callback) =>
        callback.matchId !== nextState.id || callback.expectedRevision !== nextState.revision,
    )
  ) {
    throw new ActionPersistenceInvariantError(
      "Callback intents must target the match and revision produced by the resolution",
    );
  }
}

function matchValues(state: MatchState): typeof schema.matches.$inferInsert {
  const encoded = encodeMatchState(state);
  return {
    bundleVersion: state.bundleVersion,
    chatId: BigInt(state.groupChatId),
    contentHash: state.contentHash,
    deadlineAt: state.deadlineAt === null ? null : dateFromInstant(state.deadlineAt),
    id: state.id,
    phase: state.phase,
    revision: state.revision,
    stateJson: encoded.snapshot,
    status: state.status,
  };
}

function playerValues(
  matchId: string,
  state: MatchState,
): (typeof schema.matchPlayers.$inferInsert)[] {
  return encodeMatchState(state).players.map((player) => ({
    matchId,
    playerId: player.playerId,
    publicState: player.publicState,
    secretJson: player.secretState,
    slot: player.slot,
    userId: player.userId,
  }));
}

function eventValues(event: GameEvent): typeof schema.gameEvents.$inferInsert {
  return {
    actorPlayerId: event.actorPlayerId,
    audience: event.audience,
    causalParentId: event.causalParentId,
    eventId: event.eventId,
    matchId: event.matchId,
    occurredAt: dateFromInstant(event.occurredAt),
    payload: event.payload,
    revision: event.revision,
    sequence: event.sequence,
    targetPlayerId: event.targetPlayerId,
    type: event.type,
  };
}

function eventFromRow(row: typeof schema.gameEvents.$inferSelect): GameEvent {
  return {
    ...(row.actorPlayerId === null ? {} : { actorPlayerId: row.actorPlayerId }),
    audience: row.audience as GameEvent["audience"],
    ...(row.causalParentId === null ? {} : { causalParentId: row.causalParentId }),
    eventId: row.eventId,
    matchId: row.matchId,
    occurredAt: row.occurredAt.toISOString(),
    payload: row.payload,
    revision: row.revision,
    sequence: row.sequence,
    ...(row.targetPlayerId === null ? {} : { targetPlayerId: row.targetPlayerId }),
    type: row.type as GameEvent["type"],
  };
}

async function outboxValues(
  transaction: DatabaseTransaction,
  matchId: string,
  intents: AcceptedResolution["outboxIntents"],
  availableAt: Date,
): Promise<(typeof schema.outbox.$inferInsert)[]> {
  const values: (typeof schema.outbox.$inferInsert)[] = [];
  for (const intent of intents) {
    let payload = intent.payload;
    const targetPlayerId = payload["_target_player_id"];
    if (typeof targetPlayerId === "string") {
      const [target] = await transaction
        .select({ telegramUserId: schema.users.telegramUserId })
        .from(schema.matchPlayers)
        .innerJoin(schema.users, eq(schema.users.id, schema.matchPlayers.userId))
        .where(
          and(
            eq(schema.matchPlayers.matchId, matchId),
            eq(schema.matchPlayers.playerId, targetPlayerId),
          ),
        )
        .limit(1);
      if (target?.telegramUserId === null || target === undefined) {
        throw new ActionPersistenceInvariantError(
          `Moderation outbox intent references player ${targetPlayerId} without Telegram binding`,
        );
      }
      const telegramPayload = Object.fromEntries(
        Object.entries(payload).filter(([key]) => key !== "_target_player_id"),
      );
      payload = { ...telegramPayload, user_id: target.telegramUserId.toString() };
    }
    if (intent.audience.startsWith("player:")) {
      const playerId = intent.audience.slice("player:".length);
      const [recipient] = await transaction
        .select({ dmChatId: schema.users.dmChatId })
        .from(schema.matchPlayers)
        .innerJoin(schema.users, eq(schema.users.id, schema.matchPlayers.userId))
        .where(
          and(eq(schema.matchPlayers.matchId, matchId), eq(schema.matchPlayers.playerId, playerId)),
        )
        .limit(1);
      if (recipient?.dmChatId === null || recipient === undefined) {
        throw new ActionPersistenceInvariantError(
          `Private outbox intent references player ${playerId} without a DM binding`,
        );
      }
      payload = { ...payload, chat_id: recipient.dmChatId.toString() };
    }
    values.push({
      audience: intent.audience,
      availableAt,
      dedupeKey: intent.dedupeKey,
      id: intent.id,
      matchId,
      method: intent.type,
      payload,
    });
  }
  return values;
}

async function replacePlayers(transaction: DatabaseTransaction, state: MatchState): Promise<void> {
  await transaction.delete(schema.matchPlayers).where(eq(schema.matchPlayers.matchId, state.id));
  const values = playerValues(state.id, state);
  if (values.length > 0) {
    await transaction.insert(schema.matchPlayers).values(values);
  }
}

async function persistT14Artifacts(
  transaction: DatabaseTransaction,
  resolution: AcceptedResolution,
): Promise<void> {
  const artifacts = resolution.t14;
  if (artifacts === undefined) return;
  if (resolution.state.phase !== "DEBRIEF" || resolution.state.status !== "COMPLETED") {
    throw new ActionPersistenceInvariantError(
      "T14 artifacts may only be persisted for a completed DEBRIEF",
    );
  }
  if (!resolution.state.statsEligibility && artifacts.profileApplications.length > 0) {
    throw new ActionPersistenceInvariantError(
      "A stats-ineligible DEBRIEF cannot contain profile applications",
    );
  }
  await transaction
    .insert(schema.matchDebriefs)
    .values({ matchId: resolution.state.id, projectionJson: artifacts.projection })
    .onConflictDoNothing({ target: schema.matchDebriefs.matchId });

  for (const application of artifacts.profileApplications) {
    const [user] = await transaction
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, application.userId))
      .for("update")
      .limit(1);
    if (user === undefined) {
      throw new ActionPersistenceInvariantError(
        `T14 profile application references missing user ${application.userId}`,
      );
    }
    const inserted = await transaction
      .insert(schema.profileMatchApplications)
      .values({
        deltaJson: application.delta,
        matchId: resolution.state.id,
        userId: application.userId,
      })
      .onConflictDoNothing({
        target: [schema.profileMatchApplications.matchId, schema.profileMatchApplications.userId],
      })
      .returning({ userId: schema.profileMatchApplications.userId });
    if (inserted.length === 0) continue;

    const [profile] = await transaction
      .select({ counters: schema.profiles.countersJson })
      .from(schema.profiles)
      .where(eq(schema.profiles.userId, application.userId))
      .for("update")
      .limit(1);
    const counters = addProfileCounters(profile?.counters, application.delta);
    await transaction
      .insert(schema.profiles)
      .values({ countersJson: counters, userId: application.userId })
      .onConflictDoUpdate({
        set: { countersJson: counters, updatedAt: new Date() },
        target: schema.profiles.userId,
      });
  }
}

export class PostgresActionTransaction implements ActionTransaction {
  readonly #transaction: DatabaseTransaction;

  public constructor(transaction: DatabaseTransaction) {
    this.#transaction = transaction;
  }

  public async claimTelegramUpdate(telegramUpdateId: bigint, actionId: string): Promise<boolean> {
    const inserted = await this.#transaction
      .insert(schema.processedUpdates)
      .values({ actionId, telegramUpdateId })
      .onConflictDoNothing({ target: schema.processedUpdates.telegramUpdateId })
      .returning({ telegramUpdateId: schema.processedUpdates.telegramUpdateId });

    return inserted.length === 1;
  }

  public async findReceiptByActionId(actionId: string): Promise<ActionReceipt | null> {
    const [row] = await this.#transaction
      .select({ receipt: schema.actionReceipts.receiptJson })
      .from(schema.actionReceipts)
      .where(eq(schema.actionReceipts.actionId, actionId))
      .limit(1);

    return row?.receipt ?? null;
  }

  public async findReceiptByTelegramUpdateId(
    telegramUpdateId: bigint,
  ): Promise<ActionReceipt | null> {
    const [row] = await this.#transaction
      .select({ receipt: schema.actionReceipts.receiptJson })
      .from(schema.processedUpdates)
      .innerJoin(
        schema.actionReceipts,
        eq(schema.actionReceipts.actionId, schema.processedUpdates.actionId),
      )
      .where(eq(schema.processedUpdates.telegramUpdateId, telegramUpdateId))
      .limit(1);

    return row?.receipt ?? null;
  }

  public async loadMatchForUpdate(matchId: string): Promise<MatchState | null> {
    const [row] = await this.#transaction
      .select()
      .from(schema.matches)
      .where(eq(schema.matches.id, matchId))
      .for("update")
      .limit(1);
    if (row === undefined) {
      return null;
    }

    const playerRows = await this.#transaction
      .select()
      .from(schema.matchPlayers)
      .where(eq(schema.matchPlayers.matchId, matchId))
      .orderBy(schema.matchPlayers.slot);
    const players: StoredMatchPlayer[] = playerRows.map((player) => ({
      playerId: player.playerId,
      publicState: player.publicState,
      secretState: player.secretJson,
      slot: player.slot,
      userId: player.userId,
    }));
    const state = decodeMatchState(row.stateJson, players);
    assertSnapshotColumns(row, state);

    const [eventCursor] = await this.#transaction
      .select({
        count: count(schema.gameEvents.sequence),
        maxSequence: max(schema.gameEvents.sequence),
      })
      .from(schema.gameEvents)
      .where(eq(schema.gameEvents.matchId, matchId));
    const persistedEventCount = eventCursor?.count ?? 0;
    const persistedMaxSequence = eventCursor?.maxSequence ?? 0;
    if (
      persistedEventCount !== state.eventSequence ||
      persistedMaxSequence !== state.eventSequence
    ) {
      throw new ActionPersistenceInvariantError(
        "Match eventSequence does not describe a contiguous persisted event stream",
      );
    }

    return state;
  }

  public async loadGameEvents(matchId: string): Promise<readonly GameEvent[]> {
    const rows = await this.#transaction
      .select()
      .from(schema.gameEvents)
      .where(eq(schema.gameEvents.matchId, matchId))
      .orderBy(schema.gameEvents.sequence);
    return rows.map(eventFromRow);
  }

  public async persistAcceptedResolution(
    previousState: MatchState,
    resolution: AcceptedResolution,
  ): Promise<void> {
    assertAcceptedResolution(previousState, resolution);
    const nextState = resolution.state;
    const values = matchValues(nextState);
    const updated = await this.#transaction
      .update(schema.matches)
      .set({
        bundleVersion: values.bundleVersion,
        chatId: values.chatId,
        contentHash: values.contentHash,
        deadlineAt: values.deadlineAt,
        phase: values.phase,
        revision: values.revision,
        stateJson: values.stateJson,
        status: values.status,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.matches.id, previousState.id),
          eq(schema.matches.revision, previousState.revision),
        ),
      )
      .returning({ revision: schema.matches.revision });

    if (updated.length !== 1) {
      const [current] = await this.#transaction
        .select({ revision: schema.matches.revision })
        .from(schema.matches)
        .where(eq(schema.matches.id, previousState.id))
        .limit(1);
      throw new OptimisticRevisionConflictError(
        previousState.id,
        previousState.revision,
        current?.revision ?? -1,
      );
    }

    await replacePlayers(this.#transaction, nextState);

    if (resolution.events.length > 0) {
      await this.#transaction.insert(schema.gameEvents).values(resolution.events.map(eventValues));
    }

    await persistT14Artifacts(this.#transaction, resolution);

    if (resolution.jobs.length > 0) {
      await this.#transaction.insert(schema.scheduledJobs).values(
        resolution.jobs.map((job) => ({
          expectedRevision: job.expectedRevision,
          id: job.id,
          matchId: job.matchId,
          phase: job.phase,
          runAt: dateFromInstant(job.runAt),
          type: job.type,
        })),
      );
    }

    if (resolution.outboxIntents.length > 0) {
      const firstEvent = resolution.events[0];
      const availableAt =
        firstEvent === undefined ? new Date() : dateFromInstant(firstEvent.occurredAt);
      await this.#transaction
        .insert(schema.outbox)
        .values(
          await outboxValues(
            this.#transaction,
            nextState.id,
            resolution.outboxIntents,
            availableAt,
          ),
        );
    }

    if ((resolution.callbackIntents?.length ?? 0) > 0) {
      await this.#transaction.insert(schema.callbackTokens).values(
        (resolution.callbackIntents ?? []).map((callback) => ({
          actionTemplate: {
            kind: callback.actionType,
            matchId: callback.matchId,
            payload: callback.payload,
          },
          actorId: callback.actorId,
          expectedRevision: callback.expectedRevision,
          expiresAt: dateFromInstant(callback.expiresAt),
          matchId: callback.matchId,
          token: callback.token,
        })),
      );
    }
  }

  public async saveReceipt(receipt: ActionReceipt): Promise<void> {
    await this.#transaction.insert(schema.actionReceipts).values({
      actionId: receipt.actionId,
      matchId: receipt.matchId,
      receiptJson: receipt,
      resultCode: receipt.resultCode,
    });
  }
}

export class PostgresActionRepository implements ActionTransactionRepository {
  readonly #database: Database;

  public constructor(database: Database) {
    this.#database = database;
  }

  public async createMatch(state: MatchState): Promise<void> {
    await this.#database.transaction(async (transaction) => {
      await transaction.insert(schema.matches).values(matchValues(state));
      const values = playerValues(state.id, state);
      if (values.length > 0) {
        await transaction.insert(schema.matchPlayers).values(values);
      }
    });
  }

  public withTransaction<T>(operation: (transaction: ActionTransaction) => Promise<T>): Promise<T> {
    return this.#database.transaction((transaction) =>
      operation(new PostgresActionTransaction(transaction)),
    );
  }
}
