import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { and, asc, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { SubmitAction } from "../../../src/application/actions/index.js";
import type { GameContentBundle } from "../../../src/application/content/content-bundle.js";
import {
  DeliverOutbox,
  PermanentTelegramDeliveryError,
} from "../../../src/application/outbox/index.js";
import type { TelegramUser } from "../../../src/application/telegram/index.js";
import {
  appendT12Lifecycle,
  createLobbyState,
  normalizePenaltyRoom,
  resolveDeadline,
  selectLeaderPlayerId,
  type AcceptedResolution,
  type MatchState,
  type T12ActionCommand,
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

const MATCH_ID = "00000000-0000-4000-8000-000000001229";
const GROUP_CHAT_ID = -1_001_212_000_229n;
const NOW = new Date("2026-07-15T20:30:00.000Z");
const databaseUrl = process.env["TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const integrationDescribe = databaseUrl === undefined ? describe.skip : describe;

function telegramId(seat: number): number {
  return 121_200 + seat;
}

function userId(seat: number): string {
  return `tg:${String(telegramId(seat))}`;
}

function telegramUser(seat: number): TelegramUser {
  return { first_name: `T12 Player ${String(seat)}`, id: telegramId(seat) };
}

function stateFor(
  content: GameContentBundle,
  excludedCount: 0 | 2,
  phase: "CONDITION_DISCUSSION" | "FINAL_EXCLUSION" | "PAST_DISCUSSION",
): MatchState {
  const inputs = Array.from({ length: 6 }, (_, index) => ({
    id: `p${String(index + 1)}`,
    seat: index + 1,
    userId: userId(index + 1),
  }));
  const lobby = createLobbyState(
    {
      groupChatId: GROUP_CHAT_ID.toString(),
      hostPlayerId: "p1",
      id: MATCH_ID,
      players: inputs,
      revealOrder: inputs.map(({ id }) => id),
      scenarioId: content.verticalSlice.scenarioId,
      seed: content.verticalSlice.testOverrides.seed,
    },
    content,
  );
  const state: MatchState = {
    ...lobby,
    deadlineAt: new Date(NOW.getTime() + 75_000).toISOString(),
    penaltyRoom: {
      inputModes: {},
      letterCycles: [],
      observerInvites: [],
      playerIds: inputs.slice(0, excludedCount).map(({ id }) => id),
      relayAcceptedAt: {},
      relayOpen: excludedCount > 0,
      replyDeliveredPhaseKeys: [],
    },
    phase,
    phaseIteration: 1,
    players: lobby.players.map((player, index) => ({
      ...player,
      acknowledgedCards: true,
      cards: {
        conditionId: content.cards.conditions[index]?.id ?? null,
        itemId: content.cards.items[index]?.id ?? null,
        pastId: content.cards.pasts[index]?.id ?? null,
        skillId: content.cards.skills[index]?.id ?? null,
        statusId: content.cards.statuses[index]?.id ?? null,
        taskId: content.cards.tasks[index]?.id ?? null,
      },
      displayName: `T12 Player ${String(index + 1)}`,
      participation: index < excludedCount ? ("EXCLUDED" as const) : ("ACTIVE" as const),
      role: index === 5 ? ("SNITCH" as const) : ("PRISONER" as const),
    })),
    remainingExclusionSlots: 3 - excludedCount,
    status: "ACTIVE",
  };
  return { ...state, leaderPlayerId: selectLeaderPlayerId(state, content) };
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

integrationDescribe("PostgreSQL T12 penalty room", () => {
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
    updateId = 1_212_000n;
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
      title: "T12 integration match",
    });
  });

  async function seed(state: MatchState): Promise<void> {
    await database.orm.insert(schema.users).values(
      state.players.map((player) => ({
        displayName: player.displayName,
        dmChatId: BigInt(1_212_900 + player.seat),
        id: player.userId,
        telegramUserId: BigInt(telegramId(player.seat)),
      })),
    );
    await actionRepository.createMatch(state);
  }

  async function loadState(): Promise<MatchState> {
    return actionRepository.withTransaction(async (transaction) => {
      const state = await transaction.loadMatchForUpdate(MATCH_ID);
      if (state === null) throw new Error("T12 match disappeared");
      return state;
    });
  }

  async function submit<T extends T12ActionCommand["type"]>(
    state: MatchState,
    type: T,
    actorSeat: number,
    payload: Extract<T12ActionCommand, { type: T }>["payload"],
  ) {
    updateId += 1n;
    return new SubmitAction({ content, repository: actionRepository }).execute({
      command: {
        actionId: randomUUID(),
        actorId: userId(actorSeat),
        expectedRevision: state.revision,
        issuedAt: NOW.toISOString(),
        matchId: state.id,
        payload,
        type,
      } as Extract<T12ActionCommand, { type: T }>,
      telegramUpdateId: updateId,
    });
  }

  it("commits authority transfer and exclusion before a durable ban intent", async () => {
    let state = stateFor(content, 0, "PAST_DISCUSSION");
    const formerLeader = state.leaderPlayerId;
    if (formerLeader === null) throw new Error("Missing leader");
    state = {
      ...state,
      players: state.players.map((player) =>
        player.id === formerLeader
          ? { ...player, consecutiveMisses: 2, pendingAutoExclusion: true }
          : player,
      ),
    };
    await seed(state);
    await actionRepository.withTransaction(async (transaction) => {
      const locked = await transaction.loadMatchForUpdate(MATCH_ID);
      if (locked?.phase === null || locked === null) throw new Error("Missing locked state");
      const result = resolveDeadline(
        locked,
        { expectedRevision: locked.revision, matchId: locked.id, phase: locked.phase },
        content,
        { createId: () => randomUUID(), now: locked.deadlineAt ?? NOW.toISOString() },
      );
      if (!result.ok) throw new Error(result.code);
      await transaction.persistAcceptedResolution(locked, result);
    });

    const events = await database.orm
      .select()
      .from(schema.gameEvents)
      .orderBy(asc(schema.gameEvents.sequence));
    const transfer = events.findIndex(({ type }) => type === "AUTHORITY_TRANSFERRED");
    const exclusion = events.findIndex(({ type }) => type === "PLAYER_AUTO_EXCLUDED");
    expect(transfer).toBeGreaterThanOrEqual(0);
    expect(transfer).toBeLessThan(exclusion);
    const bans = await database.orm
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.method, "banChatMember"));
    expect(bans).toHaveLength(1);
    expect(bans[0]?.payload).toMatchObject({
      chat_id: GROUP_CHAT_ID.toString(),
      revoke_messages: false,
    });
    expect(bans[0]?.payload["user_id"]).toBe(BigInt(telegramId(6)).toString());
    expect((await loadState()).penaltyRoom.playerIds).toContain(formerLeader);
  });

  it("persists relay mode, signed DM delivery, rate state, and update replay protection", async () => {
    await seed(stateFor(content, 2, "CONDITION_DISCUSSION"));
    const state = await loadState();
    expect((await submit(state, "ENTER_PENALTY_RELAY", 1, {})).resultCode).toBe("APPLIED");
    updateId += 1n;
    const input = {
      chatId: 1_212_901n,
      now: NOW,
      text: "<b>signed & safe</b>",
      updateId,
      user: telegramUser(1),
    };
    const first = await telegramRepository.handlePrivateText(input);
    const replay = await telegramRepository.handlePrivateText(input);
    expect(first).toMatchObject({ code: "APPLIED" });
    expect(replay).toEqual(first);
    const reloaded = await loadState();
    expect(normalizePenaltyRoom(reloaded.penaltyRoom).inputModes["p1"]).toBe("RELAY");
    expect(normalizePenaltyRoom(reloaded.penaltyRoom).relayAcceptedAt["p1"]).toHaveLength(1);
    const relayRows = await database.orm
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.matchId, MATCH_ID), eq(schema.outbox.audience, "player:p2")));
    const rendered = JSON.stringify(relayRows);
    expect(rendered).toContain("&lt;b&gt;signed &amp; safe&lt;/b&gt;");
    expect(rendered).not.toContain("player:p3");
  });

  it("serializes concurrent proposal composers and callback-style votes by revision", async () => {
    await seed(stateFor(content, 2, "CONDITION_DISCUSSION"));
    const initialState = await loadState();
    const [left, right] = await Promise.all([
      submit(initialState, "START_PENALTY_PROPOSAL", 1, {}),
      submit(initialState, "START_PENALTY_PROPOSAL", 2, {}),
    ]);
    expect([left.resultCode, right.resultCode].sort()).toEqual(["APPLIED", "STALE_ACTION"]);
    const winnerSeat = left.resultCode === "APPLIED" ? 1 : 2;
    const loserSeat = winnerSeat === 1 ? 2 : 1;
    updateId += 1n;
    expect(
      await telegramRepository.handlePrivateText({
        chatId: BigInt(1_212_900 + winnerSeat),
        now: NOW,
        text: `proposal-${String(winnerSeat)}`,
        updateId,
        user: telegramUser(winnerSeat),
      }),
    ).toMatchObject({ code: "APPLIED" });
    let state = await loadState();
    expect((await submit(state, "START_PENALTY_PROPOSAL", loserSeat, {})).resultCode).toBe(
      "APPLIED",
    );
    updateId += 1n;
    expect(
      await telegramRepository.handlePrivateText({
        chatId: BigInt(1_212_900 + loserSeat),
        now: NOW,
        text: `proposal-${String(loserSeat)}`,
        updateId,
        user: telegramUser(loserSeat),
      }),
    ).toMatchObject({ code: "APPLIED" });
    state = await loadState();
    const proposals = normalizePenaltyRoom(state.penaltyRoom).letterCycles[0]?.proposals ?? [];
    expect(proposals).toHaveLength(2);
    const expectedRevision = state.revision;
    const [voteOne, voteTwo] = await Promise.all([
      submit(state, "VOTE_PENALTY_LETTER", 1, { proposalId: proposals[0]?.id ?? "" }),
      submit(state, "VOTE_PENALTY_LETTER", 2, { proposalId: proposals[1]?.id ?? "" }),
    ]);
    expect([voteOne.resultCode, voteTwo.resultCode].sort()).toEqual(["APPLIED", "STALE_ACTION"]);
    expect((await loadState()).revision).toBe(expectedRevision + 1);
  });

  it("durably chains TEAM_REVEAL unban → member_limit=1 invite → owner DM → join/expiry revoke", async () => {
    const previous = stateFor(content, 2, "FINAL_EXCLUSION");
    await seed(previous);
    const nextPlayers = previous.players.map((player) =>
      player.id === "p3" ? { ...player, participation: "EXCLUDED" as const } : player,
    );
    const base: AcceptedResolution = {
      callbackIntents: [],
      code: "APPLIED",
      events: [],
      jobs: [],
      ok: true,
      outboxIntents: [],
      publicReasons: ["TEAM_FORMED"],
      state: {
        ...previous,
        deadlineAt: new Date(NOW.getTime() + 30_000).toISOString(),
        escape: { ...previous.escape, teamPlayerIds: ["p4", "p5", "p6"] },
        penaltyRoom: { ...previous.penaltyRoom, playerIds: ["p1", "p2", "p3"] },
        phase: "TEAM_REVEAL",
        players: nextPlayers,
        remainingExclusionSlots: 0,
        revision: previous.revision + 1,
      },
      usedFacts: [],
    };
    const result = appendT12Lifecycle(previous, base, content, {
      createId: () => randomUUID(),
      now: NOW.toISOString(),
    });
    if (!result.ok) throw new Error(result.code);
    await actionRepository.withTransaction((transaction) =>
      transaction.persistAcceptedResolution(previous, result),
    );

    const send = vi.fn(
      (delivery: {
        audience: string;
        method: string;
        payload: Readonly<Record<string, unknown>>;
      }): Promise<unknown> => {
        if (delivery.method === "createChatInviteLink") {
          expect(delivery.payload).toMatchObject({ member_limit: 1 });
          return Promise.resolve({
            invite_link: `https://t.me/+${String(delivery.payload["name"])}`,
          });
        }
        if (delivery.method === "sendMessage" && delivery.audience === "player:p2") {
          return Promise.reject(
            new PermanentTelegramDeliveryError("TELEGRAM_DM_FORBIDDEN", "blocked", 403),
          );
        }
        return Promise.resolve(true);
      },
    );
    const worker = (clock: Date) =>
      new DeliverOutbox({
        batchSize: 100,
        clock: () => clock,
        repository: workerRepository,
        sender: { send },
      });
    for (let pass = 0; pass < 10; pass += 1) {
      if ((await worker(NOW).runOnce()) === 0) break;
    }

    const createRows = await database.orm
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.method, "createChatInviteLink"));
    expect(createRows).toHaveLength(3);
    expect(
      createRows.every(({ sentAt, resultJson }) => sentAt !== null && resultJson !== null),
    ).toBe(true);
    const inviteDms = await database.orm
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.method, "sendMessage"));
    expect(
      inviteDms.filter(
        ({ dedupeKey }) => dedupeKey.includes(":observer:") && dedupeKey.endsWith(":dm"),
      ),
    ).toHaveLength(3);
    expect(inviteDms.find(({ audience }) => audience === "player:p2")?.failureCode).toBe(
      "TELEGRAM_DM_FORBIDDEN",
    );
    expect(normalizePenaltyRoom((await loadState()).penaltyRoom).observerInvites).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: "ACTIVE" })]),
    );

    updateId += 1n;
    await telegramRepository.recordChatMember({
      chatId: GROUP_CHAT_ID,
      member: { status: "member", user: telegramUser(1) },
      now: new Date(NOW.getTime() + 60_000),
      updateId,
    });
    await worker(new Date(NOW.getTime() + 60_000)).runOnce();
    const expiresAt = new Date(NOW.getTime() + 15 * 60_000);
    for (let pass = 0; pass < 5; pass += 1) {
      if ((await worker(expiresAt).runOnce()) === 0) break;
    }
    const finalState = await loadState();
    expect(normalizePenaltyRoom(finalState.penaltyRoom).observerInvites).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ playerId: "p1", status: "REVOKED" }),
        expect.objectContaining({ playerId: "p2", status: "REVOKED" }),
        expect.objectContaining({ playerId: "p3", status: "REVOKED" }),
      ]),
    );
    expect(finalState.escape.teamPlayerIds).toEqual(["p4", "p5", "p6"]);
    expect(
      send.mock.calls.filter(([delivery]) => delivery.method === "createChatInviteLink"),
    ).toHaveLength(3);
    await expect(worker(expiresAt).runOnce()).resolves.toBe(0);
  });
});
