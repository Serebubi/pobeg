import { resolve } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import type {
  GameContentBundle,
  VerticalSliceRun,
} from "../../../src/application/content/content-bundle.js";
import {
  addProfileCounters,
  buildDebriefProjection,
  createLobbyState,
  evaluatePersonalTasks,
  normalizeEscapeState,
  normalizeProfileCounters,
  PROFILE_COUNTER_KEYS,
  resolveAction,
  resolveDeadline,
  selectLeaderPlayerId,
  type AcceptedResolution,
  type GameEvent,
  type MatchExclusionVoteState,
  type MatchState,
  type ResolutionContext,
  type T13ActionCommand,
} from "../../../src/domain/game/index.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";

const MATCH_ID = "00000000-0000-4000-8000-000000001414";
const NOW = "2026-07-15T23:00:00.000Z";

let ordinal = 0;
function context(now = NOW): ResolutionContext {
  return {
    createId: () => `00000000-0000-4000-8000-${String(++ordinal).padStart(12, "0")}`,
    now,
  };
}

interface Trace {
  readonly events: readonly GameEvent[];
  readonly state: MatchState;
}

function append(trace: Trace, resolution: AcceptedResolution): Trace {
  return { events: [...trace.events, ...resolution.events], state: resolution.state };
}

function deadline(trace: Trace, content: GameContentBundle): Trace {
  if (trace.state.phase === null) throw new Error("Expected active phase");
  const result = resolveDeadline(
    trace.state,
    {
      expectedRevision: trace.state.revision,
      matchId: trace.state.id,
      phase: trace.state.phase,
    },
    content,
    context(trace.state.deadlineAt ?? NOW),
  );
  if (!result.ok) throw new Error(result.code);
  return append(trace, result);
}

function apply<T extends T13ActionCommand["type"]>(
  trace: Trace,
  content: GameContentBundle,
  type: T,
  actorPlayerId: string,
  payload: Extract<T13ActionCommand, { type: T }>["payload"],
): Trace {
  const actor = trace.state.players.find(({ id }) => id === actorPlayerId);
  if (actor === undefined) throw new Error("Missing actor");
  const result = resolveAction(
    trace.state,
    {
      actionId: `00000000-0000-4000-8000-${String(++ordinal).padStart(12, "0")}`,
      actorId: actor.userId,
      expectedRevision: trace.state.revision,
      issuedAt: NOW,
      matchId: trace.state.id,
      payload,
      type,
    },
    content,
    context(),
  );
  if (!result.ok) throw new Error(result.code);
  return append(trace, result);
}

function teamRevealState(content: GameContentBundle, run: VerticalSliceRun): MatchState {
  const players = content.verticalSlice.slots.map((slot, index) => ({
    id: slot.slotId,
    seat: index + 1,
    userId: `user:${slot.slotId}`,
  }));
  const lobby = createLobbyState(
    {
      groupChatId: "-1001414",
      hostPlayerId: "p1",
      id: MATCH_ID,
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
    deadlineAt: new Date(Date.parse(NOW) + 30_000).toISOString(),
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
        displayName: `<T14 & ${slot.slotId}>`,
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

function teamActors(state: MatchState): readonly string[] {
  return state.players
    .filter(
      ({ id, participation }) =>
        state.escape.teamPlayerIds.includes(id) && participation === "ACTIVE",
    )
    .map(({ id }) => id);
}

function play(content: GameContentBundle, run: VerticalSliceRun): Trace {
  let trace: Trace = { events: [], state: teamRevealState(content, run) };
  trace = deadline(trace, content);
  for (const choice of run.script.stageChoices) {
    if (
      run.script.investigation === "defer" &&
      trace.state.phase === "ESCAPE_STAGE_3" &&
      normalizeEscapeState(trace.state.escape).investigation.status === "AVAILABLE"
    ) {
      trace = apply(trace, content, "DEFER_INVESTIGATION", teamActors(trace.state)[0] ?? "", {});
    }
    trace = deadline(trace, content);
    for (const actor of teamActors(trace.state)) {
      trace = apply(trace, content, "CAST_ESCAPE_APPROACH_VOTE", actor, {
        approachId: choice.approachId,
        tieBreakApproachId: choice.approachId,
      });
    }
    trace = deadline(trace, content);
    for (const actor of teamActors(trace.state)) {
      trace = apply(trace, content, "CAST_ESCAPE_ASSIGNMENT_VOTE", actor, {
        consumableConfirmed: true,
        performerPlayerId: choice.executorSlotId,
        selectedItemId: choice.selectedItemId,
        tieBreakPerformerPlayerId: choice.executorSlotId,
        tieBreakSelectedItemId: choice.selectedItemId,
      });
    }
    trace = deadline(trace, content);
  }
  return trace;
}

type InvestigationPath = "correct" | "defer" | "false" | "no_verdict";

function playInvestigationPath(content: GameContentBundle, path: InvestigationPath): Trace {
  const run = content.verticalSlice.requiredRuns.find(({ id }) => id === "run_snitch_causal_win");
  if (run === undefined) throw new Error("Missing causal run");
  let trace: Trace = { events: [], state: teamRevealState(content, run) };
  trace = deadline(trace, content);
  for (const choice of run.script.stageChoices.slice(0, 2)) {
    trace = deadline(trace, content);
    for (const actor of teamActors(trace.state)) {
      trace = apply(trace, content, "CAST_ESCAPE_APPROACH_VOTE", actor, {
        approachId: choice.approachId,
        tieBreakApproachId: choice.approachId,
      });
    }
    trace = deadline(trace, content);
    for (const actor of teamActors(trace.state)) {
      trace = apply(trace, content, "CAST_ESCAPE_ASSIGNMENT_VOTE", actor, {
        consumableConfirmed: true,
        performerPlayerId: choice.executorSlotId,
        selectedItemId: choice.selectedItemId,
        tieBreakPerformerPlayerId: choice.executorSlotId,
        tieBreakSelectedItemId: choice.selectedItemId,
      });
    }
    trace = deadline(trace, content);
  }
  if (path === "defer") {
    trace = apply(trace, content, "DEFER_INVESTIGATION", "p1", {});
  } else {
    trace = apply(trace, content, "START_INVESTIGATION", "p1", { confirmed: true });
    trace = deadline(trace, content);
    const voteRound = (
      current: Trace,
      choices: Readonly<Record<"p1" | "p4" | "p6", string>>,
    ): Trace => {
      for (const actor of ["p1", "p4", "p6"] as const) {
        current = apply(current, content, "CAST_INVESTIGATION_VOTE", actor, {
          suspectPlayerId: choices[actor],
        });
      }
      return deadline(current, content);
    };
    trace =
      path === "correct"
        ? voteRound(trace, { p1: "p4", p4: "p1", p6: "p4" })
        : path === "false"
          ? voteRound(trace, { p1: "p4", p4: "p1", p6: "p1" })
          : voteRound(trace, { p1: "p4", p4: "p6", p6: "p1" });
    if (path === "no_verdict") {
      trace = voteRound(trace, { p1: "p4", p4: "p6", p6: "p1" });
    }
  }
  const finalChoice = run.script.stageChoices[2];
  if (finalChoice === undefined) throw new Error("Missing final stage choice");
  trace = deadline(trace, content);
  for (const actor of teamActors(trace.state)) {
    trace = apply(trace, content, "CAST_ESCAPE_APPROACH_VOTE", actor, {
      approachId: finalChoice.approachId,
      tieBreakApproachId: finalChoice.approachId,
    });
  }
  trace = deadline(trace, content);
  for (const actor of teamActors(trace.state)) {
    trace = apply(trace, content, "CAST_ESCAPE_ASSIGNMENT_VOTE", actor, {
      consumableConfirmed: true,
      performerPlayerId: finalChoice.executorSlotId,
      selectedItemId: finalChoice.selectedItemId,
      tieBreakPerformerPlayerId: finalChoice.executorSlotId,
      tieBreakSelectedItemId: finalChoice.selectedItemId,
    });
  }
  return deadline(trace, content);
}

function event(
  sequence: number,
  type: GameEvent["type"],
  payload: Readonly<Record<string, unknown>> = {},
  actorPlayerId?: string,
  targetPlayerId?: string,
): GameEvent {
  return {
    ...(actorPlayerId === undefined ? {} : { actorPlayerId }),
    audience: "system",
    eventId: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
    matchId: MATCH_ID,
    occurredAt: NOW,
    payload,
    revision: sequence,
    sequence,
    ...(targetPlayerId === undefined ? {} : { targetPlayerId }),
    type,
  };
}

describe("T14 debrief and personal tasks", () => {
  let content: GameContentBundle;

  beforeAll(async () => {
    content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
  });

  it.each(["run_escape_success", "run_ordinary_failure", "run_snitch_causal_win"])(
    "snapshots the saved debrief for %s",
    (runId) => {
      const run = content.verticalSlice.requiredRuns.find(({ id }) => id === runId);
      if (run === undefined) throw new Error(`Missing ${runId}`);
      const trace = play(content, run);
      const projection = buildDebriefProjection(trace.state, trace.events, content);
      expect({
        causalChain: projection.causalChain,
        detailChunks: projection.detailedHtmlChunks,
        outcome: projection.outcome,
        playerViews: Object.fromEntries(
          Object.entries(projection.playerViews).map(([id, view]) => [id, view.summaryHtml]),
        ),
        short: projection.shortHtml,
      }).toMatchSnapshot();
      expect(
        JSON.stringify({
          causalChain: projection.causalChain,
          details: projection.detailedHtmlChunks,
          log: projection.systemLogHtmlChunks,
          players: projection.playerViews,
          short: projection.shortHtml,
        }),
      ).not.toContain("<T14 &");
      expect(projection.systemLogHtmlChunks.every((chunk) => chunk.length <= 4_096)).toBe(true);
      const journal = projection.systemLogHtmlChunks.join("\n");
      expect([...journal.matchAll(/<b>#(\d+) ·/gu)].map((match) => Number(match[1]))).toEqual(
        trace.events.map(({ sequence }) => sequence),
      );
      expect(journal).toContain("&quot;revision&quot;");
      expect(
        projection.causalChain.every(({ eventId }) =>
          trace.events.some((event) => event.eventId === eventId),
        ),
      ).toBe(true);
    },
  );

  it.each([
    ["correct", "CORRECT"],
    ["false", "FALSE"],
    ["no_verdict", "NO_VERDICT"],
    ["defer", "DEFERRED"],
  ] as const)("reveals the real %s investigation path in DEBRIEF", (path, status) => {
    const trace = playInvestigationPath(content, path);
    const projection = buildDebriefProjection(trace.state, trace.events, content);
    expect(normalizeEscapeState(trace.state.escape).investigation.status).toBe(status);
    expect(projection.detailedHtmlChunks.join("\n")).toContain(`Расследование: ${status}`);
    expect(projection.systemLogHtmlChunks.join("\n")).toContain("INVESTIGATION_");
    if (path === "correct") {
      expect(trace.state.players.find(({ id }) => id === "p4")?.participation).toBe(
        "SNITCH_REMOVED",
      );
      expect(projection.playerViews["p4"]?.summaryHtml).toContain("snitch_removed");
    }
  });

  it("renders partial escape, all participation states, letter interference, deals, votes and profile deltas", () => {
    const run = content.verticalSlice.requiredRuns.find(({ id }) => id === "run_escape_success");
    if (run === undefined) throw new Error("Missing success run");
    const trace = play(content, run);
    const scenario = content.scenarios.scenarios.find(({ id }) => id === trace.state.scenarioId);
    const [firstLetter, secondLetter] = scenario?.letters ?? [];
    const terminal = normalizeEscapeState(trace.state.escape).terminalResult;
    if (firstLetter === undefined || secondLetter === undefined || terminal === null) {
      throw new Error("Missing projection fixture data");
    }
    const participation = {
      p1: "ESCAPED",
      p2: "DELAYED",
      p3: "DETAINED",
      p4: "SNITCH_REMOVED",
      p5: "EXCLUDED",
      p6: "ESCAPED",
    } as const;
    const terminalIndex = trace.events.findIndex(
      ({ type }) => type === "TERMINAL_OUTCOME_RESOLVED",
    );
    if (terminalIndex < 0) throw new Error("Missing terminal event");
    const inserted = [
      {
        ...event(
          terminalIndex + 1,
          "MANDATORY_ACTION_MISSED",
          { default: "NORMATIVE_DEFAULT" },
          undefined,
          "p3",
        ),
        eventId: "00000000-0000-4000-9000-000000000001",
      },
      {
        ...event(
          terminalIndex + 2,
          "PLAYER_AUTO_EXCLUDED",
          { reason: "SECOND_CONSECUTIVE_MISS" },
          undefined,
          "p5",
        ),
        eventId: "00000000-0000-4000-9000-000000000002",
      },
    ];
    const events = [
      ...trace.events.slice(0, terminalIndex),
      ...inserted,
      ...trace.events.slice(terminalIndex).map((source) => ({
        ...source,
        sequence: source.sequence + inserted.length,
      })),
    ];
    const state: MatchState = {
      ...trace.state,
      deals: [
        {
          confirmedByPlayerIds: ["p1", "p2"],
          createdAtRevision: 1,
          id: "deal-honest",
          initiatorActualItemId: "item_wire_loop",
          initiatorPlayerId: "p1",
          initiatorPromisedItemId: "item_wire_loop",
          initiatorTruthful: true,
          participantPlayerIds: ["p1", "p2"],
          partnerActualItemId: "item_flat_bar",
          partnerPlayerId: "p2",
          partnerPromisedItemId: "item_flat_bar",
          partnerTruthful: true,
          phase: "SKILL_DISCUSSION",
          phaseIteration: 1,
          resolution: "SWAPPED",
          resolvedAtRevision: 2,
          status: "RESOLVED",
        },
        {
          confirmedByPlayerIds: ["p1", "p4"],
          createdAtRevision: 3,
          id: "deal-broken",
          initiatorActualItemId: "item_wire_loop",
          initiatorPlayerId: "p1",
          initiatorPromisedItemId: "item_wire_loop",
          initiatorTruthful: true,
          participantPlayerIds: ["p1", "p4"],
          partnerActualItemId: "item_hand_map",
          partnerPlayerId: "p4",
          partnerPromisedItemId: "item_flat_bar",
          partnerTruthful: false,
          phase: "PAST_DISCUSSION",
          phaseIteration: 1,
          resolution: "CANCELLED",
          resolvedAtRevision: 4,
          status: "RESOLVED",
        },
        {
          confirmedByPlayerIds: [],
          createdAtRevision: 5,
          id: "deal-expired",
          initiatorActualItemId: "item_med_pack",
          initiatorPlayerId: "p3",
          initiatorPromisedItemId: "item_med_pack",
          initiatorTruthful: null,
          participantPlayerIds: ["p3", "p5"],
          partnerActualItemId: "item_insulated_driver",
          partnerPlayerId: "p5",
          partnerPromisedItemId: null,
          partnerTruthful: null,
          phase: "CONDITION_DISCUSSION",
          phaseIteration: 1,
          resolution: null,
          resolvedAtRevision: 6,
          status: "EXPIRED",
        },
      ],
      eventSequence: trace.state.eventSequence + inserted.length,
      escape: {
        ...normalizeEscapeState(trace.state.escape),
        investigation: {
          ballots: { p1: "p4", p4: "p1", p6: "p4" },
          candidatePlayerIds: ["p1", "p4", "p6"],
          resultPlayerId: "p4",
          round: 1,
          rounds: [],
          status: "CORRECT",
        },
        terminalResult: {
          ...terminal,
          individualWins: { p1: true, p2: false, p3: false, p4: false, p5: false, p6: true },
        },
      },
      letters: [
        {
          altered: true,
          chiefDecision: "FORWARD",
          doubt: true,
          id: firstLetter.id,
          interference: "ALTER",
          recipientPlayerId: "p2",
          status: "PRIVATE",
        },
        {
          altered: false,
          chiefDecision: "DELAY",
          doubt: false,
          id: secondLetter.id,
          interference: "DELAY",
          recipientPlayerId: null,
          status: "DELAYED",
        },
      ],
      players: trace.state.players.map((player) => ({
        ...player,
        cards: player.id === "p1" ? { ...player.cards, taskId: "task_be_executor" } : player.cards,
        dealBreaker: player.id === "p4",
        participation: participation[player.id as keyof typeof participation],
      })),
      votes: [
        {
          arbiterPlayerId: null,
          ballots: { p1: "p4", p2: "p4" },
          candidates: ["p4", "p5"],
          id: "secret-final",
          kind: "EXCLUSION",
          phase: "FINAL_EXCLUSION",
          resultPlayerId: "p4",
          round: 2,
          rounds: [{ ballots: { p1: "p5", p2: "p4" }, candidates: ["p4", "p5"], round: 1 }],
          secret: true,
          status: "RESOLVED",
        },
        {
          ballots: { p1: "YES", p2: "NO", p6: "ABSTAIN" },
          id: "riot",
          kind: "RIOT",
          phase: "SKILL_DISCUSSION",
          status: "RESOLVED",
        },
      ],
    };
    const projection = buildDebriefProjection(state, events, content);
    const detail = projection.detailedHtmlChunks.join("\n");
    for (const value of Object.values(participation)) {
      expect(detail).toContain(value.toLowerCase());
    }
    expect(detail).toContain("вмешательство Стукача: ALTER");
    expect(detail).toContain("доставка: delayed");
    expect(detail).toContain("целостность поставлена под сомнение");
    expect(detail).toContain("SWAPPED");
    expect(detail).toContain("CANCELLED · «Кидала»");
    expect(detail).toContain("EXPIRED");
    expect(detail).toContain("NORMATIVE_DEFAULT");
    expect(detail).toContain("Расследование: CORRECT");
    expect(projection.playerViews["p1"]?.profileDelta).toEqual({
      finalTeamAppearances: 1,
      formalDeals: 2,
      formalDealsBroken: 1,
      matchesPlayed: 1,
      personalEscapes: 1,
      prisonerWins: 1,
      snitchWins: 0,
      successfulTeamEscapes: 1,
      tasksCompleted: 1,
    });
  });

  it("evaluates every one of the 24 catalog tasks from system events and recorded state", () => {
    const run = content.verticalSlice.requiredRuns[0];
    if (run === undefined) throw new Error("Missing run");
    const source = teamRevealState(content, run);
    const voteFixtures: readonly (readonly [string, MatchExclusionVoteState["phase"], string])[] = [
      ["v1", "EXCLUSION_1", "p2"],
      ["v2", "EXCLUSION_2", "p3"],
      ["v3", "FINAL_EXCLUSION", "p2"],
    ];
    const votes: readonly MatchExclusionVoteState[] = voteFixtures.map(([id, phase, choice]) => ({
      arbiterPlayerId: null,
      ballots: { p1: choice },
      candidates: ["p2", "p3"],
      id,
      kind: "EXCLUSION" as const,
      phase,
      resultPlayerId: choice,
      round: 1 as const,
      rounds: [],
      secret: phase === "FINAL_EXCLUSION",
      status: "RESOLVED" as const,
    }));
    const state: MatchState = {
      ...source,
      escape: {
        ...source.escape,
        inventoryItemIds: [source.players[0]?.cards.itemId ?? "item_wire_loop"],
        teamPlayerIds: ["p1", "p4", "p6"],
      },
      leaderPlayerId: "p2",
      votes,
    };
    const events: GameEvent[] = [];
    const add = (
      type: GameEvent["type"],
      payload: Readonly<Record<string, unknown>> = {},
      actor?: string,
      target?: string,
    ): void => {
      events.push(event(events.length + 1, type, payload, actor, target));
    };
    add("ITEM_SHOWN", { recipientPlayerId: "p2" }, "p1", "p2");
    add("ITEM_SHOWN", { recipientPlayerId: "p3" }, "p1", "p3");
    add("ITEM_SHOWN", { recipientPlayerId: "p1" }, "p2", "p1");
    add("DEAL_DECLINED", {}, "p1");
    add("DEAL_OFFERED", { phase: "SKILL_DISCUSSION" }, "p1", "p2");
    add("DEAL_OFFERED", { phase: "PAST_DISCUSSION" }, "p1", "p3");
    add("DEAL_CONFIRMED", { initiatorPlayerId: "p1", partnerPlayerId: "p2" }, "p2");
    add("DEAL_RESOLVED", { initiatorPlayerId: "p1", partnerPlayerId: "p2", resolution: "SWAPPED" });
    add("ITEM_SHOWN", { recipientPlayerId: "p4" }, "p1", "p4");
    for (const [voteId, phase, candidate] of [
      ["v1", "EXCLUSION_1", "p2"],
      ["v2", "EXCLUSION_2", "p3"],
      ["v3", "FINAL_EXCLUSION", "p2"],
    ]) {
      add("EXCLUSION_VOTE_STARTED", { phase });
      add(
        "EXCLUSION_VOTE_CAST",
        { candidatePlayerId: candidate, changed: voteId === "v3", leaderPlayerId: "p2", voteId },
        "p1",
        candidate,
      );
    }
    add("PLAYER_EXCLUDED", { phase: "EXCLUSION_1", reason: "VOTE" }, undefined, "p2");
    add("LETTER_PUBLISHED", { reason: "RECIPIENT_PUBLICATION" }, "p1");
    add("ESCAPE_APPROACH_VOTE_CAST", { approachId: "a1" }, "p1");
    add("ESCAPE_APPROACH_SELECTED", { approachId: "a1" });
    add("ESCAPE_APPROACH_VOTE_CAST", { approachId: "a2" }, "p1");
    add("ESCAPE_APPROACH_SELECTED", { approachId: "a2" });
    add(
      "ESCAPE_ASSIGNMENT_VOTE_CAST",
      { performerPlayerId: "p2", selectedItemId: "item_hand_map" },
      "p1",
    );
    add(
      "ESCAPE_ASSIGNMENT_VOTE_CAST",
      { performerPlayerId: "p3", selectedItemId: "item_hand_map" },
      "p1",
    );
    add("ESCAPE_STAGE_RESOLVED", { performerPlayerId: "p1" });
    add("INVESTIGATION_VOTE_CAST", {}, "p1");
    add("RIOT_VOTE_CAST", {}, "p1");
    add("INACTIVITY_CLEARED", {}, undefined, "p1");

    for (const task of content.cards.tasks) {
      const assigned: MatchState = {
        ...state,
        players: state.players.map((player) =>
          player.id === "p1" ? { ...player, cards: { ...player.cards, taskId: task.id } } : player,
        ),
      };
      expect(
        evaluatePersonalTasks(assigned, events, content).find(({ playerId }) => playerId === "p1"),
        task.id,
      ).toMatchObject({
        status: "completed",
        taskId: task.id,
      });
    }
    expect(content.cards.tasks).toHaveLength(24);
  });

  it("marks only explicit pressure disruption as no-penalty and ignores free chat", () => {
    const run = content.verticalSlice.requiredRuns[0];
    if (run === undefined) throw new Error("Missing run");
    const state = teamRevealState(content, run);
    const player = state.players[0];
    if (player === undefined) throw new Error("Missing player");
    const assigned: MatchState = {
      ...state,
      players: state.players.map((candidate) =>
        candidate.id === player.id
          ? { ...candidate, cards: { ...candidate.cards, taskId: "task_show_item_twice" } }
          : candidate,
      ),
    };
    const disrupted = event(
      1,
      "PRESSURE_RESOLVED",
      { disruptedWithoutPenalty: true, reveal: "TASK", text: "свободный чат" },
      undefined,
      player.id,
    );
    expect(evaluatePersonalTasks(assigned, [disrupted], content)[0]).toMatchObject({
      eventIds: [disrupted.eventId],
      status: "disrupted_without_penalty",
    });
    expect(evaluatePersonalTasks(assigned, [], content)[0]).toMatchObject({
      eventIds: [],
      status: "failed",
    });
  });

  it("enforces ordering and distinct evidence while de-duplicating repeated deliveries", () => {
    const run = content.verticalSlice.requiredRuns[0];
    if (run === undefined) throw new Error("Missing run");
    const source = teamRevealState(content, run);
    const evaluate = (taskId: string, events: readonly GameEvent[]): string | undefined => {
      const state: MatchState = {
        ...source,
        players: source.players.map((player) =>
          player.id === "p1" ? { ...player, cards: { ...player.cards, taskId } } : player,
        ),
      };
      return evaluatePersonalTasks(state, events, content).find(({ playerId }) => playerId === "p1")
        ?.status;
    };
    const firstShow = event(1, "ITEM_SHOWN", {}, "p1", "p2");
    expect(evaluate("task_show_item_once", [firstShow, firstShow])).toBe("completed");
    expect(
      evaluate("task_show_item_twice", [firstShow, event(2, "ITEM_SHOWN", {}, "p1", "p2")]),
    ).toBe("failed");
    expect(
      evaluate("task_two_offers", [
        event(1, "DEAL_OFFERED", { phase: "SKILL_DISCUSSION" }, "p1", "p2"),
        event(2, "DEAL_OFFERED", { phase: "SKILL_DISCUSSION" }, "p1", "p3"),
      ]),
    ).toBe("failed");
    expect(
      evaluate("task_decline_then_act", [
        event(1, "ITEM_SHOWN", {}, "p1", "p2"),
        event(2, "DEAL_DECLINED", {}, "p1", "p2"),
      ]),
    ).toBe("failed");
  });

  it("normalizes legacy profile JSON without losing valid counters or admitting invalid values", () => {
    const normalized = normalizeProfileCounters({
      matchesPlayed: 7,
      prisonerWins: 3,
      snitchWins: -1,
      tasksCompleted: 1.5,
      unknownLegacyField: 99,
    });
    expect(Object.keys(normalized)).toEqual(PROFILE_COUNTER_KEYS);
    expect(normalized).toMatchObject({
      matchesPlayed: 7,
      prisonerWins: 3,
      snitchWins: 0,
      tasksCompleted: 0,
    });
    const incremented = addProfileCounters(normalized, {
      finalTeamAppearances: 1,
      formalDeals: 2,
      formalDealsBroken: 1,
      matchesPlayed: 1,
      personalEscapes: 1,
      prisonerWins: 1,
      snitchWins: 0,
      successfulTeamEscapes: 1,
      tasksCompleted: 1,
    });
    expect(incremented).toMatchObject({
      formalDeals: 2,
      matchesPlayed: 8,
      prisonerWins: 4,
      tasksCompleted: 1,
    });
    expect(() =>
      addProfileCounters(normalized, {
        ...incremented,
        matchesPlayed: -1,
      }),
    ).toThrow(/non-negative integer/u);
  });
});
