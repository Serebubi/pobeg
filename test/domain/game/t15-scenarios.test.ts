import { resolve } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import type {
  GameContentBundle,
  ScenarioContent,
} from "../../../src/application/content/content-bundle.js";
import {
  createLobbyState,
  findSuccessfulEscapePlan,
  normalizeEscapeState,
  resolveT13Action,
  resolveT13Deadline,
  runT15BalanceMatrix,
  selectLeaderPlayerId,
  selectScenarioId,
  type AcceptedResolution,
  type GameEvent,
  type MatchPlayerState,
  type MatchState,
  type ResolutionContext,
  type T13ActionCommand,
  type T15StageChoice,
} from "../../../src/domain/game/index.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";
import {
  decodeMatchState,
  encodeMatchState,
} from "../../../src/infrastructure/database/match-snapshot-codec.js";

const NOW = "2026-07-15T12:00:00.000Z";

interface ScriptedRun {
  readonly choices: readonly T15StageChoice[];
  readonly playerCount: 6 | 7;
  readonly privateLetterRecipientId?: string;
  readonly scenarioId: string;
  readonly snitchPlayerId: string;
  readonly teamPlayerIds: readonly string[];
}

interface PlayedRun {
  readonly events: readonly GameEvent[];
  readonly state: MatchState;
}

let content: GameContentBundle;
let ordinal = 0;

function context(): ResolutionContext {
  return {
    createId: (kind, value) => `${kind.toLowerCase()}:${String(value)}:${String(++ordinal)}`,
    now: NOW,
  };
}

function scenario(id: string): ScenarioContent {
  const value = content.scenarios.scenarios.find((candidate) => candidate.id === id);
  if (value === undefined) throw new Error(`Missing scenario ${id}`);
  return value;
}

function valueAt<T>(values: readonly T[], index: number): T {
  const value = values[index];
  if (value === undefined) throw new Error(`Missing value at index ${String(index)}`);
  return value;
}

function fallbackTeamState(run: ScriptedRun): MatchState {
  const selectedScenario = scenario(run.scenarioId);
  const fallback = selectedScenario.fallbackLoadouts[String(run.playerCount) as "6" | "7"];
  const players = Array.from({ length: run.playerCount }, (_, index) => ({
    id: `p${String(index + 1)}`,
    seat: index + 1,
    userId: `user:p${String(index + 1)}`,
  }));
  const lobby = createLobbyState(
    {
      groupChatId: "-1001515",
      hostPlayerId: "p1",
      id: "00000000-0000-4000-8000-000000001515",
      players,
      revealOrder: players.map(({ id }) => id),
      scenarioId: run.scenarioId,
      seed: 15_072_026,
    },
    content,
  );
  let state: MatchState = {
    ...lobby,
    deadlineAt: "2026-07-15T12:00:30.000Z",
    escape: {
      ...lobby.escape,
      inventoryItemIds: fallback.itemIds.filter((_itemId, index) =>
        run.teamPlayerIds.includes(`p${String(index + 1)}`),
      ),
      teamPlayerIds: run.teamPlayerIds,
    },
    letters: selectedScenario.letters.map((letter, index) => ({
      altered: false,
      chiefDecision:
        index === 0 && run.privateLetterRecipientId !== undefined ? "FORWARD" : "PUBLISH",
      doubt: false,
      id: letter.id,
      interference: "PASS",
      recipientPlayerId:
        index === 0 && run.privateLetterRecipientId !== undefined
          ? run.privateLetterRecipientId
          : null,
      status: index === 0 && run.privateLetterRecipientId !== undefined ? "PRIVATE" : "PUBLIC",
    })),
    phase: "TEAM_REVEAL",
    phaseIteration: 1,
    players: lobby.players.map((player, index): MatchPlayerState => ({
      ...player,
      acknowledgedCards: true,
      cards: {
        conditionId: valueAt(fallback.conditionIds, index),
        itemId: valueAt(fallback.itemIds, index),
        pastId: valueAt(fallback.pastIds, index),
        skillId: valueAt(fallback.skillIds, index),
        statusId: valueAt(fallback.statusIds, index),
        taskId: valueAt(fallback.taskIds, index),
      },
      itemRevealed: run.teamPlayerIds.includes(player.id),
      participation: run.teamPlayerIds.includes(player.id) ? "ACTIVE" : "EXCLUDED",
      role: player.id === run.snitchPlayerId ? "SNITCH" : "PRISONER",
    })),
    remainingExclusionSlots: 0,
    seatCount: run.playerCount,
    status: "ACTIVE",
  };
  state = { ...state, leaderPlayerId: selectLeaderPlayerId(state, content) };
  return state;
}

function deadline(state: MatchState): AcceptedResolution {
  const result = resolveT13Deadline(state, { type: "PHASE_DEADLINE" }, content, context());
  if (result?.ok !== true) throw new Error(`Deadline failed in ${String(state.phase)}`);
  return result;
}

function apply(
  state: MatchState,
  actorPlayerId: string,
  type: T13ActionCommand["type"],
  payload: Readonly<Record<string, unknown>>,
): AcceptedResolution {
  const actor = state.players.find(({ id }) => id === actorPlayerId);
  if (actor === undefined) throw new Error(`Missing actor ${actorPlayerId}`);
  const result = resolveT13Action(
    state,
    {
      actionId: `00000000-0000-4000-8000-${String(++ordinal).padStart(12, "0")}`,
      actorId: actor.userId,
      expectedRevision: state.revision,
      issuedAt: NOW,
      matchId: state.id,
      payload,
      type,
    } as T13ActionCommand,
    content,
    context(),
  );
  if (!result.ok) throw new Error(`${type} failed with ${result.code}`);
  return result;
}

function activeTeam(state: MatchState): readonly MatchPlayerState[] {
  return state.players.filter(
    ({ id, participation }) =>
      participation === "ACTIVE" && state.escape.teamPlayerIds.includes(id),
  );
}

function play(run: ScriptedRun): PlayedRun {
  const events: GameEvent[] = [];
  let result = deadline(fallbackTeamState(run));
  events.push(...result.events);
  let state = result.state;
  for (const choice of run.choices) {
    if (normalizeEscapeState(state.escape).investigation.status === "AVAILABLE") {
      result = apply(state, activeTeam(state)[0]?.id ?? "", "DEFER_INVESTIGATION", {});
      events.push(...result.events);
      state = result.state;
    }
    result = deadline(state);
    events.push(...result.events);
    state = result.state;
    for (const actor of activeTeam(state)) {
      result = apply(state, actor.id, "CAST_ESCAPE_APPROACH_VOTE", {
        approachId: choice.approachId,
        tieBreakApproachId: choice.approachId,
      });
      events.push(...result.events);
      state = result.state;
    }
    result = deadline(state);
    events.push(...result.events);
    state = result.state;
    for (const actor of activeTeam(state)) {
      result = apply(state, actor.id, "CAST_ESCAPE_ASSIGNMENT_VOTE", {
        consumableConfirmed: true,
        performerPlayerId: choice.performerPlayerId,
        selectedItemId: choice.selectedItemId,
        tieBreakPerformerPlayerId: choice.performerPlayerId,
        tieBreakSelectedItemId: choice.selectedItemId,
      });
      events.push(...result.events);
      state = result.state;
    }
    result = deadline(state);
    events.push(...result.events);
    state = result.state;
  }
  return { events, state };
}

const causalRuns: readonly ScriptedRun[] = [
  {
    choices: [
      {
        approachId: "approach_collector_quiet_latch",
        performerPlayerId: "p1",
        selectedItemId: "item_wire_loop",
        stageId: "stage_collector_hatch",
      },
      {
        approachId: "approach_collector_dry_gallery",
        performerPlayerId: "p4",
        selectedItemId: "item_hand_map",
        stageId: "stage_collector_split",
      },
      {
        approachId: "approach_collector_precise_grate",
        performerPlayerId: "p1",
        selectedItemId: "item_wire_loop",
        stageId: "stage_collector_grate",
      },
    ],
    playerCount: 6,
    scenarioId: "scn_old_collector",
    snitchPlayerId: "p4",
    teamPlayerIds: ["p1", "p4", "p6"],
  },
  {
    choices: [
      {
        approachId: "approach_workshop_panel",
        performerPlayerId: "p1",
        selectedItemId: "item_insulated_driver",
        stageId: "stage_workshop_panel",
      },
      {
        approachId: "approach_workshop_dark_hall",
        performerPlayerId: "p3",
        selectedItemId: "item_dark_cloth",
        stageId: "stage_workshop_floor",
      },
      {
        approachId: "approach_workshop_contact_bypass",
        performerPlayerId: "p1",
        selectedItemId: "item_insulated_driver",
        stageId: "stage_workshop_door",
      },
    ],
    playerCount: 6,
    privateLetterRecipientId: "p4",
    scenarioId: "scn_night_workshop",
    snitchPlayerId: "p4",
    teamPlayerIds: ["p1", "p3", "p4"],
  },
  {
    choices: [
      {
        approachId: "approach_archive_catalog_search",
        performerPlayerId: "p3",
        selectedItemId: "item_pocket_mirror",
        stageId: "stage_archive_manifest",
      },
      {
        approachId: "approach_archive_catalog_route",
        performerPlayerId: "p1",
        selectedItemId: "item_hand_map",
        stageId: "stage_archive_cart",
      },
      {
        approachId: "approach_archive_signal",
        performerPlayerId: "p7",
        selectedItemId: null,
        stageId: "stage_archive_post",
      },
    ],
    playerCount: 7,
    scenarioId: "scn_archive_corps",
    snitchPlayerId: "p2",
    teamPlayerIds: ["p1", "p2", "p3", "p7"],
  },
];

const countermeasureRuns: readonly ScriptedRun[] = [
  {
    ...valueAt(causalRuns, 0),
    choices: valueAt(causalRuns, 0).choices.map((choice, index) =>
      index === 2 ? { ...choice, selectedItemId: "item_shift_fragment" } : choice,
    ),
  },
  {
    ...valueAt(causalRuns, 1),
    choices: valueAt(causalRuns, 1).choices.map((choice, index) =>
      index === 1
        ? {
            ...choice,
            approachId: "approach_workshop_loading_line",
            selectedItemId: "item_work_gloves",
          }
        : choice,
    ),
  },
  {
    choices: [
      {
        approachId: "approach_archive_catalog_search",
        performerPlayerId: "p4",
        selectedItemId: null,
        stageId: "stage_archive_manifest",
      },
      {
        approachId: "approach_archive_catalog_route",
        performerPlayerId: "p1",
        selectedItemId: "item_hand_map",
        stageId: "stage_archive_cart",
      },
      {
        approachId: "approach_archive_mechanical_bypass",
        performerPlayerId: "p4",
        selectedItemId: "item_wire_loop",
        stageId: "stage_archive_post",
      },
    ],
    playerCount: 7,
    scenarioId: "scn_archive_corps",
    snitchPlayerId: "p2",
    teamPlayerIds: ["p1", "p2", "p4", "p7"],
  },
];

beforeAll(async () => {
  content = await loadContentBundle({
    bundleDirectoryPath: resolve(process.cwd(), "content"),
    schemaDirectoryPath: resolve(process.cwd(), "schemas"),
  });
});

describe("T15 production scenarios and balance", () => {
  it("selects every production scenario deterministically from bundle content", () => {
    const selections = Array.from({ length: 300 }, (_, seed) => selectScenarioId(seed, content));
    expect(new Set(selections)).toEqual(new Set(content.scenarios.scenarios.map(({ id }) => id)));
    for (let seed = 0; seed < 300; seed += 1) {
      expect(selectScenarioId(seed, content)).toBe(selectScenarioId(seed, content));
    }
    const reordered = {
      ...content,
      scenarios: { ...content.scenarios, scenarios: [...content.scenarios.scenarios].reverse() },
    };
    expect(selectScenarioId(1515, reordered)).toBe(selectScenarioId(1515, content));
  });

  it("fixes the authored T15 shape and fallback counts for all scenarios", () => {
    for (const selectedScenario of content.scenarios.scenarios) {
      expect(selectedScenario.letters).toHaveLength(2);
      expect(selectedScenario.stages.map(({ order }) => order)).toEqual([1, 2, 3]);
      expect(selectedScenario.stages.every(({ approaches }) => approaches.length >= 2)).toBe(true);
      expect(selectedScenario.snitch.clues).toHaveLength(2);
      expect(selectedScenario.snitch.sabotageEffect).toMatchObject({
        causalTag: "sabotage",
        type: "apply_sabotage",
      });
      for (const count of [6, 7, 8] as const) {
        const fallback = selectedScenario.fallbackLoadouts[String(count) as "6" | "7" | "8"];
        expect(
          [
            fallback.statusIds,
            fallback.skillIds,
            fallback.pastIds,
            fallback.conditionIds,
            fallback.itemIds,
            fallback.taskIds,
          ].every((ids) => ids.length === count && new Set(ids).size === count),
        ).toBe(true);
      }
    }
  });

  it("keeps a complete no-sabotage path after either authored letter version", () => {
    for (const source of causalRuns) {
      const outsideSnitch = source.teamPlayerIds.includes("p2") ? "p5" : "p2";
      const initial = fallbackTeamState({ ...source, snitchPlayerId: outsideSnitch });
      const escapeState: MatchState = {
        ...initial,
        escape: { ...initial.escape, currentStage: 1 },
        phase: "ESCAPE_STAGE_1",
      };
      expect(findSuccessfulEscapePlan(escapeState, content)).toHaveLength(3);
      const altered: MatchState = {
        ...escapeState,
        letters: escapeState.letters.map((letter, index) =>
          index === 0 ? { ...letter, altered: true } : letter,
        ),
      };
      expect(findSuccessfulEscapePlan(altered, content)).toHaveLength(3);
    }
  });

  it.each(causalRuns)("reaches two clues and a causal counterfactual in $scenarioId", (run) => {
    const played = play(run);
    const terminal = normalizeEscapeState(played.state.escape).terminalResult;
    expect(played.state.escape.visibleClueIds).toHaveLength(2);
    expect(terminal).toMatchObject({
      actualOutcome: "terminal_failure",
      counterfactualOutcome: "escape_success",
      outcome: "snitch_causal_win",
      sabotageNecessary: true,
      snitchWon: true,
    });
    const counterfactualEvents = played.events.filter(
      ({ type }) => type === "COUNTERFACTUAL_REPLAYED",
    );
    expect(counterfactualEvents).toHaveLength(run.scenarioId === "scn_night_workshop" ? 2 : 1);
    expect(terminal?.replayedChoiceCount).toBe(counterfactualEvents.length);
  });

  it.each(countermeasureRuns)("reaches the authored countermeasure in $scenarioId", (run) => {
    const played = play(run);
    expect(played.state.escape.stageRecords?.some(({ sabotageApplied }) => sabotageApplied)).toBe(
      false,
    );
    expect(normalizeEscapeState(played.state.escape).terminalResult).toMatchObject({
      actualOutcome: "escape_success",
      outcome: "escape_success",
      snitchWon: false,
    });
  });

  it("persists the multi-stage counterfactual only in secret state", () => {
    const workshop = play(valueAt(causalRuns, 1)).state;
    expect(normalizeEscapeState(workshop.escape).counterfactualReplay).toMatchObject({
      replayedChoiceCount: 2,
    });
    const encoded = encodeMatchState(workshop);
    expect(encoded.snapshot.escape.counterfactualReplay).toBeNull();
    expect(JSON.stringify(encoded.snapshot)).not.toContain("replayedFromEventId");
    expect(
      normalizeEscapeState(decodeMatchState(encoded.snapshot, encoded.players).escape)
        .counterfactualReplay,
    ).toMatchObject({ replayedChoiceCount: 2 });
  });

  it("produces a stable report in scenario/player-count order", { timeout: 60_000 }, () => {
    const first = runT15BalanceMatrix(content, 1);
    const second = runT15BalanceMatrix(content, 1);
    expect(first).toEqual(second);
    expect(first.totalRuns).toBe(9);
    expect(
      first.combinations.map(({ scenarioId, playerCount, runs }) => ({
        playerCount,
        runs,
        scenarioId,
      })),
    ).toEqual(
      [...content.scenarios.scenarios]
        .sort((left, right) => left.id.localeCompare(right.id))
        .flatMap(({ id }) =>
          ([6, 7, 8] as const).map((playerCount) => ({ playerCount, runs: 1, scenarioId: id })),
        ),
    );
  });
});
