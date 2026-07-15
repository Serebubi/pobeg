import type {
  GameContentBundle,
  ScenarioContent,
  ScenarioFallbackLoadout,
  ScenarioStage,
} from "../../application/content/content-bundle.js";
import { deepFreeze } from "./immutable.js";
import { resolveApproach } from "./resolve-approach.js";
import type { MatchPlayerState, MatchState, PlayerRole } from "./contracts.js";

export const DEAL_BUILD_ATTEMPT_LIMIT = 200;

export interface DealLoadoutSlot {
  readonly conditionId: string;
  readonly itemId: string;
  readonly pastId: string;
  readonly skillId: string;
  readonly statusId: string;
  readonly taskId: string;
}

export interface BuiltDealSlot {
  readonly cards: DealLoadoutSlot;
  readonly playerId: string;
  readonly role: PlayerRole;
}

export type DealInvariantCode =
  | "CARD_NOT_ALLOWED"
  | "CONDITION_BLOCKS_SKILL"
  | "DUPLICATE_CARD"
  | "INSUFFICIENT_PRIMARY_TAGS"
  | "ITEM_SINGLE_POINT_OF_FAILURE"
  | "MISSING_ESCAPE_PATH"
  | "PLAYER_SINGLE_POINT_OF_FAILURE"
  | "PRIMARY_TAG_OVERREPRESENTED"
  | "TOO_MANY_CRITICAL_CONDITIONS"
  | "UNKNOWN_CARD"
  | "UNPLAYABLE_START";

export interface DealInvariantIssue {
  readonly code: DealInvariantCode;
  readonly detail: string;
  readonly slotIndex?: number;
}

export interface DealInvariantReport {
  readonly issues: readonly DealInvariantIssue[];
  readonly valid: boolean;
}

export interface BuildDealInput {
  readonly playerIds: readonly string[];
  readonly scenarioId: string;
  readonly seed: number;
}

export interface BuiltDeal {
  readonly attempts: number;
  readonly ok: true;
  readonly playerIds: readonly string[];
  readonly revealOrder: readonly string[];
  readonly scenarioId: string;
  readonly seed: number;
  readonly slots: readonly BuiltDealSlot[];
  readonly snitchPlayerId: string;
  readonly source: "fallback" | "generated";
}

export interface FailedDealBuild {
  readonly attempts: number;
  readonly code: "INVALID_FALLBACK";
  readonly issues: readonly DealInvariantIssue[];
  readonly ok: false;
  readonly playerIds: readonly string[];
  readonly scenarioId: string;
  readonly seed: number;
}

export type DealBuildResult = BuiltDeal | FailedDealBuild;

type RandomSource = () => number;

const CARD_FIELDS = ["statusId", "skillId", "pastId", "conditionId", "itemId", "taskId"] as const;

function hashSeed(seed: number, stream: string): number {
  let hash = 0x811c9dc5;
  const value = `${String(seed)}:${stream}`;

  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }

  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d);
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x846ca68b);
  return (hash ^ (hash >>> 16)) >>> 0;
}

function createRandom(seed: number, stream: string): RandomSource {
  let state = hashSeed(seed, stream);

  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function shuffled<T>(values: readonly T[], random: RandomSource): T[] {
  const result = [...values];

  for (let index = result.length - 1; index > 0; index -= 1) {
    const target = Math.floor(random() * (index + 1));
    const value = result[index];
    const targetValue = result[target];

    if (value === undefined || targetValue === undefined) {
      throw new TypeError("Shuffle indices must reference existing values");
    }

    result[index] = targetValue;
    result[target] = value;
  }

  return result;
}

function sampleIds(ids: readonly string[], count: number, seed: number, stream: string): string[] {
  return shuffled(ids, createRandom(seed, stream)).slice(0, count);
}

function zipLoadout(
  count: number,
  ids: Readonly<Record<(typeof CARD_FIELDS)[number], readonly string[]>>,
): DealLoadoutSlot[] {
  return Array.from({ length: count }, (_, index) => {
    const slot = Object.fromEntries(
      CARD_FIELDS.map((field) => {
        const value = ids[field][index];

        if (value === undefined) {
          throw new TypeError(`Loadout field ${field} is missing slot ${String(index + 1)}`);
        }

        return [field, value];
      }),
    );

    return slot as unknown as DealLoadoutSlot;
  });
}

function createCandidate(
  content: GameContentBundle,
  scenario: ScenarioContent,
  playerCount: number,
  seed: number,
  attempt: number,
): DealLoadoutSlot[] {
  const stream = `candidate:${String(attempt)}`;

  return zipLoadout(playerCount, {
    conditionId: sampleIds(
      scenario.allowedIds.conditionIds,
      playerCount,
      seed,
      `${stream}:condition`,
    ),
    itemId: sampleIds(scenario.allowedIds.itemIds, playerCount, seed, `${stream}:item`),
    pastId: sampleIds(
      content.cards.pasts.map(({ id }) => id),
      playerCount,
      seed,
      `${stream}:past`,
    ),
    skillId: sampleIds(scenario.allowedIds.skillIds, playerCount, seed, `${stream}:skill`),
    statusId: sampleIds(
      content.cards.statuses.map(({ id }) => id),
      playerCount,
      seed,
      `${stream}:status`,
    ),
    taskId: sampleIds(
      content.cards.tasks.map(({ id }) => id),
      playerCount,
      seed,
      `${stream}:task`,
    ),
  });
}

function createFallback(
  fallback: ScenarioFallbackLoadout,
  playerCount: number,
  seed: number,
): DealLoadoutSlot[] {
  return zipLoadout(playerCount, {
    conditionId: fallback.conditionIds,
    itemId: fallback.itemIds,
    pastId: shuffled(fallback.pastIds, createRandom(seed, "fallback:past")),
    skillId: fallback.skillIds,
    statusId: fallback.statusIds,
    taskId: shuffled(fallback.taskIds, createRandom(seed, "fallback:task")),
  });
}

function makePlayer(slot: DealLoadoutSlot, index: number): MatchPlayerState {
  return {
    acknowledgedCards: false,
    cards: slot,
    consecutiveMisses: 0,
    dealBreaker: false,
    dealStatus: "NONE",
    id: `validation-player-${String(index + 1)}`,
    itemRevealed: false,
    itemShowPhaseKeys: [],
    membership: "MEMBER",
    participation: "ACTIVE",
    pendingAutoExclusion: false,
    publicReveals: {
      condition: false,
      item: false,
      past: false,
      skill: false,
      status: false,
      task: false,
    },
    ready: true,
    returnWindow: null,
    role: null,
    seat: index + 1,
    userId: `validation-user-${String(index + 1)}`,
  };
}

function createValidationState(
  loadout: readonly DealLoadoutSlot[],
  scenario: ScenarioContent,
  content: GameContentBundle,
): MatchState {
  const players = loadout.map(makePlayer);

  return {
    activeSubphase: null,
    bundleVersion: content.bundleVersion,
    contentHash: content.contentHash,
    deadlineAt: null,
    deals: [],
    escape: {
      alarm: scenario.startingState.alarm,
      closedApproachIds: [],
      completedStageIds: [],
      currentStage: 1,
      flags: {},
      inventoryItemIds: loadout.map(({ itemId }) => itemId),
      outcome: null,
      sabotageState: "dormant",
      teamPlayerIds: players.map(({ id }) => id),
      tempo: scenario.startingState.tempo,
      visibleClueIds: [],
    },
    eventSequence: 0,
    groupChatId: "validation-chat",
    hostExtensionUsed: false,
    hostPlayerId: players[0]?.id ?? "validation-player-1",
    id: "validation-match",
    leaderPlayerId: null,
    letters: [],
    nextRevealAt: null,
    penaltyRoom: { playerIds: [], relayOpen: false },
    phase: "ESCAPE_STAGE_1",
    phaseIteration: 0,
    players,
    remainingExclusionSlots: 3,
    revealOrder: players.map(({ id }) => id),
    revision: 0,
    rulesVersion: content.rulesVersion,
    scenarioId: scenario.id,
    schemaVersion: content.schemaVersion,
    seatCount: players.length,
    seed: 0,
    statsEligibility: false,
    status: "ACTIVE",
    usedPowers: [],
    votes: [],
  };
}

function stateSignature(state: MatchState): string {
  return JSON.stringify({
    alarm: state.escape.alarm,
    closedApproachIds: [...state.escape.closedApproachIds].sort(),
    completedStageIds: [...state.escape.completedStageIds].sort(),
    currentStage: state.escape.currentStage,
    flags: Object.entries(state.escape.flags).sort(([left], [right]) => left.localeCompare(right)),
    inventoryItemIds: [...state.escape.inventoryItemIds].sort(),
    outcome: state.escape.outcome,
    players: state.players.map(({ id, participation }) => [id, participation]),
    tempo: state.escape.tempo,
  });
}

function successfulNextStates(
  state: MatchState,
  stage: ScenarioStage,
  content: GameContentBundle,
  onlyApproachId?: string,
): MatchState[] {
  const nextStates = new Map<string, MatchState>();
  const performers = state.players.filter(
    ({ id, participation }) =>
      participation === "ACTIVE" && state.escape.teamPlayerIds.includes(id),
  );

  for (const approach of stage.approaches) {
    if (onlyApproachId !== undefined && approach.id !== onlyApproachId) {
      continue;
    }

    const selectedItemIds: readonly (null | string)[] = [
      null,
      ...state.escape.inventoryItemIds.filter((itemId) => approach.allowedItems.includes(itemId)),
    ];

    for (const performer of performers) {
      for (const selectedItemId of selectedItemIds) {
        const resolved = resolveApproach(
          state,
          {
            approachId: approach.id,
            performerPlayerId: performer.id,
            selectedItemId,
            stageId: stage.id,
          },
          content,
        );

        if (resolved.ok && resolved.branch === "success") {
          nextStates.set(stateSignature(resolved.state), resolved.state);
        }
      }
    }
  }

  return [...nextStates.values()];
}

function countPlayableStartingApproaches(
  state: MatchState,
  scenario: ScenarioContent,
  content: GameContentBundle,
): number {
  const firstStage = scenario.stages.find(({ order }) => order === 1);

  if (firstStage === undefined) {
    return 0;
  }

  return firstStage.approaches.filter(
    ({ id }) => successfulNextStates(state, firstStage, content, id).length > 0,
  ).length;
}

function hasFullEscapePath(
  initialState: MatchState,
  scenario: ScenarioContent,
  content: GameContentBundle,
): boolean {
  let frontier = [initialState];

  for (let order = 1; order <= 3; order += 1) {
    const stage = scenario.stages.find((candidate) => candidate.order === order);

    if (stage === undefined) {
      return false;
    }

    const next = new Map<string, MatchState>();

    for (const state of frontier) {
      for (const candidate of successfulNextStates(state, stage, content)) {
        if (candidate.escape.outcome === "escape_success") {
          return true;
        }

        if (candidate.escape.outcome === null) {
          next.set(stateSignature(candidate), candidate);
        }
      }
    }

    frontier = [...next.values()];

    if (frontier.length === 0) {
      return false;
    }
  }

  return false;
}

function removePlayerFromValidationState(state: MatchState, playerId: string): MatchState {
  const removedPlayer = state.players.find(({ id }) => id === playerId);

  return {
    ...state,
    escape: {
      ...state.escape,
      inventoryItemIds: state.escape.inventoryItemIds.filter(
        (itemId) => itemId !== removedPlayer?.cards.itemId,
      ),
      teamPlayerIds: state.escape.teamPlayerIds.filter((id) => id !== playerId),
    },
    players: state.players.map((player) =>
      player.id === playerId ? { ...player, participation: "EXCLUDED" } : player,
    ),
  };
}

function validateReferences(
  loadout: readonly DealLoadoutSlot[],
  scenario: ScenarioContent,
  content: GameContentBundle,
  issues: DealInvariantIssue[],
): boolean {
  const catalogs = {
    conditionId: new Set(content.cards.conditions.map(({ id }) => id)),
    itemId: new Set(content.cards.items.map(({ id }) => id)),
    pastId: new Set(content.cards.pasts.map(({ id }) => id)),
    skillId: new Set(content.cards.skills.map(({ id }) => id)),
    statusId: new Set(content.cards.statuses.map(({ id }) => id)),
    taskId: new Set(content.cards.tasks.map(({ id }) => id)),
  } as const;
  const scenarioAllowed = {
    conditionId: new Set(scenario.allowedIds.conditionIds),
    itemId: new Set(scenario.allowedIds.itemIds),
    skillId: new Set(scenario.allowedIds.skillIds),
  } as const;
  let valid = true;

  for (const field of CARD_FIELDS) {
    const seen = new Set<string>();

    loadout.forEach((slot, slotIndex) => {
      const id = slot[field];

      if (!catalogs[field].has(id)) {
        valid = false;
        issues.push({ code: "UNKNOWN_CARD", detail: `${field} references ${id}`, slotIndex });
      }

      if (seen.has(id)) {
        valid = false;
        issues.push({ code: "DUPLICATE_CARD", detail: `${field} repeats ${id}`, slotIndex });
      }
      seen.add(id);

      if (
        (field === "conditionId" || field === "itemId" || field === "skillId") &&
        !scenarioAllowed[field].has(id)
      ) {
        valid = false;
        issues.push({
          code: "CARD_NOT_ALLOWED",
          detail: `${field} ${id} is not allowed by scenario ${scenario.id}`,
          slotIndex,
        });
      }
    });
  }

  return valid;
}

export function validateDealLoadout(
  loadout: readonly DealLoadoutSlot[],
  scenarioId: string,
  content: GameContentBundle,
): DealInvariantReport {
  const scenario = content.scenarios.scenarios.find(({ id }) => id === scenarioId);

  if (scenario === undefined) {
    throw new TypeError("scenarioId must reference the loaded content bundle");
  }

  if (loadout.length < 6 || loadout.length > 8) {
    throw new TypeError("loadout must contain 6 to 8 slots");
  }

  const issues: DealInvariantIssue[] = [];

  if (!validateReferences(loadout, scenario, content, issues)) {
    return deepFreeze({ issues, valid: false });
  }

  const skills = new Map(content.cards.skills.map((skill) => [skill.id, skill]));
  const conditions = new Map(
    content.cards.conditions.map((condition) => [condition.id, condition]),
  );
  const primaryTagCounts = new Map<string, number>();

  loadout.forEach((slot, slotIndex) => {
    const skill = skills.get(slot.skillId);
    const condition = conditions.get(slot.conditionId);
    const primaryTag = skill?.tags[0];

    if (primaryTag !== undefined) {
      primaryTagCounts.set(primaryTag, (primaryTagCounts.get(primaryTag) ?? 0) + 1);
    }

    if (
      skill !== undefined &&
      condition !== undefined &&
      skill.tags.every((tag) => condition.blockedTags.includes(tag))
    ) {
      issues.push({
        code: "CONDITION_BLOCKS_SKILL",
        detail: `${condition.id} blocks every tag of ${skill.id}`,
        slotIndex,
      });
    }
  });

  if (primaryTagCounts.size < 4) {
    issues.push({
      code: "INSUFFICIENT_PRIMARY_TAGS",
      detail: `Expected at least 4 primary tags, received ${String(primaryTagCounts.size)}`,
    });
  }

  for (const [tag, count] of primaryTagCounts) {
    if (count > 2) {
      issues.push({
        code: "PRIMARY_TAG_OVERREPRESENTED",
        detail: `Primary tag ${tag} appears ${String(count)} times`,
      });
    }
  }

  const criticalCount = loadout.filter(
    ({ conditionId }) => conditions.get(conditionId)?.severity === "critical",
  ).length;
  if (criticalCount > 2) {
    issues.push({
      code: "TOO_MANY_CRITICAL_CONDITIONS",
      detail: `Expected at most 2 critical conditions, received ${String(criticalCount)}`,
    });
  }

  if (issues.length > 0) {
    return deepFreeze({ issues, valid: false });
  }

  const validationState = createValidationState(loadout, scenario, content);
  const playableStartingApproaches = countPlayableStartingApproaches(
    validationState,
    scenario,
    content,
  );

  if (playableStartingApproaches < 2) {
    issues.push({
      code: "UNPLAYABLE_START",
      detail: `Expected 2 playable starting approaches, received ${String(playableStartingApproaches)}`,
    });
  }

  if (!hasFullEscapePath(validationState, scenario, content)) {
    issues.push({
      code: "MISSING_ESCAPE_PATH",
      detail: "No complete three-stage escape path is available without sabotage",
    });
  }

  for (const player of validationState.players) {
    const withoutPlayer = removePlayerFromValidationState(validationState, player.id);

    if (countPlayableStartingApproaches(withoutPlayer, scenario, content) === 0) {
      issues.push({
        code: "PLAYER_SINGLE_POINT_OF_FAILURE",
        detail: `${player.id} is the sole key to every starting approach`,
        slotIndex: player.seat - 1,
      });
    }
  }

  const withoutItems: MatchState = {
    ...validationState,
    escape: { ...validationState.escape, inventoryItemIds: [] },
  };

  if (!hasFullEscapePath(withoutItems, scenario, content)) {
    for (const itemId of validationState.escape.inventoryItemIds) {
      const withoutItem: MatchState = {
        ...validationState,
        escape: {
          ...validationState.escape,
          inventoryItemIds: validationState.escape.inventoryItemIds.filter(
            (candidate) => candidate !== itemId,
          ),
        },
      };

      if (!hasFullEscapePath(withoutItem, scenario, content)) {
        issues.push({
          code: "ITEM_SINGLE_POINT_OF_FAILURE",
          detail: `${itemId} is required by every complete escape path`,
        });
      }
    }
  }

  return deepFreeze({ issues, valid: issues.length === 0 });
}

function validateBuildInput(input: BuildDealInput, content: GameContentBundle): ScenarioContent {
  if (!Number.isSafeInteger(input.seed) || input.seed < 0) {
    throw new TypeError("seed must be a non-negative safe integer");
  }

  if (input.playerIds.length < 6 || input.playerIds.length > 8) {
    throw new TypeError("playerIds must contain 6 to 8 entries");
  }

  if (input.playerIds.some((playerId) => playerId.length === 0)) {
    throw new TypeError("playerIds must not contain empty values");
  }

  if (new Set(input.playerIds).size !== input.playerIds.length) {
    throw new TypeError("playerIds must contain unique values");
  }

  const scenario = content.scenarios.scenarios.find(({ id }) => id === input.scenarioId);

  if (scenario === undefined) {
    throw new TypeError("scenarioId must reference the loaded content bundle");
  }

  return scenario;
}

function finalizeDeal(
  input: BuildDealInput,
  loadout: readonly DealLoadoutSlot[],
  source: BuiltDeal["source"],
  attempts: number,
): BuiltDeal {
  const revealOrder = shuffled(
    input.playerIds,
    createRandom(input.seed, "assignment:reveal-order"),
  );
  const snitchIndex = Math.floor(
    createRandom(input.seed, "assignment:snitch")() * input.playerIds.length,
  );
  const snitchPlayerId = input.playerIds[snitchIndex];

  if (snitchPlayerId === undefined) {
    throw new TypeError("A snitch slot cannot be selected from an empty deal");
  }

  return deepFreeze({
    attempts,
    ok: true,
    playerIds: [...input.playerIds],
    revealOrder,
    scenarioId: input.scenarioId,
    seed: input.seed,
    slots: input.playerIds.map((playerId, index) => {
      const cards = loadout[index];

      if (cards === undefined) {
        throw new TypeError(`Loadout is missing player slot ${String(index + 1)}`);
      }

      return {
        cards,
        playerId,
        role: playerId === snitchPlayerId ? "SNITCH" : "PRISONER",
      };
    }),
    snitchPlayerId,
    source,
  });
}

export function buildDeal(input: BuildDealInput, content: GameContentBundle): DealBuildResult {
  const scenario = validateBuildInput(input, content);
  const playerCount = input.playerIds.length;

  for (let attempt = 1; attempt <= DEAL_BUILD_ATTEMPT_LIMIT; attempt += 1) {
    const candidate = createCandidate(content, scenario, playerCount, input.seed, attempt);
    const report = validateDealLoadout(candidate, scenario.id, content);

    if (report.valid) {
      return finalizeDeal(input, candidate, "generated", attempt);
    }
  }

  const fallbackKey = String(playerCount) as "6" | "7" | "8";
  const fallback = createFallback(scenario.fallbackLoadouts[fallbackKey], playerCount, input.seed);
  const fallbackReport = validateDealLoadout(fallback, scenario.id, content);

  if (!fallbackReport.valid) {
    return deepFreeze({
      attempts: DEAL_BUILD_ATTEMPT_LIMIT,
      code: "INVALID_FALLBACK",
      issues: fallbackReport.issues,
      ok: false,
      playerIds: [...input.playerIds],
      scenarioId: input.scenarioId,
      seed: input.seed,
    });
  }

  return finalizeDeal(input, fallback, "fallback", DEAL_BUILD_ATTEMPT_LIMIT);
}
