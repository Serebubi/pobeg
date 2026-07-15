import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { asc, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { SubmitAction } from "../../../src/application/actions/index.js";
import type {
  GameContentBundle,
  VerticalSliceRun,
  VerticalSliceStageChoice,
} from "../../../src/application/content/content-bundle.js";
import { HandleDeadline } from "../../../src/application/deadlines/index.js";
import type { TelegramUser } from "../../../src/application/telegram/index.js";
import {
  createLobbyState,
  normalizeEscapeState,
  resolveDeadline,
  selectLeaderPlayerId,
  type MatchState,
  type ProfileCounters,
  type T13ActionCommand,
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

const MATCH_IDS = [
  "00000000-0000-4000-8000-000000001441",
  "00000000-0000-4000-8000-000000001442",
  "00000000-0000-4000-8000-000000001443",
] as const;
const GROUP_CHAT_ID = -1_001_414_000_000n;
const NOW = new Date("2026-07-15T23:30:00.000Z");
const FUTURE = new Date("2030-01-01T00:00:00.000Z");
const databaseUrl = process.env["TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const integrationDescribe = databaseUrl === undefined ? describe.skip : describe;

function telegramId(slotId: string): bigint {
  return 1_414_000n + BigInt(slotId.slice(1));
}

function userId(slotId: string): string {
  return `tg:${telegramId(slotId).toString()}`;
}

function dmChatId(slotId: string): bigint {
  return 1_414_900n + BigInt(slotId.slice(1));
}

function telegramUser(slotId: string): TelegramUser {
  return { first_name: `<T14 DB & ${slotId}>`, id: Number(telegramId(slotId)) };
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
  await database.orm.delete(schema.profileMatchApplications);
  await database.orm.delete(schema.matchDebriefs);
  await database.orm.delete(schema.matchPlayers);
  await database.orm.delete(schema.matches);
  await database.orm.delete(schema.profiles);
  await database.orm.delete(schema.users);
  await database.orm.delete(schema.chatInstallations);
  await database.orm.delete(schema.contentBundles);
}

function teamRevealState(
  content: GameContentBundle,
  run: VerticalSliceRun,
  matchId: string,
  statsEligibility: boolean,
): MatchState {
  const players = content.verticalSlice.slots.map((slot, index) => ({
    id: slot.slotId,
    seat: index + 1,
    userId: userId(slot.slotId),
  }));
  const lobby = createLobbyState(
    {
      groupChatId: GROUP_CHAT_ID.toString(),
      hostPlayerId: "p1",
      id: matchId,
      players,
      revealOrder: players.map(({ id }) => id),
      scenarioId: content.verticalSlice.scenarioId,
      seed: content.verticalSlice.testOverrides.seed,
    },
    content,
  );
  const teamIds = run.script.finalTeamSlotIds;
  const letterId = content.scenarios.scenarios.find(({ id }) => id === lobby.scenarioId)?.letters[0]
    ?.id;
  if (letterId === undefined) throw new Error("Missing letter");
  let state: MatchState = {
    ...lobby,
    deadlineAt: new Date(NOW.getTime() + 30_000).toISOString(),
    escape: {
      ...lobby.escape,
      inventoryItemIds: content.verticalSlice.slots
        .filter(({ slotId }) => teamIds.includes(slotId))
        .map(({ itemId }) => itemId),
      teamPlayerIds: [...teamIds],
    },
    letters: [
      {
        altered: false,
        chiefDecision: run.script.letter1Mode === "public" ? "PUBLISH" : "FORWARD",
        doubt: false,
        id: letterId,
        interference: "PASS",
        recipientPlayerId: run.script.letter1RecipientSlotId,
        status: run.script.letter1Mode === "public" ? "PUBLIC" : "PRIVATE",
      },
    ],
    phase: "TEAM_REVEAL",
    phaseIteration: 1,
    players: lobby.players.map((player, index) => {
      const slot = content.verticalSlice.slots[index];
      if (slot === undefined) throw new Error("Missing slot");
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
        displayName: `<T14 DB & ${slot.slotId}>`,
        itemRevealed: teamIds.includes(player.id),
        participation: teamIds.includes(player.id) ? ("ACTIVE" as const) : ("EXCLUDED" as const),
        role:
          player.id === content.verticalSlice.testOverrides.snitchSlotId
            ? ("SNITCH" as const)
            : ("PRISONER" as const),
      };
    }),
    remainingExclusionSlots: 0,
    statsEligibility,
    status: "ACTIVE",
  };
  state = { ...state, leaderPlayerId: selectLeaderPlayerId(state, content) };
  return state;
}

integrationDescribe("PostgreSQL T14 debrief and profiles", () => {
  let actions: PostgresActionRepository;
  let content: GameContentBundle;
  let database: DatabaseRuntime;
  let telegram: PostgresTelegramLobbyRepository;
  let updateId = 1_414_000n;
  let worker: PostgresWorkerRepository;

  beforeAll(async () => {
    if (databaseUrl === undefined) throw new Error("Integration database URL is required");
    database = createDatabaseRuntime(databaseUrl);
    await migrate(database.orm, { migrationsFolder: resolve(process.cwd(), "drizzle") });
    content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
    actions = new PostgresActionRepository(database.orm);
    telegram = new PostgresTelegramLobbyRepository(database.orm, content);
    worker = new PostgresWorkerRepository(database.orm);
  });

  afterAll(async () => {
    await clearDatabase(database);
    await database.close();
  });

  beforeEach(async () => {
    await clearDatabase(database);
    updateId = 1_414_000n;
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
      title: "T14 integration",
    });
    await database.orm.insert(schema.users).values(
      content.verticalSlice.slots.map(({ slotId }) => ({
        displayName: `<T14 DB & ${slotId}>`,
        dmChatId: dmChatId(slotId),
        id: userId(slotId),
        telegramUserId: telegramId(slotId),
      })),
    );
  });

  async function loadState(matchId: string): Promise<MatchState> {
    return actions.withTransaction(async (transaction) => {
      const state = await transaction.loadMatchForUpdate(matchId);
      if (state === null) throw new Error("Match disappeared");
      return state;
    });
  }

  async function directDeadline(state: MatchState): Promise<MatchState> {
    return actions.withTransaction(async (transaction) => {
      const locked = await transaction.loadMatchForUpdate(state.id);
      if (locked?.phase === null || locked === null) throw new Error("Missing active match");
      const result = resolveDeadline(
        locked,
        {
          expectedRevision: locked.revision,
          matchId: locked.id,
          phase: locked.phase,
        },
        content,
        { createId: () => randomUUID(), now: locked.deadlineAt ?? NOW.toISOString() },
      );
      if (!result.ok) throw new Error(result.code);
      await transaction.persistAcceptedResolution(locked, result);
      return result.state;
    });
  }

  async function submit<T extends T13ActionCommand["type"]>(
    state: MatchState,
    type: T,
    actorPlayerId: string,
    payload: Extract<T13ActionCommand, { type: T }>["payload"],
  ): Promise<MatchState> {
    updateId += 1n;
    const receipt = await new SubmitAction({ content, repository: actions }).execute({
      command: {
        actionId: randomUUID(),
        actorId: userId(actorPlayerId),
        expectedRevision: state.revision,
        issuedAt: NOW.toISOString(),
        matchId: state.id,
        payload,
        type,
      } as Extract<T13ActionCommand, { type: T }>,
      telegramUpdateId: updateId,
    });
    expect(receipt.resultCode).toBe("APPLIED");
    return loadState(state.id);
  }

  async function voteApproach(
    state: MatchState,
    choice: VerticalSliceStageChoice,
  ): Promise<MatchState> {
    for (const player of state.players.filter(
      ({ id, participation }) =>
        state.escape.teamPlayerIds.includes(id) && participation === "ACTIVE",
    )) {
      state = await submit(state, "CAST_ESCAPE_APPROACH_VOTE", player.id, {
        approachId: choice.approachId,
        tieBreakApproachId: choice.approachId,
      });
    }
    return state;
  }

  async function voteAssignment(
    state: MatchState,
    choice: VerticalSliceStageChoice,
  ): Promise<MatchState> {
    for (const player of state.players.filter(
      ({ id, participation }) =>
        state.escape.teamPlayerIds.includes(id) && participation === "ACTIVE",
    )) {
      state = await submit(state, "CAST_ESCAPE_ASSIGNMENT_VOTE", player.id, {
        consumableConfirmed: true,
        performerPlayerId: choice.executorSlotId,
        selectedItemId: choice.selectedItemId,
        tieBreakPerformerPlayerId: choice.executorSlotId,
        tieBreakSelectedItemId: choice.selectedItemId,
      });
    }
    return state;
  }

  async function driveToFinalDeadline(
    run: VerticalSliceRun,
    matchId: string,
    statsEligibility = true,
  ): Promise<MatchState> {
    await actions.createMatch(teamRevealState(content, run, matchId, statsEligibility));
    let state = await directDeadline(await loadState(matchId));
    for (const [index, choice] of run.script.stageChoices.entries()) {
      if (
        run.script.investigation === "defer" &&
        state.phase === "ESCAPE_STAGE_3" &&
        normalizeEscapeState(state.escape).investigation.status === "AVAILABLE"
      ) {
        state = await submit(state, "DEFER_INVESTIGATION", state.escape.teamPlayerIds[0] ?? "", {});
      }
      state = await directDeadline(state);
      state = await voteApproach(state, choice);
      state = await directDeadline(state);
      state = await voteAssignment(state, choice);
      if (index < run.script.stageChoices.length - 1) state = await directDeadline(state);
    }
    expect(state.activeSubphase).toMatchObject({ kind: "ESCAPE_ASSIGNMENT_VOTE" });
    return state;
  }

  async function finalizeWithParallelJobs(state: MatchState): Promise<MatchState> {
    await database.orm.insert(schema.scheduledJobs).values(
      [0, 1].map(() => ({
        expectedRevision: state.revision,
        id: randomUUID(),
        matchId: state.id,
        phase: state.phase ?? "ESCAPE_STAGE_3",
        runAt: new Date("2000-01-01T00:00:00.000Z"),
        type: "PHASE_DEADLINE",
      })),
    );
    const options = {
      batchSize: 1,
      clock: () => FUTURE,
      handleDeadline: new HandleDeadline({ content, repository: worker }),
      repository: worker,
    } as const;
    await Promise.all([
      new ScheduledJobsWorker(options).runOnce(),
      new ScheduledJobsWorker(options).runOnce(),
    ]);
    return loadState(state.id);
  }

  it("persists one projection and one profile application under parallel/restarted jobs", async () => {
    const run = content.verticalSlice.requiredRuns.find(({ id }) => id === "run_snitch_causal_win");
    if (run === undefined) throw new Error("Missing causal run");
    await database.orm.insert(schema.profiles).values({
      countersJson: {
        matchesPlayed: 4,
        prisonerWins: 2,
      } as unknown as ProfileCounters,
      userId: userId("p4"),
    });
    const state = await finalizeWithParallelJobs(await driveToFinalDeadline(run, MATCH_IDS[0]));
    expect(state).toMatchObject({ phase: "DEBRIEF", status: "COMPLETED" });
    expect(normalizeEscapeState(state.escape).terminalResult).toMatchObject({
      outcome: "snitch_causal_win",
      sabotageNecessary: true,
    });
    const debriefs = await database.orm.select().from(schema.matchDebriefs);
    expect(debriefs).toHaveLength(1);
    expect(debriefs[0]?.projectionJson.causalChain).toHaveLength(5);
    const persistedEvents = await database.orm
      .select()
      .from(schema.gameEvents)
      .where(eq(schema.gameEvents.matchId, state.id))
      .orderBy(asc(schema.gameEvents.sequence));
    expect(
      debriefs[0]?.projectionJson.causalChain.every(({ eventId, parentEventId }) =>
        persistedEvents.some(
          (event) =>
            event.eventId === eventId &&
            (parentEventId === null || event.causalParentId === parentEventId),
        ),
      ),
    ).toBe(true);
    expect(await database.orm.select().from(schema.profileMatchApplications)).toHaveLength(6);
    const profiles = await database.orm.select().from(schema.profiles);
    expect(profiles).toHaveLength(6);
    expect(profiles.find(({ userId: id }) => id === userId("p4"))?.countersJson).toMatchObject({
      matchesPlayed: 5,
      prisonerWins: 2,
      snitchWins: 1,
      tasksCompleted: 0,
    });

    const staleWorker = new ScheduledJobsWorker({
      batchSize: 100,
      clock: () => FUTURE,
      handleDeadline: new HandleDeadline({ content, repository: worker }),
      repository: worker,
    });
    await staleWorker.runOnce();
    expect(await database.orm.select().from(schema.profileMatchApplications)).toHaveLength(6);
    expect(
      (await database.orm.select().from(schema.profiles)).find(
        ({ userId: id }) => id === userId("p4"),
      )?.countersJson.matchesPlayed,
    ).toBe(5);
  });

  it("restores saved personal debrief and enforces expired/repeated/foreign callbacks", async () => {
    const run = content.verticalSlice.requiredRuns.find(({ id }) => id === "run_escape_success");
    if (run === undefined) throw new Error("Missing success run");
    const state = await finalizeWithParallelJobs(await driveToFinalDeadline(run, MATCH_IDS[0]));
    const restored = await telegram.restoreGame({
      chatId: dmChatId("p1"),
      now: NOW,
      updateId: ++updateId,
      user: telegramUser("p1"),
    });
    expect(restored).toMatchObject({ code: "APPLIED", matchId: state.id });
    const callbacks = (await database.orm.select().from(schema.callbackTokens)).filter(
      ({ actionTemplate }) => actionTemplate["kind"] === "VIEW_DEBRIEF",
    );
    const callback = callbacks.find(({ actorId }) => actorId === userId("p1"));
    if (callback === undefined) throw new Error("Missing debrief callback");
    const foreign = await telegram.applyCallback({
      actor: telegramUser("p2"),
      callbackChatId: dmChatId("p2"),
      callbackChatType: "private",
      callbackQueryId: "foreign",
      now: NOW,
      playerPreflights: [],
      token: callback.token,
      updateId: ++updateId,
    });
    expect(foreign.code).toBe("CALLBACK_FORBIDDEN");
    const opened = await telegram.applyCallback({
      actor: telegramUser("p1"),
      callbackChatId: dmChatId("p1"),
      callbackChatType: "private",
      callbackQueryId: "open",
      now: NOW,
      playerPreflights: [],
      token: callback.token,
      updateId: ++updateId,
    });
    expect(opened.code).toBe("APPLIED");
    const beforeRepeat = await database.orm.select().from(schema.outbox);
    const repeated = await telegram.applyCallback({
      actor: telegramUser("p1"),
      callbackChatId: dmChatId("p1"),
      callbackChatType: "private",
      callbackQueryId: "repeat",
      now: NOW,
      playerPreflights: [],
      token: callback.token,
      updateId: ++updateId,
    });
    expect(repeated.code).toBe("APPLIED");
    expect(await database.orm.select().from(schema.outbox)).toHaveLength(beforeRepeat.length + 1);

    const expiredToken = randomUUID();
    await database.orm.insert(schema.callbackTokens).values({
      actionTemplate: { kind: "VIEW_SYSTEM_LOG", matchId: state.id, payload: { playerId: "p1" } },
      actorId: userId("p1"),
      expectedRevision: state.revision,
      expiresAt: new Date("2000-01-01T00:00:00.000Z"),
      matchId: state.id,
      token: expiredToken,
    });
    const expired = await telegram.applyCallback({
      actor: telegramUser("p1"),
      callbackChatId: dmChatId("p1"),
      callbackChatType: "private",
      callbackQueryId: "expired",
      now: NOW,
      playerPreflights: [],
      token: expiredToken,
      updateId: ++updateId,
    });
    expect(expired.code).toBe("CALLBACK_EXPIRED");
    const t14Outbox = await database.orm
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.matchId, state.id));
    const debriefOutbox = t14Outbox.filter(({ dedupeKey }) => dedupeKey.includes(":t14:"));
    const material = JSON.stringify(debriefOutbox);
    expect(material).toContain("&lt;T14 DB &amp; p1&gt;");
    expect(material).not.toContain("<T14 DB & p1>");
    expect(material).not.toMatch(/telegram_user_id|callback_token|lease_token|secret_json/iu);
    expect(
      debriefOutbox.every(({ payload }) => {
        const text = payload["text"];
        return typeof text !== "string" || text.length <= 4_096;
      }),
    ).toBe(true);
    expect(
      (await database.orm.select().from(schema.profiles)).find(
        ({ userId: id }) => id === userId("p1"),
      )?.countersJson.matchesPlayed,
    ).toBe(1);

    const personalDebrief = debriefOutbox.find(({ dedupeKey }) =>
      dedupeKey.endsWith(":t14:personal:p1"),
    );
    if (personalDebrief === undefined) throw new Error("Missing personal debrief outbox row");
    await database.orm
      .update(schema.outbox)
      .set({ availableAt: new Date("1990-01-01T00:00:00.000Z") })
      .where(eq(schema.outbox.id, personalDebrief.id));
    const claimed = await worker.claimDueOutbox({
      leaseDurationMs: 30_000,
      limit: 100,
      now: FUTURE,
    });
    const claimedDebrief = claimed.find(({ id }) => id === personalDebrief.id);
    if (claimedDebrief === undefined) throw new Error("Personal debrief was not claimable");
    await expect(
      worker.markOutboxFailed({
        detail: "Telegram DM forbidden",
        eventId: randomUUID(),
        failedAt: FUTURE,
        failureCode: "TELEGRAM_DM_FORBIDDEN",
        id: claimedDebrief.id,
        leaseToken: claimedDebrief.leaseToken,
        statusCode: 403,
      }),
    ).resolves.toBe(true);
    expect(
      (await database.orm.select().from(schema.profiles)).find(
        ({ userId: id }) => id === userId("p1"),
      )?.countersJson.matchesPlayed,
    ).toBe(1);
    expect(await database.orm.select().from(schema.profileMatchApplications)).toHaveLength(6);
  });

  it("sums two eligible matches and ignores a stats-ineligible completion", async () => {
    const success = content.verticalSlice.requiredRuns.find(
      ({ id }) => id === "run_escape_success",
    );
    const failure = content.verticalSlice.requiredRuns.find(
      ({ id }) => id === "run_ordinary_failure",
    );
    if (success === undefined || failure === undefined) throw new Error("Missing required runs");
    await finalizeWithParallelJobs(await driveToFinalDeadline(success, MATCH_IDS[0]));
    await finalizeWithParallelJobs(await driveToFinalDeadline(failure, MATCH_IDS[1]));
    const before = await database.orm.select().from(schema.profiles);
    expect(before.every(({ countersJson }) => countersJson.matchesPlayed === 2)).toBe(true);
    const ineligible = await finalizeWithParallelJobs(
      await driveToFinalDeadline(success, MATCH_IDS[2], false),
    );
    expect(ineligible).toMatchObject({ phase: "DEBRIEF", statsEligibility: false });
    const after = await database.orm.select().from(schema.profiles);
    expect(after.every(({ countersJson }) => countersJson.matchesPlayed === 2)).toBe(true);
    expect(
      (await database.orm.select().from(schema.matchDebriefs)).map(({ matchId }) => matchId).sort(),
    ).toEqual([...MATCH_IDS].sort());
    expect(await database.orm.select().from(schema.profileMatchApplications)).toHaveLength(12);
  }, 20_000);
});
