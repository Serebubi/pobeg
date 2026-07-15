import type {
  GameContentBundle,
  RuleExpression,
  RuleEffect,
  ScenarioApproach,
  ScenarioContent,
  ScenarioStage,
} from "../../application/content/content-bundle.js";
import { applyRuleEffects } from "./apply-effects.js";
import type {
  AcceptedResolution,
  CallbackIntent,
  CounterfactualBranchState,
  CounterfactualReplayState,
  CounterfactualSnapshot,
  EscapeAssignmentChoice,
  EscapeInvestigationState,
  EscapeStageRecord,
  EscapeState,
  EscapeTerminalResult,
  EscapeVotingState,
  GameEvent,
  MatchPlayerState,
  MatchState,
  OutboxIntent,
  RejectedResolution,
  ResolutionContext,
  ResolutionResult,
  ScheduledJobIntent,
  T13ActionCommand,
} from "./contracts.js";
import { deepFreeze } from "./immutable.js";
import type { MatchPhase } from "./match-phase.js";
import { resolveApproach, type ResolveApproachInput } from "./resolve-approach.js";

const EMPTY = Object.freeze([]) as readonly never[];
const DISCUSSION_SECONDS = 60;
const VOTE_SECONDS = 30;

interface EventDraft {
  readonly actorPlayerId?: string;
  readonly audience: GameEvent["audience"];
  readonly causalParentId?: string;
  readonly eventId?: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly targetPlayerId?: string;
  readonly type: GameEvent["type"];
}

interface OutboxDraft {
  readonly audience: OutboxIntent["audience"];
  readonly key: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly type?: string;
}

interface ResolutionDraft {
  readonly counterfactualResult?: AcceptedResolution["counterfactualResult"];
  readonly events: readonly EventDraft[];
  readonly nextState: MatchState;
  readonly outbox?: readonly OutboxDraft[];
  readonly publicReasons: readonly string[];
  readonly usedFacts?: readonly string[];
}

export interface T13DeadlineInput {
  readonly type: ScheduledJobIntent["type"];
}

export interface T13PublicView {
  readonly alarm: number;
  readonly deadlineAt: null | string;
  readonly inventory: readonly Readonly<{ id: string; title: string }>[];
  readonly investigationStatus: EscapeInvestigationState["status"];
  readonly openVotes: readonly Readonly<{ choice: string; player: string }>[];
  readonly phase: MatchPhase;
  readonly revealedClues: readonly Readonly<{ id: string; text: string; title: string }>[];
  readonly stage: null | Readonly<{
    approaches: readonly Readonly<{
      advantage: string;
      description: string;
      id: string;
      knownRisk: string;
      requirement: string;
      title: string;
    }>[];
    id: string;
    situation: string;
    title: string;
  }>;
  readonly team: readonly Readonly<{
    id: string;
    itemId: null | string;
    label: string;
    participation: MatchPlayerState["participation"];
  }>[];
  readonly tempo: number;
  readonly voteCount: number;
}

export interface T13PrivateView {
  readonly actorPlayerId: string;
  readonly availableAction:
    "APPROACH_VOTE" | "ASSIGNMENT_VOTE" | "INVESTIGATION_DECISION" | "INVESTIGATION_VOTE" | "NONE";
  readonly isSnitch: boolean;
  readonly publicView: T13PublicView;
}

function addSeconds(instant: string, seconds: number): string {
  return new Date(Date.parse(instant) + seconds * 1_000).toISOString();
}

function phaseForStage(order: number): "ESCAPE_STAGE_1" | "ESCAPE_STAGE_2" | "ESCAPE_STAGE_3" {
  if (order === 1) return "ESCAPE_STAGE_1";
  if (order === 2) return "ESCAPE_STAGE_2";
  return "ESCAPE_STAGE_3";
}

function emptyVoting(): EscapeVotingState {
  return {
    approachBallots: {},
    approachTieBreaks: {},
    assignmentBallots: {},
    selectedApproachId: null,
    stageId: null,
  };
}

function emptyInvestigation(): EscapeInvestigationState {
  return {
    ballots: {},
    candidatePlayerIds: [],
    resultPlayerId: null,
    round: 1,
    rounds: [],
    status: "UNAVAILABLE",
  };
}

export function normalizeEscapeState(escape: EscapeState): Required<EscapeState> {
  return {
    ...escape,
    counterfactualReplay: escape.counterfactualReplay ?? null,
    investigation: escape.investigation ?? emptyInvestigation(),
    stageRecords: escape.stageRecords ?? [],
    terminalResult: escape.terminalResult ?? null,
    voting: escape.voting ?? emptyVoting(),
  };
}

function withNormalizedEscape(state: MatchState): MatchState {
  return { ...state, escape: normalizeEscapeState(state.escape) };
}

function scenarioFor(state: MatchState, content: GameContentBundle): ScenarioContent {
  const scenario = content.scenarios.scenarios.find(({ id }) => id === state.scenarioId);
  if (scenario === undefined)
    throw new TypeError("Match scenario is absent from its content bundle");
  return scenario;
}

function stageForPhase(state: MatchState, content: GameContentBundle): ScenarioStage | undefined {
  const order =
    state.phase === "ESCAPE_STAGE_1"
      ? 1
      : state.phase === "ESCAPE_STAGE_2"
        ? 2
        : state.phase === "ESCAPE_STAGE_3"
          ? 3
          : 0;
  return scenarioFor(state, content).stages.find((stage) => stage.order === order);
}

function activeTeam(state: MatchState): readonly MatchPlayerState[] {
  return state.players.filter(
    (player) => state.escape.teamPlayerIds.includes(player.id) && player.participation === "ACTIVE",
  );
}

function team(state: MatchState): readonly MatchPlayerState[] {
  return state.players.filter((player) => state.escape.teamPlayerIds.includes(player.id));
}

function playerLabel(player: MatchPlayerState): string {
  const displayName = player.displayName?.trim();
  return displayName === undefined || displayName.length === 0
    ? `Игрок ${String(player.seat)}`
    : displayName;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function describeExpression(expression: RuleExpression): string {
  if ("fact" in expression) {
    const fact = expression.fact;
    switch (fact.kind) {
      case "performer_has_usable_tag":
        return `пригодный тег ${fact.value}`;
      case "team_has_item":
        return `предмет ${fact.value} есть в команде`;
      case "selected_item_is":
        return `выбран ${fact.value}`;
      case "selected_item_category_is":
        return `категория предмета ${fact.value}`;
      case "alarm_at_most":
        return `тревога не выше ${String(fact.number)}`;
      case "alarm_at_least":
        return `тревога не ниже ${String(fact.number)}`;
      case "tempo_at_least":
        return `темп не ниже ${String(fact.number)}`;
      case "flag_is":
        return `флаг ${fact.key} = ${String(fact.value)}`;
      case "player_state_is":
        return `состояние исполнителя ${fact.value}`;
      case "sabotage_state_is":
        return `состояние системного риска ${fact.value}`;
      case "clue_visible":
        return `виден след ${fact.value}`;
    }
  }
  if ("all" in expression) return expression.all.map(describeExpression).join(" и ");
  if ("any" in expression) return expression.any.map(describeExpression).join(" или ");
  return `не (${describeExpression(expression.not)})`;
}

function reject(state: MatchState, code: RejectedResolution["code"]): RejectedResolution {
  return deepFreeze({
    code,
    events: EMPTY,
    jobs: EMPTY,
    ok: false,
    outboxIntents: EMPTY,
    publicReasons: EMPTY,
    state,
    usedFacts: EMPTY,
  });
}

function finalize(
  previousState: MatchState,
  draft: ResolutionDraft,
  context: ResolutionContext,
): AcceptedResolution {
  const revision = previousState.revision + 1;
  const events = draft.events.map((event, index): GameEvent => ({
    ...(event.actorPlayerId === undefined ? {} : { actorPlayerId: event.actorPlayerId }),
    audience: event.audience,
    ...(event.causalParentId === undefined ? {} : { causalParentId: event.causalParentId }),
    eventId: event.eventId ?? context.createId("EVENT", previousState.eventSequence + index + 1),
    matchId: previousState.id,
    occurredAt: context.now,
    payload: event.payload,
    revision,
    sequence: previousState.eventSequence + index + 1,
    ...(event.targetPlayerId === undefined ? {} : { targetPlayerId: event.targetPlayerId }),
    type: event.type,
  }));
  const state: MatchState = deepFreeze({
    ...draft.nextState,
    eventSequence: previousState.eventSequence + events.length,
    revision,
  });
  const jobs: readonly ScheduledJobIntent[] =
    state.phase === null || state.deadlineAt === null
      ? EMPTY
      : [
          {
            expectedRevision: revision,
            id: context.createId("JOB", revision),
            matchId: state.id,
            phase: state.phase,
            runAt: state.deadlineAt,
            type: "PHASE_DEADLINE",
          },
        ];
  const outboxIntents = (draft.outbox ?? EMPTY).map((intent, index): OutboxIntent => ({
    audience: intent.audience,
    dedupeKey: `match:${state.id}:revision:${String(revision)}:t13:${intent.key}`,
    id: context.createId("OUTBOX", revision * 10_000 + index),
    payload: intent.payload,
    type: intent.type ?? "sendMessage",
  }));
  return deepFreeze({
    ...(draft.counterfactualResult === undefined
      ? {}
      : { counterfactualResult: draft.counterfactualResult }),
    code: "APPLIED",
    events,
    jobs,
    ok: true,
    outboxIntents,
    publicReasons: draft.publicReasons,
    state,
    usedFacts: draft.usedFacts ?? EMPTY,
  });
}

function rank(player: MatchPlayerState, content: GameContentBundle): number {
  return content.cards.statuses.find(({ id }) => id === player.cards.statusId)?.rank ?? 0;
}

function highestStatus(
  state: MatchState,
  playerIds: readonly string[],
  content: GameContentBundle,
): MatchPlayerState | undefined {
  return state.players
    .filter(({ id }) => playerIds.includes(id))
    .sort((left, right) => rank(right, content) - rank(left, content) || left.seat - right.seat)[0];
}

function leaders<T extends string>(candidates: readonly T[], choices: readonly T[]): readonly T[] {
  const counts = new Map<T, number>(candidates.map((candidate) => [candidate, 0]));
  for (const choice of choices) {
    if (counts.has(choice)) counts.set(choice, (counts.get(choice) ?? 0) + 1);
  }
  const maximum = Math.max(0, ...counts.values());
  return candidates.filter((candidate) => counts.get(candidate) === maximum);
}

function trackedMandatoryActions(
  state: MatchState,
  missingPlayerIds: readonly string[],
  successfulPlayerIds: readonly string[],
): Readonly<{ events: readonly EventDraft[]; state: MatchState }> {
  const missing = new Set(missingPlayerIds);
  const successful = new Set(successfulPlayerIds);
  const detained: string[] = [];
  let inventory = state.escape.inventoryItemIds;
  const players = state.players.map((player): MatchPlayerState => {
    if (successful.has(player.id)) return { ...player, consecutiveMisses: 0 };
    if (!missing.has(player.id) || player.participation !== "ACTIVE") return player;
    const consecutiveMisses = player.consecutiveMisses + 1;
    if (consecutiveMisses < 2 || !state.escape.teamPlayerIds.includes(player.id)) {
      return { ...player, consecutiveMisses };
    }
    detained.push(player.id);
    if (player.cards.itemId !== null) {
      inventory = inventory.filter((itemId) => itemId !== player.cards.itemId);
    }
    return { ...player, consecutiveMisses, participation: "DETAINED" };
  });
  const events: EventDraft[] = missingPlayerIds.map((playerId) => ({
    audience: `player:${playerId}`,
    payload: { playerId },
    targetPlayerId: playerId,
    type: "MANDATORY_ACTION_MISSED",
  }));
  events.push(
    ...detained.map((playerId): EventDraft => ({
      audience: "public",
      payload: { playerId, reason: "TWO_CONSECUTIVE_MISSES_AFTER_TEAM" },
      targetPlayerId: playerId,
      type: "PLAYER_DETAINED",
    })),
  );
  return {
    events,
    state: { ...state, escape: { ...state.escape, inventoryItemIds: inventory }, players },
  };
}

function letterWasSeenBySnitch(
  state: MatchState,
  snitch: MatchPlayerState,
  letterId: string | undefined,
): boolean {
  if (letterId === undefined) return false;
  const letter = state.letters.find(({ id }) => id === letterId);
  return (
    letter?.status === "PUBLIC" ||
    (letter?.status === "PRIVATE" && letter.recipientPlayerId === snitch.id) ||
    state.leaderPlayerId === snitch.id
  );
}

function triggerReached(
  state: MatchState,
  scenario: ScenarioContent,
  selectedApproachId?: string,
): boolean {
  const snitch = state.players.find(
    (player) => player.role === "SNITCH" && state.escape.teamPlayerIds.includes(player.id),
  );
  if (snitch === undefined) return false;
  const trigger = scenario.snitch.trigger;
  if (trigger.kind === "snitch_viewed_letter_and_approach_selected") {
    return (
      selectedApproachId === trigger.approachId &&
      letterWasSeenBySnitch(state, snitch, trigger.letterId)
    );
  }
  if (trigger.kind === "snitch_viewed_private_letter") {
    const letter = state.letters.find(({ id }) => id === trigger.letterId);
    return letter?.status === "PRIVATE" && letter.recipientPlayerId === snitch.id;
  }
  if (trigger.kind === "team_item_revealed_to_snitch") {
    return trigger.itemId !== undefined && state.escape.inventoryItemIds.includes(trigger.itemId);
  }
  return false;
}

function armTrigger(
  state: MatchState,
  scenario: ScenarioContent,
  selectedApproachId: string | undefined,
  eventId: string,
): Readonly<{ event: EventDraft | null; state: MatchState }> {
  const snitch = state.players.find(
    (player) => player.role === "SNITCH" && state.escape.teamPlayerIds.includes(player.id),
  );
  if (
    snitch === undefined ||
    snitch.snitch?.triggerReached === true ||
    !triggerReached(state, scenario, selectedApproachId)
  ) {
    return { event: null, state };
  }
  return {
    event: {
      audience: `player:${snitch.id}`,
      eventId,
      payload: { sabotageId: scenario.snitch.sabotageId },
      targetPlayerId: snitch.id,
      type: "SABOTAGE_TRIGGERED",
    },
    state: {
      ...state,
      escape: { ...state.escape, sabotageState: "armed" },
      players: state.players.map((player) =>
        player.id === snitch.id
          ? { ...player, snitch: { triggerEventId: eventId, triggerReached: true } }
          : player,
      ),
    },
  };
}

function revealClues(
  state: MatchState,
  scenario: ScenarioContent,
  checkpoint: string,
): Readonly<{ events: readonly EventDraft[]; state: MatchState }> {
  const escape = normalizeEscapeState(state.escape);
  const newlyVisible = scenario.snitch.clues.filter(
    (clue) =>
      !escape.visibleClueIds.includes(clue.id) &&
      clue.revealOn.startsWith(checkpoint) &&
      ((clue.revealOn.includes("trigger_armed") &&
        ["armed", "active", "applied"].includes(escape.sabotageState)) ||
        (clue.revealOn.includes("sabotage_active") && escape.sabotageState === "active") ||
        (clue.revealOn.includes("sabotage_armed") &&
          ["armed", "active", "applied"].includes(escape.sabotageState)) ||
        (clue.revealOn.includes("sabotage_applied") && escape.sabotageState === "applied")),
  );
  if (newlyVisible.length === 0) return { events: EMPTY, state };
  const visibleClueIds = [...escape.visibleClueIds, ...newlyVisible.map(({ id }) => id)];
  const investigation =
    visibleClueIds.length >= 2 && ["UNAVAILABLE", "DEFERRED"].includes(escape.investigation.status)
      ? { ...escape.investigation, status: "AVAILABLE" as const }
      : escape.investigation;
  return {
    events: newlyVisible.map((clue): EventDraft => ({
      audience: "public",
      payload: { clueId: clue.id, publicText: clue.publicText, title: clue.title },
      type: "CLUE_REVEALED",
    })),
    state: {
      ...state,
      escape: { ...escape, investigation, visibleClueIds },
    },
  };
}

function startStageState(
  source: MatchState,
  stage: ScenarioStage,
  scenario: ScenarioContent,
  context: ResolutionContext,
  eventOffset = 0,
): Readonly<{ events: readonly EventDraft[]; state: MatchState }> {
  let state = withNormalizedEscape(source);
  const events: EventDraft[] = [];
  const triggerId = context.createId("EVENT", source.eventSequence + eventOffset + 1);
  const armed = armTrigger(state, scenario, undefined, triggerId);
  state = armed.state;
  if (armed.event !== null) events.push(armed.event);
  if (stage.order === 1) {
    const teamRevealClues = revealClues(state, scenario, "after_team_reveal");
    state = teamRevealClues.state;
    events.push(...teamRevealClues.events);
  }
  if (scenario.snitch.applyAtStageId === stage.id && state.escape.sabotageState === "armed") {
    state = { ...state, escape: { ...state.escape, sabotageState: "active" } };
  }
  const revealed = revealClues(state, scenario, `before_${stage.id}`);
  state = revealed.state;
  events.push(...revealed.events);
  const deadlineAt = addSeconds(context.now, DISCUSSION_SECONDS);
  return {
    events,
    state: {
      ...state,
      activeSubphase: { deadlineAt, kind: "ESCAPE_DISCUSSION", stageId: stage.id },
      deadlineAt,
      escape: {
        ...normalizeEscapeState(state.escape),
        currentStage: stage.order as 1 | 2 | 3,
        voting: { ...emptyVoting(), stageId: stage.id },
      },
      phase: phaseForStage(stage.order),
      phaseIteration: 1,
      status: "ACTIVE",
    },
  };
}

function startFirstStage(
  state: MatchState,
  content: GameContentBundle,
  context: ResolutionContext,
): AcceptedResolution {
  const scenario = scenarioFor(state, content);
  const stage = scenario.stages.find(({ order }) => order === 1);
  if (stage === undefined) throw new TypeError("Scenario has no first escape stage");
  const started = startStageState(state, stage, scenario, context, 1);
  return finalize(
    state,
    {
      events: [
        {
          audience: "public",
          payload: { fromPhase: "TEAM_REVEAL", toPhase: "ESCAPE_STAGE_1" },
          type: "PHASE_TRANSITIONED",
        },
        ...started.events,
      ],
      nextState: started.state,
      outbox: [
        {
          audience: "public",
          key: `stage:${stage.id}:discussion`,
          payload: {
            chat_id: state.groupChatId,
            parse_mode: "HTML",
            text: `<b>${escapeHtml(stage.title)}</b>\n${escapeHtml(stage.situation)}\n\nОбсуждение: 60 секунд.`,
          },
        },
      ],
      publicReasons: ["ESCAPE_STAGE_DISCUSSION_STARTED"],
    },
    context,
  );
}

function beginApproachVote(
  state: MatchState,
  stage: ScenarioStage,
  context: ResolutionContext,
): AcceptedResolution {
  const deadlineAt = addSeconds(context.now, VOTE_SECONDS);
  return finalize(
    state,
    {
      events: EMPTY,
      nextState: {
        ...state,
        activeSubphase: { deadlineAt, kind: "ESCAPE_APPROACH_VOTE", stageId: stage.id },
        deadlineAt,
        escape: {
          ...normalizeEscapeState(state.escape),
          voting: { ...emptyVoting(), stageId: stage.id },
        },
        phaseIteration: 2,
      },
      publicReasons: ["ESCAPE_APPROACH_VOTE_STARTED"],
    },
    context,
  );
}

function selectApproach(state: MatchState, stage: ScenarioStage): string {
  const voting = normalizeEscapeState(state.escape).voting;
  const candidates = stage.approaches
    .filter(({ id }) => !state.escape.closedApproachIds.includes(id))
    .map(({ id }) => id);
  const tied = leaders(candidates, Object.values(voting.approachBallots));
  if (tied.length === 1) return tied[0] ?? candidates[0] ?? "";
  const leader = state.leaderPlayerId;
  const conditional = leader === null ? undefined : voting.approachTieBreaks[leader];
  if (conditional !== undefined && tied.includes(conditional)) return conditional;
  return candidates.find((candidate) => tied.includes(candidate)) ?? tied[0] ?? "";
}

function closeApproachVote(
  state: MatchState,
  stage: ScenarioStage,
  content: GameContentBundle,
  context: ResolutionContext,
): AcceptedResolution {
  const escape = normalizeEscapeState(state.escape);
  const missing = activeTeam(state)
    .filter(({ id }) => escape.voting.approachBallots[id] === undefined)
    .map(({ id }) => id);
  const tracked = trackedMandatoryActions(state, missing, []);
  const approachId = selectApproach(tracked.state, stage);
  if (approachId.length === 0) throw new TypeError("Escape stage has no open approach");
  const deadlineAt = addSeconds(context.now, VOTE_SECONDS);
  const scenario = scenarioFor(tracked.state, content);
  const triggerEventId = context.createId("EVENT", state.eventSequence + tracked.events.length + 2);
  const armed = armTrigger(tracked.state, scenario, approachId, triggerEventId);
  return finalize(
    state,
    {
      events: [
        ...tracked.events,
        {
          audience: "public",
          payload: { approachId, ballots: escape.voting.approachBallots },
          type: "ESCAPE_APPROACH_SELECTED",
        },
        ...(armed.event === null ? [] : [armed.event]),
      ],
      nextState: {
        ...armed.state,
        activeSubphase: {
          approachId,
          deadlineAt,
          kind: "ESCAPE_ASSIGNMENT_VOTE",
          stageId: stage.id,
        },
        deadlineAt,
        escape: {
          ...normalizeEscapeState(armed.state.escape),
          voting: {
            ...normalizeEscapeState(armed.state.escape).voting,
            assignmentBallots: {},
            selectedApproachId: approachId,
          },
        },
        phaseIteration: 3,
      },
      publicReasons: ["ESCAPE_APPROACH_SELECTED"],
    },
    context,
  );
}

function selectPerformer(
  state: MatchState,
  choices: readonly EscapeAssignmentChoice[],
  content: GameContentBundle,
): MatchPlayerState {
  const candidates = activeTeam(state).map(({ id }) => id);
  const tied = leaders(
    candidates,
    choices.map(({ performerPlayerId }) => performerPlayerId),
  );
  if (tied.length === 1) {
    const player = state.players.find(({ id }) => id === tied[0]);
    if (player !== undefined) return player;
  }
  const leader = activeTeam(state).find(({ id }) => id === state.leaderPlayerId);
  if (leader !== undefined && !tied.includes(leader.id)) {
    const conditional = normalizeEscapeState(state.escape).voting.assignmentBallots[leader.id]
      ?.tieBreakPerformerPlayerId;
    const player = state.players.find(({ id }) => id === conditional && tied.includes(id));
    if (player !== undefined) return player;
  }
  if (leader !== undefined && tied.includes(leader.id)) {
    const outside = highestStatus(
      state,
      activeTeam(state)
        .map(({ id }) => id)
        .filter((id) => !tied.includes(id)),
      content,
    );
    const conditional =
      outside === undefined
        ? undefined
        : normalizeEscapeState(state.escape).voting.assignmentBallots[outside.id]
            ?.tieBreakPerformerPlayerId;
    const player = state.players.find(({ id }) => id === conditional && tied.includes(id));
    if (player !== undefined) return player;
  }
  const fallback = highestStatus(state, tied, content) ?? activeTeam(state)[0];
  if (fallback === undefined) throw new TypeError("No active escape performer remains");
  return fallback;
}

function selectItem(
  state: MatchState,
  approach: ScenarioApproach,
  choices: readonly EscapeAssignmentChoice[],
): null | string {
  const allowed = state.escape.inventoryItemIds.filter((itemId) =>
    approach.allowedItems.includes(itemId),
  );
  const candidates = ["__none__", ...allowed];
  const selected = choices.map(({ selectedItemId }) => selectedItemId ?? "__none__");
  const tied = leaders(candidates, selected);
  if (tied.length === 1) return tied[0] === "__none__" ? null : (tied[0] ?? null);
  const leaderChoice =
    state.leaderPlayerId === null
      ? undefined
      : normalizeEscapeState(state.escape).voting.assignmentBallots[state.leaderPlayerId]
          ?.tieBreakSelectedItemId;
  const encoded = leaderChoice ?? "__none__";
  if (tied.includes(encoded)) return leaderChoice ?? null;
  const fallback = candidates.find((candidate) => tied.includes(candidate)) ?? "__none__";
  return fallback === "__none__" ? null : fallback;
}

function counterfactualSnapshot(state: MatchState, stageId: string): CounterfactualSnapshot {
  return {
    alarm: state.escape.alarm,
    completedStageIds: [...state.escape.completedStageIds],
    flags: { ...state.escape.flags },
    inventoryItemIds: [...state.escape.inventoryItemIds],
    playerStates: Object.fromEntries(
      state.players.map(({ id, participation }) => [id, participation]),
    ),
    sabotageState: state.escape.sabotageState,
    stageId,
    tempo: state.escape.tempo,
  };
}

function counterfactualBranch(state: MatchState): CounterfactualBranchState {
  return {
    alarm: state.escape.alarm,
    closedApproachIds: [...state.escape.closedApproachIds],
    completedStageIds: [...state.escape.completedStageIds],
    currentStage: state.escape.currentStage,
    flags: { ...state.escape.flags },
    inventoryItemIds: [...state.escape.inventoryItemIds],
    outcome: state.escape.outcome,
    playerStates: Object.fromEntries(
      state.players.map(({ id, participation }) => [id, participation]),
    ),
    sabotageState: state.escape.sabotageState,
    tempo: state.escape.tempo,
    visibleClueIds: [...state.escape.visibleClueIds],
  };
}

function restoreCounterfactualBranch(
  state: MatchState,
  replay: CounterfactualReplayState,
): MatchState {
  const escape = normalizeEscapeState(state.escape);
  return {
    ...state,
    escape: {
      ...escape,
      alarm: replay.branch.alarm,
      closedApproachIds: replay.branch.closedApproachIds,
      completedStageIds: replay.branch.completedStageIds,
      counterfactualReplay: null,
      currentStage: replay.branch.currentStage,
      flags: replay.branch.flags,
      inventoryItemIds: replay.branch.inventoryItemIds,
      outcome: replay.branch.outcome,
      sabotageState: replay.branch.sabotageState,
      tempo: replay.branch.tempo,
      visibleClueIds: replay.branch.visibleClueIds,
    },
    players: state.players.map((player) => ({
      ...player,
      participation: replay.branch.playerStates[player.id] ?? player.participation,
    })),
  };
}

function withCounterfactualReplay(
  state: MatchState,
  replay: CounterfactualReplayState | null,
): MatchState {
  return {
    ...state,
    escape: { ...normalizeEscapeState(state.escape), counterfactualReplay: replay },
  };
}

function terminalResult(
  actualState: MatchState,
  counterfactualState: MatchState | null,
  replay: CounterfactualReplayState | null,
  eventIds: readonly string[],
): EscapeTerminalResult {
  const actualOutcome = actualState.escape.outcome ?? "terminal_failure";
  const counterfactualOutcome = counterfactualState?.escape.outcome ?? null;
  const snitch = actualState.players.find(({ role }) => role === "SNITCH");
  const triggered = snitch?.snitch?.triggerReached === true;
  const snitchWasInTeam =
    snitch !== undefined && actualState.escape.teamPlayerIds.includes(snitch.id);
  const sabotageNecessary =
    replay !== null &&
    actualOutcome === "terminal_failure" &&
    counterfactualOutcome !== null &&
    counterfactualOutcome !== "terminal_failure";
  const snitchWon = snitchWasInTeam && triggered && sabotageNecessary;
  const outcome =
    actualOutcome === "escape_success"
      ? "escape_success"
      : snitchWon
        ? "snitch_causal_win"
        : "ordinary_failure";
  return {
    actualOutcome,
    counterfactualOutcome,
    eventIds,
    individualWins: Object.fromEntries(
      actualState.players.map((player) => [
        player.id,
        player.role === "SNITCH" ? snitchWon : player.participation === "ESCAPED",
      ]),
    ),
    outcome,
    replayedChoiceCount: replay?.replayedChoiceCount ?? 0,
    sabotageNecessary,
    snapshot: replay?.snapshot ?? null,
    snitchWon,
  };
}

function resolveStage(
  state: MatchState,
  stage: ScenarioStage,
  approach: ScenarioApproach,
  performer: MatchPlayerState,
  selectedItemId: null | string,
  content: GameContentBundle,
  context: ResolutionContext,
  prefixEvents: readonly EventDraft[],
): AcceptedResolution {
  const input: ResolveApproachInput = {
    approachId: approach.id,
    performerPlayerId: performer.id,
    selectedItemId,
    stageId: stage.id,
  };
  const beforeResolution = withNormalizedEscape(state);
  const actual = resolveApproach(beforeResolution, input, content);
  if (!actual.ok) throw new TypeError(`Recorded escape choice was rejected: ${actual.code}`);
  let nextState = withNormalizedEscape(actual.state);
  const record: EscapeStageRecord = {
    approachId: approach.id,
    appliedEffectTypes: actual.appliedEffects.map(({ type }) => type),
    branch: actual.branch,
    performerPlayerId: performer.id,
    publicReasons: actual.publicReasons,
    requirementMatched: actual.requirementMatched,
    resolvedAtRevision: state.revision + 1,
    sabotageApplied: actual.sabotageApplied,
    selectedItemId,
    stageId: stage.id,
    usedFacts: actual.usedFacts,
  };
  nextState = {
    ...nextState,
    escape: {
      ...normalizeEscapeState(nextState.escape),
      stageRecords: [...normalizeEscapeState(state.escape).stageRecords, record],
    },
  };
  const revealed = revealClues(nextState, scenarioFor(nextState, content), `after_${stage.id}`);
  nextState = revealed.state;
  const stageEventId = context.createId("EVENT", state.eventSequence + prefixEvents.length + 1);
  const triggerParentId = state.players.find(({ role }) => role === "SNITCH")?.snitch
    ?.triggerEventId;
  const stageEvent: EventDraft = {
    audience: "public",
    ...(typeof triggerParentId === "string" ? { causalParentId: triggerParentId } : {}),
    eventId: stageEventId,
    payload: {
      approachId: approach.id,
      branch: actual.branch,
      performerPlayerId: performer.id,
      publicReasons: actual.publicReasons,
      sabotageApplied: actual.sabotageApplied,
      selectedItemId,
      stageId: stage.id,
      usedFacts: actual.usedFacts,
    },
    type: "ESCAPE_STAGE_RESOLVED",
  };
  const events: EventDraft[] = [...prefixEvents, stageEvent, ...revealed.events];
  if (actual.sabotageApplied) {
    events.push({
      audience: "debrief",
      causalParentId: stageEventId,
      payload: { approachId: approach.id, stageId: stage.id },
      type: "SABOTAGE_APPLIED",
    });
  }
  const existingReplay = normalizeEscapeState(beforeResolution.escape).counterfactualReplay;
  const shouldReplay = actual.sabotageApplied || existingReplay !== null;
  const replaySource =
    existingReplay === null
      ? beforeResolution
      : restoreCounterfactualBranch(beforeResolution, existingReplay);
  let counterfactualState: MatchState | null = null;
  let replay = existingReplay;
  if (shouldReplay) {
    if (replaySource.escape.outcome === null) {
      const counterfactual = resolveApproach(replaySource, input, content, {
        suppressCausalTag: "sabotage",
      });
      counterfactualState = counterfactual.ok
        ? counterfactual.state
        : {
            ...replaySource,
            escape: { ...replaySource.escape, outcome: "terminal_failure" },
          };
    } else {
      counterfactualState = replaySource;
    }
    const counterfactualEventId = context.createId(
      "EVENT",
      state.eventSequence + events.length + 1,
    );
    events.push({
      audience: "debrief",
      causalParentId: stageEventId,
      eventId: counterfactualEventId,
      payload: {
        actualOutcome: nextState.escape.outcome,
        counterfactualOutcome: counterfactualState.escape.outcome,
        recordedChoice: input,
      },
      type: "COUNTERFACTUAL_REPLAYED",
    });
    replay = {
      branch: counterfactualBranch(counterfactualState),
      eventIds: [...(existingReplay?.eventIds ?? []), stageEventId, counterfactualEventId],
      replayedChoiceCount: (existingReplay?.replayedChoiceCount ?? 0) + 1,
      replayedFromEventId: existingReplay?.replayedFromEventId ?? stageEventId,
      snapshot: existingReplay?.snapshot ?? counterfactualSnapshot(beforeResolution, stage.id),
    };
    nextState = withCounterfactualReplay(nextState, replay);
  }
  if (nextState.escape.outcome === null && stage.order < 3) {
    const nextStage = scenarioFor(nextState, content).stages.find(
      ({ order }) => order === stage.order + 1,
    );
    if (nextStage === undefined)
      throw new TypeError("Scenario escape stage sequence is incomplete");
    const started = startStageState(
      nextState,
      nextStage,
      scenarioFor(nextState, content),
      context,
      events.length + 1,
    );
    events.push(
      {
        audience: "public",
        payload: { fromPhase: phaseForStage(stage.order), toPhase: phaseForStage(nextStage.order) },
        type: "PHASE_TRANSITIONED",
      },
      ...started.events,
    );
    return finalize(
      state,
      {
        events,
        nextState: started.state,
        outbox: [
          {
            audience: "public",
            key: `stage-result:${stage.id}`,
            payload: {
              chat_id: state.groupChatId,
              parse_mode: "HTML",
              text: renderStageResult(record, started.state),
            },
          },
        ],
        publicReasons: ["ESCAPE_STAGE_RESOLVED", "ESCAPE_STAGE_DISCUSSION_STARTED"],
        usedFacts: actual.usedFacts,
      },
      context,
    );
  }

  const terminalEventId = context.createId("EVENT", state.eventSequence + events.length + 1);
  const result = terminalResult(nextState, counterfactualState, replay, [
    ...(replay?.eventIds ?? [stageEventId]),
    terminalEventId,
  ]);
  events.push({
    audience: "public",
    causalParentId: stageEventId,
    eventId: terminalEventId,
    payload: {
      actualOutcome: result.actualOutcome,
      escapedPlayerIds: nextState.players
        .filter(({ participation }) => participation === "ESCAPED")
        .map(({ id }) => id),
      outcome: result.outcome,
    },
    type: "TERMINAL_OUTCOME_RESOLVED",
  });
  const terminalState: MatchState = {
    ...nextState,
    activeSubphase: null,
    deadlineAt: null,
    escape: { ...normalizeEscapeState(nextState.escape), terminalResult: result },
    phase: "DEBRIEF",
    phaseIteration: 1,
    status: "COMPLETED",
  };
  return finalize(
    state,
    {
      ...(counterfactualState === null || replay === null
        ? {}
        : {
            counterfactualResult: {
              actualOutcome: result.actualOutcome,
              outcome: counterfactualState.escape.outcome ?? "terminal_failure",
              replayedFromEventId: replay.replayedFromEventId,
              sabotageNecessary: result.sabotageNecessary,
            },
          }),
      events,
      nextState: terminalState,
      outbox: [
        {
          audience: "public",
          key: `stage-result:${stage.id}`,
          payload: {
            chat_id: state.groupChatId,
            parse_mode: "HTML",
            text: renderStageResult(record, terminalState),
          },
        },
        {
          audience: "public",
          key: "terminal-outcome",
          payload: {
            chat_id: state.groupChatId,
            parse_mode: "HTML",
            text: renderTerminalResult(terminalState),
          },
        },
      ],
      publicReasons: ["ESCAPE_STAGE_RESOLVED", "TERMINAL_OUTCOME_RESOLVED"],
      usedFacts: actual.usedFacts,
    },
    context,
  );
}

function closeAssignmentVote(
  state: MatchState,
  stage: ScenarioStage,
  content: GameContentBundle,
  context: ResolutionContext,
): AcceptedResolution {
  const escape = normalizeEscapeState(state.escape);
  const approach = stage.approaches.find(({ id }) => id === escape.voting.selectedApproachId);
  if (approach === undefined) throw new TypeError("Selected escape approach disappeared");
  const missing = activeTeam(state)
    .filter(({ id }) => escape.voting.assignmentBallots[id] === undefined)
    .map(({ id }) => id);
  const tracked = trackedMandatoryActions(state, missing, []);
  if (activeTeam(tracked.state).length === 0) {
    const terminal = applyRuleEffects(
      tracked.state,
      scenarioFor(tracked.state, content).terminal.failureEffects,
      {
        content,
        performerPlayerId: tracked.state.hostPlayerId,
        selectedItemId: null,
        stageId: stage.id,
      },
    );
    const terminalEventId = context.createId(
      "EVENT",
      state.eventSequence + tracked.events.length + 1,
    );
    const result = terminalResult(terminal.state, null, null, [terminalEventId]);
    const nextState: MatchState = {
      ...terminal.state,
      activeSubphase: null,
      deadlineAt: null,
      escape: { ...normalizeEscapeState(terminal.state.escape), terminalResult: result },
      phase: "DEBRIEF",
      phaseIteration: 1,
      status: "COMPLETED",
    };
    return finalize(
      state,
      {
        events: [
          ...tracked.events,
          {
            audience: "public",
            eventId: terminalEventId,
            payload: {
              actualOutcome: "terminal_failure",
              outcome: "ordinary_failure",
              reason: "NO_ACTIVE_PERFORMER",
            },
            type: "TERMINAL_OUTCOME_RESOLVED",
          },
        ],
        nextState,
        outbox: [
          {
            audience: "public",
            key: "terminal-no-active-performer",
            payload: {
              chat_id: state.groupChatId,
              parse_mode: "HTML",
              text: renderTerminalResult(nextState),
            },
          },
        ],
        publicReasons: ["NO_ACTIVE_PERFORMER", ...terminal.publicReasons],
      },
      context,
    );
  }
  const choices = Object.values(escape.voting.assignmentBallots).filter((choice) =>
    activeTeam(tracked.state).some(({ id }) => id === choice.performerPlayerId),
  );
  const performer = selectPerformer(tracked.state, choices, content);
  const selectedItemId = selectItem(tracked.state, approach, choices);
  const selectedEvent: EventDraft = {
    audience: "public",
    payload: {
      ballots: escape.voting.assignmentBallots,
      performerPlayerId: performer.id,
      selectedItemId,
      stageId: stage.id,
    },
    type: "ESCAPE_ASSIGNMENT_SELECTED",
  };
  return resolveStage(tracked.state, stage, approach, performer, selectedItemId, content, context, [
    ...tracked.events,
    selectedEvent,
  ]);
}

function castApproachVote(
  state: MatchState,
  command: Extract<T13ActionCommand, { type: "CAST_ESCAPE_APPROACH_VOTE" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const stage = stageForPhase(state, content);
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  if (
    stage === undefined ||
    state.activeSubphase?.kind !== "ESCAPE_APPROACH_VOTE" ||
    actor?.participation !== "ACTIVE" ||
    !state.escape.teamPlayerIds.includes(actor.id)
  ) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const openApproaches = stage.approaches.filter(
    ({ id }) => !state.escape.closedApproachIds.includes(id),
  );
  if (
    !openApproaches.some(({ id }) => id === command.payload.approachId) ||
    !openApproaches.some(({ id }) => id === command.payload.tieBreakApproachId)
  ) {
    return reject(state, "INVALID_ACTION");
  }
  const escape = normalizeEscapeState(state.escape);
  const tracked = trackedMandatoryActions(state, [], [actor.id]);
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: "public",
          payload: { approachId: command.payload.approachId, playerId: actor.id },
          type: "ESCAPE_APPROACH_VOTE_CAST",
        },
      ],
      nextState: {
        ...tracked.state,
        escape: {
          ...normalizeEscapeState(tracked.state.escape),
          voting: {
            ...escape.voting,
            approachBallots: {
              ...escape.voting.approachBallots,
              [actor.id]: command.payload.approachId,
            },
            approachTieBreaks: {
              ...escape.voting.approachTieBreaks,
              [actor.id]: command.payload.tieBreakApproachId,
            },
          },
        },
      },
      publicReasons: ["ESCAPE_APPROACH_VOTE_RECORDED"],
    },
    context,
  );
}

function castAssignmentVote(
  state: MatchState,
  command: Extract<T13ActionCommand, { type: "CAST_ESCAPE_ASSIGNMENT_VOTE" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const stage = stageForPhase(state, content);
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  const subphase = state.activeSubphase;
  if (
    stage === undefined ||
    subphase?.kind !== "ESCAPE_ASSIGNMENT_VOTE" ||
    actor?.participation !== "ACTIVE" ||
    !state.escape.teamPlayerIds.includes(actor.id)
  ) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const approach = stage.approaches.find(({ id }) => id === subphase.approachId);
  const performerIds = activeTeam(state).map(({ id }) => id);
  const item = content.cards.items.find(({ id }) => id === command.payload.selectedItemId);
  const tieItem = content.cards.items.find(
    ({ id }) => id === command.payload.tieBreakSelectedItemId,
  );
  const validItem = (itemId: null | string): boolean =>
    itemId === null ||
    (approach?.allowedItems.includes(itemId) === true &&
      state.escape.inventoryItemIds.includes(itemId));
  if (
    approach === undefined ||
    !performerIds.includes(command.payload.performerPlayerId) ||
    !performerIds.includes(command.payload.tieBreakPerformerPlayerId) ||
    !validItem(command.payload.selectedItemId) ||
    !validItem(command.payload.tieBreakSelectedItemId) ||
    ((item?.usage === "consumable" || tieItem?.usage === "consumable") &&
      !command.payload.consumableConfirmed)
  ) {
    return reject(state, "INVALID_ACTION");
  }
  const choice: EscapeAssignmentChoice = {
    performerPlayerId: command.payload.performerPlayerId,
    selectedItemId: command.payload.selectedItemId,
    tieBreakPerformerPlayerId: command.payload.tieBreakPerformerPlayerId,
    tieBreakSelectedItemId: command.payload.tieBreakSelectedItemId,
  };
  const escape = normalizeEscapeState(state.escape);
  const tracked = trackedMandatoryActions(state, [], [actor.id]);
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: "public",
          payload: { ...choice, playerId: actor.id },
          type: "ESCAPE_ASSIGNMENT_VOTE_CAST",
        },
      ],
      nextState: {
        ...tracked.state,
        escape: {
          ...normalizeEscapeState(tracked.state.escape),
          voting: {
            ...escape.voting,
            assignmentBallots: { ...escape.voting.assignmentBallots, [actor.id]: choice },
          },
        },
      },
      publicReasons: ["ESCAPE_ASSIGNMENT_VOTE_RECORDED"],
    },
    context,
  );
}

function canInvestigate(state: MatchState): boolean {
  const investigation = normalizeEscapeState(state.escape).investigation;
  return (
    state.escape.visibleClueIds.length >= 2 &&
    ["AVAILABLE", "DEFERRED"].includes(investigation.status) &&
    state.activeSubphase?.kind === "ESCAPE_DISCUSSION" &&
    state.phase !== "ESCAPE_STAGE_1"
  );
}

function startInvestigation(
  state: MatchState,
  command: Extract<T13ActionCommand, { type: "START_INVESTIGATION" }>,
  context: ResolutionContext,
): ResolutionResult {
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  if (
    actor?.participation !== "ACTIVE" ||
    !state.escape.teamPlayerIds.includes(actor.id) ||
    !canInvestigate(state) ||
    state.activeSubphase?.kind !== "ESCAPE_DISCUSSION"
  ) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const resumeStageId = state.activeSubphase.stageId;
  const deadlineAt = addSeconds(context.now, DISCUSSION_SECONDS);
  const escape = normalizeEscapeState(state.escape);
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: "public",
          payload: { clueIds: state.escape.visibleClueIds },
          type: "INVESTIGATION_STARTED",
        },
      ],
      nextState: {
        ...state,
        activeSubphase: { deadlineAt, kind: "INVESTIGATION_DISCUSSION", resumeStageId },
        deadlineAt,
        escape: {
          ...escape,
          investigation: { ...emptyInvestigation(), status: "DISCUSSION" },
        },
        phaseIteration: state.phaseIteration + 1,
      },
      publicReasons: ["INVESTIGATION_DISCUSSION_STARTED"],
    },
    context,
  );
}

function deferInvestigation(
  state: MatchState,
  command: Extract<T13ActionCommand, { type: "DEFER_INVESTIGATION" }>,
  context: ResolutionContext,
): ResolutionResult {
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  if (
    actor?.participation !== "ACTIVE" ||
    !state.escape.teamPlayerIds.includes(actor.id) ||
    !canInvestigate(state)
  ) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const escape = normalizeEscapeState(state.escape);
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: "public",
          payload: { attemptConsumed: false },
          type: "INVESTIGATION_DEFERRED",
        },
      ],
      nextState: {
        ...state,
        escape: {
          ...escape,
          investigation: { ...escape.investigation, status: "DEFERRED" },
        },
      },
      publicReasons: ["INVESTIGATION_DEFERRED"],
    },
    context,
  );
}

function beginInvestigationVote(state: MatchState, context: ResolutionContext): AcceptedResolution {
  if (state.activeSubphase?.kind !== "INVESTIGATION_DISCUSSION") {
    throw new TypeError("Investigation discussion is not active");
  }
  const candidates = team(state)
    .filter(({ participation }) => !["DETAINED", "SNITCH_REMOVED"].includes(participation))
    .map(({ id }) => id);
  const deadlineAt = addSeconds(context.now, VOTE_SECONDS);
  const escape = normalizeEscapeState(state.escape);
  return finalize(
    state,
    {
      events: EMPTY,
      nextState: {
        ...state,
        activeSubphase: {
          candidatePlayerIds: candidates,
          deadlineAt,
          kind: "INVESTIGATION_VOTE",
          resumeStageId: state.activeSubphase.resumeStageId,
          round: 1,
        },
        deadlineAt,
        escape: {
          ...escape,
          investigation: {
            ...escape.investigation,
            ballots: {},
            candidatePlayerIds: candidates,
            round: 1,
            status: "VOTING",
          },
        },
      },
      publicReasons: ["INVESTIGATION_VOTE_STARTED"],
    },
    context,
  );
}

function castInvestigationVote(
  state: MatchState,
  command: Extract<T13ActionCommand, { type: "CAST_INVESTIGATION_VOTE" }>,
  context: ResolutionContext,
): ResolutionResult {
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  const subphase = state.activeSubphase;
  if (
    subphase?.kind !== "INVESTIGATION_VOTE" ||
    actor?.participation !== "ACTIVE" ||
    !state.escape.teamPlayerIds.includes(actor.id) ||
    actor.id === command.payload.suspectPlayerId ||
    !subphase.candidatePlayerIds.includes(command.payload.suspectPlayerId)
  ) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const escape = normalizeEscapeState(state.escape);
  const tracked = trackedMandatoryActions(state, [], [actor.id]);
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: "system",
          payload: { changed: escape.investigation.ballots[actor.id] !== undefined },
          type: "INVESTIGATION_VOTE_CAST",
        },
      ],
      nextState: {
        ...tracked.state,
        escape: {
          ...normalizeEscapeState(tracked.state.escape),
          investigation: {
            ...escape.investigation,
            ballots: {
              ...escape.investigation.ballots,
              [actor.id]: command.payload.suspectPlayerId,
            },
          },
        },
      },
      outbox: [
        {
          audience: `player:${actor.id}`,
          key: `investigation-vote-accepted:${actor.id}`,
          payload: {
            chat_id: actor.userId,
            text:
              escape.investigation.ballots[actor.id] === undefined
                ? "Тайный голос принят."
                : "Тайный голос изменён.",
          },
        },
      ],
      publicReasons: ["INVESTIGATION_SECRET_VOTE_RECORDED"],
    },
    context,
  );
}

function tempoLossEffect(): RuleEffect {
  return {
    amount: -1,
    reason: "Верное расследование отняло у команды один темп.",
    type: "tempo_delta",
  };
}

function resolveInvestigationOutcome(
  state: MatchState,
  resultPlayerId: null | string,
  content: GameContentBundle,
  context: ResolutionContext,
  prefixEvents: readonly EventDraft[] = EMPTY,
): AcceptedResolution {
  if (state.activeSubphase?.kind !== "INVESTIGATION_VOTE") {
    throw new TypeError("Investigation vote is not active");
  }
  const escape = normalizeEscapeState(state.escape);
  const scenario = scenarioFor(state, content);
  const suspect = state.players.find(({ id }) => id === resultPlayerId);
  const correct = suspect?.role === "SNITCH";
  let nextState = state;
  let status: EscapeInvestigationState["status"];
  let effects: readonly RuleEffect[];
  if (resultPlayerId === null) {
    status = "NO_VERDICT";
    effects = scenario.investigation.noVerdictEffects;
  } else if (correct) {
    status = "CORRECT";
    effects = [tempoLossEffect()];
    nextState = {
      ...nextState,
      escape: {
        ...nextState.escape,
        inventoryItemIds: nextState.escape.inventoryItemIds.filter(
          (itemId) => itemId !== suspect.cards.itemId,
        ),
        sabotageState: "neutralized",
      },
      players: nextState.players.map((player) =>
        player.id === suspect.id ? { ...player, participation: "SNITCH_REMOVED" } : player,
      ),
    };
  } else {
    status = "FALSE";
    effects = scenario.investigation.falseAccusationEffects;
  }
  const applied = applyRuleEffects(nextState, effects, {
    content,
    performerPlayerId: resultPlayerId ?? state.hostPlayerId,
    selectedItemId: null,
    stageId: state.activeSubphase.resumeStageId,
  });
  const replay = escape.counterfactualReplay;
  let appliedState = applied.state;
  if (replay !== null) {
    let counterfactualState = restoreCounterfactualBranch(state, replay);
    if (correct) {
      counterfactualState = {
        ...counterfactualState,
        escape: {
          ...counterfactualState.escape,
          inventoryItemIds: counterfactualState.escape.inventoryItemIds.filter(
            (itemId) => itemId !== suspect.cards.itemId,
          ),
          sabotageState: "neutralized",
        },
        players: counterfactualState.players.map((player) =>
          player.id === suspect.id ? { ...player, participation: "SNITCH_REMOVED" } : player,
        ),
      };
    }
    const counterfactualApplied = applyRuleEffects(counterfactualState, effects, {
      content,
      performerPlayerId: resultPlayerId ?? state.hostPlayerId,
      selectedItemId: null,
      stageId: state.activeSubphase.resumeStageId,
    });
    appliedState = withCounterfactualReplay(appliedState, {
      ...replay,
      branch: counterfactualBranch(counterfactualApplied.state),
    });
  }
  const deadlineAt = addSeconds(context.now, DISCUSSION_SECONDS);
  const rounds = [
    ...escape.investigation.rounds,
    {
      ballots: escape.investigation.ballots,
      candidatePlayerIds: escape.investigation.candidatePlayerIds,
      round: escape.investigation.round,
    } as const,
  ];
  return finalize(
    state,
    {
      events: [
        ...prefixEvents,
        {
          audience: "public",
          payload: {
            accusation: resultPlayerId,
            correct,
            outcome: status,
            personalVotesDeferredToDebrief: true,
          },
          ...(resultPlayerId === null ? {} : { targetPlayerId: resultPlayerId }),
          type: "INVESTIGATION_RESOLVED",
        },
      ],
      nextState: {
        ...appliedState,
        activeSubphase: {
          deadlineAt,
          kind: "ESCAPE_DISCUSSION",
          stageId: state.activeSubphase.resumeStageId,
        },
        deadlineAt,
        escape: {
          ...normalizeEscapeState(appliedState.escape),
          investigation: {
            ...escape.investigation,
            resultPlayerId,
            rounds,
            status,
          },
        },
      },
      publicReasons: ["INVESTIGATION_RESOLVED", ...applied.publicReasons],
    },
    context,
  );
}

function closeInvestigationVote(
  state: MatchState,
  content: GameContentBundle,
  context: ResolutionContext,
): AcceptedResolution {
  if (state.activeSubphase?.kind !== "INVESTIGATION_VOTE") {
    throw new TypeError("Investigation vote is not active");
  }
  const escape = normalizeEscapeState(state.escape);
  const missing = activeTeam(state)
    .filter(({ id }) => escape.investigation.ballots[id] === undefined)
    .map(({ id }) => id);
  const tracked = trackedMandatoryActions(state, missing, []);
  const tied = leaders(
    escape.investigation.candidatePlayerIds,
    Object.values(escape.investigation.ballots),
  );
  if (tied.length === 1) {
    return resolveInvestigationOutcome(
      tracked.state,
      tied[0] ?? null,
      content,
      context,
      tracked.events,
    );
  }
  if (escape.investigation.round === 2) {
    return resolveInvestigationOutcome(tracked.state, null, content, context, tracked.events);
  }
  const deadlineAt = addSeconds(context.now, VOTE_SECONDS);
  const completedRound = {
    ballots: escape.investigation.ballots,
    candidatePlayerIds: escape.investigation.candidatePlayerIds,
    round: 1 as const,
  };
  return finalize(
    state,
    {
      events: [
        ...tracked.events,
        {
          audience: "public",
          payload: { candidatePlayerIds: tied },
          type: "INVESTIGATION_REVOTE_STARTED",
        },
      ],
      nextState: {
        ...tracked.state,
        activeSubphase: {
          ...state.activeSubphase,
          candidatePlayerIds: tied,
          deadlineAt,
          round: 2,
        },
        deadlineAt,
        escape: {
          ...normalizeEscapeState(tracked.state.escape),
          investigation: {
            ...escape.investigation,
            ballots: {},
            candidatePlayerIds: tied,
            round: 2,
            rounds: [...escape.investigation.rounds, completedRound],
            status: "REVOTING",
          },
        },
      },
      publicReasons: ["INVESTIGATION_REVOTE_STARTED"],
    },
    context,
  );
}

export function resolveT13Action(
  state: MatchState,
  command: T13ActionCommand,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  switch (command.type) {
    case "CAST_ESCAPE_APPROACH_VOTE":
      return castApproachVote(state, command, content, context);
    case "CAST_ESCAPE_ASSIGNMENT_VOTE":
      return castAssignmentVote(state, command, content, context);
    case "START_INVESTIGATION":
      return startInvestigation(state, command, context);
    case "DEFER_INVESTIGATION":
      return deferInvestigation(state, command, context);
    case "CAST_INVESTIGATION_VOTE":
      return castInvestigationVote(state, command, context);
  }
}

export function resolveT13Deadline(
  state: MatchState,
  _input: T13DeadlineInput,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult | null {
  if (state.phase === "TEAM_REVEAL") return startFirstStage(state, content, context);
  const stage = stageForPhase(state, content);
  if (stage === undefined) return null;
  switch (state.activeSubphase?.kind) {
    case "ESCAPE_DISCUSSION":
      return beginApproachVote(state, stage, context);
    case "ESCAPE_APPROACH_VOTE":
      return closeApproachVote(state, stage, content, context);
    case "ESCAPE_ASSIGNMENT_VOTE":
      return closeAssignmentVote(state, stage, content, context);
    case "INVESTIGATION_DISCUSSION":
      return beginInvestigationVote(state, context);
    case "INVESTIGATION_VOTE":
      return closeInvestigationVote(state, content, context);
    default:
      return null;
  }
}

export function buildT13PublicView(
  state: MatchState,
  content: GameContentBundle,
): T13PublicView | null {
  if (
    state.phase !== "TEAM_REVEAL" &&
    state.phase !== "ESCAPE_STAGE_1" &&
    state.phase !== "ESCAPE_STAGE_2" &&
    state.phase !== "ESCAPE_STAGE_3" &&
    state.phase !== "DEBRIEF"
  ) {
    return null;
  }
  const scenario = scenarioFor(state, content);
  const stage = stageForPhase(state, content);
  const escape = normalizeEscapeState(state.escape);
  const voteCount =
    state.activeSubphase?.kind === "ESCAPE_APPROACH_VOTE"
      ? Object.keys(escape.voting.approachBallots).length
      : state.activeSubphase?.kind === "ESCAPE_ASSIGNMENT_VOTE"
        ? Object.keys(escape.voting.assignmentBallots).length
        : state.activeSubphase?.kind === "INVESTIGATION_VOTE"
          ? Object.keys(escape.investigation.ballots).length
          : 0;
  const playerName = (playerId: string): string => {
    const player = state.players.find(({ id }) => id === playerId);
    return player === undefined ? playerId : playerLabel(player);
  };
  const openVotes =
    state.activeSubphase?.kind === "ESCAPE_APPROACH_VOTE"
      ? Object.entries(escape.voting.approachBallots).map(([playerId, approachId]) => ({
          choice: stage?.approaches.find(({ id }) => id === approachId)?.title ?? approachId,
          player: playerName(playerId),
        }))
      : state.activeSubphase?.kind === "ESCAPE_ASSIGNMENT_VOTE"
        ? Object.entries(escape.voting.assignmentBallots).map(([playerId, choice]) => ({
            choice: `${playerName(choice.performerPlayerId)} · ${
              choice.selectedItemId === null
                ? "Без предмета"
                : (content.cards.items.find(({ id }) => id === choice.selectedItemId)?.title ??
                  choice.selectedItemId)
            }`,
            player: playerName(playerId),
          }))
        : [];
  return {
    alarm: escape.alarm,
    deadlineAt: state.deadlineAt,
    inventory: escape.inventoryItemIds.map((id) => ({
      id,
      title: content.cards.items.find((item) => item.id === id)?.title ?? id,
    })),
    investigationStatus: escape.investigation.status,
    openVotes,
    phase: state.phase,
    revealedClues: scenario.snitch.clues
      .filter(({ id }) => escape.visibleClueIds.includes(id))
      .map(({ id, publicText, title }) => ({ id, text: publicText, title })),
    stage:
      stage === undefined
        ? null
        : {
            approaches: stage.approaches.map(
              ({ description, failureEffects, id, requirements, successEffects, title }) => ({
                advantage: successEffects.map(({ reason }) => reason).join(" "),
                description,
                id,
                knownRisk: failureEffects.map(({ reason }) => reason).join(" "),
                requirement: describeExpression(requirements),
                title,
              }),
            ),
            id: stage.id,
            situation: stage.situation,
            title: stage.title,
          },
    team: team(state).map((player) => ({
      id: player.id,
      itemId: player.cards.itemId,
      label: playerLabel(player),
      participation: player.participation,
    })),
    tempo: escape.tempo,
    voteCount,
  };
}

export function buildT13PrivateView(
  state: MatchState,
  actorPlayerId: string,
  content: GameContentBundle,
): T13PrivateView | null {
  const publicView = buildT13PublicView(state, content);
  const actor = state.players.find(({ id }) => id === actorPlayerId);
  if (publicView === null || actor === undefined) return null;
  const availableAction: T13PrivateView["availableAction"] =
    actor.participation !== "ACTIVE" || !state.escape.teamPlayerIds.includes(actor.id)
      ? "NONE"
      : state.activeSubphase?.kind === "ESCAPE_APPROACH_VOTE"
        ? "APPROACH_VOTE"
        : state.activeSubphase?.kind === "ESCAPE_ASSIGNMENT_VOTE"
          ? "ASSIGNMENT_VOTE"
          : state.activeSubphase?.kind === "INVESTIGATION_VOTE"
            ? "INVESTIGATION_VOTE"
            : canInvestigate(state)
              ? "INVESTIGATION_DECISION"
              : "NONE";
  return {
    actorPlayerId,
    availableAction,
    isSnitch: actor.role === "SNITCH",
    publicView,
  };
}

function renderPublicView(view: T13PublicView): string {
  const teamLines = view.team.map(
    ({ label, participation }) =>
      `• ${escapeHtml(label)} — ${escapeHtml(participation.toLowerCase())}`,
  );
  const inventory =
    view.inventory.length === 0
      ? "пуст"
      : view.inventory.map(({ title }) => escapeHtml(title)).join(", ");
  const clues =
    view.revealedClues.length === 0
      ? "нет"
      : view.revealedClues.map(({ title }) => escapeHtml(title)).join(", ");
  const stage =
    view.stage === null
      ? ""
      : `\n\n<b>${escapeHtml(view.stage.title)}</b>\n${escapeHtml(view.stage.situation)}\n${view.stage.approaches
          .map(
            ({ advantage, description, knownRisk, requirement, title }) =>
              `• <b>${escapeHtml(title)}</b>: ${escapeHtml(description)}\n  Требование: ${escapeHtml(requirement)}\n  Преимущество: ${escapeHtml(advantage)}\n  Известный риск: ${escapeHtml(knownRisk)}`,
          )
          .join("\n")}`;
  const deadline = view.deadlineAt === null ? "нет" : escapeHtml(view.deadlineAt);
  const votes =
    view.openVotes.length > 0
      ? `\nОткрытые голоса:\n${view.openVotes
          .map(({ choice, player }) => `• ${escapeHtml(player)} → ${escapeHtml(choice)}`)
          .join("\n")}`
      : view.voteCount > 0
        ? `\nПроголосовало: ${String(view.voteCount)}`
        : "";
  return `<b>Побег · командная панель</b>\n${teamLines.join("\n")}\n\nИнвентарь: ${inventory}\nТемп: ${String(view.tempo)}/2 · Тревога: ${String(view.alarm)}/3\nСледы: ${clues}\nДедлайн: ${deadline}${votes}${stage}`;
}

function renderStageResult(record: EscapeStageRecord, state: MatchState): string {
  const formula = [
    `Подход: ${escapeHtml(record.approachId)}`,
    `Исполнитель: ${escapeHtml(record.performerPlayerId)}`,
    `Предмет: ${record.selectedItemId === null ? "Без предмета" : escapeHtml(record.selectedItemId)}`,
    `Условие: ${record.requirementMatched ? "выполнено" : "не выполнено"}`,
    `Саботажный эффект: ${record.sabotageApplied ? "применён" : "не применён"}`,
  ];
  const states = team(state)
    .map(
      (player) =>
        `${escapeHtml(playerLabel(player))}: ${escapeHtml(player.participation.toLowerCase())}`,
    )
    .join(", ");
  return `<b>Результат этапа · ${record.branch === "success" ? "успех" : "провал"}</b>\n${formula.join("\n")}\nФакты: ${record.usedFacts.map(escapeHtml).join(", ") || "нет"}\n\n${record.publicReasons.map(escapeHtml).join("\n")}\n\nТемп: ${String(state.escape.tempo)}/2 · Тревога: ${String(state.escape.alarm)}/3\nСостояния: ${states}\nСледы: ${state.escape.visibleClueIds.map(escapeHtml).join(", ") || "нет"}`;
}

function renderTerminalResult(state: MatchState): string {
  const result = normalizeEscapeState(state.escape).terminalResult;
  if (result === null) return "<b>Побег завершён</b>";
  const escaped = state.players
    .filter(({ participation }) => participation === "ESCAPED")
    .map(playerLabel);
  return `<b>Побег завершён</b>\nИсход: ${escapeHtml(result.outcome)}\nСбежали: ${escaped.length === 0 ? "никто" : escaped.map(escapeHtml).join(", ")}\nМатч переведён в DEBRIEF; полный разбор будет сформирован на этапе T14.`;
}

function callback(
  state: MatchState,
  actor: MatchPlayerState,
  actionType: CallbackIntent["actionType"],
  payload: Readonly<Record<string, unknown>>,
  ordinal: number,
  context: ResolutionContext,
): CallbackIntent {
  return {
    actionType,
    actorId: actor.userId,
    expectedRevision: state.revision,
    expiresAt: state.deadlineAt ?? addSeconds(context.now, VOTE_SECONDS),
    matchId: state.id,
    payload,
    token: context.createId("CALLBACK", state.revision * 100_000 + ordinal),
  };
}

function keyboardButton(text: string, token: string): Readonly<Record<string, string>> {
  return { callback_data: `t:${token}`, text };
}

export function buildT13PanelIntents(
  state: MatchState,
  content: GameContentBundle,
  context: ResolutionContext,
): Readonly<{ callbacks: readonly CallbackIntent[]; outbox: readonly OutboxIntent[] }> {
  const view = buildT13PublicView(state, content);
  if (view === null) return { callbacks: EMPTY, outbox: EMPTY };
  const callbacks: CallbackIntent[] = [];
  const outbox: OutboxIntent[] = [
    {
      audience: "public",
      dedupeKey: `match:${state.id}:revision:${String(state.revision)}:t13:public-panel`,
      id: context.createId("OUTBOX", state.revision * 100_000),
      payload: {
        _pobeg: { kind: "T13_PUBLIC_PANEL" },
        chat_id: state.groupChatId,
        parse_mode: "HTML",
        text: renderPublicView(view),
      },
      type: "sendMessage",
    },
  ];
  const stage = stageForPhase(state, content);
  let ordinal = 1;
  for (const actor of state.players) {
    const privateView = buildT13PrivateView(state, actor.id, content);
    if (privateView === null) continue;
    outbox.push({
      audience: `player:${actor.id}`,
      dedupeKey: `match:${state.id}:revision:${String(state.revision)}:t13:private-summary:${actor.id}`,
      id: context.createId("OUTBOX", state.revision * 100_000 + ordinal++),
      payload: {
        chat_id: actor.userId,
        parse_mode: "HTML",
        text: renderPublicView(privateView.publicView),
      },
      type: "sendMessage",
    });
    if (privateView.availableAction === "NONE") continue;
    if (privateView.availableAction === "APPROACH_VOTE" && stage !== undefined) {
      const actorCallbacks = stage.approaches
        .filter(({ id }) => !state.escape.closedApproachIds.includes(id))
        .map((approach) => {
          const intent = callback(
            state,
            actor,
            "CAST_ESCAPE_APPROACH_VOTE",
            { approachId: approach.id, tieBreakApproachId: approach.id },
            ordinal++,
            context,
          );
          callbacks.push(intent);
          return keyboardButton(approach.title, intent.token);
        });
      outbox.push({
        audience: `player:${actor.id}`,
        dedupeKey: `match:${state.id}:revision:${String(state.revision)}:t13:approach:${actor.id}`,
        id: context.createId("OUTBOX", state.revision * 100_000 + ordinal++),
        payload: {
          chat_id: actor.userId,
          reply_markup: { inline_keyboard: actorCallbacks.map((button) => [button]) },
          text: "Выберите подход. Голос открыт и может быть обновлён до дедлайна.",
        },
        type: "sendMessage",
      });
      continue;
    }
    if (
      privateView.availableAction === "ASSIGNMENT_VOTE" &&
      stage !== undefined &&
      state.activeSubphase?.kind === "ESCAPE_ASSIGNMENT_VOTE"
    ) {
      const assignmentSubphase = state.activeSubphase;
      const approach = stage.approaches.find(({ id }) => id === assignmentSubphase.approachId);
      if (approach === undefined) continue;
      const current = normalizeEscapeState(state.escape).voting.assignmentBallots[actor.id];
      const defaultPerformer = current?.performerPlayerId ?? activeTeam(state)[0]?.id;
      if (defaultPerformer === undefined) continue;
      const performerButtons = activeTeam(state).map((performer) => {
        const intent = callback(
          state,
          actor,
          "CAST_ESCAPE_ASSIGNMENT_VOTE",
          {
            consumableConfirmed: true,
            performerPlayerId: performer.id,
            selectedItemId: current?.selectedItemId ?? null,
            tieBreakPerformerPlayerId: performer.id,
            tieBreakSelectedItemId: current?.selectedItemId ?? null,
          },
          ordinal++,
          context,
        );
        callbacks.push(intent);
        return keyboardButton(playerLabel(performer), intent.token);
      });
      const itemIds = state.escape.inventoryItemIds.filter((itemId) =>
        approach.allowedItems.includes(itemId),
      );
      const itemChoices: readonly (null | string)[] = [null, ...itemIds].slice(0, 5);
      const itemButtons = itemChoices.map((itemId) => {
        const item = content.cards.items.find(({ id }) => id === itemId);
        const intent = callback(
          state,
          actor,
          "CAST_ESCAPE_ASSIGNMENT_VOTE",
          {
            consumableConfirmed: item?.usage === "consumable" || itemId === null,
            performerPlayerId: defaultPerformer,
            selectedItemId: itemId,
            tieBreakPerformerPlayerId: defaultPerformer,
            tieBreakSelectedItemId: itemId,
          },
          ordinal++,
          context,
        );
        callbacks.push(intent);
        return keyboardButton(
          itemId === null
            ? "Без предмета"
            : `${item?.title ?? itemId}${item?.usage === "consumable" ? " · расход" : ""}`,
          intent.token,
        );
      });
      for (const [suffix, text, buttons] of [
        ["performer", "Выберите исполнителя.", performerButtons],
        [
          "item",
          "Выберите один совместимый предмет. Нажатие расходуемого предмета подтверждает расход.",
          itemButtons,
        ],
      ] as const) {
        outbox.push({
          audience: `player:${actor.id}`,
          dedupeKey: `match:${state.id}:revision:${String(state.revision)}:t13:assignment:${suffix}:${actor.id}`,
          id: context.createId("OUTBOX", state.revision * 100_000 + ordinal++),
          payload: {
            chat_id: actor.userId,
            reply_markup: { inline_keyboard: buttons.map((button) => [button]) },
            text,
          },
          type: "sendMessage",
        });
      }
      continue;
    }
    if (privateView.availableAction === "INVESTIGATION_DECISION") {
      const start = callback(
        state,
        actor,
        "START_INVESTIGATION",
        { confirmed: true },
        ordinal++,
        context,
      );
      const defer = callback(state, actor, "DEFER_INVESTIGATION", {}, ordinal++, context);
      callbacks.push(start, defer);
      outbox.push({
        audience: `player:${actor.id}`,
        dedupeKey: `match:${state.id}:revision:${String(state.revision)}:t13:investigation-choice:${actor.id}`,
        id: context.createId("OUTBOX", state.revision * 100_000 + ordinal++),
        payload: {
          chat_id: actor.userId,
          reply_markup: {
            inline_keyboard: [
              [keyboardButton("Начать расследование", start.token)],
              [keyboardButton("Продолжить побег", defer.token)],
            ],
          },
          text: "Открыты два независимых следа. Запуск расследования необратим и расходует единственную попытку после голосования.",
        },
        type: "sendMessage",
      });
      continue;
    }
    if (
      privateView.availableAction === "INVESTIGATION_VOTE" &&
      state.activeSubphase?.kind === "INVESTIGATION_VOTE"
    ) {
      const buttons = state.activeSubphase.candidatePlayerIds
        .filter((playerId) => playerId !== actor.id)
        .map((playerId) => {
          const suspect = state.players.find(({ id }) => id === playerId);
          const intent = callback(
            state,
            actor,
            "CAST_INVESTIGATION_VOTE",
            { suspectPlayerId: playerId },
            ordinal++,
            context,
          );
          callbacks.push(intent);
          return keyboardButton(
            suspect === undefined ? playerId : playerLabel(suspect),
            intent.token,
          );
        });
      outbox.push({
        audience: `player:${actor.id}`,
        dedupeKey: `match:${state.id}:revision:${String(state.revision)}:t13:investigation-vote:${actor.id}`,
        id: context.createId("OUTBOX", state.revision * 100_000 + ordinal++),
        payload: {
          chat_id: actor.userId,
          reply_markup: { inline_keyboard: buttons.map((button) => [button]) },
          text: "Тайно выберите подозреваемого. Голос за себя недоступен; голос можно изменить до дедлайна.",
        },
        type: "sendMessage",
      });
    }
  }
  return { callbacks, outbox };
}

export function appendT13Panels(
  resolution: ResolutionResult,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  if (!resolution.ok) return resolution;
  const panels = buildT13PanelIntents(resolution.state, content, context);
  if (panels.outbox.length === 0) return resolution;
  return deepFreeze({
    ...resolution,
    callbackIntents: [...(resolution.callbackIntents ?? []), ...panels.callbacks],
    outboxIntents: [...resolution.outboxIntents, ...panels.outbox],
  });
}
