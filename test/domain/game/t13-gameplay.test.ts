import { resolve } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import type {
  GameContentBundle,
  VerticalSliceRun,
  VerticalSliceStageChoice,
} from "../../../src/application/content/content-bundle.js";
import {
  buildT13PrivateView,
  buildT13PublicView,
  createLobbyState,
  normalizeEscapeState,
  resolveAction,
  resolveDeadline,
  selectLeaderPlayerId,
  type AcceptedResolution,
  type MatchState,
  type ResolutionContext,
  type T13ActionCommand,
} from "../../../src/domain/game/index.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";
import {
  decodeMatchState,
  encodeMatchState,
} from "../../../src/infrastructure/database/match-snapshot-codec.js";

const MATCH_ID = "00000000-0000-4000-8000-000000001313";
const NOW = "2026-07-15T21:30:00.000Z";

let ordinal = 0;
function context(now = NOW): ResolutionContext {
  return {
    createId: (kind, value) =>
      kind === "EVENT" || kind === "JOB" || kind === "OUTBOX" || kind === "CALLBACK"
        ? `00000000-0000-4000-8000-${String(value + ++ordinal).padStart(12, "0")}`
        : `${kind.toLowerCase()}-${String(value)}-${String(++ordinal)}`,
    now,
  };
}

function deadline(state: MatchState, content: GameContentBundle): AcceptedResolution {
  if (state.phase === null) throw new Error("Expected an active phase");
  const result = resolveDeadline(
    state,
    { expectedRevision: state.revision, matchId: state.id, phase: state.phase },
    content,
    context(state.deadlineAt ?? NOW),
  );
  if (!result.ok) throw new Error(result.code);
  return result;
}

function command<T extends T13ActionCommand["type"]>(
  state: MatchState,
  type: T,
  actorPlayerId: string,
  payload: Extract<T13ActionCommand, { type: T }>["payload"],
): Extract<T13ActionCommand, { type: T }> {
  const actor = state.players.find(({ id }) => id === actorPlayerId);
  if (actor === undefined) throw new Error("Missing actor");
  return {
    actionId: `00000000-0000-4000-8000-${String(++ordinal).padStart(12, "0")}`,
    actorId: actor.userId,
    expectedRevision: state.revision,
    issuedAt: NOW,
    matchId: state.id,
    payload,
    type,
  } as Extract<T13ActionCommand, { type: T }>;
}

function apply<T extends T13ActionCommand["type"]>(
  state: MatchState,
  content: GameContentBundle,
  type: T,
  actorPlayerId: string,
  payload: Extract<T13ActionCommand, { type: T }>["payload"],
): AcceptedResolution {
  const result = resolveAction(
    state,
    command(state, type, actorPlayerId, payload as never),
    content,
    context(),
  );
  if (!result.ok) throw new Error(result.code);
  return result;
}

function teamRevealState(content: GameContentBundle, run: VerticalSliceRun): MatchState {
  const slots = content.verticalSlice.slots;
  const players = slots.map((slot, index) => ({
    id: slot.slotId,
    seat: index + 1,
    userId: `user:${slot.slotId}`,
  }));
  const lobby = createLobbyState(
    {
      groupChatId: "-1001313",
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
  const firstLetter = content.scenarios.scenarios.find(({ id }) => id === lobby.scenarioId)
    ?.letters[0];
  if (firstLetter === undefined) throw new Error("Missing scenario letter");
  let state: MatchState = {
    ...lobby,
    deadlineAt: new Date(Date.parse(NOW) + 30_000).toISOString(),
    escape: {
      ...lobby.escape,
      alarm: 0,
      inventoryItemIds: slots
        .filter(({ slotId }) => teamIds.includes(slotId))
        .map(({ itemId }) => itemId),
      teamPlayerIds: [...teamIds],
      tempo: 2,
    },
    letters: [
      {
        altered: false,
        chiefDecision: run.script.letter1Mode === "public" ? "PUBLISH" : "FORWARD",
        doubt: false,
        id: firstLetter.id,
        interference: "PASS",
        recipientPlayerId: run.script.letter1RecipientSlotId,
        status: run.script.letter1Mode === "public" ? "PUBLIC" : "PRIVATE",
      },
    ],
    phase: "TEAM_REVEAL",
    phaseIteration: 1,
    players: lobby.players.map((player, index) => {
      const slot = slots[index];
      if (slot === undefined) throw new Error("Missing loadout slot");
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
        displayName: `<Игрок & ${slot.slotId}>`,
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

function castTeamApproach(
  state: MatchState,
  content: GameContentBundle,
  choice: VerticalSliceStageChoice,
): MatchState {
  for (const actor of state.players.filter(
    ({ id, participation }) =>
      state.escape.teamPlayerIds.includes(id) && participation === "ACTIVE",
  )) {
    state = apply(state, content, "CAST_ESCAPE_APPROACH_VOTE", actor.id, {
      approachId: choice.approachId,
      tieBreakApproachId: choice.approachId,
    }).state;
  }
  return state;
}

function castTeamAssignment(
  state: MatchState,
  content: GameContentBundle,
  choice: VerticalSliceStageChoice,
): MatchState {
  for (const actor of state.players.filter(
    ({ id, participation }) =>
      state.escape.teamPlayerIds.includes(id) && participation === "ACTIVE",
  )) {
    state = apply(state, content, "CAST_ESCAPE_ASSIGNMENT_VOTE", actor.id, {
      consumableConfirmed: true,
      performerPlayerId: choice.executorSlotId,
      selectedItemId: choice.selectedItemId,
      tieBreakPerformerPlayerId: choice.executorSlotId,
      tieBreakSelectedItemId: choice.selectedItemId,
    }).state;
  }
  return state;
}

function playRequiredRun(content: GameContentBundle, run: VerticalSliceRun): MatchState {
  let state = deadline(teamRevealState(content, run), content).state;
  for (const choice of run.script.stageChoices) {
    expect(state.activeSubphase).toMatchObject({
      kind: "ESCAPE_DISCUSSION",
      stageId: choice.stageId,
    });
    if (
      run.script.investigation === "defer" &&
      state.phase === "ESCAPE_STAGE_3" &&
      normalizeEscapeState(state.escape).investigation.status === "AVAILABLE"
    ) {
      state = apply(
        state,
        content,
        "DEFER_INVESTIGATION",
        state.escape.teamPlayerIds[0] ?? "",
        {},
      ).state;
    }
    state = deadline(state, content).state;
    state = castTeamApproach(state, content, choice);
    state = deadline(state, content).state;
    state = castTeamAssignment(state, content, choice);
    state = deadline(state, content).state;
  }
  return state;
}

describe("T13 escape, investigation, and causality", () => {
  let content: GameContentBundle;

  beforeAll(async () => {
    content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
  });

  it.each([
    ["run_escape_success", "escape_success"],
    ["run_ordinary_failure", "ordinary_failure"],
    ["run_snitch_causal_win", "snitch_causal_win"],
  ] as const)("automates %s through real choices and gets %s", (runId, expected) => {
    const run = content.verticalSlice.requiredRuns.find(({ id }) => id === runId);
    if (run === undefined) throw new Error(`Missing ${runId}`);
    const state = playRequiredRun(content, run);
    const result = normalizeEscapeState(state.escape).terminalResult;
    expect(state).toMatchObject({ phase: "DEBRIEF", status: "COMPLETED" });
    expect(result?.outcome).toBe(expected);
    if (expected === "snitch_causal_win") {
      expect(result).toMatchObject({
        actualOutcome: "terminal_failure",
        counterfactualOutcome: "escape_success",
        replayedChoiceCount: 1,
        sabotageNecessary: true,
        snitchWon: true,
      });
    }
  });

  it("uses deterministic defaults and terminates cleanly when repeated misses leave no active performer", () => {
    const run = content.verticalSlice.requiredRuns.find(({ id }) => id === "run_escape_success");
    if (run === undefined) throw new Error("Missing success run");
    let state = deadline(teamRevealState(content, run), content).state;
    state = deadline(state, content).state;
    state = deadline(state, content).state;
    expect(state.activeSubphase).toMatchObject({
      approachId: "approach_collector_quiet_latch",
      kind: "ESCAPE_ASSIGNMENT_VOTE",
    });
    state = deadline(state, content).state;
    expect(normalizeEscapeState(state.escape).terminalResult).toMatchObject({
      outcome: "ordinary_failure",
      snitchWon: false,
    });
    expect(
      state.players
        .filter(({ id }) => state.escape.teamPlayerIds.includes(id))
        .every(({ participation }) => participation === "DETAINED"),
    ).toBe(true);
  });

  it("requires consumable confirmation and keeps unavailable executors visible but unselectable", () => {
    const run = content.verticalSlice.requiredRuns.find(({ id }) => id === "run_ordinary_failure");
    if (run === undefined) throw new Error("Missing ordinary failure run");
    let state = deadline(teamRevealState(content, run), content).state;
    state = deadline(state, content).state;
    state = castTeamApproach(
      state,
      content,
      run.script.stageChoices[0] ?? {
        approachId: "approach_collector_service_cover",
        executorSlotId: "p2",
        selectedItemId: "item_first_aid",
        stageId: "stage_collector_hatch",
      },
    );
    state = deadline(state, content).state;
    const unavailable: MatchState = {
      ...state,
      players: state.players.map((player) =>
        player.id === "p4" ? { ...player, participation: "DETAINED" as const } : player,
      ),
    };
    expect(
      buildT13PublicView(unavailable, content)?.team.find(({ id }) => id === "p4"),
    ).toMatchObject({
      participation: "DETAINED",
    });
    expect(
      resolveAction(
        unavailable,
        command(unavailable, "CAST_ESCAPE_ASSIGNMENT_VOTE", "p2", {
          consumableConfirmed: true,
          performerPlayerId: "p4",
          selectedItemId: null,
          tieBreakPerformerPlayerId: "p2",
          tieBreakSelectedItemId: null,
        }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "INVALID_ACTION", ok: false });
    expect(
      resolveAction(
        state,
        command(state, "CAST_ESCAPE_ASSIGNMENT_VOTE", "p2", {
          consumableConfirmed: false,
          performerPlayerId: "p2",
          selectedItemId: "item_first_aid",
          tieBreakPerformerPlayerId: "p2",
          tieBreakSelectedItemId: "item_first_aid",
        }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "INVALID_ACTION", ok: false });
    expect(
      apply(state, content, "CAST_ESCAPE_ASSIGNMENT_VOTE", "p2", {
        consumableConfirmed: true,
        performerPlayerId: "p2",
        selectedItemId: "item_first_aid",
        tieBreakPerformerPlayerId: "p2",
        tieBreakSelectedItemId: "item_first_aid",
      }).ok,
    ).toBe(true);
  });

  it("does not award a non-causal sabotage that leaves the same counterfactual failure", () => {
    const source = content.verticalSlice.requiredRuns.find(
      ({ id }) => id === "run_snitch_causal_win",
    );
    if (source === undefined) throw new Error("Missing causal run");
    const run: VerticalSliceRun = {
      ...source,
      script: {
        ...source.script,
        stageChoices: source.script.stageChoices.map((choice, index) =>
          index === 2 ? { ...choice, executorSlotId: "p6", selectedItemId: null } : choice,
        ),
      },
    };
    const result = normalizeEscapeState(playRequiredRun(content, run).escape).terminalResult;
    expect(result).toMatchObject({
      actualOutcome: "terminal_failure",
      counterfactualOutcome: "terminal_failure",
      outcome: "ordinary_failure",
      sabotageNecessary: false,
      snitchWon: false,
    });
  });

  function investigationState(): MatchState {
    const run = content.verticalSlice.requiredRuns.find(({ id }) => id === "run_snitch_causal_win");
    if (run === undefined) throw new Error("Missing causal run");
    let state = deadline(teamRevealState(content, run), content).state;
    for (const choice of run.script.stageChoices.slice(0, 2)) {
      state = deadline(state, content).state;
      state = castTeamApproach(state, content, choice);
      state = deadline(state, content).state;
      state = castTeamAssignment(state, content, choice);
      state = deadline(state, content).state;
    }
    expect(normalizeEscapeState(state.escape).investigation.status).toBe("AVAILABLE");
    return state;
  }

  function openInvestigationVote(state: MatchState): MatchState {
    state = apply(state, content, "START_INVESTIGATION", "p1", { confirmed: true }).state;
    return deadline(state, content).state;
  }

  it("supports defer without spending the attempt and a correct accusation", () => {
    let state = investigationState();
    state = apply(state, content, "DEFER_INVESTIGATION", "p1", {}).state;
    expect(normalizeEscapeState(state.escape).investigation.status).toBe("DEFERRED");
    state = openInvestigationVote(state);
    const selfVote = resolveAction(
      state,
      command(state, "CAST_INVESTIGATION_VOTE", "p1", { suspectPlayerId: "p1" }),
      content,
      context(),
    );
    expect(selfVote).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });
    state = apply(state, content, "CAST_INVESTIGATION_VOTE", "p1", {
      suspectPlayerId: "p4",
    }).state;
    state = apply(state, content, "CAST_INVESTIGATION_VOTE", "p4", {
      suspectPlayerId: "p1",
    }).state;
    state = apply(state, content, "CAST_INVESTIGATION_VOTE", "p6", {
      suspectPlayerId: "p4",
    }).state;
    state = deadline(state, content).state;
    expect(normalizeEscapeState(state.escape).investigation.status).toBe("CORRECT");
    expect(state.players.find(({ id }) => id === "p4")?.participation).toBe("SNITCH_REMOVED");
    expect(state.escape.inventoryItemIds).not.toContain("item_hand_map");
    expect(state.escape.sabotageState).toBe("neutralized");
    const run = content.verticalSlice.requiredRuns.find(({ id }) => id === "run_snitch_causal_win");
    const finalChoice = run?.script.stageChoices[2];
    if (finalChoice === undefined) throw new Error("Missing final causal choice");
    state = deadline(state, content).state;
    state = castTeamApproach(state, content, finalChoice);
    state = deadline(state, content).state;
    state = castTeamAssignment(state, content, finalChoice);
    state = deadline(state, content).state;
    expect(normalizeEscapeState(state.escape).terminalResult).toMatchObject({
      outcome: "escape_success",
      snitchWon: false,
    });
  });

  it("keeps a falsely accused ordinary player and applies the scenario consequence", () => {
    let state = openInvestigationVote(investigationState());
    state = apply(state, content, "CAST_INVESTIGATION_VOTE", "p1", {
      suspectPlayerId: "p4",
    }).state;
    state = apply(state, content, "CAST_INVESTIGATION_VOTE", "p4", {
      suspectPlayerId: "p1",
    }).state;
    state = apply(state, content, "CAST_INVESTIGATION_VOTE", "p6", {
      suspectPlayerId: "p1",
    }).state;
    state = deadline(state, content).state;
    expect(normalizeEscapeState(state.escape).investigation.status).toBe("FALSE");
    expect(state.players.find(({ id }) => id === "p1")?.participation).toBe("ACTIVE");
    expect(state.escape.alarm).toBe(1);
  });

  it("runs exactly one revote and applies no-verdict effects on a repeated tie", () => {
    let state = openInvestigationVote(investigationState());
    const tie = (current: MatchState): MatchState => {
      current = apply(current, content, "CAST_INVESTIGATION_VOTE", "p1", {
        suspectPlayerId: "p4",
      }).state;
      current = apply(current, content, "CAST_INVESTIGATION_VOTE", "p4", {
        suspectPlayerId: "p6",
      }).state;
      return apply(current, content, "CAST_INVESTIGATION_VOTE", "p6", {
        suspectPlayerId: "p1",
      }).state;
    };
    state = deadline(tie(state), content).state;
    expect(normalizeEscapeState(state.escape).investigation.status).toBe("REVOTING");
    state = deadline(tie(state), content).state;
    expect(normalizeEscapeState(state.escape).investigation.status).toBe("NO_VERDICT");
    expect(state.escape.tempo).toBe(1);
  });

  it("keeps role and investigation ballots out of public projections and public snapshot", () => {
    let state = openInvestigationVote(investigationState());
    state = apply(state, content, "CAST_INVESTIGATION_VOTE", "p1", {
      suspectPlayerId: "p4",
    }).state;
    const publicView = buildT13PublicView(state, content);
    const privateView = buildT13PrivateView(state, "p4", content);
    expect(JSON.stringify(publicView)).not.toContain("SNITCH");
    expect(JSON.stringify(publicView)).not.toContain("suspectPlayerId");
    expect(privateView?.isSnitch).toBe(true);

    const encoded = encodeMatchState(state);
    expect(encoded.snapshot.escape.sabotageState).toBe("dormant");
    expect(encoded.snapshot.escape.investigation?.ballots).toEqual({});
    expect(JSON.stringify(encoded.snapshot)).not.toContain('"role"');
    const decoded = decodeMatchState(encoded.snapshot, encoded.players);
    expect(decoded.escape.sabotageState).toBe("active");
    expect(decoded.escape.investigation?.ballots).toEqual({ p1: "p4" });
  });

  it("escapes markup in public and private Telegram panels and uses opaque callbacks", () => {
    const state = investigationState();
    const result = deadline(state, content);
    const material = JSON.stringify(result.outboxIntents);
    expect(material).toContain("&lt;Игрок &amp; p1&gt;");
    expect(material).not.toContain("<Игрок & p1>");
    expect(material).not.toContain('"role":"SNITCH"');
    expect(
      result.callbackIntents?.every(({ token }) =>
        result.outboxIntents.some(({ payload }) => JSON.stringify(payload).includes(`t:${token}`)),
      ),
    ).toBe(true);
  });
});
