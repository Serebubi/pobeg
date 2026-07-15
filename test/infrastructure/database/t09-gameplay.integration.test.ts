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
  beginStatusReveal,
  createLobbyState,
  selectLeaderPlayerId,
  type MatchState,
  type ScheduledJobIntent,
  type T09ActionCommand,
  type T11ActionCommand,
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

const MATCH_ID = "00000000-0000-4000-8000-000000000909";
const GROUP_CHAT_ID = -1_009_000_000_909n;
const START_AT = "2026-07-15T15:00:00.000Z";
const databaseUrl = process.env["TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const integrationDescribe = databaseUrl === undefined ? describe.skip : describe;

function telegramId(seat: number): number {
  return 90_900 + seat;
}

function userId(seat: number): string {
  return `tg:${String(telegramId(seat))}`;
}

function telegramUser(seat: number): TelegramUser {
  return { first_name: `Player ${String(seat)}`, id: telegramId(seat) };
}

function dealtState(content: GameContentBundle): MatchState {
  const players = Array.from({ length: 6 }, (_, index) => ({
    id: `p${String(index + 1)}`,
    seat: index + 1,
    userId: userId(index + 1),
  }));
  const lobby = createLobbyState(
    {
      groupChatId: GROUP_CHAT_ID.toString(),
      hostPlayerId: "p1",
      id: MATCH_ID,
      players,
      revealOrder: ["p3", "p6", "p2", "p5", "p1", "p4"],
      scenarioId: content.verticalSlice.scenarioId,
      seed: content.verticalSlice.testOverrides.seed,
    },
    content,
  );
  const slots = new Map(content.verticalSlice.slots.map((slot) => [slot.slotId, slot]));
  const state: MatchState = {
    ...lobby,
    deadlineAt: "2026-07-15T15:00:45.000Z",
    phase: "PRIVATE_DEAL",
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

integrationDescribe("PostgreSQL T09 vertical slice", () => {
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
    updateId = 909_000n;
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
      title: "T09 integration match",
    });
    await database.orm.insert(schema.users).values(
      Array.from({ length: 6 }, (_, index) => ({
        displayName: `Player ${String(index + 1)}`,
        dmChatId: BigInt(990_000 + index + 1),
        id: userId(index + 1),
        telegramUserId: BigInt(telegramId(index + 1)),
      })),
    );
    await actionRepository.createMatch(dealtState(content));
    await actionRepository.withTransaction(async (transaction) => {
      const state = await transaction.loadMatchForUpdate(MATCH_ID);
      if (state === null) throw new Error("Seeded match was not found");
      const result = beginStatusReveal(state, content, {
        createId: () => randomUUID(),
        now: START_AT,
      });
      if (!result.ok) throw new Error(`Status reveal failed with ${result.code}`);
      await transaction.persistAcceptedResolution(state, result);
    });
  });

  async function loadState(): Promise<MatchState> {
    return actionRepository.withTransaction(async (transaction) => {
      const state = await transaction.loadMatchForUpdate(MATCH_ID);
      if (state === null) throw new Error("Match disappeared");
      return state;
    });
  }

  async function processCurrent(type: ScheduledJobIntent["type"]): Promise<MatchState> {
    const state = await loadState();
    const [job] = await database.orm
      .select()
      .from(schema.scheduledJobs)
      .where(
        and(
          eq(schema.scheduledJobs.matchId, MATCH_ID),
          eq(schema.scheduledJobs.expectedRevision, state.revision),
          eq(schema.scheduledJobs.type, type),
        ),
      )
      .orderBy(asc(schema.scheduledJobs.runAt));
    if (job === undefined)
      throw new Error(`Missing ${type} for revision ${String(state.revision)}`);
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
      // Drain stale jobs made due by the same clock as well as the one current job.
    }
    return loadState();
  }

  async function submit<T extends T09ActionCommand["type"]>(
    state: MatchState,
    type: T,
    actorSeat: number,
    payload: Extract<T09ActionCommand, { type: T }>["payload"],
  ): Promise<MatchState> {
    updateId += 1n;
    const receipt = await new SubmitAction({ content, repository: actionRepository }).execute({
      command: {
        actionId: randomUUID(),
        actorId: userId(actorSeat),
        expectedRevision: state.revision,
        issuedAt: new Date().toISOString(),
        matchId: MATCH_ID,
        payload,
        type,
      } as Extract<T09ActionCommand, { type: T }>,
      telegramUpdateId: updateId,
    });
    expect(receipt.resultCode).toBe("APPLIED");
    return loadState();
  }

  async function castExclusion(
    state: MatchState,
    actorSeat: number,
    candidatePlayerId: string,
  ): Promise<MatchState> {
    updateId += 1n;
    const receipt = await new SubmitAction({ content, repository: actionRepository }).execute({
      command: {
        actionId: randomUUID(),
        actorId: userId(actorSeat),
        expectedRevision: state.revision,
        issuedAt: new Date().toISOString(),
        matchId: MATCH_ID,
        payload: { candidatePlayerId },
        type: "CAST_EXCLUSION_VOTE",
      } satisfies Extract<T11ActionCommand, { type: "CAST_EXCLUSION_VOTE" }>,
      telegramUpdateId: updateId,
    });
    expect(receipt.resultCode).toBe("APPLIED");
    return loadState();
  }

  function callbackInput(
    token: string,
    actorSeat: number,
    callbackQueryId: string,
    now: Date,
    inputUpdateId: bigint,
  ): ApplyLobbyCallbackInput {
    return {
      actor: telegramUser(actorSeat),
      callbackChatId: BigInt(990_000 + actorSeat),
      callbackChatType: "private",
      callbackQueryId,
      now,
      playerPreflights: [],
      token,
      updateId: inputUpdateId,
    };
  }

  it("runs six players through three reveals and both letters with safe restartable persistence", async () => {
    let state = await processCurrent("PHASE_DEADLINE");
    expect(state.phase).toBe("SKILL_REVEAL");

    // Claim the first reveal once and prove a replay with the same lease cannot publish twice.
    const [firstClaim] = await workerRepository.claimDueScheduledJobs({
      leaseDurationMs: 30_000,
      limit: 1,
      now: new Date(state.nextRevealAt ?? ""),
    });
    if (firstClaim === undefined) throw new Error("First reveal was not claimable");
    const firstHandler = new HandleDeadline({
      content,
      createResolutionContext: () => ({
        createId: () => randomUUID(),
        now: state.nextRevealAt ?? START_AT,
      }),
      repository: workerRepository,
    });
    await expect(
      firstHandler.execute({ jobId: firstClaim.id, leaseToken: firstClaim.leaseToken }),
    ).resolves.toBe("APPLIED");
    await expect(
      firstHandler.execute({ jobId: firstClaim.id, leaseToken: firstClaim.leaseToken }),
    ).resolves.toBe("LEASE_LOST");
    state = await loadState();

    for (let index = 1; index < 6; index += 1) state = await processCurrent("REVEAL_STEP");
    expect(state.phase).toBe("SKILL_DISCUSSION");

    // T09 callback tokens are actor-bound, expiring, revision-bound, and update-deduplicated.
    const pressureCallbacks = await database.orm
      .select()
      .from(schema.callbackTokens)
      .where(eq(schema.callbackTokens.matchId, MATCH_ID));
    const pressure = pressureCallbacks.filter(
      ({ actionTemplate }) => actionTemplate["kind"] === "START_PRESSURE",
    );
    expect(pressure.length).toBeGreaterThanOrEqual(3);
    const wrongActorToken = pressure[0]?.token;
    const expiredToken = pressure[1]?.token;
    const staleToken = pressure[2]?.token;
    if (wrongActorToken === undefined || expiredToken === undefined || staleToken === undefined) {
      throw new Error("Pressure callbacks were not persisted");
    }
    const wrongActor = await telegramRepository.applyCallback(
      callbackInput(wrongActorToken, 2, "wrong-actor", new Date(), 909_101n),
    );
    expect(wrongActor.code).toBe("CALLBACK_FORBIDDEN");
    expect((await loadState()).revision).toBe(state.revision);

    const expiredAt = new Date("2026-07-15T14:59:00.000Z");
    await database.orm
      .update(schema.callbackTokens)
      .set({ expiresAt: expiredAt })
      .where(eq(schema.callbackTokens.token, expiredToken));
    const expiredInput = callbackInput(
      expiredToken,
      1,
      "expired",
      new Date("2026-07-15T15:10:00.000Z"),
      909_102n,
    );
    const expired = await telegramRepository.applyCallback(expiredInput);
    expect(expired.code).toBe("CALLBACK_EXPIRED");
    await expect(telegramRepository.applyCallback(expiredInput)).resolves.toEqual(expired);

    await database.orm
      .update(schema.callbackTokens)
      .set({ expectedRevision: state.revision - 1 })
      .where(eq(schema.callbackTokens.token, staleToken));
    const stale = await telegramRepository.applyCallback(
      callbackInput(staleToken, 1, "stale", new Date(START_AT), 909_103n),
    );
    expect(stale.code).toBe("STALE_ACTION");

    state = await processCurrent("PHASE_DEADLINE");
    expect(state.phase).toBe("LETTER_1_INTERFERENCE");
    const snitchSeat = state.players.find(({ role }) => role === "SNITCH")?.seat;
    if (snitchSeat === undefined) throw new Error("Snitch was not dealt");
    state = await submit(state, "LETTER_INTERFERENCE", snitchSeat, { choice: "PASS" });
    state = await processCurrent("PHASE_DEADLINE");
    expect(state.phase).toBe("LETTER_1_CHIEF");
    state = await submit(state, "LETTER_CHIEF_DECISION", 1, { decision: "PUBLISH" });
    expect(state.phase).toBe("PAST_REVEAL");
    for (let index = 0; index < 6; index += 1) state = await processCurrent("REVEAL_STEP");
    expect(state.phase).toBe("PAST_DISCUSSION");

    state = await processCurrent("PHASE_DEADLINE");
    expect(state.phase).toBe("EXCLUSION_1");
    const exclusionTargetSeat = [2, 3, 4, 5, 6].find((seat) => seat !== snitchSeat) ?? 2;
    for (let seat = 1; seat <= 6; seat += 1) {
      state = await castExclusion(
        state,
        seat,
        seat === exclusionTargetSeat ? "p1" : `p${String(exclusionTargetSeat)}`,
      );
    }
    state = await processCurrent("PHASE_DEADLINE");
    expect(state.phase).toBe("LETTER_2_INTERFERENCE");
    state = await submit(state, "LETTER_INTERFERENCE", snitchSeat, { choice: "ALTER" });
    state = await processCurrent("PHASE_DEADLINE");
    expect(state.phase).toBe("LETTER_2_CHIEF");
    const forwardRecipient = state.players.find(
      ({ id, participation }) => participation === "ACTIVE" && id !== state.leaderPlayerId,
    )?.id;
    if (forwardRecipient === undefined) throw new Error("Forward recipient is required");
    state = await submit(state, "LETTER_CHIEF_DECISION", 1, {
      decision: "FORWARD",
      recipientPlayerId: forwardRecipient,
    });
    expect(state.phase).toBe("CONDITION_REVEAL");
    const conditionRevealCount = state.players.filter(
      ({ participation }) => participation === "ACTIVE",
    ).length;
    for (let index = 0; index < conditionRevealCount; index += 1) {
      state = await processCurrent("REVEAL_STEP");
    }
    expect(state.phase).toBe("CONDITION_DISCUSSION");
    expect(
      state.players
        .filter(({ participation }) => participation === "ACTIVE")
        .every(
          ({ publicReveals }) =>
            publicReveals.status &&
            publicReveals.skill &&
            publicReveals.past &&
            publicReveals.condition,
        ),
    ).toBe(true);
    expect(state.letters).toEqual([
      expect.objectContaining({ chiefDecision: "PUBLISH", status: "PUBLIC" }),
      expect.objectContaining({
        altered: true,
        chiefDecision: "FORWARD",
        recipientPlayerId: forwardRecipient,
        status: "PRIVATE",
      }),
    ]);

    const events = await database.orm
      .select()
      .from(schema.gameEvents)
      .where(eq(schema.gameEvents.matchId, MATCH_ID))
      .orderBy(asc(schema.gameEvents.sequence));
    const revealEvents = events.filter(({ type }) => type === "REVEAL_PUBLISHED");
    expect(revealEvents).toHaveLength(18);
    for (const kind of ["SKILL", "PAST", "CONDITION"] as const) {
      const playerIds = revealEvents
        .filter(({ payload }) => payload["reveal"] === kind)
        .map(({ targetPlayerId }) => targetPlayerId);
      const expectedPlayerIds =
        kind === "CONDITION"
          ? state.players
              .filter(({ participation }) => participation === "ACTIVE")
              .map(({ id }) => id)
          : ["p1", "p2", "p3", "p4", "p5", "p6"];
      expect(playerIds).toEqual(expect.arrayContaining(expectedPlayerIds));
      expect(new Set(playerIds).size).toBe(expectedPlayerIds.length);
    }

    const outbox = await database.orm
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.matchId, MATCH_ID));
    const publicPayload = JSON.stringify(
      outbox.filter(({ audience }) => audience === "public").map(({ payload }) => payload),
    );
    const secondLetter = content.scenarios.scenarios.find(({ id }) => id === state.scenarioId)
      ?.letters[1];
    expect(publicPayload).not.toContain("SNITCH");
    expect(publicPayload).not.toContain("PRISONER");
    expect(publicPayload).not.toContain("item_");
    expect(publicPayload).not.toContain("task_");
    expect(publicPayload).not.toContain(secondLetter?.alteredText ?? "never-present");
    const privatePayload = JSON.stringify(
      outbox
        .filter(({ audience }) => audience === `player:${forwardRecipient}`)
        .map(({ payload }) => payload),
    );
    expect(privatePayload).toContain(secondLetter?.alteredText ?? "missing-letter-text");
    expect(
      outbox
        .filter(({ audience }) => audience.startsWith("player:"))
        .every(({ payload }) => /^\d+$/u.test(String(payload["chat_id"]))),
    ).toBe(true);
  });

  it("accepts only the first of two concurrent riot initiators", async () => {
    await clearDatabase(database);
    await database.orm.insert(schema.contentBundles).values({
      active: true,
      hash: content.contentHash,
      manifestJson: { ...content.manifest },
      version: content.bundleVersion,
    });
    await database.orm.insert(schema.chatInstallations).values({
      chatId: GROUP_CHAT_ID,
      permissionSnapshot: {},
      title: "riot race",
    });
    await database.orm.insert(schema.users).values(
      Array.from({ length: 6 }, (_, index) => ({
        dmChatId: BigInt(991_000 + index),
        id: userId(index + 1),
        telegramUserId: BigInt(telegramId(index + 1)),
      })),
    );
    const raceState = {
      ...dealtState(content),
      deadlineAt: "2026-07-15T15:10:00.000Z",
      phase: "SKILL_DISCUSSION" as const,
      usedPowers: ["PRESSURE"],
    };
    await actionRepository.createMatch(raceState);
    const makeInput = (seat: number, telegramUpdateId: bigint) => ({
      command: {
        actionId: randomUUID(),
        actorId: userId(seat),
        expectedRevision: raceState.revision,
        issuedAt: START_AT,
        matchId: MATCH_ID,
        payload: {},
        type: "START_RIOT",
      } as const,
      telegramUpdateId,
    });
    const receipts = await Promise.all([
      new SubmitAction({ content, repository: actionRepository }).execute(makeInput(2, 909_201n)),
      new SubmitAction({ content, repository: actionRepository }).execute(makeInput(3, 909_202n)),
    ]);
    expect(receipts.map(({ resultCode }) => resultCode).sort()).toEqual([
      "APPLIED",
      "STALE_ACTION",
    ]);
    const final = await loadState();
    expect(final.usedPowers.filter((power) => power === "RIOT")).toHaveLength(1);
    expect(final.votes).toHaveLength(1);
  });
});
