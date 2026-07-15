import type { GameContentBundle } from "../../application/content/content-bundle.js";
import type {
  AcceptedResolution,
  CallbackIntent,
  GameEvent,
  MatchExclusionVoteState,
  MatchPlayerState,
  MatchState,
  OutboxIntent,
  RejectedResolution,
  ResolutionContext,
  ResolutionResult,
  ScheduledJobIntent,
  T11ActionCommand,
} from "./contracts.js";
import { deepFreeze } from "./immutable.js";
import { getPhaseDurationSeconds } from "./match-phase.js";
import { enterInterference, selectLeaderPlayerId } from "./t09-gameplay.js";
import type { T10DiscussionSettlement } from "./t10-gameplay.js";

export type ExclusionPhase = "EXCLUSION_1" | "EXCLUSION_2" | "FINAL_EXCLUSION";

interface EventDraft {
  readonly actorPlayerId?: string;
  readonly audience: GameEvent["audience"];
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

interface CallbackDraft {
  readonly actionType: CallbackIntent["actionType"];
  readonly actorId: string;
  readonly expiresAt: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

interface ResolutionDraft {
  readonly callbacks?: readonly CallbackDraft[];
  readonly events: readonly EventDraft[];
  readonly nextState: MatchState;
  readonly outbox?: readonly OutboxDraft[];
  readonly publicReasons: readonly string[];
}

interface TrackingDraft {
  readonly events: readonly EventDraft[];
  readonly outbox: readonly OutboxDraft[];
  readonly state: MatchState;
}

const EMPTY = Object.freeze([]) as readonly never[];
const EXCLUSION_PHASES = Object.freeze(["EXCLUSION_1", "EXCLUSION_2", "FINAL_EXCLUSION"] as const);

function addSeconds(instant: string, seconds: number): string {
  return new Date(Date.parse(instant) + seconds * 1_000).toISOString();
}

function playerLabel(player: MatchPlayerState): string {
  return `Игрок ${String(player.seat)}`;
}

function activePlayers(state: MatchState): readonly MatchPlayerState[] {
  return state.players.filter(({ participation }) => participation === "ACTIVE");
}

function isExclusionPhase(phase: MatchState["phase"]): phase is ExclusionPhase {
  return EXCLUSION_PHASES.includes(phase as ExclusionPhase);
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

function statusRanks(content: GameContentBundle): ReadonlyMap<string, number> {
  return new Map(content.cards.statuses.map(({ id, rank }) => [id, rank]));
}

function lowestStatusPlayer(
  state: MatchState,
  playerIds: readonly string[],
  content: GameContentBundle,
): MatchPlayerState {
  const allowed = new Set(playerIds);
  const ranks = statusRanks(content);
  const [selected] = activePlayers(state)
    .filter(({ id }) => allowed.has(id))
    .sort((left, right) => {
      const difference =
        (ranks.get(left.cards.statusId ?? "") ?? Number.MAX_SAFE_INTEGER) -
        (ranks.get(right.cards.statusId ?? "") ?? Number.MAX_SAFE_INTEGER);
      return difference === 0 ? left.seat - right.seat : difference;
    });
  if (selected === undefined) throw new TypeError("Tie-break has no active candidate");
  return selected;
}

function pendingPlayers(
  state: MatchState,
  content: GameContentBundle,
): readonly MatchPlayerState[] {
  const ranks = statusRanks(content);
  return activePlayers(state)
    .filter(({ pendingAutoExclusion }) => pendingAutoExclusion)
    .sort((left, right) => {
      const misses = right.consecutiveMisses - left.consecutiveMisses;
      if (misses !== 0) return misses;
      const status =
        (ranks.get(left.cards.statusId ?? "") ?? Number.MAX_SAFE_INTEGER) -
        (ranks.get(right.cards.statusId ?? "") ?? Number.MAX_SAFE_INTEGER);
      return status === 0 ? left.seat - right.seat : status;
    });
}

function currentExclusionVote(state: MatchState): MatchExclusionVoteState | undefined {
  return [...state.votes]
    .reverse()
    .find(
      (vote): vote is MatchExclusionVoteState =>
        vote.kind === "EXCLUSION" && vote.phase === state.phase && vote.status !== "RESOLVED",
    );
}

function replaceVote(
  state: MatchState,
  vote: MatchExclusionVoteState,
): readonly MatchState["votes"][number][] {
  return state.votes.map((candidate) => (candidate.id === vote.id ? vote : candidate));
}

function phaseTransition(fromPhase: MatchState["phase"], toPhase: MatchState["phase"]): EventDraft {
  return {
    audience: "public",
    payload: { fromPhase, toPhase, trigger: "PHASE_DEADLINE" },
    type: "PHASE_TRANSITIONED",
  };
}

function replacePlaceholders(
  payload: Readonly<Record<string, unknown>>,
  callbacks: readonly CallbackIntent[],
): Readonly<Record<string, unknown>> {
  const replaced = callbacks.reduce(
    (value, callback, index) =>
      value.replaceAll(`__CALLBACK_${String(index)}__`, `t:${callback.token}`),
    JSON.stringify(payload),
  );
  return JSON.parse(replaced) as Readonly<Record<string, unknown>>;
}

function phaseJobDrafts(state: MatchState): readonly Pick<ScheduledJobIntent, "runAt" | "type">[] {
  if (state.phase === null) return [];
  if (state.nextRevealAt !== null) return [{ runAt: state.nextRevealAt, type: "REVEAL_STEP" }];
  const subphase = state.activeSubphase;
  if (subphase?.kind === "PRESSURE") {
    return [{ runAt: subphase.deadlineAt, type: "PRESSURE_DEADLINE" }];
  }
  if (subphase?.kind === "RIOT_DISCUSSION") {
    return [{ runAt: subphase.deadlineAt, type: "RIOT_DISCUSSION_DEADLINE" }];
  }
  if (subphase?.kind === "RIOT_VOTE") {
    return [{ runAt: subphase.deadlineAt, type: "RIOT_VOTE_DEADLINE" }];
  }
  if (subphase?.kind === "EXCLUSION_ARBITER") {
    return [{ runAt: subphase.deadlineAt, type: "EXCLUSION_ARBITER_DEADLINE" }];
  }
  return state.deadlineAt === null ? [] : [{ runAt: state.deadlineAt, type: "PHASE_DEADLINE" }];
}

function recoveryDrafts(
  state: MatchState,
  now: string,
): Readonly<{
  callbacks: readonly CallbackDraft[];
  jobs: readonly Pick<ScheduledJobIntent, "runAt" | "type">[];
  outbox: readonly OutboxDraft[];
}> {
  if (state.phase === null || state.status !== "ACTIVE") {
    return { callbacks: [], jobs: [], outbox: [] };
  }
  const callbacks: CallbackDraft[] = [];
  const jobs: Pick<ScheduledJobIntent, "runAt" | "type">[] = [];
  const outbox: OutboxDraft[] = [];
  for (const player of activePlayers(state)) {
    if (player.returnWindow !== null) {
      jobs.push({ runAt: player.returnWindow.deadlineAt, type: "RETURN_DEADLINE" });
    }
    if (
      player.membership !== "MEMBER" ||
      (player.returnWindow === null && !player.pendingAutoExclusion)
    ) {
      continue;
    }
    const deadline =
      player.returnWindow !== null && Date.parse(player.returnWindow.deadlineAt) > Date.parse(now)
        ? player.returnWindow.deadlineAt
        : state.deadlineAt;
    if (deadline === null || Date.parse(deadline) <= Date.parse(now)) continue;
    const index = callbacks.length;
    callbacks.push({
      actionType: "CONFIRM_RETURN",
      actorId: player.userId,
      expiresAt: deadline,
      payload: {},
    });
    outbox.push({
      audience: `player:${player.id}`,
      key: `confirm-return:${player.id}`,
      payload: {
        chat_id: player.userId,
        reply_markup: {
          inline_keyboard: [
            [{ callback_data: `__CALLBACK_${String(index)}__`, text: "Я вернулся" }],
          ],
        },
        text: "Членство восстановлено. Подтвердите возвращение до ближайшего исключения.",
      },
    });
  }
  return { callbacks, jobs, outbox };
}

function votePanelDrafts(state: MatchState): Readonly<{
  callbacks: readonly CallbackDraft[];
  outbox: readonly OutboxDraft[];
}> {
  const vote = currentExclusionVote(state);
  if (vote === undefined || state.deadlineAt === null) return { callbacks: [], outbox: [] };
  const callbacks: CallbackDraft[] = [];
  const outbox: OutboxDraft[] = [];
  const byId = new Map(state.players.map((player) => [player.id, player]));
  if (vote.status === "ARBITER") {
    const arbiter = byId.get(vote.arbiterPlayerId ?? "");
    if (arbiter === undefined) return { callbacks: [], outbox: [] };
    const start = callbacks.length;
    for (const candidatePlayerId of vote.candidates) {
      callbacks.push({
        actionType: "RESOLVE_EXCLUSION_TIE",
        actorId: arbiter.userId,
        expiresAt: state.deadlineAt,
        payload: { candidatePlayerId },
      });
    }
    outbox.push({
      audience: `player:${arbiter.id}`,
      key: `exclusion-arbiter:${vote.id}:${arbiter.id}`,
      payload: {
        chat_id: arbiter.userId,
        reply_markup: {
          inline_keyboard: vote.candidates.map((candidatePlayerId, index) => [
            {
              callback_data: `__CALLBACK_${String(start + index)}__`,
              text: `Исключить ${playerLabel(byId.get(candidatePlayerId) ?? arbiter)}`,
            },
          ]),
        },
        text: "Повторная ничья. Выберите одного из лидеров за 20 секунд.",
      },
    });
    return { callbacks, outbox };
  }

  for (const voter of activePlayers(state)) {
    if (!vote.secret && vote.ballots[voter.id] !== undefined) continue;
    const candidates = vote.candidates.filter(
      (candidatePlayerId) => candidatePlayerId !== voter.id,
    );
    const start = callbacks.length;
    for (const candidatePlayerId of candidates) {
      callbacks.push({
        actionType: "CAST_EXCLUSION_VOTE",
        actorId: voter.userId,
        expiresAt: state.deadlineAt,
        payload: { candidatePlayerId },
      });
    }
    outbox.push({
      audience: `player:${voter.id}`,
      key: `exclusion-vote:${vote.id}:${voter.id}`,
      payload: {
        chat_id: voter.userId,
        reply_markup: {
          inline_keyboard: candidates.map((candidatePlayerId, index) => [
            {
              callback_data: `__CALLBACK_${String(start + index)}__`,
              text: playerLabel(byId.get(candidatePlayerId) ?? voter),
            },
          ]),
        },
        text: vote.secret
          ? "Тайное финальное исключение. Голос можно менять до дедлайна."
          : "Открытое исключение. Принятый голос изменить нельзя.",
      },
    });
  }
  const castCount = Object.keys(vote.ballots).length;
  const publicText = vote.secret
    ? `Финальное тайное голосование · проголосовали ${String(castCount)} из ${String(activePlayers(state).length)}.`
    : [
        `Открытое голосование · раунд ${String(vote.round)}.`,
        ...activePlayers(state).map((voter) => {
          const selected = byId.get(vote.ballots[voter.id] ?? "");
          return `${playerLabel(voter)} → ${selected === undefined ? "ожидается" : playerLabel(selected)}`;
        }),
      ].join("\n");
  outbox.push({
    audience: "public",
    key: `exclusion-public:${vote.id}`,
    payload: { chat_id: state.groupChatId, text: publicText },
  });
  return { callbacks, outbox };
}

function finalize(
  previousState: MatchState,
  draft: ResolutionDraft,
  context: ResolutionContext,
): AcceptedResolution {
  const revision = previousState.revision + 1;
  if (draft.nextState.revision !== revision) {
    throw new TypeError("T11 resolution must increment the match revision exactly once");
  }
  const events = draft.events.map((event, index): GameEvent => {
    const sequence = previousState.eventSequence + index + 1;
    return {
      ...(event.actorPlayerId === undefined ? {} : { actorPlayerId: event.actorPlayerId }),
      audience: event.audience,
      eventId: context.createId("EVENT", sequence),
      matchId: previousState.id,
      occurredAt: context.now,
      payload: event.payload,
      revision,
      sequence,
      ...(event.targetPlayerId === undefined ? {} : { targetPlayerId: event.targetPlayerId }),
      type: event.type,
    };
  });
  const state = deepFreeze({
    ...draft.nextState,
    eventSequence: previousState.eventSequence + events.length,
  });
  const votePanels = votePanelDrafts(state);
  const recovery = recoveryDrafts(state, context.now);
  const callbackDrafts = [
    ...(draft.callbacks ?? []),
    ...votePanels.callbacks,
    ...recovery.callbacks,
  ];
  const callbackIntents = callbackDrafts.map((callback, index): CallbackIntent => ({
    actionType: callback.actionType,
    actorId: callback.actorId,
    expectedRevision: revision,
    expiresAt: callback.expiresAt,
    matchId: state.id,
    payload: callback.payload,
    token: context.createId("CALLBACK", revision * 10_000 + index),
  }));
  const outboxDrafts = [...(draft.outbox ?? []), ...votePanels.outbox, ...recovery.outbox];
  const outboxIntents = outboxDrafts.map((intent, index): OutboxIntent => ({
    audience: intent.audience,
    dedupeKey: `match:${state.id}:revision:${String(revision)}:t11:${intent.key}`,
    id: context.createId("OUTBOX", revision * 10_000 + index),
    payload: replacePlaceholders(intent.payload, callbackIntents),
    type: intent.type ?? "sendMessage",
  }));
  const jobDrafts = [...phaseJobDrafts(state), ...recovery.jobs];
  const jobs = jobDrafts.map((job, index): ScheduledJobIntent => ({
    expectedRevision: revision,
    id: context.createId("JOB", revision * 10_000 + index),
    matchId: state.id,
    phase: state.phase ?? "DEBRIEF",
    runAt: job.runAt,
    type: job.type,
  }));
  return deepFreeze({
    callbackIntents,
    code: "APPLIED",
    events,
    jobs,
    ok: true,
    outboxIntents,
    publicReasons: draft.publicReasons,
    state,
    usedFacts: [],
  });
}

function cancelledMatch(
  previousState: MatchState,
  sourceState: MatchState,
  context: ResolutionContext,
  reason: string,
  prefixEvents: readonly EventDraft[] = [],
  prefixOutbox: readonly OutboxDraft[] = [],
): AcceptedResolution {
  return finalize(
    previousState,
    {
      events: [
        ...prefixEvents,
        { audience: "public", payload: { reason }, type: "MATCH_CANCELLED" },
      ],
      nextState: {
        ...sourceState,
        activeSubphase: null,
        deadlineAt: null,
        nextRevealAt: null,
        phase: null,
        revision: previousState.revision + 1,
        statsEligibility: false,
        status: "ABORTED",
      },
      outbox: [
        ...prefixOutbox,
        {
          audience: "public",
          key: `match-cancelled:${reason}`,
          payload: {
            chat_id: sourceState.groupChatId,
            text: "Матч отменён без статистики: помеченных игроков больше, чем оставшихся исключений.",
          },
        },
      ],
      publicReasons: ["MATCH_CANCELLED_TOO_MANY_INACTIVE_PLAYERS"],
    },
    context,
  );
}

function delayedLetterDrafts(
  state: MatchState,
  content: GameContentBundle,
): Readonly<{ letters: MatchState["letters"]; outbox: readonly OutboxDraft[] }> {
  const scenario = content.scenarios.scenarios.find(({ id }) => id === state.scenarioId);
  if (scenario === undefined) throw new TypeError("Match scenario is absent from content");
  const outbox: OutboxDraft[] = [];
  const letters = state.letters.map((letter) => {
    if (letter.status !== "DELAYED") return letter;
    const source = scenario.letters.find(({ id }) => id === letter.id);
    if (source === undefined) throw new TypeError(`Unknown delayed letter ${letter.id}`);
    const text = letter.altered
      ? (source.alteredText ?? source.id)
      : (source.originalText ?? source.id);
    outbox.push({
      audience: "public",
      key: `delayed-authority-loss:${letter.id}`,
      payload: {
        chat_id: state.groupChatId,
        text: `Малява · ${source.title ?? source.id}\n\n${text}`,
      },
    });
    return { ...letter, status: "PUBLIC" as const };
  });
  return { letters, outbox };
}

function applyExclusion(
  state: MatchState,
  playerId: string,
  content: GameContentBundle,
): Readonly<{
  events: readonly EventDraft[];
  outbox: readonly OutboxDraft[];
  state: MatchState;
}> {
  const target = activePlayers(state).find(({ id }) => id === playerId);
  if (target === undefined) throw new TypeError("Exclusion target must be active");
  const authorityLost = target.id === state.leaderPlayerId;
  const participation = target.role === "SNITCH" ? "SNITCH_REMOVED" : "EXCLUDED";
  let nextState: MatchState = {
    ...state,
    deadlineAt: null,
    players: state.players.map((player) =>
      player.id === target.id
        ? {
            ...player,
            participation,
            pendingAutoExclusion: false,
            returnWindow: null,
          }
        : player,
    ),
    penaltyRoom: {
      ...state.penaltyRoom,
      playerIds: state.penaltyRoom.playerIds.includes(target.id)
        ? state.penaltyRoom.playerIds
        : [...state.penaltyRoom.playerIds, target.id],
    },
    remainingExclusionSlots: Math.max(0, state.remainingExclusionSlots - 1),
  };
  const events: EventDraft[] = [];
  const outbox: OutboxDraft[] = [];
  if (authorityLost) {
    const delayed = delayedLetterDrafts(nextState, content);
    nextState = {
      ...nextState,
      leaderPlayerId: selectLeaderPlayerId(nextState, content),
      letters: delayed.letters,
    };
    events.push({
      audience: "public",
      payload: { fromPlayerId: target.id, toPlayerId: nextState.leaderPlayerId },
      type: "AUTHORITY_TRANSFERRED",
    });
    outbox.push(...delayed.outbox);
  }
  return { events, outbox, state: nextState };
}

function exclusionSummaryDraft(
  state: MatchState,
  vote: MatchExclusionVoteState | undefined,
): OutboxDraft {
  if (vote === undefined) {
    return {
      audience: "public",
      key: `auto-exclusion-summary:${state.phase ?? "none"}`,
      payload: {
        chat_id: state.groupChatId,
        text: "Плановое голосование заменено автоисключением.",
      },
    };
  }
  const byId = new Map(state.players.map((player) => [player.id, player]));
  const counts = Object.fromEntries(vote.candidates.map((candidate) => [candidate, 0]));
  for (const candidate of Object.values(vote.ballots))
    counts[candidate] = (counts[candidate] ?? 0) + 1;
  const ballotRows = Object.entries(vote.ballots).map(([voterId, candidateId]) => {
    const voter = byId.get(voterId);
    const candidate = byId.get(candidateId);
    return `${voter === undefined ? voterId : playerLabel(voter)} → ${candidate === undefined ? candidateId : playerLabel(candidate)}`;
  });
  const countRows = vote.candidates.map((candidateId) => {
    const candidate = byId.get(candidateId);
    return `${candidate === undefined ? candidateId : playerLabel(candidate)}: ${String(counts[candidateId] ?? 0)}`;
  });
  return {
    audience: "public",
    key: `exclusion-summary:${vote.id}`,
    payload: {
      chat_id: state.groupChatId,
      text: ["Голосование закрыто.", ...countRows, ...ballotRows].join("\n"),
    },
  };
}

function resequenceAccepted(
  previousState: MatchState,
  resolution: AcceptedResolution,
  prefixEvents: readonly EventDraft[],
  prefixOutbox: readonly OutboxDraft[],
  publicReasons: readonly string[],
  context: ResolutionContext,
): AcceptedResolution {
  const eventDrafts: EventDraft[] = [
    ...prefixEvents,
    ...resolution.events.map((event) => ({
      ...(event.actorPlayerId === undefined ? {} : { actorPlayerId: event.actorPlayerId }),
      audience: event.audience,
      payload: event.payload,
      ...(event.targetPlayerId === undefined ? {} : { targetPlayerId: event.targetPlayerId }),
      type: event.type,
    })),
  ];
  const events = eventDrafts.map((event, index): GameEvent => {
    const sequence = previousState.eventSequence + index + 1;
    return {
      ...(event.actorPlayerId === undefined ? {} : { actorPlayerId: event.actorPlayerId }),
      audience: event.audience,
      eventId: context.createId("EVENT", sequence),
      matchId: previousState.id,
      occurredAt: context.now,
      payload: event.payload,
      revision: resolution.state.revision,
      sequence,
      ...(event.targetPlayerId === undefined ? {} : { targetPlayerId: event.targetPlayerId }),
      type: event.type,
    };
  });
  const extraOutbox = prefixOutbox.map((intent, index): OutboxIntent => ({
    audience: intent.audience,
    dedupeKey: `match:${previousState.id}:revision:${String(resolution.state.revision)}:t11-prefix:${intent.key}`,
    id: context.createId("OUTBOX", resolution.state.revision * 100_000 + index),
    payload: intent.payload,
    type: intent.type ?? "sendMessage",
  }));
  return deepFreeze({
    ...resolution,
    events,
    outboxIntents: [...extraOutbox, ...resolution.outboxIntents],
    publicReasons: [...publicReasons, ...resolution.publicReasons],
    state: { ...resolution.state, eventSequence: previousState.eventSequence + events.length },
  });
}

function excludeAndTransition(
  previousState: MatchState,
  sourceState: MatchState,
  targetPlayerId: string,
  reason: "ARBITER" | "AUTO" | "LOWEST_STATUS" | "VOTE",
  content: GameContentBundle,
  context: ResolutionContext,
  prefixEvents: readonly EventDraft[] = [],
  prefixOutbox: readonly OutboxDraft[] = [],
): AcceptedResolution {
  const phase = sourceState.phase;
  if (!isExclusionPhase(phase)) throw new TypeError("Exclusion transition requires its phase");
  const vote = currentExclusionVote(sourceState);
  const resolvedVote =
    vote === undefined
      ? undefined
      : { ...vote, resultPlayerId: targetPlayerId, status: "RESOLVED" as const };
  const withResolvedVote: MatchState =
    resolvedVote === undefined
      ? sourceState
      : { ...sourceState, votes: replaceVote(sourceState, resolvedVote) };
  const excluded = applyExclusion(withResolvedVote, targetPlayerId, content);
  const target = sourceState.players.find(({ id }) => id === targetPlayerId);
  if (target === undefined) throw new TypeError("Excluded player disappeared");
  const exclusionEvents: EventDraft[] = [
    ...prefixEvents,
    ...excluded.events,
    {
      audience: "public",
      payload: { phase, playerId: target.id, reason },
      targetPlayerId: target.id,
      type: reason === "AUTO" ? "PLAYER_AUTO_EXCLUDED" : "PLAYER_EXCLUDED",
    },
  ];
  const exclusionOutbox: OutboxDraft[] = [
    ...prefixOutbox,
    exclusionSummaryDraft(sourceState, resolvedVote),
    ...excluded.outbox,
    {
      audience: "public",
      key: `player-excluded:${target.id}`,
      payload: {
        chat_id: sourceState.groupChatId,
        text: `${playerLabel(target)} исключён. Причина: ${reason}.`,
      },
    },
  ];
  if (phase === "EXCLUSION_1") {
    const base: MatchState = { ...excluded.state, revision: previousState.revision };
    const next = enterInterference(base, "LETTER_2_INTERFERENCE", content, context);
    return resequenceAccepted(
      previousState,
      next,
      exclusionEvents,
      exclusionOutbox,
      [reason === "AUTO" ? "AUTO_EXCLUSION_APPLIED" : "EXCLUSION_RESOLVED"],
      context,
    );
  }
  if (phase === "EXCLUSION_2") {
    const duration = getPhaseDurationSeconds(
      "FINAL_DISCUSSION",
      activePlayers(excluded.state).length,
    );
    if (duration === null) throw new TypeError("Final discussion requires a deadline");
    return finalize(
      previousState,
      {
        events: [...exclusionEvents, phaseTransition(phase, "FINAL_DISCUSSION")],
        nextState: {
          ...excluded.state,
          activeSubphase: null,
          deadlineAt: addSeconds(context.now, duration),
          phase: "FINAL_DISCUSSION",
          phaseIteration: 1,
          revision: previousState.revision + 1,
        },
        outbox: exclusionOutbox,
        publicReasons: [reason === "AUTO" ? "AUTO_EXCLUSION_APPLIED" : "EXCLUSION_RESOLVED"],
      },
      context,
    );
  }

  const team = activePlayers(excluded.state);
  if (team.length !== sourceState.seatCount - 3 || excluded.state.remainingExclusionSlots !== 0) {
    return cancelledMatch(
      previousState,
      excluded.state,
      context,
      "INVALID_TEAM_SIZE",
      exclusionEvents,
      exclusionOutbox,
    );
  }
  const teamPlayerIds = team.map(({ id }) => id);
  const inventoryItemIds = team.flatMap(({ cards }) =>
    cards.itemId === null ? [] : [cards.itemId],
  );
  return finalize(
    previousState,
    {
      events: [
        ...exclusionEvents,
        phaseTransition(phase, "TEAM_REVEAL"),
        {
          audience: "public",
          payload: { inventoryItemIds, teamPlayerIds },
          type: "TEAM_FORMED",
        },
      ],
      nextState: {
        ...excluded.state,
        activeSubphase: null,
        deadlineAt: addSeconds(context.now, 30),
        escape: {
          ...excluded.state.escape,
          alarm: 0,
          inventoryItemIds,
          teamPlayerIds,
          tempo: 2,
        },
        phase: "TEAM_REVEAL",
        phaseIteration: 1,
        players: excluded.state.players.map((player) =>
          teamPlayerIds.includes(player.id)
            ? {
                ...player,
                itemRevealed: true,
                publicReveals: { ...player.publicReveals, item: true },
              }
            : player,
        ),
        revision: previousState.revision + 1,
      },
      outbox: [
        ...exclusionOutbox,
        {
          audience: "public",
          key: "team-formed",
          payload: {
            chat_id: sourceState.groupChatId,
            text: `Команда сформирована: ${team.map(playerLabel).join(", ")}.`,
          },
        },
      ],
      publicReasons: ["TEAM_FORMED"],
    },
    context,
  );
}

function settlementEvents(settlement: T10DiscussionSettlement): readonly EventDraft[] {
  return settlement.events.map((event) => ({
    ...(event.actorPlayerId === undefined ? {} : { actorPlayerId: event.actorPlayerId }),
    audience: event.audience,
    payload: event.payload,
    ...(event.targetPlayerId === undefined ? {} : { targetPlayerId: event.targetPlayerId }),
    type: event.type,
  }));
}

function settlementOutbox(settlement: T10DiscussionSettlement): readonly OutboxDraft[] {
  return settlement.outbox.map((intent) => ({
    audience: intent.audience,
    key: intent.key,
    payload: intent.payload,
    ...(intent.type === undefined ? {} : { type: intent.type }),
  }));
}

export function beginExclusion(
  previousState: MatchState,
  settledState: MatchState,
  phase: ExclusionPhase,
  settlement: T10DiscussionSettlement,
  content: GameContentBundle,
  context: ResolutionContext,
): AcceptedResolution {
  const prefixEvents = [
    ...settlementEvents(settlement),
    phaseTransition(previousState.phase, phase),
  ];
  const prefixOutbox = settlementOutbox(settlement);
  const pending = pendingPlayers(settledState, content);
  if (pending.length > settledState.remainingExclusionSlots) {
    return cancelledMatch(
      previousState,
      settledState,
      context,
      "PENDING_EXCEEDS_REMAINING_SLOTS",
      prefixEvents,
      prefixOutbox,
    );
  }
  const base: MatchState = {
    ...settledState,
    activeSubphase: null,
    deadlineAt: null,
    nextRevealAt: null,
    phase,
    phaseIteration: 1,
  };
  const autoTarget = pending[0];
  if (autoTarget !== undefined) {
    return excludeAndTransition(
      previousState,
      base,
      autoTarget.id,
      "AUTO",
      content,
      context,
      prefixEvents,
      prefixOutbox,
    );
  }
  const candidates = activePlayers(base).map(({ id }) => id);
  const vote: MatchExclusionVoteState = {
    arbiterPlayerId: null,
    ballots: {},
    candidates,
    id: `exclusion:${previousState.id}:${phase}:${String(previousState.revision + 1)}`,
    kind: "EXCLUSION",
    phase,
    resultPlayerId: null,
    round: 1,
    rounds: [],
    secret: phase === "FINAL_EXCLUSION",
    status: "OPEN",
  };
  return finalize(
    previousState,
    {
      events: [
        ...prefixEvents,
        {
          audience: "public",
          payload: { candidates, phase, round: 1, secret: vote.secret },
          type: "EXCLUSION_VOTE_STARTED",
        },
      ],
      nextState: {
        ...base,
        deadlineAt: addSeconds(context.now, 45),
        revision: previousState.revision + 1,
        votes: [...base.votes, vote],
      },
      outbox: prefixOutbox,
      publicReasons: ["EXCLUSION_VOTE_STARTED"],
    },
    context,
  );
}

function trackingDraft(
  state: MatchState,
  missedPlayerIds: readonly string[],
  successfulPlayerIds: readonly string[],
): TrackingDraft {
  const missed = new Set(missedPlayerIds);
  const successful = new Set(successfulPlayerIds);
  const beforeTeam = state.escape.teamPlayerIds.length === 0;
  const events: EventDraft[] = [];
  const outbox: OutboxDraft[] = [];
  let inventory = state.escape.inventoryItemIds;
  const players = state.players.map((player): MatchPlayerState => {
    if (successful.has(player.id)) {
      if (player.consecutiveMisses > 0) {
        events.push({
          audience: `player:${player.id}`,
          payload: { previousMisses: player.consecutiveMisses },
          targetPlayerId: player.id,
          type: "INACTIVITY_CLEARED",
        });
      }
      return { ...player, consecutiveMisses: 0 };
    }
    if (!missed.has(player.id) || player.participation !== "ACTIVE") return player;
    const consecutiveMisses = player.consecutiveMisses + 1;
    const detained = !beforeTeam && consecutiveMisses >= 2;
    const itemId = player.cards.itemId;
    if (detained && itemId !== null)
      inventory = inventory.filter((candidate) => candidate !== itemId);
    events.push({
      audience: "debrief",
      payload: {
        consecutiveMisses,
        default: "NORMATIVE_DEFAULT",
        pendingAutoExclusion: beforeTeam && consecutiveMisses >= 2,
      },
      targetPlayerId: player.id,
      type: "MANDATORY_ACTION_MISSED",
    });
    if (detained) {
      events.push({
        audience: "public",
        payload: { playerId: player.id, reason: "SECOND_CONSECUTIVE_MISS" },
        targetPlayerId: player.id,
        type: "PLAYER_DETAINED",
      });
    }
    outbox.push(
      {
        audience: "public",
        key: `miss-public:${player.id}:${String(consecutiveMisses)}`,
        payload: {
          chat_id: state.groupChatId,
          text: `${playerLabel(player)}: нет обязательного действия. Применён нормативный default.`,
        },
      },
      {
        audience: `player:${player.id}`,
        key: `miss-private:${player.id}:${String(consecutiveMisses)}`,
        payload: {
          chat_id: player.userId,
          text:
            consecutiveMisses >= 2
              ? "Вы помечены на автоматическое исключение. Вернитесь до ближайшего голосования и нажмите «Я вернулся»."
              : "Предупреждение: пропущено обязательное действие. Следующий последовательный пропуск приведёт к пометке.",
        },
      },
    );
    return {
      ...player,
      cards: detained ? { ...player.cards, itemId: null } : player.cards,
      consecutiveMisses,
      participation: detained ? "DETAINED" : player.participation,
      pendingAutoExclusion:
        beforeTeam && consecutiveMisses >= 2 ? true : player.pendingAutoExclusion,
      returnWindow: detained ? null : player.returnWindow,
    };
  });
  return {
    events,
    outbox,
    state: { ...state, escape: { ...state.escape, inventoryItemIds: inventory }, players },
  };
}

function appendDraftsToAccepted(
  resolution: AcceptedResolution,
  drafts: TrackingDraft,
  context: ResolutionContext,
): AcceptedResolution {
  if (drafts.events.length === 0 && drafts.outbox.length === 0) {
    return deepFreeze({ ...resolution, state: drafts.state });
  }
  const events = [...resolution.events];
  for (const draft of drafts.events) {
    const sequence =
      resolution.state.eventSequence + (events.length - resolution.events.length) + 1;
    events.push({
      ...(draft.actorPlayerId === undefined ? {} : { actorPlayerId: draft.actorPlayerId }),
      audience: draft.audience,
      eventId: context.createId("EVENT", sequence),
      matchId: resolution.state.id,
      occurredAt: context.now,
      payload: draft.payload,
      revision: resolution.state.revision,
      sequence,
      ...(draft.targetPlayerId === undefined ? {} : { targetPlayerId: draft.targetPlayerId }),
      type: draft.type,
    });
  }
  const outbox = drafts.outbox.map((draft, index): OutboxIntent => ({
    audience: draft.audience,
    dedupeKey: `match:${resolution.state.id}:revision:${String(resolution.state.revision)}:t11-tracking:${draft.key}`,
    id: context.createId("OUTBOX", resolution.state.revision * 100_000 + index),
    payload: draft.payload,
    type: draft.type ?? "sendMessage",
  }));
  return deepFreeze({
    ...resolution,
    events,
    outboxIntents: [...resolution.outboxIntents, ...outbox],
    state: {
      ...drafts.state,
      eventSequence: resolution.state.eventSequence + drafts.events.length,
    },
  });
}

export function trackMandatoryAction(
  resolution: ResolutionResult,
  missedPlayerIds: readonly string[],
  successfulPlayerIds: readonly string[],
  context: ResolutionContext,
): ResolutionResult {
  if (!resolution.ok) return resolution;
  return appendDraftsToAccepted(
    resolution,
    trackingDraft(resolution.state, missedPlayerIds, successfulPlayerIds),
    context,
  );
}

export function appendT11RecoveryIntents(
  resolution: ResolutionResult,
  context: ResolutionContext,
): ResolutionResult {
  if (!resolution.ok || resolution.state.phase === null) return resolution;
  const recovery = recoveryDrafts(resolution.state, context.now);
  const existingCallbacks = [...(resolution.callbackIntents ?? [])];
  const callbacksToAdd = recovery.callbacks.filter(
    (draft) =>
      !existingCallbacks.some(
        (callback) =>
          callback.actionType === draft.actionType && callback.actorId === draft.actorId,
      ),
  );
  const addedCallbacks = callbacksToAdd.map((draft, index): CallbackIntent => ({
    actionType: draft.actionType,
    actorId: draft.actorId,
    expectedRevision: resolution.state.revision,
    expiresAt: draft.expiresAt,
    matchId: resolution.state.id,
    payload: draft.payload,
    token: context.createId("CALLBACK", resolution.state.revision * 100_000 + index),
  }));
  const callbacks = [...existingCallbacks, ...addedCallbacks];
  const addedOutbox = recovery.outbox
    .filter((draft) =>
      callbacksToAdd.some(
        ({ actorId }) =>
          draft.audience ===
          `player:${resolution.state.players.find(({ userId }) => userId === actorId)?.id ?? ""}`,
      ),
    )
    .map((draft, index): OutboxIntent => ({
      audience: draft.audience,
      dedupeKey: `match:${resolution.state.id}:revision:${String(resolution.state.revision)}:t11-recovery:${draft.key}`,
      id: context.createId("OUTBOX", resolution.state.revision * 100_000 + index),
      payload: replacePlaceholders(draft.payload, addedCallbacks),
      type: draft.type ?? "sendMessage",
    }));
  const jobsToAdd = recovery.jobs.filter(
    (draft) => !resolution.jobs.some((job) => job.type === draft.type && job.runAt === draft.runAt),
  );
  const addedJobs = jobsToAdd.map((draft, index): ScheduledJobIntent => ({
    expectedRevision: resolution.state.revision,
    id: context.createId("JOB", resolution.state.revision * 100_000 + index),
    matchId: resolution.state.id,
    phase: resolution.state.phase ?? "DEBRIEF",
    runAt: draft.runAt,
    type: draft.type,
  }));
  return deepFreeze({
    ...resolution,
    callbackIntents: callbacks,
    jobs: [...resolution.jobs, ...addedJobs],
    outboxIntents: [...resolution.outboxIntents, ...addedOutbox],
  });
}

function castExclusionVote(
  state: MatchState,
  command: Extract<T11ActionCommand, { type: "CAST_EXCLUSION_VOTE" }>,
  context: ResolutionContext,
): ResolutionResult {
  const vote = currentExclusionVote(state);
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  if (vote?.status !== "OPEN" || state.deadlineAt === null) return reject(state, "STALE_ACTION");
  if (
    actor?.participation !== "ACTIVE" ||
    actor.id === command.payload.candidatePlayerId ||
    !vote.candidates.includes(command.payload.candidatePlayerId)
  ) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const previousBallot = vote.ballots[actor.id];
  if (!vote.secret && previousBallot !== undefined) return reject(state, "STALE_ACTION");
  const updatedVote: MatchExclusionVoteState = {
    ...vote,
    ballots: { ...vote.ballots, [actor.id]: command.payload.candidatePlayerId },
  };
  const tracked = trackingDraft(state, [], [actor.id]);
  return finalize(
    state,
    {
      events: [
        ...tracked.events,
        {
          actorPlayerId: actor.id,
          audience: vote.secret ? "system" : "public",
          payload: vote.secret
            ? {
                changed: previousBallot !== undefined,
                leaderPlayerId: state.leaderPlayerId,
                voteId: vote.id,
              }
            : {
                candidatePlayerId: command.payload.candidatePlayerId,
                leaderPlayerId: state.leaderPlayerId,
                voteId: vote.id,
              },
          ...(vote.secret ? {} : { targetPlayerId: command.payload.candidatePlayerId }),
          type: "EXCLUSION_VOTE_CAST",
        },
      ],
      nextState: {
        ...tracked.state,
        revision: state.revision + 1,
        votes: replaceVote(state, updatedVote),
      },
      outbox: [
        ...tracked.outbox,
        ...(vote.secret
          ? [
              {
                audience: `player:${actor.id}` as const,
                key: `secret-vote-accepted:${vote.id}:${actor.id}`,
                payload: {
                  chat_id: actor.userId,
                  text:
                    previousBallot === undefined ? "Тайный голос принят." : "Тайный голос изменён.",
                },
              },
            ]
          : []),
      ],
      publicReasons: [vote.secret ? "SECRET_VOTE_RECORDED" : "OPEN_VOTE_RECORDED"],
    },
    context,
  );
}

function voteLeaders(vote: MatchExclusionVoteState): readonly string[] {
  const counts = new Map(vote.candidates.map((candidate) => [candidate, 0]));
  for (const selected of Object.values(vote.ballots)) {
    if (counts.has(selected)) counts.set(selected, (counts.get(selected) ?? 0) + 1);
  }
  const maximum = Math.max(0, ...counts.values());
  return vote.candidates.filter((candidate) => counts.get(candidate) === maximum);
}

function closeExclusionRound(
  state: MatchState,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const vote = currentExclusionVote(state);
  if (vote?.status !== "OPEN") return reject(state, "STALE_ACTION");
  const missing = activePlayers(state)
    .filter(({ id }) => vote.ballots[id] === undefined)
    .map(({ id }) => id);
  const tracked = trackingDraft(state, missing, []);
  const completedRound = {
    ballots: vote.ballots,
    candidates: vote.candidates,
    round: vote.round,
  } as const;
  const voteWithRound: MatchExclusionVoteState = {
    ...vote,
    rounds: [...vote.rounds, completedRound],
  };
  const trackedWithVote: MatchState = {
    ...tracked.state,
    votes: replaceVote(tracked.state, voteWithRound),
  };
  const leaders = voteLeaders(vote);
  if (leaders.length === 1) {
    return excludeAndTransition(
      state,
      trackedWithVote,
      leaders[0] ?? "",
      "VOTE",
      content,
      context,
      tracked.events,
      tracked.outbox,
    );
  }
  const tieEvent: EventDraft = {
    audience: "public",
    payload: { leaders, round: vote.round, voteId: vote.id },
    type: "EXCLUSION_TIE_RECORDED",
  };
  if (vote.round === 1) {
    const revote: MatchExclusionVoteState = {
      ...voteWithRound,
      ballots: {},
      candidates: leaders,
      round: 2,
    };
    return finalize(
      state,
      {
        events: [...tracked.events, tieEvent],
        nextState: {
          ...tracked.state,
          activeSubphase: null,
          deadlineAt: addSeconds(context.now, 30),
          phaseIteration: 2,
          revision: state.revision + 1,
          votes: replaceVote(tracked.state, revote),
        },
        outbox: [
          ...tracked.outbox,
          {
            audience: "public",
            key: `exclusion-revote:${vote.id}`,
            payload: {
              chat_id: state.groupChatId,
              text: `Ничья. Переголосование 30 секунд только между: ${leaders.join(", ")}.`,
            },
          },
        ],
        publicReasons: ["EXCLUSION_REVOTE_STARTED"],
      },
      context,
    );
  }
  if (vote.phase === "FINAL_EXCLUSION") {
    return excludeAndTransition(
      state,
      trackedWithVote,
      lowestStatusPlayer(trackedWithVote, leaders, content).id,
      "LOWEST_STATUS",
      content,
      context,
      [...tracked.events, tieEvent],
      tracked.outbox,
    );
  }
  const leader = activePlayers(trackedWithVote).find(
    ({ id }) => id === trackedWithVote.leaderPlayerId,
  );
  const arbiterPlayerId =
    leader !== undefined && !leaders.includes(leader.id)
      ? leader.id
      : selectLeaderPlayerId(trackedWithVote, content, leaders);
  if (arbiterPlayerId === null) {
    return excludeAndTransition(
      state,
      trackedWithVote,
      lowestStatusPlayer(trackedWithVote, leaders, content).id,
      "LOWEST_STATUS",
      content,
      context,
      [...tracked.events, tieEvent],
      tracked.outbox,
    );
  }
  const arbiterVote: MatchExclusionVoteState = {
    ...voteWithRound,
    arbiterPlayerId,
    ballots: {},
    candidates: leaders,
    status: "ARBITER",
  };
  return finalize(
    state,
    {
      events: [...tracked.events, tieEvent],
      nextState: {
        ...tracked.state,
        activeSubphase: {
          arbiterPlayerId,
          candidatePlayerIds: leaders,
          deadlineAt: addSeconds(context.now, 20),
          kind: "EXCLUSION_ARBITER",
          voteId: vote.id,
        },
        deadlineAt: addSeconds(context.now, 20),
        phaseIteration: 3,
        revision: state.revision + 1,
        votes: replaceVote(tracked.state, arbiterVote),
      },
      outbox: [
        ...tracked.outbox,
        {
          audience: "public",
          key: `exclusion-arbiter-public:${vote.id}`,
          payload: {
            chat_id: state.groupChatId,
            text: `Повторная ничья. Арбитр: ${arbiterPlayerId}. На решение 20 секунд.`,
          },
        },
      ],
      publicReasons: ["EXCLUSION_ARBITER_STARTED"],
    },
    context,
  );
}

function resolveExclusionTie(
  state: MatchState,
  command: Extract<T11ActionCommand, { type: "RESOLVE_EXCLUSION_TIE" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const subphase = state.activeSubphase;
  const vote = currentExclusionVote(state);
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  if (subphase?.kind !== "EXCLUSION_ARBITER" || vote?.status !== "ARBITER") {
    return reject(state, "STALE_ACTION");
  }
  if (
    actor?.id !== subphase.arbiterPlayerId ||
    !subphase.candidatePlayerIds.includes(command.payload.candidatePlayerId)
  ) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const tracked = trackingDraft(state, [], [actor.id]);
  return excludeAndTransition(
    state,
    tracked.state,
    command.payload.candidatePlayerId,
    "ARBITER",
    content,
    context,
    [
      ...tracked.events,
      {
        actorPlayerId: actor.id,
        audience: "public",
        payload: { candidatePlayerId: command.payload.candidatePlayerId, voteId: vote.id },
        targetPlayerId: command.payload.candidatePlayerId,
        type: "EXCLUSION_ARBITER_SELECTED",
      },
    ],
    tracked.outbox,
  );
}

function resolveArbiterDeadline(
  state: MatchState,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const subphase = state.activeSubphase;
  const vote = currentExclusionVote(state);
  if (subphase?.kind !== "EXCLUSION_ARBITER" || vote?.status !== "ARBITER") {
    return reject(state, "STALE_ACTION");
  }
  const tracked = trackingDraft(state, [subphase.arbiterPlayerId], []);
  const target = lowestStatusPlayer(tracked.state, subphase.candidatePlayerIds, content);
  return excludeAndTransition(
    state,
    tracked.state,
    target.id,
    "LOWEST_STATUS",
    content,
    context,
    tracked.events,
    tracked.outbox,
  );
}

function confirmReturn(
  state: MatchState,
  command: Extract<T11ActionCommand, { type: "CONFIRM_RETURN" }>,
  context: ResolutionContext,
): ResolutionResult {
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  if (
    state.status !== "ACTIVE" ||
    actor?.participation !== "ACTIVE" ||
    actor.membership !== "MEMBER"
  ) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  if (actor.returnWindow === null && !actor.pendingAutoExclusion) {
    return reject(state, "STALE_ACTION");
  }
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: "public",
          payload: { playerId: actor.id },
          targetPlayerId: actor.id,
          type: "PLAYER_RETURN_CONFIRMED",
        },
      ],
      nextState: {
        ...state,
        players: state.players.map((player) =>
          player.id === actor.id
            ? {
                ...player,
                consecutiveMisses: 0,
                pendingAutoExclusion: false,
                returnWindow: null,
              }
            : player,
        ),
        revision: state.revision + 1,
      },
      outbox: [
        {
          audience: "public",
          key: `return-confirmed:${actor.id}`,
          payload: { chat_id: state.groupChatId, text: `${playerLabel(actor)} вернулся в матч.` },
        },
      ],
      publicReasons: ["PLAYER_RETURN_CONFIRMED"],
    },
    context,
  );
}

function extendDeadline(
  state: MatchState,
  command: Extract<T11ActionCommand, { type: "EXTEND_DEADLINE" }>,
  context: ResolutionContext,
): ResolutionResult {
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  if (actor?.id !== state.hostPlayerId) return reject(state, "FORBIDDEN_ACTION");
  if (
    state.status !== "ACTIVE" ||
    state.phase === null ||
    state.hostExtensionUsed ||
    (state.deadlineAt === null && state.nextRevealAt === null && state.activeSubphase === null)
  ) {
    return reject(state, "STALE_ACTION");
  }
  const activeSubphase =
    state.activeSubphase === null
      ? null
      : { ...state.activeSubphase, deadlineAt: addSeconds(state.activeSubphase.deadlineAt, 60) };
  const nextRevealAt = state.nextRevealAt === null ? null : addSeconds(state.nextRevealAt, 60);
  const deadlineAt = state.deadlineAt === null ? null : addSeconds(state.deadlineAt, 60);
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: "public",
          payload: { seconds: 60 },
          type: "HOST_DEADLINE_EXTENDED",
        },
      ],
      nextState: {
        ...state,
        activeSubphase,
        deadlineAt,
        hostExtensionUsed: true,
        nextRevealAt,
        revision: state.revision + 1,
      },
      outbox: [
        {
          audience: "public",
          key: "host-extension",
          payload: {
            chat_id: state.groupChatId,
            text: "Ведущий продлил активный дедлайн на 60 секунд.",
          },
        },
      ],
      publicReasons: ["HOST_DEADLINE_EXTENDED"],
    },
    context,
  );
}

function resolveReturnDeadline(state: MatchState, context: ResolutionContext): ResolutionResult {
  const expired = activePlayers(state).filter(
    ({ returnWindow }) =>
      returnWindow !== null && Date.parse(returnWindow.deadlineAt) <= Date.parse(context.now),
  );
  if (expired.length === 0) return reject(state, "STALE_ACTION");
  return finalize(
    state,
    {
      events: expired.map((player) => ({
        audience: "debrief",
        payload: { deadlineAt: player.returnWindow?.deadlineAt, playerId: player.id },
        targetPlayerId: player.id,
        type: "RETURN_WINDOW_EXPIRED",
      })),
      nextState: {
        ...state,
        players: state.players.map((player) =>
          expired.some(({ id }) => id === player.id)
            ? { ...player, pendingAutoExclusion: true, returnWindow: null }
            : player,
        ),
        revision: state.revision + 1,
      },
      outbox: expired.flatMap((player) => [
        {
          audience: "public" as const,
          key: `return-expired-public:${player.id}`,
          payload: { chat_id: state.groupChatId, text: `${playerLabel(player)}: нет действия.` },
        },
        {
          audience: `player:${player.id}` as const,
          key: `return-expired-private:${player.id}`,
          payload: {
            chat_id: player.userId,
            text: "Окно возврата истекло. Вы помечены на автоматическое исключение.",
          },
        },
      ]),
      publicReasons: ["RETURN_WINDOW_EXPIRED"],
    },
    context,
  );
}

export function resolveMembershipChange(
  state: MatchState,
  playerId: string,
  membership: MatchPlayerState["membership"],
  context: ResolutionContext,
): ResolutionResult | null {
  const player = state.players.find(({ id }) => id === playerId);
  if (state.status !== "ACTIVE" || player?.participation !== "ACTIVE") {
    return null;
  }
  if (
    membership === player.membership &&
    !(membership === "MEMBER" && player.returnWindow !== null)
  ) {
    return null;
  }
  const afterTeam = state.escape.teamPlayerIds.length > 0;
  if (membership !== "MEMBER" && afterTeam) {
    const itemId = player.cards.itemId;
    return finalize(
      state,
      {
        events: [
          {
            audience: "public",
            payload: { playerId, reason: "LEFT_AFTER_TEAM_FORMATION" },
            targetPlayerId: playerId,
            type: "PLAYER_DETAINED",
          },
        ],
        nextState: {
          ...state,
          escape: {
            ...state.escape,
            inventoryItemIds:
              itemId === null
                ? state.escape.inventoryItemIds
                : state.escape.inventoryItemIds.filter((candidate) => candidate !== itemId),
          },
          players: state.players.map((candidate) =>
            candidate.id === playerId
              ? {
                  ...candidate,
                  cards: { ...candidate.cards, itemId: null },
                  membership,
                  participation: "DETAINED",
                  returnWindow: null,
                }
              : candidate,
          ),
          revision: state.revision + 1,
        },
        outbox: [
          {
            audience: "public",
            key: `detained-after-team:${playerId}`,
            payload: {
              chat_id: state.groupChatId,
              text: `${playerLabel(player)} задержан после выхода. Место в команде не освобождается.`,
            },
          },
        ],
        publicReasons: ["PLAYER_DETAINED"],
      },
      context,
    );
  }
  if (membership !== "MEMBER") {
    if (player.returnWindow !== null) return null;
    const deadlineAt = addSeconds(context.now, 90);
    return finalize(
      state,
      {
        events: [
          {
            audience: "public",
            payload: { playerId },
            targetPlayerId: playerId,
            type: "PLAYER_LEFT_GROUP",
          },
        ],
        nextState: {
          ...state,
          players: state.players.map((candidate) =>
            candidate.id === playerId
              ? {
                  ...candidate,
                  membership,
                  returnWindow: { deadlineAt, leftAt: context.now },
                }
              : candidate,
          ),
          revision: state.revision + 1,
        },
        outbox: [
          {
            audience: "public",
            key: `player-left:${playerId}`,
            payload: {
              chat_id: state.groupChatId,
              text: `${playerLabel(player)} вышел из группы.`,
            },
          },
          {
            audience: `player:${playerId}`,
            key: `return-window:${playerId}`,
            payload: {
              chat_id: player.userId,
              text: "Вернитесь в группу в течение 90 секунд. После возвращения нажмите «Я вернулся».",
            },
          },
        ],
        publicReasons: ["RETURN_WINDOW_STARTED"],
      },
      context,
    );
  }
  return finalize(
    state,
    {
      events: [
        {
          audience: "debrief",
          payload: { playerId },
          targetPlayerId: playerId,
          type: "PLAYER_MEMBERSHIP_RESTORED",
        },
      ],
      nextState: {
        ...state,
        players: state.players.map((candidate) =>
          candidate.id === playerId ? { ...candidate, membership: "MEMBER" } : candidate,
        ),
        revision: state.revision + 1,
      },
      outbox: [],
      publicReasons: ["PLAYER_MEMBERSHIP_RESTORED"],
    },
    context,
  );
}

export function resolveT11Action(
  state: MatchState,
  command: T11ActionCommand,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  switch (command.type) {
    case "CAST_EXCLUSION_VOTE":
      return castExclusionVote(state, command, context);
    case "RESOLVE_EXCLUSION_TIE":
      return resolveExclusionTie(state, command, content, context);
    case "CONFIRM_RETURN":
      return confirmReturn(state, command, context);
    case "EXTEND_DEADLINE":
      return extendDeadline(state, command, context);
  }
}

export interface T11DeadlineInput {
  readonly type: ScheduledJobIntent["type"];
}

export function resolveT11Deadline(
  state: MatchState,
  input: T11DeadlineInput,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult | null {
  if (input.type === "RETURN_DEADLINE") return resolveReturnDeadline(state, context);
  if (input.type === "EXCLUSION_ARBITER_DEADLINE") {
    return resolveArbiterDeadline(state, content, context);
  }
  if (input.type === "PHASE_DEADLINE" && isExclusionPhase(state.phase)) {
    return closeExclusionRound(state, content, context);
  }
  return null;
}
