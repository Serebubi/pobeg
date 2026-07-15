import type { GameContentBundle } from "../../application/content/content-bundle.js";
import type { MatchPlayerState, MatchState } from "./contracts.js";
import { deepFreeze } from "./immutable.js";

export interface LobbyPlayerInput {
  readonly id: string;
  readonly seat: number;
  readonly userId: string;
}

export interface CreateLobbyStateInput {
  readonly groupChatId: string;
  readonly hostPlayerId: string;
  readonly id: string;
  readonly players: readonly LobbyPlayerInput[];
  readonly revealOrder: readonly string[];
  readonly scenarioId: string;
  readonly seed: number;
}

export interface CreateEmptyLobbyStateInput {
  readonly groupChatId: string;
  readonly hostPlayerId: string;
  readonly id: string;
  readonly scenarioId: string;
  readonly seed: number;
}

function assertUuid(value: string, field: string): void {
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

  if (!uuidPattern.test(value)) {
    throw new TypeError(`${field} must be a UUID`);
  }
}

function assertUnique(values: readonly string[], field: string): void {
  if (new Set(values).size !== values.length) {
    throw new TypeError(`${field} must contain unique values`);
  }
}

function assertNonEmpty(values: readonly string[], field: string): void {
  if (values.some((value) => value.length === 0)) {
    throw new TypeError(`${field} must not contain empty values`);
  }
}

function createPlayer(input: LobbyPlayerInput): MatchPlayerState {
  return {
    acknowledgedCards: false,
    cards: {
      conditionId: null,
      itemId: null,
      pastId: null,
      skillId: null,
      statusId: null,
      taskId: null,
    },
    consecutiveMisses: 0,
    dealBreaker: false,
    dealStatus: "NONE",
    id: input.id,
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
    ready: false,
    returnWindow: null,
    role: null,
    seat: input.seat,
    userId: input.userId,
  };
}

function validateSetup(input: CreateLobbyStateInput, content: GameContentBundle): void {
  assertUuid(input.id, "id");

  if (input.groupChatId.length === 0) {
    throw new TypeError("groupChatId must not be empty");
  }

  if (!Number.isSafeInteger(input.seed) || input.seed < 0) {
    throw new TypeError("seed must be a non-negative safe integer");
  }

  if (input.players.length < 6 || input.players.length > 8) {
    throw new TypeError("players must contain 6 to 8 entries");
  }

  const playerIds = input.players.map((player) => player.id);
  const userIds = input.players.map((player) => player.userId);
  const seats = input.players.map((player) => player.seat);
  assertNonEmpty(playerIds, "player IDs");
  assertNonEmpty(userIds, "user IDs");
  assertUnique(playerIds, "player IDs");
  assertUnique(userIds, "user IDs");
  assertUnique(
    seats.map((seat) => String(seat)),
    "player seats",
  );

  const expectedSeats = Array.from({ length: input.players.length }, (_, index) => index + 1);
  if (seats.some((seat) => !expectedSeats.includes(seat))) {
    throw new TypeError("player seats must form a contiguous one-based range");
  }

  if (!playerIds.includes(input.hostPlayerId)) {
    throw new TypeError("hostPlayerId must reference a lobby player");
  }

  if (
    input.revealOrder.length !== playerIds.length ||
    input.revealOrder.some((playerId) => !playerIds.includes(playerId)) ||
    new Set(input.revealOrder).size !== playerIds.length
  ) {
    throw new TypeError("revealOrder must contain every player exactly once");
  }

  if (!content.scenarios.scenarios.some((scenario) => scenario.id === input.scenarioId)) {
    throw new TypeError("scenarioId must reference the loaded content bundle");
  }
}

export function createLobbyState(
  input: CreateLobbyStateInput,
  content: GameContentBundle,
): MatchState {
  validateSetup(input, content);

  return deepFreeze({
    activeSubphase: null,
    bundleVersion: content.bundleVersion,
    contentHash: content.contentHash,
    deadlineAt: null,
    deals: [],
    escape: {
      alarm: 0,
      closedApproachIds: [],
      completedStageIds: [],
      currentStage: 0,
      flags: {},
      inventoryItemIds: [],
      investigation: {
        ballots: {},
        candidatePlayerIds: [],
        resultPlayerId: null,
        round: 1,
        rounds: [],
        status: "UNAVAILABLE",
      },
      outcome: null,
      sabotageState: "dormant",
      stageRecords: [],
      teamPlayerIds: [],
      terminalResult: null,
      tempo: 2,
      visibleClueIds: [],
      voting: {
        approachBallots: {},
        approachTieBreaks: {},
        assignmentBallots: {},
        selectedApproachId: null,
        stageId: null,
      },
    },
    eventSequence: 0,
    groupChatId: input.groupChatId,
    hostExtensionUsed: false,
    hostPlayerId: input.hostPlayerId,
    id: input.id,
    leaderPlayerId: null,
    letters: [],
    nextRevealAt: null,
    penaltyRoom: {
      playerIds: [],
      relayOpen: false,
    },
    phase: null,
    phaseIteration: 0,
    players: input.players.map(createPlayer),
    remainingExclusionSlots: 3,
    revealOrder: [...input.revealOrder],
    revision: 0,
    rulesVersion: content.rulesVersion,
    scenarioId: input.scenarioId,
    schemaVersion: content.schemaVersion,
    seatCount: input.players.length,
    seed: input.seed,
    statsEligibility: true,
    status: "LOBBY",
    usedPowers: [],
    votes: [],
  });
}

export function createEmptyLobbyState(
  input: CreateEmptyLobbyStateInput,
  content: GameContentBundle,
): MatchState {
  assertUuid(input.id, "id");
  if (input.groupChatId.length === 0 || input.hostPlayerId.length === 0) {
    throw new TypeError("groupChatId and hostPlayerId must not be empty");
  }
  if (!Number.isSafeInteger(input.seed) || input.seed < 0) {
    throw new TypeError("seed must be a non-negative safe integer");
  }
  if (!content.scenarios.scenarios.some((scenario) => scenario.id === input.scenarioId)) {
    throw new TypeError("scenarioId must reference the loaded content bundle");
  }

  return deepFreeze({
    activeSubphase: null,
    bundleVersion: content.bundleVersion,
    contentHash: content.contentHash,
    deadlineAt: null,
    deals: [],
    escape: {
      alarm: 0,
      closedApproachIds: [],
      completedStageIds: [],
      currentStage: 0,
      flags: {},
      inventoryItemIds: [],
      investigation: {
        ballots: {},
        candidatePlayerIds: [],
        resultPlayerId: null,
        round: 1,
        rounds: [],
        status: "UNAVAILABLE",
      },
      outcome: null,
      sabotageState: "dormant",
      stageRecords: [],
      teamPlayerIds: [],
      terminalResult: null,
      tempo: 2,
      visibleClueIds: [],
      voting: {
        approachBallots: {},
        approachTieBreaks: {},
        assignmentBallots: {},
        selectedApproachId: null,
        stageId: null,
      },
    },
    eventSequence: 0,
    groupChatId: input.groupChatId,
    hostExtensionUsed: false,
    hostPlayerId: input.hostPlayerId,
    id: input.id,
    leaderPlayerId: null,
    letters: [],
    nextRevealAt: null,
    penaltyRoom: { playerIds: [], relayOpen: false },
    phase: null,
    phaseIteration: 0,
    players: [],
    remainingExclusionSlots: 3,
    revealOrder: [],
    revision: 0,
    rulesVersion: content.rulesVersion,
    scenarioId: input.scenarioId,
    schemaVersion: content.schemaVersion,
    seatCount: 0,
    seed: input.seed,
    statsEligibility: true,
    status: "LOBBY",
    usedPowers: [],
    votes: [],
  });
}
