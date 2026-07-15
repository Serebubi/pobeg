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

const MATCH_ID = "00000000-0000-4000-8000-000000001339";
const GROUP_CHAT_ID = -1_001_313_000_339n;
const NOW = new Date("2026-07-15T22:00:00.000Z");
const databaseUrl = process.env["TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const integrationDescribe = databaseUrl === undefined ? describe.skip : describe;

function userId(slotId: string): string {
  return `tg:${telegramId(slotId).toString()}`;
}

function telegramId(slotId: string): bigint {
  return 1_313_000n + BigInt(slotId.slice(1));
}

function telegramUser(slotId: string): TelegramUser {
  return { first_name: `<DB & ${slotId}>`, id: Number(telegramId(slotId)) };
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

function teamRevealState(content: GameContentBundle, run: VerticalSliceRun): MatchState {
  const inputs = content.verticalSlice.slots.map((slot, index) => ({
    id: slot.slotId,
    seat: index + 1,
    userId: userId(slot.slotId),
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
  const teamIds = run.script.finalTeamSlotIds;
  const letterId = content.scenarios.scenarios.find(({ id }) => id === lobby.scenarioId)?.letters[0]
    ?.id;
  if (letterId === undefined) throw new Error("Missing first letter");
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
        displayName: `<DB & ${slot.slotId}>`,
        itemRevealed: teamIds.includes(player.id),
        participation: teamIds.includes(player.id) ? ("ACTIVE" as const) : ("EXCLUDED" as const),
        role:
          player.id === content.verticalSlice.testOverrides.snitchSlotId
            ? ("SNITCH" as const)
            : ("PRISONER" as const),
      };
    }),
    remainingExclusionSlots: 0,
    status: "ACTIVE",
  };
  state = { ...state, leaderPlayerId: selectLeaderPlayerId(state, content) };
  return state;
}

integrationDescribe("PostgreSQL T13 escape", () => {
  let actionRepository: PostgresActionRepository;
  let content: GameContentBundle;
  let database: DatabaseRuntime;
  let telegramRepository: PostgresTelegramLobbyRepository;
  let workerRepository: PostgresWorkerRepository;
  let updateId = 1_313_000n;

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
    updateId = 1_313_000n;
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
      title: "T13 integration match",
    });
    await database.orm.insert(schema.users).values(
      content.verticalSlice.slots.map(({ slotId }) => ({
        displayName: `<DB & ${slotId}>`,
        dmChatId: 1_313_900n + BigInt(slotId.slice(1)),
        id: userId(slotId),
        telegramUserId: telegramId(slotId),
      })),
    );
  });

  async function seed(run: VerticalSliceRun): Promise<void> {
    await actionRepository.createMatch(teamRevealState(content, run));
  }

  async function loadState(): Promise<MatchState> {
    return actionRepository.withTransaction(async (transaction) => {
      const state = await transaction.loadMatchForUpdate(MATCH_ID);
      if (state === null) throw new Error("Match disappeared");
      return state;
    });
  }

  async function expire(): Promise<MatchState> {
    return actionRepository.withTransaction(async (transaction) => {
      const state = await transaction.loadMatchForUpdate(MATCH_ID);
      if (state?.phase === null || state === null) throw new Error("No active phase");
      const result = resolveDeadline(
        state,
        { expectedRevision: state.revision, matchId: state.id, phase: state.phase },
        content,
        { createId: () => randomUUID(), now: state.deadlineAt ?? NOW.toISOString() },
      );
      if (!result.ok) throw new Error(result.code);
      await transaction.persistAcceptedResolution(state, result);
      return result.state;
    });
  }

  async function submit<T extends T13ActionCommand["type"]>(
    state: MatchState,
    type: T,
    actorPlayerId: string,
    payload: Extract<T13ActionCommand, { type: T }>["payload"],
  ) {
    updateId += 1n;
    return new SubmitAction({ content, repository: actionRepository }).execute({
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
  }

  async function voteApproach(
    state: MatchState,
    choice: VerticalSliceStageChoice,
  ): Promise<MatchState> {
    for (const player of state.players.filter(
      ({ id, participation }) =>
        state.escape.teamPlayerIds.includes(id) && participation === "ACTIVE",
    )) {
      expect(
        (
          await submit(state, "CAST_ESCAPE_APPROACH_VOTE", player.id, {
            approachId: choice.approachId,
            tieBreakApproachId: choice.approachId,
          })
        ).resultCode,
      ).toBe("APPLIED");
      state = await loadState();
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
      expect(
        (
          await submit(state, "CAST_ESCAPE_ASSIGNMENT_VOTE", player.id, {
            consumableConfirmed: true,
            performerPlayerId: choice.executorSlotId,
            selectedItemId: choice.selectedItemId,
            tieBreakPerformerPlayerId: choice.executorSlotId,
            tieBreakSelectedItemId: choice.selectedItemId,
          })
        ).resultCode,
      ).toBe("APPLIED");
      state = await loadState();
    }
    return state;
  }

  async function driveChoice(choice: VerticalSliceStageChoice): Promise<MatchState> {
    let state = await expire();
    await voteApproach(state, choice);
    state = await expire();
    await voteAssignment(state, choice);
    return expire();
  }

  it("lets only one restarted worker apply the TEAM_REVEAL deadline", async () => {
    const run = content.verticalSlice.requiredRuns[0];
    if (run === undefined) throw new Error("Missing required run");
    await seed(run);
    const jobId = randomUUID();
    await database.orm.insert(schema.scheduledJobs).values({
      expectedRevision: 0,
      id: jobId,
      matchId: MATCH_ID,
      phase: "TEAM_REVEAL",
      runAt: NOW,
      type: "PHASE_DEADLINE",
    });
    const handler = new HandleDeadline({ content, repository: workerRepository });
    const options = {
      clock: () => new Date(NOW.getTime() + 60_000),
      handleDeadline: handler,
      leaseDurationMs: 30_000,
      repository: workerRepository,
    } as const;
    const counts = await Promise.all([
      new ScheduledJobsWorker(options).runOnce(),
      new ScheduledJobsWorker(options).runOnce(),
    ]);
    expect(counts.sort()).toEqual([0, 1]);
    expect(await loadState()).toMatchObject({
      activeSubphase: { kind: "ESCAPE_DISCUSSION" },
      phase: "ESCAPE_STAGE_1",
      revision: 1,
    });
    const [job] = await database.orm
      .select()
      .from(schema.scheduledJobs)
      .where(eq(schema.scheduledJobs.id, jobId));
    expect(job).toMatchObject({ completionCode: "APPLIED", leaseToken: null });
  });

  it("persists the causal required run, domain events, replay links, and safe Telegram outbox", async () => {
    const run = content.verticalSlice.requiredRuns.find(({ id }) => id === "run_snitch_causal_win");
    if (run === undefined) throw new Error("Missing causal run");
    await seed(run);
    let state = await expire();
    for (const choice of run.script.stageChoices) {
      if (
        state.phase === "ESCAPE_STAGE_3" &&
        normalizeEscapeState(state.escape).investigation.status === "AVAILABLE"
      ) {
        expect((await submit(state, "DEFER_INVESTIGATION", "p1", {})).resultCode).toBe("APPLIED");
      }
      state = await driveChoice(choice);
    }
    expect(normalizeEscapeState(state.escape).terminalResult).toMatchObject({
      outcome: "snitch_causal_win",
      sabotageNecessary: true,
      snitchWon: true,
    });
    const events = await database.orm
      .select()
      .from(schema.gameEvents)
      .orderBy(asc(schema.gameEvents.sequence));
    const stage = events.find(
      ({ payload, type }) =>
        type === "ESCAPE_STAGE_RESOLVED" && String(payload["stageId"]) === "stage_collector_grate",
    );
    const replay = events.find(({ type }) => type === "COUNTERFACTUAL_REPLAYED");
    expect(replay?.causalParentId).toBe(stage?.eventId);
    expect(events.some(({ type }) => type === "TERMINAL_OUTCOME_RESOLVED")).toBe(true);
    const publicOutbox = await database.orm
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.audience, "public"));
    const publicMaterial = JSON.stringify(publicOutbox);
    expect(publicMaterial).not.toContain('"role":"SNITCH"');
    expect(publicMaterial).not.toContain("triggerEventId");
    expect(publicMaterial).toContain("&lt;DB &amp; p1&gt;");
  });

  it("serializes same-revision T13 callbacks and stores investigation ballots only in secret_json", async () => {
    const run = content.verticalSlice.requiredRuns.find(({ id }) => id === "run_snitch_causal_win");
    if (run === undefined) throw new Error("Missing causal run");
    await seed(run);
    let state = await expire();
    for (const choice of run.script.stageChoices.slice(0, 2)) {
      state = await driveChoice(choice);
    }
    expect(normalizeEscapeState(state.escape).investigation.status).toBe("AVAILABLE");
    expect((await submit(state, "START_INVESTIGATION", "p1", { confirmed: true })).resultCode).toBe(
      "APPLIED",
    );
    state = await expire();
    const [left, right] = await Promise.all([
      submit(state, "CAST_INVESTIGATION_VOTE", "p1", { suspectPlayerId: "p4" }),
      submit(state, "CAST_INVESTIGATION_VOTE", "p4", { suspectPlayerId: "p1" }),
    ]);
    expect([left.resultCode, right.resultCode].sort()).toEqual(["APPLIED", "STALE_ACTION"]);
    const [match] = await database.orm
      .select({ stateJson: schema.matches.stateJson })
      .from(schema.matches)
      .where(eq(schema.matches.id, MATCH_ID));
    expect(match?.stateJson.escape.investigation?.ballots).toEqual({});
    expect(match?.stateJson.escape.sabotageState).toBe("dormant");
    const playerRows = await database.orm
      .select({ playerId: schema.matchPlayers.playerId, secret: schema.matchPlayers.secretJson })
      .from(schema.matchPlayers)
      .where(eq(schema.matchPlayers.matchId, MATCH_ID));
    expect(playerRows.some(({ secret }) => secret.investigationBallots !== undefined)).toBe(true);
    expect(playerRows.find(({ playerId }) => playerId === "p4")?.secret.role).toBe("SNITCH");

    const restored = await telegramRepository.restoreGame({
      chatId: 1_313_901n,
      now: NOW,
      updateId: ++updateId,
      user: telegramUser("p1"),
    });
    expect(restored).toMatchObject({ code: "APPLIED", matchId: MATCH_ID });
    const privateOutbox = await database.orm
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.audience, "player:p1"));
    expect(privateOutbox.some(({ payload }) => payload["chat_id"] === "1313901")).toBe(true);
    expect(JSON.stringify(privateOutbox)).not.toContain('"role":"SNITCH"');
  });
});
