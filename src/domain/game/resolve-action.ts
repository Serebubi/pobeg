import type { GameContentBundle } from "../../application/content/content-bundle.js";
import type {
  ActionCommand,
  AcceptedResolution,
  AdvancePhaseCommand,
  GameEvent,
  MatchPlayerState,
  MatchState,
  OutboxIntent,
  RejectedResolution,
  ResolutionContext,
  ResolutionErrorCode,
  ResolutionResult,
  ScheduledJobIntent,
  T09ActionCommand,
} from "./contracts.js";
import { deepFreeze } from "./immutable.js";
import {
  getNextPhase,
  getPhaseDurationSeconds,
  isMatchPhase,
  type MatchPhase,
} from "./match-phase.js";
import { resolveT09Action, resolveT09Deadline } from "./t09-gameplay.js";
import {
  appendT10PanelsToResolution,
  resolveT10Action,
  settleDiscussionDeals,
  type T10DiscussionSettlement,
} from "./t10-gameplay.js";
import {
  appendT11RecoveryIntents,
  beginExclusion,
  resolveT11Action,
  resolveT11Deadline,
  trackMandatoryAction,
  type ExclusionPhase,
} from "./t11-gameplay.js";
import { appendT12Lifecycle, resolveT12Action } from "./t12-gameplay.js";
import { appendT13Panels, resolveT13Action, resolveT13Deadline } from "./t13-gameplay.js";

const EMPTY_RESULT_LIST = Object.freeze([]) as readonly never[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isValidInstant(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !Number.isNaN(Date.parse(value));
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
  );
}

function hasCommandEnvelope(value: Record<string, unknown>): boolean {
  return (
    Object.keys(value).length === 7 &&
    ["actionId", "actorId", "expectedRevision", "issuedAt", "matchId", "payload", "type"].every(
      (key) => Object.hasOwn(value, key),
    ) &&
    isUuid(value["actionId"]) &&
    typeof value["actorId"] === "string" &&
    value["actorId"].length > 0 &&
    isFiniteInteger(value["expectedRevision"]) &&
    value["expectedRevision"] >= 0 &&
    isValidInstant(value["issuedAt"]) &&
    isUuid(value["matchId"]) &&
    typeof value["type"] === "string" &&
    isRecord(value["payload"])
  );
}

function isActionCommand(value: unknown): value is ActionCommand {
  if (!isRecord(value) || !hasCommandEnvelope(value)) {
    return false;
  }

  const payload = value["payload"];
  if (!isRecord(payload)) {
    return false;
  }

  if (value["type"] === "START_READY_CHECK") {
    return Object.keys(payload).length === 0;
  }

  if (value["type"] === "ADVANCE_PHASE") {
    return (
      Object.keys(payload).length === 2 &&
      isMatchPhase(payload["phase"]) &&
      (payload["resolution"] === "STUBBED_DECISIONS" ||
        payload["resolution"] === "READY_CHECK_FAILED")
    );
  }

  if (value["type"] === "LETTER_INTERFERENCE") {
    return (
      Object.keys(payload).length === 1 &&
      ["ALTER", "DELAY", "DOUBT", "PASS"].includes(String(payload["choice"]))
    );
  }

  if (value["type"] === "LETTER_CHIEF_DECISION") {
    const decision = payload["decision"];
    const recipient = payload["recipientPlayerId"];
    return (
      (Object.keys(payload).length === 1 || Object.keys(payload).length === 2) &&
      ["DELAY", "FORWARD", "PUBLISH"].includes(String(decision)) &&
      (recipient === undefined || (typeof recipient === "string" && recipient.length > 0)) &&
      (decision === "FORWARD" ? typeof recipient === "string" : recipient === undefined)
    );
  }

  if (value["type"] === "PUBLISH_LETTER_COPY") {
    return (
      Object.keys(payload).length === 1 &&
      typeof payload["letterId"] === "string" &&
      payload["letterId"].length > 0
    );
  }

  if (value["type"] === "START_PRESSURE") {
    return (
      Object.keys(payload).length === 1 &&
      typeof payload["targetPlayerId"] === "string" &&
      payload["targetPlayerId"].length > 0
    );
  }

  if (value["type"] === "RESOLVE_PRESSURE") {
    return (
      Object.keys(payload).length === 1 &&
      (payload["reveal"] === "ITEM" || payload["reveal"] === "TASK")
    );
  }

  if (value["type"] === "START_RIOT") {
    return Object.keys(payload).length === 0;
  }

  if (value["type"] === "CAST_RIOT_VOTE") {
    return (
      Object.keys(payload).length === 1 &&
      ["ABSTAIN", "NO", "YES"].includes(String(payload["vote"]))
    );
  }

  if (value["type"] === "SHOW_ITEM") {
    return (
      Object.keys(payload).length === 1 &&
      typeof payload["recipientPlayerId"] === "string" &&
      payload["recipientPlayerId"].length > 0
    );
  }

  if (value["type"] === "OFFER_DEAL") {
    return (
      Object.keys(payload).length === 2 &&
      typeof payload["partnerPlayerId"] === "string" &&
      payload["partnerPlayerId"].length > 0 &&
      typeof payload["promisedItemId"] === "string" &&
      payload["promisedItemId"].length > 0
    );
  }

  if (value["type"] === "CONFIRM_DEAL") {
    return (
      Object.keys(payload).length === 2 &&
      typeof payload["dealId"] === "string" &&
      payload["dealId"].length > 0 &&
      typeof payload["promisedItemId"] === "string" &&
      payload["promisedItemId"].length > 0
    );
  }

  if (value["type"] === "CAST_EXCLUSION_VOTE" || value["type"] === "RESOLVE_EXCLUSION_TIE") {
    return (
      Object.keys(payload).length === 1 &&
      typeof payload["candidatePlayerId"] === "string" &&
      payload["candidatePlayerId"].length > 0
    );
  }

  if (value["type"] === "CONFIRM_RETURN" || value["type"] === "EXTEND_DEADLINE") {
    return Object.keys(payload).length === 0;
  }

  if (
    value["type"] === "ENTER_PENALTY_RELAY" ||
    value["type"] === "EXIT_PENALTY_RELAY" ||
    value["type"] === "START_PENALTY_PROPOSAL" ||
    value["type"] === "START_PENALTY_REPLY"
  ) {
    return Object.keys(payload).length === 0;
  }

  if (
    value["type"] === "SEND_PENALTY_RELAY" ||
    value["type"] === "PROPOSE_PENALTY_LETTER" ||
    value["type"] === "SEND_PENALTY_REPLY"
  ) {
    return (
      Object.keys(payload).length === 1 &&
      typeof payload["text"] === "string" &&
      payload["text"].trim().length > 0
    );
  }

  if (value["type"] === "VOTE_PENALTY_LETTER") {
    return (
      Object.keys(payload).length === 1 &&
      typeof payload["proposalId"] === "string" &&
      payload["proposalId"].length > 0
    );
  }

  if (value["type"] === "PUBLISH_PENALTY_LETTER") {
    return (
      Object.keys(payload).length === 1 &&
      (payload["attribution"] === "ANONYMOUS" || payload["attribution"] === "SIGNED")
    );
  }

  if (value["type"] === "CAST_ESCAPE_APPROACH_VOTE") {
    return (
      Object.keys(payload).length === 2 &&
      typeof payload["approachId"] === "string" &&
      payload["approachId"].length > 0 &&
      typeof payload["tieBreakApproachId"] === "string" &&
      payload["tieBreakApproachId"].length > 0
    );
  }

  if (value["type"] === "CAST_ESCAPE_ASSIGNMENT_VOTE") {
    return (
      Object.keys(payload).length === 5 &&
      typeof payload["consumableConfirmed"] === "boolean" &&
      typeof payload["performerPlayerId"] === "string" &&
      payload["performerPlayerId"].length > 0 &&
      (payload["selectedItemId"] === null ||
        (typeof payload["selectedItemId"] === "string" && payload["selectedItemId"].length > 0)) &&
      typeof payload["tieBreakPerformerPlayerId"] === "string" &&
      payload["tieBreakPerformerPlayerId"].length > 0 &&
      (payload["tieBreakSelectedItemId"] === null ||
        (typeof payload["tieBreakSelectedItemId"] === "string" &&
          payload["tieBreakSelectedItemId"].length > 0))
    );
  }

  if (value["type"] === "START_INVESTIGATION") {
    return Object.keys(payload).length === 1 && payload["confirmed"] === true;
  }

  if (value["type"] === "DEFER_INVESTIGATION") {
    return Object.keys(payload).length === 0;
  }

  if (value["type"] === "CAST_INVESTIGATION_VOTE") {
    return (
      Object.keys(payload).length === 1 &&
      typeof payload["suspectPlayerId"] === "string" &&
      payload["suspectPlayerId"].length > 0
    );
  }

  return false;
}

function reject(state: MatchState, code: ResolutionErrorCode): RejectedResolution {
  return deepFreeze({
    code,
    events: EMPTY_RESULT_LIST,
    jobs: EMPTY_RESULT_LIST,
    ok: false,
    outboxIntents: EMPTY_RESULT_LIST,
    publicReasons: EMPTY_RESULT_LIST,
    state,
    usedFacts: EMPTY_RESULT_LIST,
  });
}

function assertContext(context: ResolutionContext): void {
  if (!isValidInstant(context.now)) {
    throw new TypeError("ResolutionContext.now must be a valid instant");
  }

  if (typeof context.createId !== "function") {
    throw new TypeError("ResolutionContext.createId must be a function");
  }
}

function assertContentIdentity(state: MatchState, content: GameContentBundle): void {
  if (
    state.bundleVersion !== content.bundleVersion ||
    state.contentHash !== content.contentHash ||
    state.rulesVersion !== content.rulesVersion ||
    state.schemaVersion !== content.schemaVersion ||
    !content.scenarios.scenarios.some((scenario) => scenario.id === state.scenarioId)
  ) {
    throw new TypeError("Match state does not belong to the supplied content bundle");
  }
}

function getActorPlayer(state: MatchState, actorId: string): MatchPlayerState | undefined {
  return state.players.find((player) => player.userId === actorId);
}

function deadlineForPhase(phase: MatchPhase, seatCount: number, now: string): null | string {
  const durationSeconds = getPhaseDurationSeconds(phase, seatCount);
  if (durationSeconds === null) {
    return null;
  }

  return new Date(Date.parse(now) + durationSeconds * 1000).toISOString();
}

function nextExclusionSlots(state: MatchState): number {
  if (
    state.phase === "EXCLUSION_1" ||
    state.phase === "EXCLUSION_2" ||
    state.phase === "FINAL_EXCLUSION"
  ) {
    return Math.max(0, state.remainingExclusionSlots - 1);
  }

  return state.remainingExclusionSlots;
}

function escapeStageForPhase(phase: MatchPhase): 0 | 1 | 2 | 3 {
  switch (phase) {
    case "ESCAPE_STAGE_1":
      return 1;
    case "ESCAPE_STAGE_2":
      return 2;
    case "ESCAPE_STAGE_3":
      return 3;
    default:
      return 0;
  }
}

function makeJob(
  state: MatchState,
  phase: MatchPhase,
  revision: number,
  deadlineAt: null | string,
  context: ResolutionContext,
): readonly ScheduledJobIntent[] {
  if (deadlineAt === null) {
    return EMPTY_RESULT_LIST;
  }

  const id = context.createId("JOB", revision);
  if (id.length === 0) {
    throw new TypeError("ResolutionContext.createId returned an empty job ID");
  }

  return [
    {
      expectedRevision: revision,
      id,
      matchId: state.id,
      phase,
      runAt: deadlineAt,
      type: "PHASE_DEADLINE",
    },
  ];
}

function makeEvent(
  previousState: MatchState,
  nextState: MatchState,
  actorPlayerId: string | undefined,
  context: ResolutionContext,
  trigger: "PHASE_DEADLINE" | "READY_CHECK_FAILED" | "START_READY_CHECK" | "STUBBED_DECISIONS",
  type: GameEvent["type"] = "PHASE_TRANSITIONED",
): GameEvent {
  const eventId = context.createId("EVENT", nextState.eventSequence);
  if (eventId.length === 0) {
    throw new TypeError("ResolutionContext.createId returned an empty event ID");
  }

  return {
    ...(actorPlayerId === undefined ? {} : { actorPlayerId }),
    audience: "public",
    eventId,
    matchId: nextState.id,
    occurredAt: context.now,
    payload: {
      fromPhase: previousState.phase,
      toPhase: nextState.phase,
      trigger,
    },
    revision: nextState.revision,
    sequence: nextState.eventSequence,
    type,
  };
}

function accept(
  previousState: MatchState,
  nextState: MatchState,
  actorPlayerId: string | undefined,
  context: ResolutionContext,
  publicReason: string,
  trigger: "PHASE_DEADLINE" | "READY_CHECK_FAILED" | "START_READY_CHECK" | "STUBBED_DECISIONS",
  eventType?: GameEvent["type"],
  settlement?: T10DiscussionSettlement,
): AcceptedResolution {
  const settlementEvents = (settlement?.events ?? []).map((draft, index): GameEvent => {
    const sequence = previousState.eventSequence + index + 1;
    return {
      ...(draft.actorPlayerId === undefined ? {} : { actorPlayerId: draft.actorPlayerId }),
      audience: draft.audience,
      eventId: context.createId("EVENT", sequence),
      matchId: previousState.id,
      occurredAt: context.now,
      payload: draft.payload,
      revision: nextState.revision,
      sequence,
      ...(draft.targetPlayerId === undefined ? {} : { targetPlayerId: draft.targetPlayerId }),
      type: draft.type,
    };
  });
  const event = makeEvent(previousState, nextState, actorPlayerId, context, trigger, eventType);
  const jobs =
    nextState.phase === null
      ? EMPTY_RESULT_LIST
      : makeJob(nextState, nextState.phase, nextState.revision, nextState.deadlineAt, context);

  const outboxIntents = (settlement?.outbox ?? []).map((draft, index): OutboxIntent => ({
    audience: draft.audience,
    dedupeKey: `match:${nextState.id}:revision:${String(nextState.revision)}:t10-deadline:${draft.key}`,
    id: context.createId("OUTBOX", nextState.revision * 1_000 + index),
    payload: draft.payload,
    type: draft.type ?? "sendMessage",
  }));
  return deepFreeze({
    code: "APPLIED",
    events: [...settlementEvents, event],
    jobs,
    ok: true,
    outboxIntents,
    publicReasons: [...(settlement?.publicReasons ?? []), publicReason],
    state: nextState,
    usedFacts: EMPTY_RESULT_LIST,
  });
}

function startReadyCheck(
  state: MatchState,
  actorPlayerId: string,
  context: ResolutionContext,
): AcceptedResolution {
  const revision = state.revision + 1;
  const phase: MatchPhase = "READY_CHECK";
  const nextState: MatchState = deepFreeze({
    ...state,
    activeSubphase: null,
    deadlineAt: deadlineForPhase(phase, state.seatCount, context.now),
    eventSequence: state.eventSequence + 1,
    phase,
    phaseIteration: 1,
    revision,
  });

  return accept(
    state,
    nextState,
    actorPlayerId,
    context,
    "READY_CHECK_STARTED",
    "START_READY_CHECK",
  );
}

function failReadyCheck(
  state: MatchState,
  actorPlayerId: string | undefined,
  context: ResolutionContext,
  trigger: "PHASE_DEADLINE" | "READY_CHECK_FAILED" = "READY_CHECK_FAILED",
): AcceptedResolution {
  const nextState: MatchState = deepFreeze({
    ...state,
    activeSubphase: null,
    deadlineAt: null,
    eventSequence: state.eventSequence + 1,
    phase: null,
    phaseIteration: 0,
    nextRevealAt: null,
    revision: state.revision + 1,
    status: "LOBBY",
  });

  return accept(
    state,
    nextState,
    actorPlayerId,
    context,
    "READY_CHECK_FAILED",
    trigger,
    "READY_CHECK_FAILED",
  );
}

function advancePhase(
  state: MatchState,
  command: AdvancePhaseCommand,
  actorPlayerId: string | undefined,
  context: ResolutionContext,
  content: GameContentBundle,
  trigger: "PHASE_DEADLINE" | "STUBBED_DECISIONS" = "STUBBED_DECISIONS",
): AcceptedResolution | RejectedResolution {
  if (state.phase === null || command.payload.phase !== state.phase) {
    return reject(state, "STALE_ACTION");
  }

  if (command.payload.resolution === "READY_CHECK_FAILED") {
    return state.phase === "READY_CHECK"
      ? failReadyCheck(state, actorPlayerId, context)
      : reject(state, "STALE_ACTION");
  }

  const settlement = settleDiscussionDeals(state, content);
  const settledState = settlement.nextState;
  const phase = getNextPhase(state.phase);
  if (phase === null) {
    return reject(state, "STALE_ACTION");
  }
  if (phase === "EXCLUSION_1" || phase === "EXCLUSION_2" || phase === "FINAL_EXCLUSION") {
    return beginExclusion(
      state,
      settledState,
      phase satisfies ExclusionPhase,
      settlement,
      content,
      context,
    );
  }
  if (
    state.phase === "EXCLUSION_1" ||
    state.phase === "EXCLUSION_2" ||
    state.phase === "FINAL_EXCLUSION"
  ) {
    return reject(state, "STALE_ACTION");
  }

  const revision = state.revision + 1;
  const currentStage = escapeStageForPhase(phase);
  const nextState = deepFreeze({
    ...settledState,
    activeSubphase: null,
    deadlineAt: deadlineForPhase(phase, state.seatCount, context.now),
    escape:
      currentStage === 0
        ? settledState.escape
        : {
            ...settledState.escape,
            currentStage,
          },
    eventSequence: state.eventSequence + settlement.events.length + 1,
    phase,
    phaseIteration: 1,
    nextRevealAt: null,
    remainingExclusionSlots: nextExclusionSlots(state),
    revision,
    status:
      phase === "DEBRIEF" ? "COMPLETED" : state.phase === "READY_CHECK" ? "ACTIVE" : state.status,
  });

  return accept(
    state,
    nextState,
    actorPlayerId,
    context,
    "PHASE_ADVANCED",
    trigger,
    undefined,
    settlement,
  );
}

export interface DeadlineResolutionInput {
  readonly expectedRevision: number;
  readonly matchId: string;
  readonly phase: MatchPhase;
  readonly type?: ScheduledJobIntent["type"];
}

function resolveDeadlineCore(
  state: MatchState,
  input: DeadlineResolutionInput,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  assertContext(context);
  assertContentIdentity(state, content);

  if (
    input.matchId !== state.id ||
    input.expectedRevision !== state.revision ||
    input.phase !== state.phase
  ) {
    return reject(state, "STALE_ACTION");
  }

  const t11Result = resolveT11Deadline(
    state,
    { type: input.type ?? "PHASE_DEADLINE" },
    content,
    context,
  );
  if (t11Result !== null) {
    return appendT11RecoveryIntents(t11Result, context);
  }

  const t13Result = resolveT13Deadline(
    state,
    { type: input.type ?? "PHASE_DEADLINE" },
    content,
    context,
  );
  if (t13Result !== null) return t13Result;

  let t09Result = resolveT09Deadline(
    state,
    { type: input.type ?? "PHASE_DEADLINE" },
    content,
    context,
  );
  if (t09Result !== null) {
    const missedPlayerIds: string[] = [];
    if (input.type === "PRESSURE_DEADLINE" && state.activeSubphase?.kind === "PRESSURE") {
      missedPlayerIds.push(state.activeSubphase.targetPlayerId);
    } else if (input.type === "RIOT_VOTE_DEADLINE" && state.activeSubphase?.kind === "RIOT_VOTE") {
      const voteId = state.activeSubphase.voteId;
      const vote = state.votes.find(
        (candidate) => candidate.kind === "RIOT" && candidate.id === voteId,
      );
      missedPlayerIds.push(
        ...state.players
          .filter(
            (player) =>
              player.participation === "ACTIVE" &&
              (vote?.kind !== "RIOT" || vote.ballots[player.id] === undefined),
          )
          .map(({ id }) => id),
      );
    } else if (
      (state.phase === "LETTER_1_CHIEF" || state.phase === "LETTER_2_CHIEF") &&
      state.leaderPlayerId !== null
    ) {
      missedPlayerIds.push(state.leaderPlayerId);
    }
    t09Result = trackMandatoryAction(t09Result, missedPlayerIds, [], context);
    return appendT11RecoveryIntents(
      appendT10PanelsToResolution(t09Result, content, context),
      context,
    );
  }

  if (state.phase === "READY_CHECK") {
    return appendT11RecoveryIntents(
      failReadyCheck(state, undefined, context, "PHASE_DEADLINE"),
      context,
    );
  }

  return appendT11RecoveryIntents(
    advancePhase(
      state,
      {
        actionId: "00000000-0000-4000-8000-000000000000",
        actorId: "system",
        expectedRevision: input.expectedRevision,
        issuedAt: context.now,
        matchId: input.matchId,
        payload: { phase: input.phase, resolution: "STUBBED_DECISIONS" },
        type: "ADVANCE_PHASE",
      },
      undefined,
      context,
      content,
      "PHASE_DEADLINE",
    ),
    context,
  );
}

function successfulT09PlayerIds(state: MatchState, command: T09ActionCommand): readonly string[] {
  if (
    command.type !== "RESOLVE_PRESSURE" &&
    command.type !== "LETTER_CHIEF_DECISION" &&
    command.type !== "CAST_RIOT_VOTE"
  ) {
    return [];
  }
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  return actor === undefined ? [] : [actor.id];
}

function resolveActionCore(
  state: MatchState,
  commandValue: unknown,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  assertContext(context);
  assertContentIdentity(state, content);

  if (!isActionCommand(commandValue)) {
    return reject(state, "INVALID_ACTION");
  }

  const command = commandValue;
  if (command.matchId !== state.id || command.expectedRevision !== state.revision) {
    return reject(state, "STALE_ACTION");
  }

  const actorPlayer = getActorPlayer(state, command.actorId);
  if (command.type !== "START_READY_CHECK" && command.type !== "ADVANCE_PHASE") {
    if (actorPlayer === undefined) {
      return reject(state, "FORBIDDEN_ACTION");
    }
    switch (command.type) {
      case "SHOW_ITEM":
      case "OFFER_DEAL":
      case "CONFIRM_DEAL":
        return appendT11RecoveryIntents(
          resolveT10Action(state, command, content, context),
          context,
        );
      case "CAST_EXCLUSION_VOTE":
      case "RESOLVE_EXCLUSION_TIE":
      case "CONFIRM_RETURN":
      case "EXTEND_DEADLINE":
        return appendT11RecoveryIntents(
          resolveT11Action(state, command, content, context),
          context,
        );
      case "ENTER_PENALTY_RELAY":
      case "EXIT_PENALTY_RELAY":
      case "SEND_PENALTY_RELAY":
      case "START_PENALTY_PROPOSAL":
      case "PROPOSE_PENALTY_LETTER":
      case "VOTE_PENALTY_LETTER":
      case "PUBLISH_PENALTY_LETTER":
      case "START_PENALTY_REPLY":
      case "SEND_PENALTY_REPLY":
        return resolveT12Action(state, command, content, context);
      case "CAST_ESCAPE_APPROACH_VOTE":
      case "CAST_ESCAPE_ASSIGNMENT_VOTE":
      case "START_INVESTIGATION":
      case "DEFER_INVESTIGATION":
      case "CAST_INVESTIGATION_VOTE":
        return resolveT13Action(state, command, content, context);
      default:
        return appendT11RecoveryIntents(
          appendT10PanelsToResolution(
            trackMandatoryAction(
              resolveT09Action(state, command, content, context),
              [],
              successfulT09PlayerIds(state, command),
              context,
            ),
            content,
            context,
          ),
          context,
        );
    }
  }
  if (actorPlayer?.id !== state.hostPlayerId) {
    return reject(state, "FORBIDDEN_ACTION");
  }

  if (command.type === "START_READY_CHECK") {
    if (state.status !== "LOBBY" || state.phase !== null) {
      return reject(state, "STALE_ACTION");
    }

    return startReadyCheck(state, actorPlayer.id, context);
  }

  return advancePhase(state, command, actorPlayer.id, context, content);
}

export function resolveDeadline(
  state: MatchState,
  input: DeadlineResolutionInput,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  return appendT13Panels(
    appendT12Lifecycle(
      state,
      resolveDeadlineCore(state, input, content, context),
      content,
      context,
    ),
    content,
    context,
  );
}

export function resolveAction(
  state: MatchState,
  commandValue: unknown,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  return appendT13Panels(
    appendT12Lifecycle(
      state,
      resolveActionCore(state, commandValue, content, context),
      content,
      context,
    ),
    content,
    context,
  );
}
