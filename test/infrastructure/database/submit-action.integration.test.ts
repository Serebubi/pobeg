import { resolve } from "node:path";

import { asc, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { GameContentBundle } from "../../../src/application/content/content-bundle.js";
import {
  SubmitAction,
  type ActionResolver,
  type ActionTransaction,
  type ActionTransactionRepository,
} from "../../../src/application/actions/index.js";
import {
  createLobbyState,
  resolveAction,
  type MatchState,
  type ResolutionContext,
  type StartReadyCheckCommand,
} from "../../../src/domain/game/index.js";
import {
  createDatabaseRuntime,
  type DatabaseRuntime,
} from "../../../src/infrastructure/database/database-runtime.js";
import { PostgresActionRepository } from "../../../src/infrastructure/database/postgres-action-repository.js";
import * as schema from "../../../src/infrastructure/database/schema.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";

const MATCH_ID = "00000000-0000-4000-8000-000000000001";
const GROUP_CHAT_ID = -1_001_234_567_890n;
const NOW = "2026-07-15T09:00:00.000Z";
const databaseUrl = process.env["TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const integrationDescribe = databaseUrl === undefined ? describe.skip : describe;

function uuidFor(ordinal: number): string {
  return `00000000-0000-4000-8000-${String(ordinal).padStart(12, "0")}`;
}

function createContext(): ResolutionContext {
  return {
    createId: (kind, ordinal) => {
      const namespace = kind === "EVENT" ? 1_000 : kind === "JOB" ? 2_000 : 3_000;
      return uuidFor(namespace + ordinal);
    },
    now: NOW,
  };
}

const persistenceResolver: ActionResolver = (state, command, content, context) => {
  const result = resolveAction(state, command, content, context);
  if (!result.ok) {
    return result;
  }

  const firstEvent = result.events[0];
  if (firstEvent === undefined) {
    throw new Error("The test resolver expects the base resolver to emit an event");
  }

  const sequence = firstEvent.sequence + 1;
  return {
    ...result,
    events: [
      firstEvent,
      {
        audience: "system",
        eventId: uuidFor(1_000 + sequence),
        matchId: result.state.id,
        occurredAt: context.now,
        payload: { persistedBy: "T06" },
        revision: result.state.revision,
        sequence,
        type: "PHASE_TRANSITIONED",
      },
    ],
    outboxIntents: [
      {
        audience: "public",
        dedupeKey: `match:${result.state.id}:action:${command.actionId}:public`,
        id: context.createId("OUTBOX", result.state.revision),
        payload: { revision: result.state.revision },
        type: "sendMessage",
      },
    ],
    state: {
      ...result.state,
      eventSequence: sequence,
    },
  };
};

function createLobby(content: GameContentBundle): MatchState {
  const players = Array.from({ length: 6 }, (_, index) => ({
    id: `p${String(index + 1)}`,
    seat: index + 1,
    userId: `user-${String(index + 1)}`,
  }));

  return createLobbyState(
    {
      groupChatId: GROUP_CHAT_ID.toString(),
      hostPlayerId: "p1",
      id: MATCH_ID,
      players,
      revealOrder: players.map((player) => player.id),
      scenarioId: content.verticalSlice.scenarioId,
      seed: 20_260_715,
    },
    content,
  );
}

function createCommand(actionOrdinal: number): StartReadyCheckCommand {
  return {
    actionId: uuidFor(actionOrdinal),
    actorId: "user-1",
    expectedRevision: 0,
    issuedAt: NOW,
    matchId: MATCH_ID,
    payload: {},
    type: "START_READY_CHECK",
  };
}

async function clearDatabase(database: DatabaseRuntime): Promise<void> {
  await database.orm.delete(schema.callbackTokens);
  await database.orm.delete(schema.activePlayerClaims);
  await database.orm.delete(schema.lobbyTokens);
  await database.orm.delete(schema.outbox);
  await database.orm.delete(schema.scheduledJobs);
  await database.orm.delete(schema.gameEvents);
  await database.orm.delete(schema.actionReceipts);
  await database.orm.delete(schema.processedUpdates);
  await database.orm.delete(schema.matchPlayers);
  await database.orm.delete(schema.matches);
  await database.orm.delete(schema.profiles);
  await database.orm.delete(schema.users);
  await database.orm.delete(schema.chatInstallations);
  await database.orm.delete(schema.contentBundles);
}

async function seedMatch(
  database: DatabaseRuntime,
  repository: PostgresActionRepository,
  content: GameContentBundle,
): Promise<void> {
  await database.orm.insert(schema.contentBundles).values({
    active: true,
    hash: content.contentHash,
    manifestJson: { ...content.manifest },
    version: content.bundleVersion,
  });
  await database.orm.insert(schema.chatInstallations).values({
    chatId: GROUP_CHAT_ID,
    permissionSnapshot: { canInviteUsers: true, canRestrictMembers: true },
    title: "T06 integration match",
  });
  await database.orm.insert(schema.users).values(
    Array.from({ length: 6 }, (_, index) => ({
      id: `user-${String(index + 1)}`,
      telegramUserId: BigInt(10_000 + index),
    })),
  );
  await repository.createMatch(createLobby(content));
}

function createFailingReceiptRepository(
  repository: ActionTransactionRepository,
): ActionTransactionRepository {
  return {
    withTransaction: <T>(operation: (transaction: ActionTransaction) => Promise<T>): Promise<T> =>
      repository.withTransaction((transaction) => {
        const failingTransaction: ActionTransaction = {
          claimTelegramUpdate: (updateId, actionId) =>
            transaction.claimTelegramUpdate(updateId, actionId),
          findReceiptByActionId: (actionId) => transaction.findReceiptByActionId(actionId),
          findReceiptByTelegramUpdateId: (updateId) =>
            transaction.findReceiptByTelegramUpdateId(updateId),
          loadGameEvents: (matchId) => transaction.loadGameEvents(matchId),
          loadMatchForUpdate: (matchId) => transaction.loadMatchForUpdate(matchId),
          persistAcceptedResolution: (previousState, resolution) =>
            transaction.persistAcceptedResolution(previousState, resolution),
          saveReceipt: () => {
            throw new Error("injected receipt failure");
          },
        };

        return operation(failingTransaction);
      }),
  };
}

integrationDescribe("PostgreSQL SubmitAction transaction", () => {
  let content: GameContentBundle;
  let database: DatabaseRuntime;
  let repository: PostgresActionRepository;

  beforeAll(async () => {
    if (databaseUrl === undefined) {
      throw new Error("The integration suite requires DATABASE_URL or TEST_DATABASE_URL");
    }

    database = createDatabaseRuntime(databaseUrl);
    await migrate(database.orm, { migrationsFolder: resolve(process.cwd(), "drizzle") });
    content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
    repository = new PostgresActionRepository(database.orm);
  });

  afterAll(async () => {
    await clearDatabase(database);
    await database.close();
  });

  beforeEach(async () => {
    await clearDatabase(database);
    await seedMatch(database, repository, content);
  });

  it("commits the full snapshot, contiguous events, job, outbox, receipt, and update atomically", async () => {
    const submitAction = new SubmitAction({
      content,
      createResolutionContext: createContext,
      repository,
      resolver: persistenceResolver,
    });

    const receipt = await submitAction.execute({
      command: createCommand(100),
      telegramUpdateId: 500n,
    });

    expect(receipt).toMatchObject({
      actionId: uuidFor(100),
      resultCode: "APPLIED",
      revision: 1,
      telegramUpdateId: "500",
    });
    expect(receipt.eventIds).toHaveLength(2);
    expect(receipt.jobIds).toHaveLength(1);
    expect(receipt.outboxIds).toHaveLength(1);

    const [matchRow] = await database.orm.select().from(schema.matches);
    expect(matchRow).toMatchObject({ phase: "READY_CHECK", revision: 1, status: "LOBBY" });
    expect(matchRow?.stateJson.eventSequence).toBe(2);
    expect(Object.hasOwn(matchRow?.stateJson ?? {}, "players")).toBe(false);

    const playerRows = await database.orm
      .select()
      .from(schema.matchPlayers)
      .orderBy(asc(schema.matchPlayers.slot));
    expect(playerRows).toHaveLength(6);
    expect(Object.keys(playerRows[0]?.publicState ?? {})).not.toContain("cards");
    expect(Object.keys(playerRows[0]?.publicState ?? {})).not.toContain("role");
    expect(Object.keys(playerRows[0]?.publicState ?? {})).not.toContain("userId");
    expect(Object.keys(playerRows[0]?.secretJson ?? {}).sort()).toEqual(["cards", "role"]);

    const events = await database.orm
      .select()
      .from(schema.gameEvents)
      .orderBy(asc(schema.gameEvents.sequence));
    expect(events.map((event) => event.sequence)).toEqual([1, 2]);
    expect(events.map((event) => event.revision)).toEqual([1, 1]);
    expect(await database.orm.select().from(schema.scheduledJobs)).toHaveLength(1);
    expect(await database.orm.select().from(schema.outbox)).toHaveLength(1);
    expect(await database.orm.select().from(schema.actionReceipts)).toHaveLength(1);
    expect(await database.orm.select().from(schema.processedUpdates)).toHaveLength(1);
  });

  it("applies exactly one of two concurrent actions carrying the same expected revision", async () => {
    const submitAction = new SubmitAction({
      content,
      createResolutionContext: createContext,
      repository,
      resolver: persistenceResolver,
    });

    const receipts = await Promise.all([
      submitAction.execute({ command: createCommand(101), telegramUpdateId: 501n }),
      submitAction.execute({ command: createCommand(102), telegramUpdateId: 502n }),
    ]);

    expect(receipts.map((receipt) => receipt.resultCode).sort()).toEqual([
      "APPLIED",
      "STALE_ACTION",
    ]);
    expect(receipts.filter((receipt) => receipt.resultCode === "APPLIED")).toHaveLength(1);
    expect(await database.orm.select().from(schema.gameEvents)).toHaveLength(2);
    expect(await database.orm.select().from(schema.scheduledJobs)).toHaveLength(1);
    expect(await database.orm.select().from(schema.outbox)).toHaveLength(1);
    expect(await database.orm.select().from(schema.actionReceipts)).toHaveLength(2);

    const [matchRow] = await database.orm.select().from(schema.matches);
    expect(matchRow?.revision).toBe(1);
  });

  it("returns saved receipts for concurrent duplicate updates and repeated action IDs", async () => {
    const submitAction = new SubmitAction({
      content,
      createResolutionContext: createContext,
      repository,
      resolver: persistenceResolver,
    });
    const input = { command: createCommand(103), telegramUpdateId: 503n } as const;

    const [first, duplicateUpdate] = await Promise.all([
      submitAction.execute(input),
      submitAction.execute(input),
    ]);
    const duplicateAction = await submitAction.execute({
      command: input.command,
      telegramUpdateId: 504n,
    });
    const replayedUpdate = await submitAction.execute({
      command: createCommand(104),
      telegramUpdateId: 503n,
    });

    expect(duplicateUpdate).toEqual(first);
    expect(duplicateAction).toEqual(first);
    expect(replayedUpdate).toEqual(first);
    expect(await database.orm.select().from(schema.gameEvents)).toHaveLength(2);
    expect(await database.orm.select().from(schema.scheduledJobs)).toHaveLength(1);
    expect(await database.orm.select().from(schema.outbox)).toHaveLength(1);
    expect(await database.orm.select().from(schema.actionReceipts)).toHaveLength(1);
    expect(await database.orm.select().from(schema.processedUpdates)).toHaveLength(2);
  });

  it("rolls back the snapshot, players, events, jobs, outbox, receipt, and update together", async () => {
    const submitAction = new SubmitAction({
      content,
      createResolutionContext: createContext,
      repository: createFailingReceiptRepository(repository),
      resolver: persistenceResolver,
    });

    await expect(
      submitAction.execute({ command: createCommand(105), telegramUpdateId: 505n }),
    ).rejects.toThrow("injected receipt failure");

    const [matchRow] = await database.orm.select().from(schema.matches);
    expect(matchRow).toMatchObject({ phase: null, revision: 0, status: "LOBBY" });
    expect(matchRow?.stateJson.eventSequence).toBe(0);
    expect(await database.orm.select().from(schema.matchPlayers)).toHaveLength(6);
    expect(await database.orm.select().from(schema.gameEvents)).toHaveLength(0);
    expect(await database.orm.select().from(schema.scheduledJobs)).toHaveLength(0);
    expect(await database.orm.select().from(schema.outbox)).toHaveLength(0);
    expect(await database.orm.select().from(schema.actionReceipts)).toHaveLength(0);
    expect(await database.orm.select().from(schema.processedUpdates)).toHaveLength(0);
  });

  it("persists a revision conflict receipt without changing the aggregate", async () => {
    const [storedMatch] = await database.orm.select().from(schema.matches);
    if (storedMatch === undefined) {
      throw new Error("Expected a seeded match");
    }

    await database.orm
      .update(schema.matches)
      .set({ revision: 1, stateJson: { ...storedMatch.stateJson, revision: 1 } })
      .where(eq(schema.matches.id, MATCH_ID));

    const submitAction = new SubmitAction({
      content,
      createResolutionContext: createContext,
      repository,
    });
    const receipt = await submitAction.execute({
      command: createCommand(106),
      telegramUpdateId: 506n,
    });

    expect(receipt).toMatchObject({ resultCode: "STALE_ACTION", revision: 1 });
    expect(await database.orm.select().from(schema.gameEvents)).toHaveLength(0);
    expect(await database.orm.select().from(schema.scheduledJobs)).toHaveLength(0);
    expect(await database.orm.select().from(schema.outbox)).toHaveLength(0);
    expect(await database.orm.select().from(schema.actionReceipts)).toHaveLength(1);
  });
});
