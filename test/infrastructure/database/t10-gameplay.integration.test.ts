import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { and, asc, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { SubmitAction } from "../../../src/application/actions/index.js";
import type { GameContentBundle } from "../../../src/application/content/content-bundle.js";
import { HandleDeadline } from "../../../src/application/deadlines/index.js";
import type {
  ApplyLobbyCallbackInput,
  TelegramUser,
} from "../../../src/application/telegram/index.js";
import {
  createLobbyState,
  selectLeaderPlayerId,
  type MatchState,
  type T10ActionCommand,
} from "../../../src/domain/game/index.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";
import {
  createDatabaseRuntime,
  type DatabaseRuntime,
} from "../../../src/infrastructure/database/database-runtime.js";
import { PostgresActionRepository } from "../../../src/infrastructure/database/postgres-action-repository.js";
import { PostgresTelegramLobbyRepository } from "../../../src/infrastructure/database/postgres-telegram-lobby-repository.js";
import { PostgresWorkerRepository } from "../../../src/infrastructure/database/postgres-worker-repository.js";
import * as schema from "../../../src/infrastructure/database/schema.js";
import { ScheduledJobsWorker } from "../../../src/processes/worker/scheduled-jobs-worker.js";

const MATCH_ID = "00000000-0000-4000-8000-000000001010";
const SECOND_MATCH_ID = "00000000-0000-4000-8000-000000001011";
const GROUP_CHAT_ID = -1_010_000_000_010n;
const START_AT = "2026-07-15T16:00:00.000Z";
const databaseUrl = process.env["TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const integrationDescribe = databaseUrl === undefined ? describe.skip : describe;

function telegramId(seat: number): number {
  return 101_000 + seat;
}

function userId(seat: number): string {
  return `tg:${String(telegramId(seat))}`;
}

function telegramUser(seat: number): TelegramUser {
  return { first_name: `T10 Player ${String(seat)}`, id: telegramId(seat) };
}

function discussionState(
  content: GameContentBundle,
  matchId = MATCH_ID,
  overrides: Partial<MatchState> = {},
): MatchState {
  const lobby = createLobbyState(
    {
      groupChatId: GROUP_CHAT_ID.toString(),
      hostPlayerId: "p1",
      id: matchId,
      players: Array.from({ length: 6 }, (_, index) => ({
        id: `p${String(index + 1)}`,
        seat: index + 1,
        userId: userId(index + 1),
      })),
      revealOrder: ["p1", "p2", "p3", "p4", "p5", "p6"],
      scenarioId: content.verticalSlice.scenarioId,
      seed: content.verticalSlice.testOverrides.seed,
    },
    content,
  );
  const slots = new Map(content.verticalSlice.slots.map((slot) => [slot.slotId, slot]));
  const dealt: MatchState = {
    ...lobby,
    deadlineAt: "2026-07-15T16:01:15.000Z",
    phase: "SKILL_DISCUSSION",
    phaseIteration: 1,
    players: lobby.players.map((player) => {
      const slot = slots.get(player.id);
      if (slot === undefined) throw new Error(`Missing slot ${player.id}`);
      return {
        ...player,
        acknowledgedCards: true,
        cards: {
          conditionId: slot.conditionId,
          itemId: slot.itemId,
          pastId: slot.pastId,
          skillId: slot.skillId,
          statusId: slot.statusId,
          taskId: slot.taskId,
        },
        role:
          player.id === content.verticalSlice.testOverrides.snitchSlotId
            ? ("SNITCH" as const)
            : ("PRISONER" as const),
      };
    }),
    status: "ACTIVE",
  };
  const withLeader = { ...dealt, leaderPlayerId: selectLeaderPlayerId(dealt, content) };
  return { ...withLeader, ...overrides };
}

function itemId(state: MatchState, playerId: string): string {
  const item = state.players.find(({ id }) => id === playerId)?.cards.itemId;
  if (item === null || item === undefined) throw new Error(`Missing item for ${playerId}`);
  return item;
}

function differentItem(content: GameContentBundle, item: string): string {
  const different = content.cards.items.find(({ id }) => id !== item)?.id;
  if (different === undefined) throw new Error("Missing alternative catalog item");
  return different;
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

integrationDescribe("PostgreSQL T10 deals and item shows", () => {
  let actionRepository: PostgresActionRepository;
  let content: GameContentBundle;
  let database: DatabaseRuntime;
  let telegramRepository: PostgresTelegramLobbyRepository;
  let workerRepository: PostgresWorkerRepository;
  let updateId: bigint;

  beforeAll(async () => {
    if (databaseUrl === undefined) throw new Error("Integration database URL is required");
    database = createDatabaseRuntime(databaseUrl);
    await migrate(database.orm, { migrationsFolder: resolve(process.cwd(), "drizzle") });
    content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
    actionRepository = new PostgresActionRepository(database.orm);
    telegramRepository = new PostgresTelegramLobbyRepository(database.orm, content);
    workerRepository = new PostgresWorkerRepository(database.orm);
  });

  afterAll(async () => {
    await clearDatabase(database);
    await database.close();
  });

  beforeEach(async () => {
    await clearDatabase(database);
    updateId = 1_010_000n;
    await database.orm.insert(schema.contentBundles).values({
      active: true,
      hash: content.contentHash,
      manifestJson: { ...content.manifest },
      version: content.bundleVersion,
    });
    await database.orm.insert(schema.chatInstallations).values({
      botStatus: "administrator",
      chatId: GROUP_CHAT_ID,
      permissionSnapshot: { canInviteUsers: true, canRestrictMembers: true },
      title: "T10 integration match",
    });
    await database.orm.insert(schema.users).values(
      Array.from({ length: 6 }, (_, index) => ({
        displayName: `T10 Player ${String(index + 1)}`,
        dmChatId: BigInt(1_010_000 + index + 1),
        id: userId(index + 1),
        telegramUserId: BigInt(telegramId(index + 1)),
      })),
    );
    await actionRepository.createMatch(discussionState(content));
  });

  async function loadState(matchId = MATCH_ID): Promise<MatchState> {
    return actionRepository.withTransaction(async (transaction) => {
      const state = await transaction.loadMatchForUpdate(matchId);
      if (state === null) throw new Error(`Match ${matchId} disappeared`);
      return state;
    });
  }

  async function submit<T extends T10ActionCommand["type"]>(
    state: MatchState,
    type: T,
    actorSeat: number,
    payload: Extract<T10ActionCommand, { type: T }>["payload"],
  ) {
    updateId += 1n;
    const receipt = await new SubmitAction({ content, repository: actionRepository }).execute({
      command: {
        actionId: randomUUID(),
        actorId: userId(actorSeat),
        expectedRevision: state.revision,
        issuedAt: START_AT,
        matchId: state.id,
        payload,
        type,
      } as Extract<T10ActionCommand, { type: T }>,
      telegramUpdateId: updateId,
    });
    return { receipt, state: await loadState(state.id) };
  }

  async function processDeadline(state: MatchState): Promise<MatchState> {
    const [job] = await database.orm
      .select()
      .from(schema.scheduledJobs)
      .where(
        and(
          eq(schema.scheduledJobs.matchId, state.id),
          eq(schema.scheduledJobs.expectedRevision, state.revision),
          eq(schema.scheduledJobs.type, "PHASE_DEADLINE"),
        ),
      )
      .orderBy(asc(schema.scheduledJobs.runAt));
    if (job === undefined) throw new Error("Current phase deadline was not persisted");
    const handler = new HandleDeadline({
      content,
      createResolutionContext: () => ({
        createId: () => randomUUID(),
        now: job.runAt.toISOString(),
      }),
      repository: workerRepository,
    });
    const worker = new ScheduledJobsWorker({
      batchSize: 100,
      clock: () => job.runAt,
      handleDeadline: handler,
      repository: workerRepository,
    });
    while ((await worker.runOnce()) > 0) {
      // Drain stale revisions and the one current normative deadline.
    }
    return loadState(state.id);
  }

  function callbackInput(
    token: string,
    actorSeat: number,
    callbackQueryId: string,
    callbackUpdateId: bigint,
  ): ApplyLobbyCallbackInput {
    return {
      actor: telegramUser(actorSeat),
      callbackChatId: BigInt(1_010_000 + actorSeat),
      callbackChatType: "private",
      callbackQueryId,
      now: new Date("2026-07-15T16:00:30.000Z"),
      playerPreflights: [],
      token,
      updateId: callbackUpdateId,
    };
  }

  it("runs private show → offer → one-time callback confirmation → deadline → atomic swap", async () => {
    let state = await loadState();
    const originalP1 = itemId(state, "p1");
    const originalP2 = itemId(state, "p2");
    ({ state } = await submit(state, "SHOW_ITEM", 1, { recipientPlayerId: "p2" }));
    expect(itemId(state, "p1")).toBe(originalP1);

    ({ state } = await submit(state, "OFFER_DEAL", 1, {
      partnerPlayerId: "p2",
      promisedItemId: originalP1,
    }));
    const callbacks = await database.orm
      .select()
      .from(schema.callbackTokens)
      .where(eq(schema.callbackTokens.matchId, MATCH_ID));
    const confirm = callbacks.find(({ actionTemplate, expectedRevision }) => {
      const payload = actionTemplate["payload"];
      return (
        actionTemplate["kind"] === "CONFIRM_DEAL" &&
        expectedRevision === state.revision &&
        typeof payload === "object" &&
        payload !== null &&
        !Array.isArray(payload) &&
        (payload as Record<string, unknown>)["promisedItemId"] === originalP2
      );
    });
    if (confirm === undefined) throw new Error("Partner confirmation callback was not persisted");

    const first = await telegramRepository.applyCallback(
      callbackInput(confirm.token, 2, "confirm-first", 1_010_101n),
    );
    expect(first.code).toBe("APPLIED");
    state = await loadState();
    const confirmedRevision = state.revision;
    const replay = await telegramRepository.applyCallback(
      callbackInput(confirm.token, 2, "confirm-replay", 1_010_102n),
    );
    expect(replay).toMatchObject({ code: "APPLIED", revision: confirmedRevision });
    expect((await loadState()).revision).toBe(confirmedRevision);

    state = await processDeadline(state);
    expect(itemId(state, "p1")).toBe(originalP2);
    expect(itemId(state, "p2")).toBe(originalP1);
    expect(state.deals[0]).toMatchObject({ resolution: "SWAPPED", status: "RESOLVED" });
    const events = await database.orm
      .select()
      .from(schema.gameEvents)
      .where(eq(schema.gameEvents.matchId, MATCH_ID));
    expect(events.filter(({ type }) => type === "DEAL_RESOLVED")).toHaveLength(1);
    const privatePayload = JSON.stringify(
      (await database.orm.select().from(schema.outbox)).filter(
        ({ matchId, audience }) => matchId === MATCH_ID && audience === "player:p2",
      ),
    );
    expect(privatePayload).toContain(
      content.cards.items.find(({ id }) => id === originalP1)?.title,
    );
  });

  it("cancels a lying deal, reveals and persists only the liar sanction, then blocks a new deal", async () => {
    let state = await loadState();
    const originalP1 = itemId(state, "p1");
    const originalP2 = itemId(state, "p2");
    ({ state } = await submit(state, "OFFER_DEAL", 1, {
      partnerPlayerId: "p2",
      promisedItemId: differentItem(content, originalP1),
    }));
    const dealId = state.deals[0]?.id ?? "";
    ({ state } = await submit(state, "CONFIRM_DEAL", 2, {
      dealId,
      promisedItemId: originalP2,
    }));
    state = await processDeadline(state);
    expect(itemId(state, "p1")).toBe(originalP1);
    expect(itemId(state, "p2")).toBe(originalP2);
    expect(state.players.find(({ id }) => id === "p1")?.dealBreaker).toBe(true);
    expect(state.players.find(({ id }) => id === "p1")?.publicReveals.item).toBe(true);
    expect(state.players.find(({ id }) => id === "p2")?.dealBreaker).toBe(false);

    await database.orm
      .update(schema.matches)
      .set({ status: "COMPLETED" })
      .where(eq(schema.matches.id, MATCH_ID));
    const nextMatch = discussionState(content, SECOND_MATCH_ID, {
      phase: "PAST_DISCUSSION",
      players: state.players,
    });
    await actionRepository.createMatch(nextMatch);
    const blocked = await submit(nextMatch, "OFFER_DEAL", 1, {
      partnerPlayerId: "p3",
      promisedItemId: originalP1,
    });
    expect(blocked.receipt.resultCode).toBe("FORBIDDEN_ACTION");
    const publicEvents = await database.orm
      .select()
      .from(schema.gameEvents)
      .where(
        and(eq(schema.gameEvents.matchId, MATCH_ID), eq(schema.gameEvents.audience, "public")),
      );
    expect(publicEvents.filter(({ type }) => type === "DEAL_BREAKER_MARKED")).toHaveLength(1);
  });

  it("keeps a pending proposal out of public snapshot/outbox, restores it from secret_json, and expires it", async () => {
    let state = await loadState();
    const promisedItemId = itemId(state, "p1");
    ({ state } = await submit(state, "OFFER_DEAL", 1, {
      partnerPlayerId: "p2",
      promisedItemId,
    }));

    const [matchRow] = await database.orm
      .select({ stateJson: schema.matches.stateJson })
      .from(schema.matches)
      .where(eq(schema.matches.id, MATCH_ID));
    const playerRows = await database.orm
      .select({
        publicState: schema.matchPlayers.publicState,
        secretJson: schema.matchPlayers.secretJson,
      })
      .from(schema.matchPlayers)
      .where(eq(schema.matchPlayers.matchId, MATCH_ID));
    expect(JSON.stringify(matchRow?.stateJson)).not.toContain(promisedItemId);
    expect(JSON.stringify(matchRow?.stateJson)).not.toContain(state.deals[0]?.id);
    expect(JSON.stringify(playerRows)).toContain(promisedItemId);
    expect(playerRows.every(({ publicState }) => publicState.dealStatus === "NONE")).toBe(true);
    expect((await loadState()).deals[0]).toMatchObject({
      initiatorPromisedItemId: promisedItemId,
      status: "PROPOSED",
    });
    const publicOutboxBefore = (await database.orm.select().from(schema.outbox)).filter(
      ({ matchId, audience }) => matchId === MATCH_ID && audience === "public",
    );
    expect(JSON.stringify(publicOutboxBefore)).not.toContain(promisedItemId);

    state = await processDeadline(state);
    expect(state.deals[0]?.status).toBe("EXPIRED");
    const publicOutboxAfter = (await database.orm.select().from(schema.outbox)).filter(
      ({ matchId, audience }) => matchId === MATCH_ID && audience === "public",
    );
    expect(JSON.stringify(publicOutboxAfter)).not.toContain(promisedItemId);
    expect(
      (await database.orm.select().from(schema.gameEvents)).filter(
        ({ matchId, type }) => matchId === MATCH_ID && type === "DEAL_EXPIRED",
      ),
    ).toHaveLength(1);
  });

  it("allows only one of two concurrent confirmations that compete for the same player", async () => {
    let state = await loadState();
    ({ state } = await submit(state, "OFFER_DEAL", 1, {
      partnerPlayerId: "p2",
      promisedItemId: itemId(state, "p1"),
    }));
    ({ state } = await submit(state, "OFFER_DEAL", 3, {
      partnerPlayerId: "p2",
      promisedItemId: itemId(state, "p3"),
    }));
    const [firstDeal, secondDeal] = state.deals;
    if (firstDeal === undefined || secondDeal === undefined) throw new Error("Expected two offers");
    const makeInput = (dealId: string, telegramUpdateId: bigint) => ({
      command: {
        actionId: randomUUID(),
        actorId: userId(2),
        expectedRevision: state.revision,
        issuedAt: START_AT,
        matchId: MATCH_ID,
        payload: { dealId, promisedItemId: itemId(state, "p2") },
        type: "CONFIRM_DEAL",
      } as const,
      telegramUpdateId,
    });
    const receipts = await Promise.all([
      new SubmitAction({ content, repository: actionRepository }).execute(
        makeInput(firstDeal.id, 1_010_201n),
      ),
      new SubmitAction({ content, repository: actionRepository }).execute(
        makeInput(secondDeal.id, 1_010_202n),
      ),
    ]);
    expect(receipts.map(({ resultCode }) => resultCode).sort()).toEqual([
      "APPLIED",
      "STALE_ACTION",
    ]);
    const final = await loadState();
    expect(final.deals.filter(({ status }) => status === "CONFIRMED")).toHaveLength(1);
    expect(final.players.find(({ id }) => id === "p2")?.dealStatus).toBe("CONFIRMED");
  });
});
