import { resolve } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import {
  HandleDeadline,
  type ClaimedScheduledJob,
  type DeadlineTransaction,
  type DeadlineTransactionRepository,
} from "../../src/application/deadlines/index.js";
import type { GameContentBundle } from "../../src/application/content/content-bundle.js";
import {
  createLobbyState,
  normalizeEscapeState,
  type AcceptedResolution,
  type GameEvent,
  type MatchState,
  type ResolutionContext,
} from "../../src/domain/game/index.js";
import { loadContentBundle } from "../../src/infrastructure/content/load-content-bundle.js";

const MATCH_ID = "00000000-0000-4000-8000-000000001415";
const NOW = "2026-07-15T23:45:00.000Z";

function context(): ResolutionContext {
  let ordinal = 0;
  return {
    createId: () => `00000000-0000-4000-a000-${String(++ordinal).padStart(12, "0")}`,
    now: NOW,
  };
}

function beforeFinalDeadline(content: GameContentBundle): MatchState {
  const players = content.verticalSlice.slots.map(({ slotId }, index) => ({
    id: slotId,
    seat: index + 1,
    userId: `user:${slotId}`,
  }));
  const lobby = createLobbyState(
    {
      groupChatId: "-1001415",
      hostPlayerId: "p1",
      id: MATCH_ID,
      players,
      revealOrder: players.map(({ id }) => id),
      scenarioId: content.verticalSlice.scenarioId,
      seed: content.verticalSlice.testOverrides.seed,
    },
    content,
  );
  return {
    ...lobby,
    activeSubphase: {
      approachId: "approach_collector_precise_grate",
      deadlineAt: NOW,
      kind: "ESCAPE_ASSIGNMENT_VOTE",
      stageId: "stage_collector_grate",
    },
    deadlineAt: NOW,
    escape: {
      ...normalizeEscapeState(lobby.escape),
      teamPlayerIds: players.map(({ id }) => id),
    },
    phase: "ESCAPE_STAGE_3",
    phaseIteration: 1,
    players: lobby.players.map((player, index) => {
      const slot = content.verticalSlice.slots[index];
      if (slot === undefined) throw new Error("Missing content slot");
      return {
        ...player,
        cards: {
          conditionId: slot.conditionId,
          itemId: slot.itemId,
          pastId: slot.pastId,
          skillId: slot.skillId,
          statusId: slot.statusId,
          taskId: slot.taskId,
        },
        displayName: `<Application & ${player.id}>`,
        participation: "ACTIVE",
        role: player.id === "p4" ? "SNITCH" : "PRISONER",
      };
    }),
    status: "ACTIVE",
  };
}

function finalResolution(previous: MatchState): AcceptedResolution {
  const eventDrafts = [
    {
      payload: { branch: "success", stageId: "stage_collector_split" },
      type: "ESCAPE_STAGE_RESOLVED" as const,
    },
    {
      payload: { branch: "success", stageId: "stage_collector_grate" },
      type: "ESCAPE_STAGE_RESOLVED" as const,
    },
    {
      payload: { actualOutcome: "escape_success", outcome: "escape_success" },
      type: "TERMINAL_OUTCOME_RESOLVED" as const,
    },
  ];
  const events: readonly GameEvent[] = eventDrafts.map((draft, index) => ({
    audience: "system",
    eventId: `00000000-0000-4000-b000-${String(index + 1).padStart(12, "0")}`,
    matchId: previous.id,
    occurredAt: NOW,
    payload: draft.payload,
    revision: previous.revision + 1,
    sequence: index + 1,
    type: draft.type,
  }));
  const players = previous.players.map((player) => ({
    ...player,
    participation: "ESCAPED" as const,
  }));
  const terminalResult = {
    actualOutcome: "escape_success" as const,
    counterfactualOutcome: null,
    eventIds: events.map(({ eventId }) => eventId),
    individualWins: Object.fromEntries(
      players.map((player) => [player.id, player.role === "PRISONER"]),
    ),
    outcome: "escape_success" as const,
    replayedChoiceCount: 0,
    sabotageNecessary: false,
    snapshot: null,
    snitchWon: false,
  };
  return {
    code: "APPLIED",
    events,
    jobs: [],
    ok: true,
    outboxIntents: [],
    publicReasons: ["TERMINAL_OUTCOME_RESOLVED"],
    state: {
      ...previous,
      activeSubphase: null,
      deadlineAt: null,
      escape: {
        ...normalizeEscapeState(previous.escape),
        outcome: "escape_success",
        terminalResult,
      },
      eventSequence: events.length,
      phase: "DEBRIEF",
      phaseIteration: 1,
      players,
      revision: previous.revision + 1,
      status: "COMPLETED",
    },
    usedFacts: [],
  };
}

class FakeDeadlineRepository implements DeadlineTransactionRepository {
  public completedCode: null | string = null;
  public persisted: AcceptedResolution | null = null;

  public constructor(
    private readonly job: ClaimedScheduledJob,
    private readonly state: MatchState,
  ) {}

  public withDeadlineTransaction<T>(
    operation: (transaction: DeadlineTransaction) => Promise<T>,
  ): Promise<T> {
    return operation({
      completeJob: (_jobId, _leaseToken, code) => {
        this.completedCode = code;
        return Promise.resolve();
      },
      loadClaimedJobForUpdate: () => Promise.resolve(this.job),
      loadGameEvents: () => Promise.resolve([]),
      loadMatchForUpdate: () => Promise.resolve(this.state),
      persistAcceptedResolution: (_previous, resolution) => {
        this.persisted = resolution;
        return Promise.resolve();
      },
    });
  }
}

describe("T14 application deadline enrichment", () => {
  let content: GameContentBundle;

  beforeAll(async () => {
    content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
  });

  it("persists projection, player summaries and profile applications on the DEBRIEF transition", async () => {
    const previous = beforeFinalDeadline(content);
    const job: ClaimedScheduledJob = {
      expectedRevision: previous.revision,
      id: "job-final",
      leaseToken: "lease-final",
      matchId: previous.id,
      phase: "ESCAPE_STAGE_3",
      type: "PHASE_DEADLINE",
    };
    const repository = new FakeDeadlineRepository(job, previous);
    const result = await new HandleDeadline({
      content,
      createResolutionContext: context,
      repository,
      resolver: () => finalResolution(previous),
    }).execute({ jobId: job.id, leaseToken: job.leaseToken });

    expect(result).toBe("APPLIED");
    expect(repository.completedCode).toBe("APPLIED");
    expect(repository.persisted?.t14?.projection).toMatchObject({
      generatedFromSequence: 3,
      matchId: MATCH_ID,
      outcome: "escape_success",
      version: 1,
    });
    expect(repository.persisted?.t14?.profileApplications).toHaveLength(6);
    expect(
      repository.persisted?.outboxIntents.filter(({ dedupeKey }) => dedupeKey.includes(":t14:")),
    ).toHaveLength(7);
    expect(repository.persisted?.callbackIntents).toHaveLength(12);
    expect(JSON.stringify(repository.persisted?.t14)).not.toContain("<Application &");
  });

  it("does not create T14 artifacts for an aborted/cancelled terminal state", async () => {
    const previous = beforeFinalDeadline(content);
    const job: ClaimedScheduledJob = {
      expectedRevision: previous.revision,
      id: "job-cancel",
      leaseToken: "lease-cancel",
      matchId: previous.id,
      phase: "ESCAPE_STAGE_3",
      type: "PHASE_DEADLINE",
    };
    const cancelled: AcceptedResolution = {
      code: "APPLIED",
      events: [],
      jobs: [],
      ok: true,
      outboxIntents: [],
      publicReasons: ["MATCH_CANCELLED"],
      state: {
        ...previous,
        activeSubphase: null,
        deadlineAt: null,
        phase: null,
        status: "ABORTED",
      },
      usedFacts: [],
    };
    const repository = new FakeDeadlineRepository(job, previous);
    await new HandleDeadline({
      content,
      createResolutionContext: context,
      repository,
      resolver: () => cancelled,
    }).execute({ jobId: job.id, leaseToken: job.leaseToken });

    expect(repository.persisted?.t14).toBeUndefined();
    expect(repository.persisted?.outboxIntents).toEqual([]);
  });
});
