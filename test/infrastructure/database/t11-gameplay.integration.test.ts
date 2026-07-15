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
  TelegramMemberStatus,
  TelegramUser,
} from "../../../src/application/telegram/index.js";
import {
  createLobbyState,
  resolveDeadline,
  selectLeaderPlayerId,
  type ExclusionPhase,
  type MatchState,
  type ScheduledJobIntent,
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

const MATCH_ID = "00000000-0000-4000-8000-000000001119";
const GROUP_CHAT_ID = -1_001_111_000_119n;
const NOW = "2026-07-15T19:00:00.000Z";
const databaseUrl = process.env["TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const integrationDescribe = databaseUrl === undefined ? describe.skip : describe;

function telegramId(seat: number): number {
  return 111_900 + seat;
}

function userId(seat: number): string {
  return `tg:${String(telegramId(seat))}`;
}

function telegramUser(seat: number): TelegramUser {
  return { first_name: `T11 Player ${String(seat)}`, id: telegramId(seat) };
}

function sourcePhase(phase: ExclusionPhase) {
  if (phase === "EXCLUSION_1") return "PAST_DISCUSSION" as const;
  if (phase === "EXCLUSION_2") return "CONDITION_DISCUSSION" as const;
  return "FINAL_DISCUSSION" as const;
}

function discussionState(
  content: GameContentBundle,
  phase: ExclusionPhase,
  seatCount = 6,
): MatchState {
  const inputs = Array.from({ length: seatCount }, (_, index) => ({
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
  const excluded = phase === "EXCLUSION_1" ? 0 : phase === "EXCLUSION_2" ? 1 : 2;
  const state: MatchState = {
    ...lobby,
    deadlineAt: "2026-07-15T19:01:15.000Z",
    penaltyRoom: {
      playerIds: inputs.slice(0, excluded).map(({ id }) => id),
      relayOpen: false,
    },
    phase: sourcePhase(phase),
    phaseIteration: 1,
    players: lobby.players.map((player, index) => ({
      ...player,
      acknowledgedCards: true,
      cards: {
        conditionId: content.cards.conditions[index % content.cards.conditions.length]?.id ?? null,
        itemId: content.cards.items[index % content.cards.items.length]?.id ?? null,
        pastId: content.cards.pasts[index % content.cards.pasts.length]?.id ?? null,
        skillId: content.cards.skills[index % content.cards.skills.length]?.id ?? null,
        statusId: content.cards.statuses[index % content.cards.statuses.length]?.id ?? null,
        taskId: content.cards.tasks[index % content.cards.tasks.length]?.id ?? null,
      },
      participation: index < excluded ? ("EXCLUDED" as const) : ("ACTIVE" as const),
      role: index === seatCount - 1 ? ("SNITCH" as const) : ("PRISONER" as const),
    })),
    remainingExclusionSlots: 3 - excluded,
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

integrationDescribe("PostgreSQL T11 voting and inactivity", () => {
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
    updateId = 1_119_000n;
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
      title: "T11 integration match",
    });
  });

  async function seed(state: MatchState): Promise<void> {
    await database.orm.insert(schema.users).values(
      state.players.map((player) => ({
        displayName: `Player ${String(player.seat)}`,
        dmChatId: BigInt(1_119_900 + player.seat),
        id: player.userId,
        telegramUserId: BigInt(telegramId(player.seat)),
      })),
    );
    await actionRepository.createMatch(state);
  }

  async function loadState(): Promise<MatchState> {
    return actionRepository.withTransaction(async (transaction) => {
      const state = await transaction.loadMatchForUpdate(MATCH_ID);
      if (state === null) throw new Error("T11 match disappeared");
      return state;
    });
  }

  async function enterExclusion(): Promise<MatchState> {
    await actionRepository.withTransaction(async (transaction) => {
      const state = await transaction.loadMatchForUpdate(MATCH_ID);
      if (state?.phase === null || state === null) throw new Error("Missing source phase");
      const result = resolveDeadline(
        state,
        { expectedRevision: state.revision, matchId: state.id, phase: state.phase },
        content,
        { createId: () => randomUUID(), now: state.deadlineAt ?? NOW },
      );
      if (!result.ok) throw new Error(`Failed to enter exclusion: ${result.code}`);
      await transaction.persistAcceptedResolution(state, result);
    });
    return loadState();
  }

  async function submit<T extends T11ActionCommand["type"]>(
    state: MatchState,
    type: T,
    actorSeat: number,
    payload: Extract<T11ActionCommand, { type: T }>["payload"],
  ) {
    updateId += 1n;
    return new SubmitAction({ content, repository: actionRepository }).execute({
      command: {
        actionId: randomUUID(),
        actorId: userId(actorSeat),
        expectedRevision: state.revision,
        issuedAt: NOW,
        matchId: state.id,
        payload,
        type,
      } as Extract<T11ActionCommand, { type: T }>,
      telegramUpdateId: updateId,
    });
  }

  async function cast(
    state: MatchState,
    voterSeat: number,
    candidateSeat: number,
  ): Promise<MatchState> {
    const receipt = await submit(state, "CAST_EXCLUSION_VOTE", voterSeat, {
      candidatePlayerId: `p${String(candidateSeat)}`,
    });
    expect(receipt.resultCode).toBe("APPLIED");
    return loadState();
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
    const claimed = await workerRepository.claimDueScheduledJobs({
      leaseDurationMs: 30_000,
      limit: 100,
      now: job.runAt,
    });
    const current = claimed.find(({ id }) => id === job.id);
    if (current === undefined) throw new Error(`Current ${type} was not claimed`);
    expect(await handler.execute({ jobId: current.id, leaseToken: current.leaseToken })).toBe(
      "APPLIED",
    );
    return loadState();
  }

  function callbackInput(
    token: string,
    actorSeat: number,
    now: Date,
    callbackUpdateId: bigint,
  ): ApplyLobbyCallbackInput {
    return {
      actor: telegramUser(actorSeat),
      callbackChatId: BigInt(1_119_900 + actorSeat),
      callbackChatType: "private",
      callbackQueryId: `t11-${callbackUpdateId.toString()}`,
      now,
      playerPreflights: [],
      token,
      updateId: callbackUpdateId,
    };
  }

  async function membership(seat: number, status: TelegramMemberStatus, at: string) {
    updateId += 1n;
    return telegramRepository.recordChatMember({
      chatId: GROUP_CHAT_ID,
      member: { status, user: telegramUser(seat) },
      now: new Date(at),
      updateId,
    });
  }

  it("persists a complete open exclusion with events, jobs and outbox exactly once", async () => {
    await seed(discussionState(content, "EXCLUSION_1"));
    let state = await enterExclusion();
    for (let seat = 1; seat <= 6; seat += 1) {
      state = await cast(state, seat, seat === 1 ? 2 : 1);
    }
    state = await processCurrent("PHASE_DEADLINE");
    expect(state.phase).toBe("LETTER_2_INTERFERENCE");
    expect(state.players.find(({ id }) => id === "p1")?.participation).toBe("EXCLUDED");
    expect(state.remainingExclusionSlots).toBe(2);
    const events = await database.orm
      .select()
      .from(schema.gameEvents)
      .where(eq(schema.gameEvents.matchId, MATCH_ID));
    expect(events.filter(({ type }) => type === "PLAYER_EXCLUDED")).toHaveLength(1);
    const publicOutbox = await database.orm
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.matchId, MATCH_ID), eq(schema.outbox.audience, "public")));
    expect(JSON.stringify(publicOutbox)).toContain("Голосование закрыто");
    expect(
      await new ScheduledJobsWorker({
        batchSize: 100,
        clock: () => new Date("2026-07-15T19:10:00.000Z"),
        handleDeadline: new HandleDeadline({ content, repository: workerRepository }),
        repository: workerRepository,
      }).runOnce(),
    ).toBeGreaterThanOrEqual(0);
    const afterReplay = await loadState();
    expect(
      afterReplay.players.filter(({ participation }) => participation !== "ACTIVE"),
    ).toHaveLength(1);
  });

  it("stores final ballots only in secret_json until closure and reveals the last version", async () => {
    await seed(discussionState(content, "FINAL_EXCLUSION"));
    await enterExclusion();
    const callbacks = await database.orm
      .select()
      .from(schema.callbackTokens)
      .where(
        and(
          eq(schema.callbackTokens.matchId, MATCH_ID),
          eq(schema.callbackTokens.actorId, userId(3)),
        ),
      );
    const first = callbacks.find(
      ({ actionTemplate }) =>
        actionTemplate["payload"] &&
        (actionTemplate["payload"] as Record<string, unknown>)["candidatePlayerId"] === "p4",
    );
    if (first === undefined) throw new Error("Missing secret vote callback");
    expect(
      await telegramRepository.applyCallback(
        callbackInput(first.token, 3, new Date(NOW), 1_119_991n),
      ),
    ).toMatchObject({ code: "APPLIED" });
    let state = await loadState();
    const changedCallbacks = await database.orm
      .select()
      .from(schema.callbackTokens)
      .where(
        and(
          eq(schema.callbackTokens.matchId, MATCH_ID),
          eq(schema.callbackTokens.actorId, userId(3)),
          eq(schema.callbackTokens.expectedRevision, state.revision),
        ),
      );
    const change = changedCallbacks.find(
      ({ actionTemplate }) =>
        (actionTemplate["payload"] as Record<string, unknown>)["candidatePlayerId"] === "p5",
    );
    if (change === undefined) throw new Error("Missing replacement secret vote callback");
    expect(
      await telegramRepository.applyCallback(
        callbackInput(change.token, 3, new Date(NOW), 1_119_992n),
      ),
    ).toMatchObject({ code: "APPLIED" });
    const [matchRow] = await database.orm
      .select()
      .from(schema.matches)
      .where(eq(schema.matches.id, MATCH_ID));
    const storedVote = matchRow?.stateJson.votes.at(-1);
    expect(storedVote?.kind === "EXCLUSION" ? storedVote.ballots : null).toEqual({});
    const [secretRow] = await database.orm
      .select({ secret: schema.matchPlayers.secretJson })
      .from(schema.matchPlayers)
      .where(
        and(eq(schema.matchPlayers.matchId, MATCH_ID), eq(schema.matchPlayers.playerId, "p3")),
      );
    expect(JSON.stringify(secretRow?.secret.secretBallots)).toContain("p5");
    const publicEvents = await database.orm
      .select()
      .from(schema.gameEvents)
      .where(
        and(eq(schema.gameEvents.matchId, MATCH_ID), eq(schema.gameEvents.audience, "public")),
      );
    expect(JSON.stringify(publicEvents)).not.toContain("candidatePlayerId");
    const publicOutbox = await database.orm
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.matchId, MATCH_ID), eq(schema.outbox.audience, "public")));
    expect(JSON.stringify(publicOutbox)).not.toContain("p5");

    state = await processCurrent("PHASE_DEADLINE");
    expect(state.phase).toBe("TEAM_REVEAL");
    expect(state.players.find(({ id }) => id === "p5")?.participation).not.toBe("ACTIVE");
  });

  it("runs first and repeated ties through scheduled 30/20-second jobs", async () => {
    await seed(discussionState(content, "EXCLUSION_1"));
    let state = await enterExclusion();
    const leaderSeat = Number(state.leaderPlayerId?.slice(1) ?? "1");
    const candidates = [1, 2, 3, 4, 5, 6].filter((seat) => seat !== leaderSeat).slice(0, 2);
    const castTie = async (input: MatchState): Promise<MatchState> => {
      let next = input;
      const outsiders = [1, 2, 3, 4, 5, 6].filter((seat) => !candidates.includes(seat));
      for (let seat = 1; seat <= 6; seat += 1) {
        const outsideIndex = outsiders.indexOf(seat);
        const target =
          seat === candidates[0]
            ? candidates[1]
            : seat === candidates[1]
              ? candidates[0]
              : outsideIndex < outsiders.length / 2
                ? candidates[0]
                : candidates[1];
        next = await cast(next, seat, target ?? candidates[0] ?? 1);
      }
      return next;
    };
    await castTie(state);
    state = await processCurrent("PHASE_DEADLINE");
    expect(state.phaseIteration).toBe(2);
    expect(Date.parse(state.deadlineAt ?? "") - Date.parse(NOW)).toBeGreaterThan(0);
    state = await castTie(state);
    const secondVote = state.votes.at(-1);
    expect(secondVote?.kind).toBe("EXCLUSION");
    if (secondVote?.kind !== "EXCLUSION") throw new Error("Missing second-round exclusion vote");
    expect(secondVote.candidates.map((id) => Number(id.slice(1)))).toEqual(candidates);
    expect(
      Object.values(secondVote.ballots).reduce<Record<string, number>>((counts, candidate) => {
        counts[candidate] = (counts[candidate] ?? 0) + 1;
        return counts;
      }, {}),
    ).toEqual({
      [`p${String(candidates[0])}`]: 3,
      [`p${String(candidates[1])}`]: 3,
    });
    expect(candidates).not.toContain(Number(state.leaderPlayerId?.slice(1)));
    state = await processCurrent("PHASE_DEADLINE");
    expect(state).toMatchObject({
      activeSubphase: { kind: "EXCLUSION_ARBITER" },
      phase: "EXCLUSION_1",
      phaseIteration: 3,
    });
    const [arbiterJob] = await database.orm
      .select()
      .from(schema.scheduledJobs)
      .where(
        and(
          eq(schema.scheduledJobs.matchId, MATCH_ID),
          eq(schema.scheduledJobs.expectedRevision, state.revision),
          eq(schema.scheduledJobs.type, "EXCLUSION_ARBITER_DEADLINE"),
        ),
      );
    expect(arbiterJob?.runAt.toISOString()).toBe(state.deadlineAt);
    state = await processCurrent("EXCLUSION_ARBITER_DEADLINE");
    expect(state.phase).toBe("LETTER_2_INTERFERENCE");
  });

  it("serializes concurrent votes and concurrent host extensions by revision", async () => {
    await seed(discussionState(content, "EXCLUSION_1"));
    const state = await enterExclusion();
    const submitter = new SubmitAction({ content, repository: actionRepository });
    const action = (seat: number, update: bigint) =>
      submitter.execute({
        command: {
          actionId: randomUUID(),
          actorId: userId(seat),
          expectedRevision: state.revision,
          issuedAt: NOW,
          matchId: MATCH_ID,
          payload: { candidatePlayerId: seat === 1 ? "p2" : "p1" },
          type: "CAST_EXCLUSION_VOTE",
        },
        telegramUpdateId: update,
      });
    const concurrent = await Promise.all([action(1, 1_119_881n), action(2, 1_119_882n)]);
    expect(concurrent.map(({ resultCode }) => resultCode).sort()).toEqual([
      "APPLIED",
      "STALE_ACTION",
    ]);
    const afterVote = await loadState();
    const extensions = await Promise.all([
      submitter.execute({
        command: {
          actionId: randomUUID(),
          actorId: userId(1),
          expectedRevision: afterVote.revision,
          issuedAt: NOW,
          matchId: MATCH_ID,
          payload: {},
          type: "EXTEND_DEADLINE",
        },
        telegramUpdateId: 1_119_883n,
      }),
      submitter.execute({
        command: {
          actionId: randomUUID(),
          actorId: userId(1),
          expectedRevision: afterVote.revision,
          issuedAt: NOW,
          matchId: MATCH_ID,
          payload: {},
          type: "EXTEND_DEADLINE",
        },
        telegramUpdateId: 1_119_884n,
      }),
    ]);
    expect(extensions.map(({ resultCode }) => resultCode).sort()).toEqual([
      "APPLIED",
      "STALE_ACTION",
    ]);
    expect((await loadState()).hostExtensionUsed).toBe(true);
  });

  it("persists stable multiple marks and auto-excludes only the highest-priority player", async () => {
    const source = discussionState(content, "EXCLUSION_1");
    await seed({
      ...source,
      players: source.players.map((player) =>
        player.id === "p2"
          ? { ...player, consecutiveMisses: 2, pendingAutoExclusion: true }
          : player.id === "p3"
            ? { ...player, consecutiveMisses: 3, pendingAutoExclusion: true }
            : player,
      ),
    });
    const state = await enterExclusion();
    expect(state.players.find(({ id }) => id === "p3")?.participation).not.toBe("ACTIVE");
    expect(state.players.find(({ id }) => id === "p2")?.pendingAutoExclusion).toBe(true);
    expect(state.remainingExclusionSlots).toBe(2);
  });

  it("cancels without statistics when marks exceed remaining slots", async () => {
    const source = discussionState(content, "FINAL_EXCLUSION");
    await seed({
      ...source,
      players: source.players.map((player) =>
        player.participation === "ACTIVE" && ["p3", "p4"].includes(player.id)
          ? { ...player, consecutiveMisses: 2, pendingAutoExclusion: true }
          : player,
      ),
    });
    const state = await enterExclusion();
    expect(state).toMatchObject({ phase: null, statsEligibility: false, status: "ABORTED" });
  });

  it("persists leave → return at 89 seconds with actor/replay protection", async () => {
    await seed(discussionState(content, "EXCLUSION_1"));
    expect((await membership(2, "left", NOW)).code).toBe("APPLIED");
    let state = await loadState();
    expect(state.players.find(({ id }) => id === "p2")?.returnWindow?.deadlineAt).toBe(
      "2026-07-15T19:01:30.000Z",
    );
    expect((await membership(2, "member", "2026-07-15T19:01:29.000Z")).code).toBe("APPLIED");
    state = await loadState();
    const [callback] = await database.orm
      .select()
      .from(schema.callbackTokens)
      .where(
        and(
          eq(schema.callbackTokens.matchId, MATCH_ID),
          eq(schema.callbackTokens.actorId, userId(2)),
          eq(schema.callbackTokens.expectedRevision, state.revision),
        ),
      );
    if (callback === undefined) throw new Error("Return callback was not persisted");
    const beforeMismatch = state.revision;
    expect(
      await telegramRepository.applyCallback(
        callbackInput(callback.token, 3, new Date("2026-07-15T19:01:29.000Z"), 1_119_971n),
      ),
    ).toMatchObject({ code: "CALLBACK_FORBIDDEN" });
    expect((await loadState()).revision).toBe(beforeMismatch);
    const applied = await telegramRepository.applyCallback(
      callbackInput(callback.token, 2, new Date("2026-07-15T19:01:29.000Z"), 1_119_972n),
    );
    expect(applied.code).toBe("APPLIED");
    const revision = (await loadState()).revision;
    expect(
      await telegramRepository.applyCallback(
        callbackInput(callback.token, 2, new Date("2026-07-15T19:01:29.000Z"), 1_119_973n),
      ),
    ).toMatchObject({ code: "APPLIED", revision });
    expect((await loadState()).players.find(({ id }) => id === "p2")).toMatchObject({
      pendingAutoExclusion: false,
      returnWindow: null,
    });
  });

  it("rejects an expired return callback without changing match state", async () => {
    await seed(discussionState(content, "EXCLUSION_1"));
    await membership(2, "left", NOW);
    await membership(2, "member", "2026-07-15T19:01:29.000Z");
    const state = await loadState();
    const [callback] = await database.orm
      .select()
      .from(schema.callbackTokens)
      .where(
        and(
          eq(schema.callbackTokens.matchId, MATCH_ID),
          eq(schema.callbackTokens.actorId, userId(2)),
          eq(schema.callbackTokens.expectedRevision, state.revision),
        ),
      );
    if (callback === undefined) throw new Error("Return callback was not persisted");
    await database.orm
      .update(schema.callbackTokens)
      .set({ expiresAt: new Date("2026-07-15T19:01:28.000Z") })
      .where(eq(schema.callbackTokens.token, callback.token));
    expect(
      await telegramRepository.applyCallback(
        callbackInput(callback.token, 2, new Date("2026-07-15T19:01:29.000Z"), 1_119_974n),
      ),
    ).toMatchObject({ code: "CALLBACK_EXPIRED" });
    const after = await loadState();
    expect(after.revision).toBe(state.revision);
    expect(after.players.find(({ id }) => id === "p2")?.returnWindow).not.toBeNull();
  });

  it("persists leave → expiry at 91 seconds and ignores duplicate deadline delivery", async () => {
    await seed(discussionState(content, "EXCLUSION_1"));
    await membership(2, "left", NOW);
    const before = await loadState();
    const [job] = await database.orm
      .select()
      .from(schema.scheduledJobs)
      .where(
        and(
          eq(schema.scheduledJobs.matchId, MATCH_ID),
          eq(schema.scheduledJobs.expectedRevision, before.revision),
          eq(schema.scheduledJobs.type, "RETURN_DEADLINE"),
        ),
      );
    if (job === undefined) throw new Error("Return job missing");
    const claimed = await workerRepository.claimDueScheduledJobs({
      leaseDurationMs: 30_000,
      limit: 10,
      now: new Date("2026-07-15T19:01:31.000Z"),
    });
    const current = claimed.find(({ id }) => id === job.id);
    if (current === undefined) throw new Error("Return job was not claimed");
    const handler = new HandleDeadline({
      content,
      createResolutionContext: () => ({
        createId: () => randomUUID(),
        now: "2026-07-15T19:01:31.000Z",
      }),
      repository: workerRepository,
    });
    expect(await handler.execute({ jobId: current.id, leaseToken: current.leaseToken })).toBe(
      "APPLIED",
    );
    const revision = (await loadState()).revision;
    expect(await handler.execute({ jobId: current.id, leaseToken: current.leaseToken })).toBe(
      "LEASE_LOST",
    );
    const state = await loadState();
    expect(state.revision).toBe(revision);
    expect(state.players.find(({ id }) => id === "p2")?.pendingAutoExclusion).toBe(true);
  });

  it.each([6, 7, 8])("restores T11 state and forms N-3 team for %i players", async (seatCount) => {
    await seed(discussionState(content, "FINAL_EXCLUSION", seatCount));
    let state = await enterExclusion();
    const active = state.players.filter(({ participation }) => participation === "ACTIVE");
    const target = active[0];
    const fallback = active[1];
    if (target === undefined || fallback === undefined) throw new Error("Missing final candidates");
    for (const voter of active) {
      state = await cast(state, voter.seat, voter.id === target.id ? fallback.seat : target.seat);
    }
    state = await processCurrent("PHASE_DEADLINE");
    expect(state.phase).toBe("TEAM_REVEAL");
    expect(state.escape.teamPlayerIds).toHaveLength(seatCount - 3);
    const reloaded = await loadState();
    expect(reloaded.escape.teamPlayerIds).toEqual(state.escape.teamPlayerIds);
    expect(reloaded.remainingExclusionSlots).toBe(0);
  });
});
