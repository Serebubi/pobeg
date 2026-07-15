import type {
  GameContentBundle,
  ScenarioContent,
  ScenarioStage,
} from "../../application/content/content-bundle.js";
import { buildDeal, type BuiltDeal } from "./build-deal.js";
import type {
  AcceptedResolution,
  MatchLetterState,
  MatchPlayerState,
  MatchState,
  ResolutionContext,
  T13ActionCommand,
} from "./contracts.js";
import { createLobbyState } from "./create-lobby-state.js";
import { resolveApproach, type ResolveApproachInput } from "./resolve-approach.js";
import { selectLeaderPlayerId } from "./t09-gameplay.js";
import { normalizeEscapeState, resolveT13Action, resolveT13Deadline } from "./t13-gameplay.js";

export const T15_BALANCE_POLICY = Object.freeze({
  coordinatedRunPercent: 55,
  correctAccusationPercent: 65,
  investigationUsePercent: 60,
  normativeDurationFormula: "1395 + 30 * playerCount seconds",
  seedBase: 15_000_000,
});

export interface T15StageChoice {
  readonly approachId: string;
  readonly performerPlayerId: string;
  readonly selectedItemId: null | string;
  readonly stageId: string;
}

export interface T15BalanceDeviation {
  readonly actual: number;
  readonly expected: string;
  readonly metric: string;
}

export interface T15RepresentationEntry {
  readonly id: string;
  readonly ratePercent: number;
}

export interface T15RepresentationReport {
  readonly averageRatePercent: number;
  readonly maxAboveAveragePp: number;
  readonly top: readonly T15RepresentationEntry[];
}

export interface T15BalanceCombinationReport {
  readonly averageDealAttempts: number;
  readonly deviations: readonly T15BalanceDeviation[];
  readonly fallbackDeals: number;
  readonly investigationAvailableRuns: number;
  readonly investigationUsagePercent: number;
  readonly itemRepresentation: T15RepresentationReport;
  readonly normativeDurationMedianMinutes: number;
  readonly normativeDurationP90Minutes: number;
  readonly playerCount: 6 | 7 | 8;
  readonly prisonerEscapePercent: number;
  readonly runs: number;
  readonly scenarioId: string;
  readonly skillRepresentation: T15RepresentationReport;
  readonly snitchInFinalTeamExpectedPercent: number;
  readonly snitchInFinalTeamPercent: number;
  readonly snitchWinPercent: number;
}

export interface T15BalanceReport {
  readonly combinations: readonly T15BalanceCombinationReport[];
  readonly policy: typeof T15_BALANCE_POLICY;
  readonly runsPerCombination: number;
  readonly totalRuns: number;
}

interface ChoiceCandidate extends T15StageChoice {
  readonly succeedsWithoutSabotage: boolean;
}

interface SimulationOutcome {
  readonly deal: BuiltDeal;
  readonly initialTeam: readonly MatchPlayerState[];
  readonly investigationAvailable: boolean;
  readonly investigationUsed: boolean;
  readonly state: MatchState;
}

class DeterministicRandom {
  #state: number;

  public constructor(seed: number, stream: string) {
    let hash = 0x811c9dc5;
    for (const character of `${String(seed)}:${stream}`) {
      hash ^= character.charCodeAt(0);
      hash = Math.imul(hash, 0x01000193);
    }
    this.#state = hash >>> 0;
  }

  public chance(percent: number): boolean {
    return this.next() * 100 < percent;
  }

  public pick<T>(values: readonly T[]): T {
    const value = values[Math.floor(this.next() * values.length)];
    if (value === undefined) throw new TypeError("Cannot choose from an empty list");
    return value;
  }

  public shuffle<T>(values: readonly T[]): T[] {
    const result = [...values];
    for (let index = result.length - 1; index > 0; index -= 1) {
      const target = Math.floor(this.next() * (index + 1));
      const value = result[index];
      const targetValue = result[target];
      if (value === undefined || targetValue === undefined) {
        throw new TypeError("Shuffle selected an invalid index");
      }
      result[index] = targetValue;
      result[target] = value;
    }
    return result;
  }

  private next(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0;
    let value = this.#state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  }
}

class SimulationRuntime {
  #ordinal = 0;

  public readonly context: ResolutionContext = {
    createId: (kind, ordinal) =>
      `${kind.toLowerCase()}:${String(ordinal)}:${String(++this.#ordinal)}`,
    now: "2026-07-15T12:00:00.000Z",
  };

  public actionId(): string {
    return `00000000-0000-4000-8000-${String(++this.#ordinal).padStart(12, "0")}`;
  }
}

function percent(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : Number(((numerator / denominator) * 100).toFixed(3));
}

function scenarioFor(state: MatchState, content: GameContentBundle): ScenarioContent {
  const scenario = content.scenarios.scenarios.find(({ id }) => id === state.scenarioId);
  if (scenario === undefined) throw new TypeError("Simulation scenario is missing");
  return scenario;
}

function stageFor(state: MatchState, content: GameContentBundle): ScenarioStage {
  const stage = scenarioFor(state, content).stages.find(
    ({ order }) => order === state.escape.currentStage,
  );
  if (stage === undefined) throw new TypeError("Simulation stage is missing");
  return stage;
}

function activeTeam(state: MatchState): readonly MatchPlayerState[] {
  return state.players.filter(
    ({ id, participation }) =>
      participation === "ACTIVE" && state.escape.teamPlayerIds.includes(id),
  );
}

function deadline(
  state: MatchState,
  content: GameContentBundle,
  runtime: SimulationRuntime,
): AcceptedResolution {
  const result = resolveT13Deadline(state, { type: "PHASE_DEADLINE" }, content, runtime.context);
  if (result?.ok !== true) throw new TypeError(`T15 deadline failed in ${String(state.phase)}`);
  return result;
}

function applyAction(
  state: MatchState,
  content: GameContentBundle,
  runtime: SimulationRuntime,
  actor: MatchPlayerState,
  type: T13ActionCommand["type"],
  payload: Readonly<Record<string, unknown>>,
): AcceptedResolution {
  const command = {
    actionId: runtime.actionId(),
    actorId: actor.userId,
    expectedRevision: state.revision,
    issuedAt: runtime.context.now,
    matchId: state.id,
    payload,
    type,
  } as T13ActionCommand;
  const result = resolveT13Action(state, command, content, runtime.context);
  if (!result.ok) throw new TypeError(`T15 action ${type} failed with ${result.code}`);
  return result;
}

function letterState(
  scenario: ScenarioContent,
  players: readonly MatchPlayerState[],
  random: DeterministicRandom,
): readonly MatchLetterState[] {
  return scenario.letters.map((letter, index): MatchLetterState => {
    const privateWorkshopLetter =
      index === 0 && scenario.snitch.trigger.kind === "snitch_viewed_private_letter";
    const recipient = privateWorkshopLetter ? random.pick(players) : null;
    return {
      altered: false,
      chiefDecision: privateWorkshopLetter ? "FORWARD" : "PUBLISH",
      doubt: false,
      id: letter.id,
      interference: "PASS",
      recipientPlayerId: recipient?.id ?? null,
      status: privateWorkshopLetter ? "PRIVATE" : "PUBLIC",
    };
  });
}

function teamRevealState(
  deal: BuiltDeal,
  content: GameContentBundle,
  random: DeterministicRandom,
): MatchState {
  const players = deal.slots.map((slot, index) => ({
    id: slot.playerId,
    seat: index + 1,
    userId: `user:${slot.playerId}`,
  }));
  const lobby = createLobbyState(
    {
      groupChatId: "-1001500",
      hostPlayerId: players[0]?.id ?? "player-1",
      id: "00000000-0000-4000-8000-000000001500",
      players,
      revealOrder: deal.revealOrder,
      scenarioId: deal.scenarioId,
      seed: deal.seed,
    },
    content,
  );
  const teamIds = random.shuffle(deal.playerIds).slice(0, deal.playerIds.length - 3);
  const scenario = scenarioFor(lobby, content);
  let state: MatchState = {
    ...lobby,
    deadlineAt: "2026-07-15T12:00:30.000Z",
    escape: {
      ...lobby.escape,
      alarm: scenario.startingState.alarm,
      inventoryItemIds: deal.slots
        .filter(({ playerId }) => teamIds.includes(playerId))
        .map(({ cards }) => cards.itemId),
      teamPlayerIds: teamIds,
      tempo: scenario.startingState.tempo,
    },
    letters: letterState(scenario, lobby.players, random),
    phase: "TEAM_REVEAL",
    phaseIteration: 1,
    players: lobby.players.map((player, index) => {
      const slot = deal.slots[index];
      if (slot === undefined) throw new TypeError("Deal omitted a simulation player");
      return {
        ...player,
        acknowledgedCards: true,
        cards: slot.cards,
        itemRevealed: teamIds.includes(player.id),
        participation: teamIds.includes(player.id) ? "ACTIVE" : "EXCLUDED",
        role: slot.role,
      };
    }),
    remainingExclusionSlots: 0,
    seatCount: deal.playerIds.length,
    status: "ACTIVE",
  };
  state = { ...state, leaderPlayerId: selectLeaderPlayerId(state, content) };
  return state;
}

function choiceCandidates(
  state: MatchState,
  content: GameContentBundle,
): readonly ChoiceCandidate[] {
  const stage = stageFor(state, content);
  const candidates: ChoiceCandidate[] = [];
  for (const approach of stage.approaches) {
    if (state.escape.closedApproachIds.includes(approach.id)) continue;
    const items: readonly (null | string)[] = [
      null,
      ...state.escape.inventoryItemIds.filter((itemId) => approach.allowedItems.includes(itemId)),
    ];
    for (const performer of activeTeam(state)) {
      for (const selectedItemId of items) {
        const input: ResolveApproachInput = {
          approachId: approach.id,
          performerPlayerId: performer.id,
          selectedItemId,
          stageId: stage.id,
        };
        const result = resolveApproach(state, input, content, {
          suppressCausalTag: "sabotage",
        });
        if (!result.ok) continue;
        candidates.push({ ...input, succeedsWithoutSabotage: result.branch === "success" });
      }
    }
  }
  return candidates;
}

export function findSuccessfulEscapePlan(
  state: MatchState,
  content: GameContentBundle,
): readonly T15StageChoice[] | null {
  if (state.escape.outcome !== null) {
    return state.escape.outcome === "escape_success" ? [] : null;
  }
  for (const candidate of choiceCandidates(state, content).filter(
    ({ succeedsWithoutSabotage }) => succeedsWithoutSabotage,
  )) {
    const resolved = resolveApproach(state, candidate, content, {
      suppressCausalTag: "sabotage",
    });
    if (!resolved.ok || resolved.branch !== "success") continue;
    const suffix = findSuccessfulEscapePlan(resolved.state, content);
    if (suffix !== null) {
      return [
        {
          approachId: candidate.approachId,
          performerPlayerId: candidate.performerPlayerId,
          selectedItemId: candidate.selectedItemId,
          stageId: candidate.stageId,
        },
        ...suffix,
      ];
    }
  }
  return null;
}

function castApproachVotes(
  state: MatchState,
  content: GameContentBundle,
  runtime: SimulationRuntime,
  choice: T15StageChoice,
): MatchState {
  for (const actor of activeTeam(state)) {
    state = applyAction(state, content, runtime, actor, "CAST_ESCAPE_APPROACH_VOTE", {
      approachId: choice.approachId,
      tieBreakApproachId: choice.approachId,
    }).state;
  }
  return state;
}

function castAssignmentVotes(
  state: MatchState,
  content: GameContentBundle,
  runtime: SimulationRuntime,
  choice: T15StageChoice,
): MatchState {
  for (const actor of activeTeam(state)) {
    state = applyAction(state, content, runtime, actor, "CAST_ESCAPE_ASSIGNMENT_VOTE", {
      consumableConfirmed: true,
      performerPlayerId: choice.performerPlayerId,
      selectedItemId: choice.selectedItemId,
      tieBreakPerformerPlayerId: choice.performerPlayerId,
      tieBreakSelectedItemId: choice.selectedItemId,
    }).state;
  }
  return state;
}

function runInvestigation(
  state: MatchState,
  content: GameContentBundle,
  runtime: SimulationRuntime,
  random: DeterministicRandom,
): MatchState {
  const starter = activeTeam(state)[0];
  if (starter === undefined) return state;
  state = applyAction(state, content, runtime, starter, "START_INVESTIGATION", {
    confirmed: true,
  }).state;
  state = deadline(state, content, runtime).state;
  const candidates = normalizeEscapeState(state.escape).investigation.candidatePlayerIds;
  const snitch = state.players.find(({ id, role }) => role === "SNITCH" && candidates.includes(id));
  const correct =
    snitch !== undefined && random.chance(T15_BALANCE_POLICY.correctAccusationPercent);
  const suspect = correct
    ? snitch
    : random.pick(
        state.players.filter(({ id, role }) => role !== "SNITCH" && candidates.includes(id)),
      );
  for (const actor of activeTeam(state)) {
    const target =
      actor.id === suspect.id
        ? state.players.find(({ id }) => id !== actor.id && candidates.includes(id))
        : suspect;
    if (target !== undefined) {
      state = applyAction(state, content, runtime, actor, "CAST_INVESTIGATION_VOTE", {
        suspectPlayerId: target.id,
      }).state;
    }
  }
  state = deadline(state, content, runtime).state;
  if (normalizeEscapeState(state.escape).investigation.status === "REVOTING") {
    for (const actor of activeTeam(state)) {
      const target =
        actor.id === suspect.id
          ? state.players.find(
              ({ id }) =>
                id !== actor.id &&
                normalizeEscapeState(state.escape).investigation.candidatePlayerIds.includes(id),
            )
          : suspect;
      if (target !== undefined) {
        state = applyAction(state, content, runtime, actor, "CAST_INVESTIGATION_VOTE", {
          suspectPlayerId: target.id,
        }).state;
      }
    }
    state = deadline(state, content, runtime).state;
  }
  return state;
}

function simulateOne(
  scenarioId: string,
  playerCount: 6 | 7 | 8,
  seed: number,
  content: GameContentBundle,
): SimulationOutcome {
  const playerIds = Array.from(
    { length: playerCount },
    (_, index) => `player-${String(index + 1)}`,
  );
  const deal = buildDeal({ playerIds, scenarioId, seed }, content);
  if (!deal.ok) throw new TypeError(`Balance deal failed for ${scenarioId}/${String(playerCount)}`);
  const random = new DeterministicRandom(seed, `balance:${scenarioId}:${String(playerCount)}`);
  const coordinated = random.chance(T15_BALANCE_POLICY.coordinatedRunPercent);
  const runtime = new SimulationRuntime();
  const initial = teamRevealState(deal, content, random);
  const initialTeam = initial.players.filter(({ id }) => initial.escape.teamPlayerIds.includes(id));
  let state = deadline(initial, content, runtime).state;
  let investigationAvailable = false;
  let investigationUsed = false;
  while (state.phase !== "DEBRIEF") {
    const investigation = normalizeEscapeState(state.escape).investigation;
    if (investigation.status === "AVAILABLE") {
      investigationAvailable = true;
      if (!investigationUsed && random.chance(T15_BALANCE_POLICY.investigationUsePercent)) {
        state = runInvestigation(state, content, runtime, random);
        investigationUsed = true;
      }
    }
    const candidates = choiceCandidates(state, content);
    const preferred = coordinated
      ? candidates.filter(({ succeedsWithoutSabotage }) => succeedsWithoutSabotage)
      : candidates;
    const choice = random.pick(preferred.length === 0 ? candidates : preferred);
    state = deadline(state, content, runtime).state;
    state = castApproachVotes(state, content, runtime, choice);
    state = deadline(state, content, runtime).state;
    state = castAssignmentVotes(state, content, runtime, choice);
    state = deadline(state, content, runtime).state;
  }
  return { deal, initialTeam, investigationAvailable, investigationUsed, state };
}

function representation(
  ids: readonly string[],
  counts: ReadonlyMap<string, number>,
  successfulRuns: number,
): T15RepresentationReport {
  const entries = ids.map((id) => ({
    id,
    ratePercent: percent(counts.get(id) ?? 0, successfulRuns),
  }));
  const averageRatePercent =
    entries.length === 0
      ? 0
      : Number(
          (entries.reduce((sum, entry) => sum + entry.ratePercent, 0) / entries.length).toFixed(3),
        );
  const maximum = Math.max(averageRatePercent, ...entries.map(({ ratePercent }) => ratePercent));
  return {
    averageRatePercent,
    maxAboveAveragePp: Number((maximum - averageRatePercent).toFixed(3)),
    top: [...entries]
      .sort(
        (left, right) => right.ratePercent - left.ratePercent || left.id.localeCompare(right.id),
      )
      .slice(0, 5),
  };
}

function deviation(
  metric: string,
  actual: number,
  minimum: number,
  maximum: number,
  expected = `${String(minimum)}–${String(maximum)}%`,
): T15BalanceDeviation | null {
  return actual < minimum || actual > maximum ? { actual, expected, metric } : null;
}

function runCombination(
  scenario: ScenarioContent,
  playerCount: 6 | 7 | 8,
  runs: number,
  scenarioIndex: number,
  content: GameContentBundle,
): T15BalanceCombinationReport {
  let attempts = 0;
  let fallbackDeals = 0;
  let investigationAvailableRuns = 0;
  let investigationUsedRuns = 0;
  let prisonerEscapes = 0;
  let snitchInTeam = 0;
  let snitchWins = 0;
  let successfulRuns = 0;
  const skillCounts = new Map<string, number>();
  const itemCounts = new Map<string, number>();
  for (let run = 0; run < runs; run += 1) {
    const seed =
      T15_BALANCE_POLICY.seedBase + scenarioIndex * 1_000_000 + playerCount * 10_000 + run;
    const outcome = simulateOne(scenario.id, playerCount, seed, content);
    attempts += outcome.deal.attempts;
    if (outcome.deal.source === "fallback") fallbackDeals += 1;
    if (outcome.investigationAvailable) investigationAvailableRuns += 1;
    if (outcome.investigationUsed) investigationUsedRuns += 1;
    const terminal = normalizeEscapeState(outcome.state.escape).terminalResult;
    if (terminal === null) throw new TypeError("Balance run ended without a terminal result");
    const snitch = outcome.state.players.find(({ role }) => role === "SNITCH");
    if (snitch !== undefined && outcome.initialTeam.some(({ id }) => id === snitch.id)) {
      snitchInTeam += 1;
    }
    if (terminal.snitchWon) snitchWins += 1;
    const prisonerEscaped = outcome.state.players.some(
      ({ id, role }) => role === "PRISONER" && terminal.individualWins[id] === true,
    );
    if (prisonerEscaped) {
      prisonerEscapes += 1;
      successfulRuns += 1;
      for (const player of outcome.initialTeam) {
        if (player.cards.skillId !== null) {
          skillCounts.set(player.cards.skillId, (skillCounts.get(player.cards.skillId) ?? 0) + 1);
        }
        if (player.cards.itemId !== null) {
          itemCounts.set(player.cards.itemId, (itemCounts.get(player.cards.itemId) ?? 0) + 1);
        }
      }
    }
  }
  const expectedSnitch = percent(playerCount - 3, playerCount);
  const snitchInFinalTeamPercent = percent(snitchInTeam, runs);
  const snitchWinPercent = percent(snitchWins, runs);
  const prisonerEscapePercent = percent(prisonerEscapes, runs);
  const investigationUsagePercent = percent(investigationUsedRuns, investigationAvailableRuns);
  const skillRepresentation = representation(
    scenario.allowedIds.skillIds,
    skillCounts,
    successfulRuns,
  );
  const itemRepresentation = representation(
    scenario.allowedIds.itemIds,
    itemCounts,
    successfulRuns,
  );
  const durationMinutes = Number(((1_395 + 30 * playerCount) / 60).toFixed(3));
  const deviations = [
    deviation(
      "snitchInFinalTeamPercent",
      snitchInFinalTeamPercent,
      expectedSnitch - 10,
      expectedSnitch + 10,
      `${String(expectedSnitch)}% ± 10 pp`,
    ),
    deviation("snitchWinPercent", snitchWinPercent, 20, 35),
    deviation("prisonerEscapePercent", prisonerEscapePercent, 45, 65),
    investigationAvailableRuns === 0
      ? null
      : deviation("investigationUsagePercent", investigationUsagePercent, 40, 75),
    deviation(
      "skillRepresentation.maxAboveAveragePp",
      skillRepresentation.maxAboveAveragePp,
      0,
      20,
      "≤ 20 pp",
    ),
    deviation(
      "itemRepresentation.maxAboveAveragePp",
      itemRepresentation.maxAboveAveragePp,
      0,
      20,
      "≤ 20 pp",
    ),
    deviation("normativeDurationMedianMinutes", durationMinutes, 25, 30, "25–30 min"),
    deviation("normativeDurationP90Minutes", durationMinutes, 0, 35, "≤ 35 min"),
  ].filter((entry): entry is T15BalanceDeviation => entry !== null);
  return {
    averageDealAttempts: Number((attempts / runs).toFixed(3)),
    deviations,
    fallbackDeals,
    investigationAvailableRuns,
    investigationUsagePercent,
    itemRepresentation,
    normativeDurationMedianMinutes: durationMinutes,
    normativeDurationP90Minutes: durationMinutes,
    playerCount,
    prisonerEscapePercent,
    runs,
    scenarioId: scenario.id,
    skillRepresentation,
    snitchInFinalTeamExpectedPercent: expectedSnitch,
    snitchInFinalTeamPercent,
    snitchWinPercent,
  };
}

export function runT15BalanceMatrix(
  content: GameContentBundle,
  runsPerCombination = 1_000,
): T15BalanceReport {
  if (!Number.isSafeInteger(runsPerCombination) || runsPerCombination < 1) {
    throw new TypeError("runsPerCombination must be a positive safe integer");
  }
  const scenarios = [...content.scenarios.scenarios].sort((left, right) =>
    left.id.localeCompare(right.id),
  );
  const combinations = scenarios.flatMap((scenario, scenarioIndex) =>
    ([6, 7, 8] as const).map((playerCount) =>
      runCombination(scenario, playerCount, runsPerCombination, scenarioIndex, content),
    ),
  );
  return {
    combinations,
    policy: T15_BALANCE_POLICY,
    runsPerCombination,
    totalRuns: combinations.length * runsPerCombination,
  };
}
