import type {
  GameContentBundle,
  ScenarioContent,
  ScenarioLetter,
} from "../../application/content/content-bundle.js";
import type {
  AcceptedResolution,
  CallbackIntent,
  GameEvent,
  LetterChiefDecisionCommand,
  LetterInterferenceCommand,
  MatchLetterState,
  MatchPlayerState,
  MatchState,
  OutboxIntent,
  RejectedResolution,
  ResolutionContext,
  ResolutionResult,
  ScheduledJobIntent,
  T09ActionCommand,
} from "./contracts.js";
import { deepFreeze } from "./immutable.js";
import { getPhaseDurationSeconds, type MatchPhase } from "./match-phase.js";
import { settleDiscussionDeals } from "./t10-gameplay.js";

const DISCUSSION_PHASES = Object.freeze([
  "SKILL_DISCUSSION",
  "PAST_DISCUSSION",
  "CONDITION_DISCUSSION",
  "FINAL_DISCUSSION",
] as const satisfies readonly MatchPhase[]);

type RevealKind = "CONDITION" | "PAST" | "SKILL";
type JobType = ScheduledJobIntent["type"];

interface EventDraft {
  readonly actorPlayerId?: string;
  readonly audience: GameEvent["audience"];
  readonly payload: Readonly<Record<string, unknown>>;
  readonly targetPlayerId?: string;
  readonly type: GameEvent["type"];
}

interface JobDraft {
  readonly runAt: string;
  readonly type: JobType;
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
  readonly jobs?: readonly JobDraft[];
  readonly nextState: MatchState;
  readonly outbox?: readonly OutboxDraft[];
  readonly publicReasons: readonly string[];
}

function addSeconds(instant: string, seconds: number): string {
  return new Date(Date.parse(instant) + seconds * 1_000).toISOString();
}

function phaseDeadline(phase: MatchPhase, playerCount: number, now: string): string | null {
  const seconds = getPhaseDurationSeconds(phase, playerCount);
  return seconds === null ? null : addSeconds(now, seconds);
}

function scenarioFor(state: MatchState, content: GameContentBundle): ScenarioContent {
  const scenario = content.scenarios.scenarios.find(({ id }) => id === state.scenarioId);
  if (scenario === undefined) {
    throw new TypeError("Match scenario is absent from the supplied content bundle");
  }
  return scenario;
}

function activePlayers(state: MatchState): readonly MatchPlayerState[] {
  return state.players.filter(({ participation }) => participation === "ACTIVE");
}

function activeInRevealOrder(state: MatchState): readonly MatchPlayerState[] {
  const byId = new Map(activePlayers(state).map((player) => [player.id, player]));
  return state.revealOrder.flatMap((playerId) => {
    const player = byId.get(playerId);
    return player === undefined ? [] : [player];
  });
}

function playerLabel(player: MatchPlayerState): string {
  return `Игрок ${String(player.seat)}`;
}

function cardIdForReveal(player: MatchPlayerState, kind: RevealKind): string {
  const value =
    kind === "SKILL"
      ? player.cards.skillId
      : kind === "PAST"
        ? player.cards.pastId
        : player.cards.conditionId;
  if (value === null) {
    throw new TypeError(`${kind} reveal requires a dealt card`);
  }
  return value;
}

function revealFlag(kind: RevealKind): "condition" | "past" | "skill" {
  return kind === "SKILL" ? "skill" : kind === "PAST" ? "past" : "condition";
}

function revealKindForPhase(phase: MatchPhase): RevealKind | null {
  if (phase === "SKILL_REVEAL") return "SKILL";
  if (phase === "PAST_REVEAL") return "PAST";
  if (phase === "CONDITION_REVEAL") return "CONDITION";
  return null;
}

function discussionAfterReveal(kind: RevealKind): MatchPhase {
  return kind === "SKILL"
    ? "SKILL_DISCUSSION"
    : kind === "PAST"
      ? "PAST_DISCUSSION"
      : "CONDITION_DISCUSSION";
}

function revealPhaseAfterLetter(phase: MatchPhase): "CONDITION_REVEAL" | "PAST_REVEAL" {
  return phase === "LETTER_1_INTERFERENCE" || phase === "LETTER_1_CHIEF"
    ? "PAST_REVEAL"
    : "CONDITION_REVEAL";
}

function letterIndexForPhase(phase: MatchPhase): 0 | 1 {
  return phase === "LETTER_1_INTERFERENCE" || phase === "LETTER_1_CHIEF" ? 0 : 1;
}

function letterForPhase(state: MatchState, content: GameContentBundle): ScenarioLetter {
  const letter = scenarioFor(state, content).letters[
    letterIndexForPhase(state.phase ?? "READY_CHECK")
  ];
  if (letter === undefined) {
    throw new TypeError("Scenario must contain both normative letters");
  }
  return letter;
}

function letterStateForPhase(state: MatchState, content: GameContentBundle): MatchLetterState {
  const letter = letterForPhase(state, content);
  const stored = state.letters.find(({ id }) => id === letter.id);
  if (stored === undefined) {
    throw new TypeError(`Letter ${letter.id} is absent from the match snapshot`);
  }
  return stored;
}

function letterText(letter: ScenarioLetter, state: MatchLetterState): string {
  return state.altered ? (letter.alteredText ?? letter.id) : (letter.originalText ?? letter.id);
}

function formatLetter(letter: ScenarioLetter, state: MatchLetterState): string {
  const warning = state.doubt
    ? "\n\n⚠️ Целостность доставки вызывает сомнение."
    : state.altered
      ? "\n\n⚠️ Канал доставки мог быть изменён."
      : "";
  return `Малява · ${letter.title ?? letter.id}\n\n${letterText(letter, state)}${warning}`;
}

function formatStatusTable(state: MatchState, content: GameContentBundle): string {
  const byId = new Map(content.cards.statuses.map((status) => [status.id, status]));
  const rows = activeInRevealOrder(state).map((player) => {
    const status = player.cards.statusId === null ? undefined : byId.get(player.cards.statusId);
    if (status === undefined) {
      throw new TypeError("Status table requires a dealt status from the active bundle");
    }
    return `${playerLabel(player)} · ${status.title ?? status.id} · ранг ${String(status.rank)}\n${status.publicText ?? status.id}`;
  });
  return `Статусы\n\n${rows.join("\n\n")}`;
}

function formatReveal(
  player: MatchPlayerState,
  kind: RevealKind,
  content: GameContentBundle,
): string {
  const id = cardIdForReveal(player, kind);
  if (kind === "SKILL") {
    const card = content.cards.skills.find((candidate) => candidate.id === id);
    if (card === undefined) throw new TypeError(`Unknown skill ${id}`);
    return `Умение · ${playerLabel(player)} · ${card.title ?? card.id}\n${card.publicText ?? card.id}\nТеги: ${card.tags.join(", ")}.`;
  }
  if (kind === "PAST") {
    const card = content.cards.pasts.find((candidate) => candidate.id === id);
    if (card === undefined) throw new TypeError(`Unknown past ${id}`);
    return `Прошлое · ${playerLabel(player)} · ${card.title ?? card.id}\nФакт: ${card.fact ?? card.id}\nКосяк: ${card.flaw ?? card.id}`;
  }
  const card = content.cards.conditions.find((candidate) => candidate.id === id);
  if (card === undefined) throw new TypeError(`Unknown condition ${id}`);
  const blocked = card.blockedTags.length === 0 ? "нет" : card.blockedTags.join(", ");
  return `Состояние · ${playerLabel(player)} · ${card.title ?? card.id}\n${card.publicText ?? card.id}\nТяжесть: ${card.severity}. Блокировки: ${blocked}.`;
}

function formatPressureReveal(
  player: MatchPlayerState,
  reveal: "ITEM" | "TASK",
  content: GameContentBundle,
): string {
  if (reveal === "ITEM") {
    const card = content.cards.items.find(({ id }) => id === player.cards.itemId);
    if (card === undefined) throw new TypeError("Pressure item reveal requires a dealt item");
    return `Надавить · ${playerLabel(player)} раскрывает предмет\n${card.title ?? card.id}\n${card.publicText ?? card.id}`;
  }
  const card = content.cards.tasks.find(({ id }) => id === player.cards.taskId);
  if (card === undefined) throw new TypeError("Pressure task reveal requires a dealt task");
  return `Надавить · ${playerLabel(player)} раскрывает задание\n${card.title ?? card.id}\n${card.publicText ?? card.id}`;
}

function jobDraftsForState(state: MatchState): readonly JobDraft[] {
  if (state.phase === null) return [];
  const jobs: JobDraft[] = [];
  if (state.nextRevealAt !== null) {
    jobs.push({ runAt: state.nextRevealAt, type: "REVEAL_STEP" });
    return jobs;
  }
  if (state.deadlineAt !== null) {
    jobs.push({ runAt: state.deadlineAt, type: "PHASE_DEADLINE" });
  }
  const subphase = state.activeSubphase;
  if (subphase?.kind === "PRESSURE") {
    jobs.push({ runAt: subphase.deadlineAt, type: "PRESSURE_DEADLINE" });
  } else if (subphase?.kind === "RIOT_DISCUSSION") {
    jobs.push({ runAt: subphase.deadlineAt, type: "RIOT_DISCUSSION_DEADLINE" });
  } else if (subphase?.kind === "RIOT_VOTE") {
    jobs.push({ runAt: subphase.deadlineAt, type: "RIOT_VOTE_DEADLINE" });
  }
  return jobs;
}

function finalize(
  previousState: MatchState,
  draft: ResolutionDraft,
  context: ResolutionContext,
): AcceptedResolution {
  const revision = previousState.revision + 1;
  if (draft.nextState.revision !== revision) {
    throw new TypeError("T09 resolution must increment the match revision exactly once");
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
  const callbackDrafts = [...(draft.callbacks ?? [])];
  const outboxDrafts = [...(draft.outbox ?? [])];
  appendRefreshablePanels(state, callbackDrafts, outboxDrafts);
  const jobs = (draft.jobs ?? jobDraftsForState(state)).map((job, index): ScheduledJobIntent => ({
    expectedRevision: revision,
    id: context.createId("JOB", revision * 10 + index),
    matchId: state.id,
    phase: state.phase ?? "DEBRIEF",
    runAt: job.runAt,
    type: job.type,
  }));
  const callbackIntents = callbackDrafts.map((callback, index): CallbackIntent => ({
    actionType: callback.actionType,
    actorId: callback.actorId,
    expectedRevision: revision,
    expiresAt: callback.expiresAt,
    matchId: state.id,
    payload: callback.payload,
    token: context.createId("CALLBACK", revision * 100 + index),
  }));
  const outboxIntents = outboxDrafts.map((intent, index): OutboxIntent => ({
    audience: intent.audience,
    dedupeKey: `match:${state.id}:revision:${String(revision)}:t09:${intent.key}`,
    id: context.createId("OUTBOX", revision * 100 + index),
    payload: replaceCallbackPlaceholders(intent.payload, callbackIntents),
    type: intent.type ?? "sendMessage",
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

function replaceCallbackPlaceholders(
  value: Readonly<Record<string, unknown>>,
  callbacks: readonly CallbackIntent[],
): Readonly<Record<string, unknown>> {
  const serialized = JSON.stringify(value);
  const replaced = callbacks.reduce(
    (result, callback, index) =>
      result.replaceAll(`__CALLBACK_${String(index)}__`, `t:${callback.token}`),
    serialized,
  );
  return JSON.parse(replaced) as Readonly<Record<string, unknown>>;
}

function appendRefreshablePanels(
  state: MatchState,
  callbacks: CallbackDraft[],
  outbox: OutboxDraft[],
): void {
  if (state.phase === null || state.status !== "ACTIVE") return;
  const expiry =
    state.activeSubphase?.deadlineAt ??
    state.deadlineAt ??
    addSeconds(new Date(0).toISOString(), 1);
  const hasAction = (actionType: T09ActionCommand["type"]): boolean =>
    callbacks.some((callback) => callback.actionType === actionType);
  const addButton = (
    callback: CallbackDraft,
    player: MatchPlayerState,
    key: string,
    text: string,
    label: string,
  ): void => {
    const index = callbacks.length;
    callbacks.push(callback);
    outbox.push({
      audience: `player:${player.id}`,
      key,
      payload: {
        chat_id: player.userId,
        reply_markup: {
          inline_keyboard: [[{ callback_data: `__CALLBACK_${String(index)}__`, text: label }]],
        },
        text,
      },
    });
  };

  const beforeTeam = ![
    "TEAM_REVEAL",
    "ESCAPE_STAGE_1",
    "ESCAPE_STAGE_2",
    "ESCAPE_STAGE_3",
    "DEBRIEF",
  ].includes(state.phase);
  if (beforeTeam) {
    for (const letter of state.letters) {
      const recipient = state.players.find(({ id }) => id === letter.recipientPlayerId);
      const alreadyIssued = callbacks.some(
        (callback) =>
          callback.actionType === "PUBLISH_LETTER_COPY" &&
          callback.payload["letterId"] === letter.id,
      );
      if (letter.status === "PRIVATE" && recipient?.participation === "ACTIVE" && !alreadyIssued) {
        addButton(
          {
            actionType: "PUBLISH_LETTER_COPY",
            actorId: recipient.userId,
            expiresAt: expiry,
            payload: { letterId: letter.id },
          },
          recipient,
          `letter-copy-refresh:${letter.id}`,
          "Системная копия по-прежнему доступна для законной публикации.",
          "Опубликовать в камере",
        );
      }
    }
  }

  const subphase = state.activeSubphase;
  if (subphase?.kind === "PRESSURE" && !hasAction("RESOLVE_PRESSURE")) {
    const target = state.players.find(({ id }) => id === subphase.targetPlayerId);
    if (target !== undefined) {
      for (const reveal of pressureOptions(target)) {
        addButton(
          {
            actionType: "RESOLVE_PRESSURE",
            actorId: target.userId,
            expiresAt: subphase.deadlineAt,
            payload: { reveal },
          },
          target,
          `pressure-refresh:${target.id}:${reveal.toLowerCase()}`,
          "Выбор «Надавить» остаётся активным.",
          reveal === "ITEM" ? "Раскрыть предмет" : "Раскрыть задание",
        );
      }
    }
    return;
  }

  if (subphase?.kind === "RIOT_VOTE" && !hasAction("CAST_RIOT_VOTE")) {
    const panels = riotVotePanels(state, subphase.deadlineAt);
    const offset = callbacks.length;
    callbacks.push(...panels.callbacks);
    outbox.push(
      ...panels.outbox.map((intent) => ({
        ...intent,
        payload: shiftCallbackPlaceholders(intent.payload, offset),
      })),
    );
    return;
  }

  if (
    subphase === null &&
    DISCUSSION_PHASES.includes(state.phase as (typeof DISCUSSION_PHASES)[number])
  ) {
    const leader = state.players.find(({ id }) => id === state.leaderPlayerId);
    if (
      !state.usedPowers.includes("PRESSURE") &&
      !hasAction("START_PRESSURE") &&
      leader !== undefined
    ) {
      for (const target of activePlayers(state).filter(
        (player) => player.id !== leader.id && pressureOptions(player).length > 0,
      )) {
        addButton(
          {
            actionType: "START_PRESSURE",
            actorId: leader.userId,
            expiresAt: expiry,
            payload: { targetPlayerId: target.id },
          },
          leader,
          `pressure-refresh:${target.id}`,
          "Власть: «Надавить» доступно один раз за матч.",
          `Надавить: ${playerLabel(target)}`,
        );
      }
    } else if (
      state.usedPowers.includes("PRESSURE") &&
      !state.usedPowers.includes("RIOT") &&
      !hasAction("START_RIOT")
    ) {
      for (const player of activePlayers(state)) {
        addButton(
          {
            actionType: "START_RIOT",
            actorId: player.userId,
            expiresAt: expiry,
            payload: {},
          },
          player,
          `riot-refresh:${player.id}`,
          "Первый действующий игрок всё ещё может объявить беспредел.",
          "Объявить беспредел",
        );
      }
    }
  }
}

function shiftCallbackPlaceholders(
  payload: Readonly<Record<string, unknown>>,
  offset: number,
): Readonly<Record<string, unknown>> {
  return JSON.parse(
    JSON.stringify(payload).replace(
      /__CALLBACK_(\d+)__/gu,
      (_match: string, index: string) => `__CALLBACK_${String(Number(index) + offset)}__`,
    ),
  ) as Readonly<Record<string, unknown>>;
}

function reject(state: MatchState, code: RejectedResolution["code"]): RejectedResolution {
  return deepFreeze({
    callbackIntents: [],
    code,
    events: [],
    jobs: [],
    ok: false,
    outboxIntents: [],
    publicReasons: [],
    state,
    usedFacts: [],
  });
}

function callbacksWithButtons(
  callbacks: readonly CallbackDraft[],
  labels: readonly string[],
): readonly (readonly Readonly<{ callback_data: string; text: string }>[])[] {
  return callbacks.map((_callback, index) => [
    { callback_data: `__CALLBACK_${String(index)}__`, text: labels[index] ?? "Выбрать" },
  ]);
}

function enterRevealPhase(
  state: MatchState,
  phase: "CONDITION_REVEAL" | "PAST_REVEAL" | "SKILL_REVEAL",
  now: string,
): MatchState {
  const count = activeInRevealOrder(state).filter(
    (player) => !player.publicReveals[revealFlag(revealKindForPhase(phase) ?? "SKILL")],
  ).length;
  const deadlineAt = addSeconds(now, count * 10);
  return {
    ...state,
    activeSubphase: null,
    deadlineAt,
    nextRevealAt: count === 0 ? null : addSeconds(now, 10),
    phase,
    phaseIteration: 1,
    revision: state.revision + 1,
  };
}

function phaseTransitionEvent(from: MatchPhase | null, to: MatchPhase): EventDraft {
  return {
    audience: "public",
    payload: { fromPhase: from, toPhase: to, trigger: "T09" },
    type: "PHASE_TRANSITIONED",
  };
}

function discussionPanelDrafts(
  state: MatchState,
  content: GameContentBundle,
): Readonly<{ callbacks: readonly CallbackDraft[]; outbox: readonly OutboxDraft[] }> {
  if (
    state.phase === null ||
    !DISCUSSION_PHASES.includes(state.phase as (typeof DISCUSSION_PHASES)[number])
  ) {
    return { callbacks: [], outbox: [] };
  }
  const callbacks: CallbackDraft[] = [];
  const outbox: OutboxDraft[] = [
    {
      audience: "public",
      key: `discussion:${state.phase.toLowerCase()}`,
      payload: {
        chat_id: state.groupChatId,
        text: `Обсуждение · ${state.phase}\nДо конца: ${state.deadlineAt ?? "без дедлайна"}.`,
      },
    },
  ];
  const leader = state.players.find(({ id }) => id === state.leaderPlayerId);
  if (!state.usedPowers.includes("PRESSURE") && leader?.participation === "ACTIVE") {
    const targets = activePlayers(state).filter(
      (player) => player.id !== leader.id && pressureOptions(player).length > 0,
    );
    const startIndex = callbacks.length;
    callbacks.push(
      ...targets.map((target): CallbackDraft => ({
        actionType: "START_PRESSURE",
        actorId: leader.userId,
        expiresAt: state.deadlineAt ?? addSeconds(new Date(0).toISOString(), 1),
        payload: { targetPlayerId: target.id },
      })),
    );
    if (targets.length > 0) {
      outbox.push({
        audience: `player:${leader.id}`,
        key: "pressure-panel",
        payload: {
          chat_id: leader.userId,
          reply_markup: {
            inline_keyboard: targets.map((target, index) => [
              {
                callback_data: `__CALLBACK_${String(startIndex + index)}__`,
                text: `Надавить: ${playerLabel(target)}`,
              },
            ]),
          },
          text: "Власть: «Надавить» доступно один раз за матч.",
        },
      });
    }
  } else if (state.usedPowers.includes("PRESSURE") && !state.usedPowers.includes("RIOT")) {
    for (const player of activePlayers(state)) {
      const index = callbacks.length;
      callbacks.push({
        actionType: "START_RIOT",
        actorId: player.userId,
        expiresAt: state.deadlineAt ?? addSeconds(new Date(0).toISOString(), 1),
        payload: {},
      });
      outbox.push({
        audience: `player:${player.id}`,
        key: `riot-panel:${player.id}`,
        payload: {
          chat_id: player.userId,
          reply_markup: {
            inline_keyboard: [
              [
                {
                  callback_data: `__CALLBACK_${String(index)}__`,
                  text: "Объявить беспредел",
                },
              ],
            ],
          },
          text: "После «Надавить» первый действующий игрок может объявить беспредел.",
        },
      });
    }
  }
  void content;
  return { callbacks, outbox };
}

function pressureOptions(player: MatchPlayerState): readonly ("ITEM" | "TASK")[] {
  const options: ("ITEM" | "TASK")[] = [];
  if (!player.publicReveals.item && player.cards.itemId !== null) options.push("ITEM");
  if (!player.publicReveals.task && player.cards.taskId !== null) options.push("TASK");
  return options;
}

function shiftPhaseDeadline(state: MatchState, seconds: number): string {
  if (state.deadlineAt === null) {
    throw new TypeError("A mandatory subphase requires a finite main phase deadline");
  }
  return addSeconds(state.deadlineAt, seconds);
}

function deterministicPressureChoice(state: MatchState, target: MatchPlayerState): "ITEM" | "TASK" {
  const options = pressureOptions(target);
  if (options.length === 0) throw new TypeError("Pressure timeout has no admissible choice");
  let hash = state.seed >>> 0;
  for (const character of `${state.id}:${target.id}:PRESSURE`) {
    hash = Math.imul(hash ^ character.charCodeAt(0), 16_777_619) >>> 0;
  }
  return options[hash % options.length] ?? options[0] ?? "ITEM";
}

function markPressureReveal(
  state: MatchState,
  targetPlayerId: string,
  reveal: "ITEM" | "TASK",
): readonly MatchPlayerState[] {
  return state.players.map((player) =>
    player.id !== targetPlayerId
      ? player
      : {
          ...player,
          itemRevealed: reveal === "ITEM" ? true : player.itemRevealed,
          publicReveals: {
            ...player.publicReveals,
            ...(reveal === "ITEM" ? { item: true } : { task: true }),
          },
        },
  );
}

export function selectLeaderPlayerId(
  state: MatchState,
  content: GameContentBundle,
  excludedPlayerIds: readonly string[] = [],
): string | null {
  const excluded = new Set(excludedPlayerIds);
  const ranks = new Map(content.cards.statuses.map((status) => [status.id, status.rank]));
  const [leader] = activePlayers(state)
    .filter((player) => !excluded.has(player.id))
    .sort((left, right) => {
      const rankDifference =
        (ranks.get(right.cards.statusId ?? "") ?? -1) -
        (ranks.get(left.cards.statusId ?? "") ?? -1);
      return rankDifference === 0 ? left.seat - right.seat : rankDifference;
    });
  return leader?.id ?? null;
}

export function beginStatusReveal(
  state: MatchState,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  if (state.phase !== "PRIVATE_DEAL" || state.status !== "ACTIVE") {
    return reject(state, "STALE_ACTION");
  }
  const nextState: MatchState = {
    ...state,
    activeSubphase: null,
    deadlineAt: phaseDeadline("STATUS_REVEAL", activePlayers(state).length, context.now),
    nextRevealAt: null,
    phase: "STATUS_REVEAL",
    phaseIteration: 1,
    players: state.players.map((player) => ({
      ...player,
      publicReveals: { ...player.publicReveals, status: true },
    })),
    revision: state.revision + 1,
  };
  return finalize(
    state,
    {
      events: [
        phaseTransitionEvent(state.phase, "STATUS_REVEAL"),
        { audience: "public", payload: { reveal: "STATUS_TABLE" }, type: "REVEAL_PUBLISHED" },
      ],
      nextState,
      outbox: [
        {
          audience: "public",
          key: "status-table",
          payload: { chat_id: state.groupChatId, text: formatStatusTable(nextState, content) },
        },
      ],
      publicReasons: ["STATUS_TABLE_PUBLISHED"],
    },
    context,
  );
}

function enterDiscussion(
  state: MatchState,
  kind: RevealKind,
  content: GameContentBundle,
  context: ResolutionContext,
  revealEvent: EventDraft,
  revealOutbox: OutboxDraft,
): AcceptedResolution {
  const phase = discussionAfterReveal(kind);
  const nextState: MatchState = {
    ...state,
    activeSubphase: null,
    deadlineAt: phaseDeadline(phase, activePlayers(state).length, context.now),
    nextRevealAt: null,
    phase,
    phaseIteration: 1,
    revision: state.revision + 1,
  };
  const actions = discussionPanelDrafts(nextState, content);
  return finalize(
    state,
    {
      callbacks: actions.callbacks,
      events: [revealEvent, phaseTransitionEvent(state.phase, phase)],
      nextState,
      outbox: [revealOutbox, ...actions.outbox],
      publicReasons: ["PLAYER_REVEALED", "DISCUSSION_STARTED"],
    },
    context,
  );
}

function revealStep(
  state: MatchState,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  if (state.phase === null) return reject(state, "STALE_ACTION");
  const kind = revealKindForPhase(state.phase);
  if (kind === null || state.nextRevealAt === null) return reject(state, "STALE_ACTION");
  const flag = revealFlag(kind);
  const player = activeInRevealOrder(state).find((candidate) => !candidate.publicReveals[flag]);
  if (player === undefined) return reject(state, "STALE_ACTION");
  const players = state.players.map((candidate) =>
    candidate.id === player.id
      ? { ...candidate, publicReveals: { ...candidate.publicReveals, [flag]: true } }
      : candidate,
  );
  const remaining = activeInRevealOrder({ ...state, players }).filter(
    (candidate) => !candidate.publicReveals[flag],
  );
  const event: EventDraft = {
    audience: "public",
    payload: { cardId: cardIdForReveal(player, kind), playerId: player.id, reveal: kind },
    targetPlayerId: player.id,
    type: "REVEAL_PUBLISHED",
  };
  const outbox: OutboxDraft = {
    audience: "public",
    key: `${kind.toLowerCase()}:${player.id}`,
    payload: { chat_id: state.groupChatId, text: formatReveal(player, kind, content) },
  };
  if (remaining.length === 0) {
    return enterDiscussion({ ...state, players }, kind, content, context, event, outbox);
  }
  const nextState: MatchState = {
    ...state,
    nextRevealAt: addSeconds(context.now, 10),
    phaseIteration: state.phaseIteration + 1,
    players,
    revision: state.revision + 1,
  };
  return finalize(
    state,
    {
      events: [event],
      nextState,
      outbox: [outbox],
      publicReasons: ["PLAYER_REVEALED"],
    },
    context,
  );
}

export function enterInterference(
  state: MatchState,
  phase: "LETTER_1_INTERFERENCE" | "LETTER_2_INTERFERENCE",
  content: GameContentBundle,
  context: ResolutionContext,
): AcceptedResolution {
  const settlement = settleDiscussionDeals(state, content);
  const settledState = settlement.nextState;
  const scenario = scenarioFor(settledState, content);
  const letter = scenario.letters[phase === "LETTER_1_INTERFERENCE" ? 0 : 1];
  if (letter === undefined) throw new TypeError("Scenario must contain two letters");
  const stored: MatchLetterState = {
    altered: false,
    chiefDecision: null,
    doubt: false,
    id: letter.id,
    interference: null,
    recipientPlayerId: null,
    status: "PENDING",
  };
  const deadlineAt = phaseDeadline(phase, activePlayers(settledState).length, context.now);
  if (deadlineAt === null) throw new TypeError("Interference window must have a deadline");
  const nextState: MatchState = {
    ...settledState,
    activeSubphase: null,
    deadlineAt,
    letters: [...settledState.letters.filter(({ id }) => id !== letter.id), stored],
    nextRevealAt: null,
    phase,
    phaseIteration: 1,
    remainingExclusionSlots: settledState.remainingExclusionSlots,
    revision: state.revision + 1,
  };
  const snitch = activePlayers(settledState).find(({ role }) => role === "SNITCH");
  const canInterfere =
    snitch !== undefined && !settledState.usedPowers.includes("LETTER_INTERFERENCE");
  const callbacks: CallbackDraft[] = canInterfere
    ? (["PASS", "ALTER", "DELAY", "DOUBT"] as const).map((choice) => ({
        actionType: "LETTER_INTERFERENCE" as const,
        actorId: snitch.userId,
        expiresAt: deadlineAt,
        payload: { choice },
      }))
    : [];
  const outbox: OutboxDraft[] = [
    {
      audience: "public",
      key: `letter-channel:${String(letterIndexForPhase(phase) + 1)}`,
      payload: {
        chat_id: settledState.groupChatId,
        text: "Проверяется канал доставки · 15 секунд",
      },
    },
  ];
  if (snitch !== undefined && callbacks.length > 0) {
    outbox.push({
      audience: `player:${snitch.id}`,
      key: `letter-interference-panel:${String(letterIndexForPhase(phase) + 1)}`,
      payload: {
        chat_id: snitch.userId,
        reply_markup: {
          inline_keyboard: callbacksWithButtons(callbacks, [
            "Пропустить",
            "Изменить",
            "Задержать",
            "Оставить текст, посеять сомнение",
          ]),
        },
        text: "Вмешательство одно на две малявы. Изменение, задержка и сомнение расходуют его.",
      },
    });
  }
  return finalize(
    state,
    {
      callbacks,
      events: [...settlement.events, phaseTransitionEvent(state.phase, phase)],
      nextState,
      outbox: [...settlement.outbox, ...outbox],
      publicReasons: [...settlement.publicReasons, "LETTER_CHANNEL_CHECK_STARTED"],
    },
    context,
  );
}

function resolveInterference(
  state: MatchState,
  command: LetterInterferenceCommand,
  context: ResolutionContext,
): ResolutionResult {
  if (state.phase !== "LETTER_1_INTERFERENCE" && state.phase !== "LETTER_2_INTERFERENCE") {
    return reject(state, "STALE_ACTION");
  }
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  if (actor?.role !== "SNITCH" || actor.participation !== "ACTIVE") {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const phase = state.phase;
  const letter = state.letters.find(
    ({ id }) => id === scenarioForStateLetterId(state, letterIndexForPhase(phase)),
  );
  if (letter?.interference !== null) return reject(state, "STALE_ACTION");
  const consumes = command.payload.choice !== "PASS";
  if (consumes && state.usedPowers.includes("LETTER_INTERFERENCE")) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const updated: MatchLetterState = {
    ...letter,
    altered: command.payload.choice === "ALTER",
    doubt: command.payload.choice === "DOUBT",
    interference: command.payload.choice,
    status: command.payload.choice === "DELAY" ? "DELAYED" : letter.status,
  };
  const nextState: MatchState = {
    ...state,
    letters: state.letters.map((candidate) => (candidate.id === letter.id ? updated : candidate)),
    revision: state.revision + 1,
    usedPowers: consumes ? [...state.usedPowers, "LETTER_INTERFERENCE"] : state.usedPowers,
  };
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: "debrief",
          payload: { choice: command.payload.choice, letterId: letter.id },
          type: "LETTER_INTERFERENCE_DECIDED",
        },
      ],
      nextState,
      outbox: [
        {
          audience: `player:${actor.id}`,
          key: `letter-interference-recorded:${letter.id}`,
          payload: { chat_id: actor.userId, text: "Решение по каналу зафиксировано." },
        },
      ],
      publicReasons: ["LETTER_INTERFERENCE_RECORDED"],
    },
    context,
  );
}

function scenarioForStateLetterId(state: MatchState, index: 0 | 1): string {
  const current = state.letters[index];
  if (current !== undefined) return current.id;
  const pending = state.letters.find(({ status }) => status === "PENDING" || status === "DELAYED");
  if (pending === undefined) throw new TypeError("Current letter is absent from state");
  return pending.id;
}

function enterChiefDecision(
  state: MatchState,
  content: GameContentBundle,
  context: ResolutionContext,
): AcceptedResolution {
  if (state.phase !== "LETTER_1_INTERFERENCE" && state.phase !== "LETTER_2_INTERFERENCE") {
    throw new TypeError("Chief decision can only follow an interference window");
  }
  const original = letterStateForPhase(state, content);
  const letter =
    original.interference === null ? { ...original, interference: "PASS" as const } : original;
  if (letter.interference === "DELAY") {
    return publishDelayedAtNextStage(
      { ...state, letters: state.letters.map((item) => (item.id === letter.id ? letter : item)) },
      content,
      context,
    );
  }
  const phase: "LETTER_1_CHIEF" | "LETTER_2_CHIEF" =
    state.phase === "LETTER_1_INTERFERENCE" ? "LETTER_1_CHIEF" : "LETTER_2_CHIEF";
  const deadlineAt = phaseDeadline(phase, activePlayers(state).length, context.now);
  if (deadlineAt === null) throw new TypeError("Chief letter window must have a deadline");
  const leader = state.players.find(({ id }) => id === state.leaderPlayerId);
  if (leader?.participation !== "ACTIVE") {
    throw new TypeError("Chief letter window requires an active leader");
  }
  const delivered: MatchLetterState = { ...letter, status: "PRIVATE" };
  const nextState: MatchState = {
    ...state,
    deadlineAt,
    letters: state.letters.map((item) => (item.id === delivered.id ? delivered : item)),
    phase,
    phaseIteration: 1,
    revision: state.revision + 1,
  };
  const recipients = activePlayers(state).filter(({ id }) => id !== leader.id);
  const callbacks: CallbackDraft[] = [
    {
      actionType: "LETTER_CHIEF_DECISION",
      actorId: leader.userId,
      expiresAt: deadlineAt,
      payload: { decision: "PUBLISH" },
    },
    ...recipients.map((recipient): CallbackDraft => ({
      actionType: "LETTER_CHIEF_DECISION",
      actorId: leader.userId,
      expiresAt: deadlineAt,
      payload: { decision: "FORWARD", recipientPlayerId: recipient.id },
    })),
    {
      actionType: "LETTER_CHIEF_DECISION",
      actorId: leader.userId,
      expiresAt: deadlineAt,
      payload: { decision: "DELAY" },
    },
  ];
  return finalize(
    state,
    {
      callbacks,
      events: [phaseTransitionEvent(state.phase, phase)],
      nextState,
      outbox: [
        {
          audience: `player:${leader.id}`,
          key: `letter-chief-panel:${delivered.id}`,
          payload: {
            chat_id: leader.userId,
            reply_markup: {
              inline_keyboard: [
                [{ callback_data: "__CALLBACK_0__", text: "Опубликовать всем" }],
                ...recipients.map((recipient, index) => [
                  {
                    callback_data: `__CALLBACK_${String(index + 1)}__`,
                    text: `Передать: ${playerLabel(recipient)}`,
                  },
                ]),
                [
                  {
                    callback_data: `__CALLBACK_${String(callbacks.length - 1)}__`,
                    text: "Задержать",
                  },
                ],
              ],
            },
            text: `${formatLetter(letterForPhase(state, content), delivered)}\n\nРешение Главного · 25 секунд.`,
          },
        },
      ],
      publicReasons: ["LETTER_DELIVERED_TO_CHIEF"],
    },
    context,
  );
}

function letterPublicationDraft(
  state: MatchState,
  content: GameContentBundle,
  letter: MatchLetterState,
  key: string,
): OutboxDraft {
  const scenarioLetter = scenarioFor(state, content).letters.find(({ id }) => id === letter.id);
  if (scenarioLetter === undefined) throw new TypeError(`Unknown scenario letter ${letter.id}`);
  return {
    audience: "public",
    key,
    payload: { chat_id: state.groupChatId, text: formatLetter(scenarioLetter, letter) },
  };
}

function publishDelayedAtNextStage(
  state: MatchState,
  content: GameContentBundle,
  context: ResolutionContext,
): AcceptedResolution {
  if (state.phase === null) throw new TypeError("Delayed letter requires an active phase");
  const current = letterStateForPhase(state, content);
  const published: MatchLetterState = { ...current, chiefDecision: "DELAY", status: "PUBLIC" };
  const phase = revealPhaseAfterLetter(state.phase);
  const nextState: MatchState = enterRevealPhase(
    {
      ...state,
      letters: state.letters.map((letter) => (letter.id === current.id ? published : letter)),
    },
    phase,
    context.now,
  );
  return finalize(
    state,
    {
      events: [
        {
          audience: "public",
          payload: { letterId: current.id, reason: "DELAYED_AUTO_PUBLICATION" },
          type: "LETTER_PUBLISHED",
        },
        phaseTransitionEvent(state.phase, phase),
      ],
      nextState,
      outbox: [letterPublicationDraft(state, content, published, `letter-auto:${published.id}`)],
      publicReasons: ["DELAYED_LETTER_PUBLISHED", "REVEAL_PHASE_STARTED"],
    },
    context,
  );
}

function chiefDecision(
  state: MatchState,
  command: LetterChiefDecisionCommand,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  if (state.phase !== "LETTER_1_CHIEF" && state.phase !== "LETTER_2_CHIEF") {
    return reject(state, "STALE_ACTION");
  }
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  if (actor?.id !== state.leaderPlayerId || actor.participation !== "ACTIVE") {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const current = letterStateForPhase(state, content);
  if (current.chiefDecision !== null || current.status !== "PRIVATE") {
    return reject(state, "STALE_ACTION");
  }
  let recipient: MatchPlayerState | undefined;
  if (command.payload.decision === "FORWARD") {
    recipient = activePlayers(state).find(({ id }) => id === command.payload.recipientPlayerId);
    if (recipient === undefined || recipient.id === actor.id)
      return reject(state, "FORBIDDEN_ACTION");
  } else if (command.payload.recipientPlayerId !== undefined) {
    return reject(state, "INVALID_ACTION");
  }
  const decided: MatchLetterState = {
    ...current,
    chiefDecision: command.payload.decision,
    recipientPlayerId: recipient?.id ?? null,
    status:
      command.payload.decision === "PUBLISH"
        ? "PUBLIC"
        : command.payload.decision === "FORWARD"
          ? "PRIVATE"
          : "DELAYED",
  };
  const phase = revealPhaseAfterLetter(state.phase);
  let nextState: MatchState = enterRevealPhase(
    {
      ...state,
      letters: state.letters.map((letter) => (letter.id === current.id ? decided : letter)),
    },
    phase,
    context.now,
  );
  const callbacks: CallbackDraft[] = [];
  const outbox: OutboxDraft[] = [];
  const events: EventDraft[] = [
    {
      actorPlayerId: actor.id,
      audience: "debrief",
      payload: { decision: command.payload.decision, letterId: current.id },
      type: "LETTER_DECIDED",
    },
  ];
  if (command.payload.decision === "PUBLISH" || command.payload.decision === "DELAY") {
    outbox.push(letterPublicationDraft(state, content, decided, `letter-public:${decided.id}`));
    events.push({
      audience: "public",
      payload: { letterId: decided.id },
      type: "LETTER_PUBLISHED",
    });
    nextState = {
      ...nextState,
      letters: nextState.letters.map((letter) =>
        letter.id === decided.id ? { ...decided, status: "PUBLIC" } : letter,
      ),
    };
  } else if (recipient !== undefined) {
    callbacks.push({
      actionType: "PUBLISH_LETTER_COPY",
      actorId: recipient.userId,
      expiresAt: nextState.deadlineAt ?? addSeconds(context.now, 10),
      payload: { letterId: decided.id },
    });
    const scenarioLetter = scenarioFor(state, content).letters.find(({ id }) => id === decided.id);
    if (scenarioLetter === undefined)
      throw new TypeError("Forwarded letter is absent from content");
    outbox.push({
      audience: `player:${recipient.id}`,
      key: `letter-copy:${decided.id}:${recipient.id}`,
      payload: {
        chat_id: recipient.userId,
        reply_markup: {
          inline_keyboard: [[{ callback_data: "__CALLBACK_0__", text: "Опубликовать в камере" }]],
        },
        text: `Системная копия; подделать её через интерфейс нельзя.\n\n${formatLetter(scenarioLetter, decided)}`,
      },
    });
  }
  events.push(phaseTransitionEvent(state.phase, phase));
  return finalize(
    state,
    {
      callbacks,
      events,
      nextState,
      outbox,
      publicReasons: ["LETTER_CHIEF_DECISION_APPLIED", "REVEAL_PHASE_STARTED"],
    },
    context,
  );
}

function publishLetterCopy(
  state: MatchState,
  command: Extract<T09ActionCommand, { type: "PUBLISH_LETTER_COPY" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  if (state.phase === null || state.phase === "TEAM_REVEAL" || state.status !== "ACTIVE") {
    return reject(state, "STALE_ACTION");
  }
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  const letter = state.letters.find(({ id }) => id === command.payload.letterId);
  if (
    actor?.participation !== "ACTIVE" ||
    letter?.recipientPlayerId !== actor.id ||
    letter.status !== "PRIVATE"
  ) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const published: MatchLetterState = { ...letter, status: "PUBLIC" };
  const nextState: MatchState = {
    ...state,
    letters: state.letters.map((candidate) => (candidate.id === letter.id ? published : candidate)),
    revision: state.revision + 1,
  };
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: "public",
          payload: { letterId: letter.id, reason: "RECIPIENT_PUBLICATION" },
          type: "LETTER_PUBLISHED",
        },
      ],
      nextState,
      outbox: [letterPublicationDraft(state, content, published, `letter-recipient:${letter.id}`)],
      publicReasons: ["LETTER_COPY_PUBLISHED"],
    },
    context,
  );
}

function startPressure(
  state: MatchState,
  command: Extract<T09ActionCommand, { type: "START_PRESSURE" }>,
  context: ResolutionContext,
): ResolutionResult {
  if (
    state.phase === null ||
    !DISCUSSION_PHASES.includes(state.phase as (typeof DISCUSSION_PHASES)[number]) ||
    state.activeSubphase !== null ||
    state.usedPowers.includes("PRESSURE")
  ) {
    return reject(state, "STALE_ACTION");
  }
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  const target = activePlayers(state).find(({ id }) => id === command.payload.targetPlayerId);
  if (
    actor?.id !== state.leaderPlayerId ||
    actor.participation !== "ACTIVE" ||
    target === undefined ||
    target.id === actor.id
  ) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const options = pressureOptions(target);
  if (options.length === 0) return reject(state, "INVALID_ACTION");
  const subphaseDeadline = addSeconds(context.now, 30);
  const nextState: MatchState = {
    ...state,
    activeSubphase: {
      deadlineAt: subphaseDeadline,
      initiatedByPlayerId: actor.id,
      kind: "PRESSURE",
      targetPlayerId: target.id,
    },
    deadlineAt: shiftPhaseDeadline(state, 30),
    revision: state.revision + 1,
    usedPowers: [...state.usedPowers, "PRESSURE"],
  };
  const callbacks = options.map((reveal): CallbackDraft => ({
    actionType: "RESOLVE_PRESSURE",
    actorId: target.userId,
    expiresAt: subphaseDeadline,
    payload: { reveal },
  }));
  return finalize(
    state,
    {
      callbacks,
      events: [
        {
          actorPlayerId: actor.id,
          audience: "public",
          payload: { targetPlayerId: target.id },
          targetPlayerId: target.id,
          type: "PRESSURE_STARTED",
        },
      ],
      nextState,
      outbox: [
        {
          audience: "public",
          key: "pressure-started",
          payload: {
            chat_id: state.groupChatId,
            text: `Главный применил «Надавить» к ${playerLabel(target)}. Выбор длится 30 секунд.`,
          },
        },
        {
          audience: `player:${target.id}`,
          key: `pressure-choice:${target.id}`,
          payload: {
            chat_id: target.userId,
            reply_markup: {
              inline_keyboard: callbacksWithButtons(
                callbacks,
                options.map((option) =>
                  option === "ITEM" ? "Раскрыть предмет" : "Раскрыть задание",
                ),
              ),
            },
            text: "Выберите один допустимый элемент. При тайм-ауте бот выберет детерминированно.",
          },
        },
      ],
      publicReasons: ["PRESSURE_STARTED"],
    },
    context,
  );
}

function finishPressure(
  state: MatchState,
  reveal: "ITEM" | "TASK",
  reason: "AUTO_TIMEOUT" | "PLAYER_CHOICE",
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const subphase = state.activeSubphase;
  if (subphase?.kind !== "PRESSURE") return reject(state, "STALE_ACTION");
  const target = state.players.find(({ id }) => id === subphase.targetPlayerId);
  if (target === undefined || !pressureOptions(target).includes(reveal)) {
    return reject(state, "INVALID_ACTION");
  }
  const players = markPressureReveal(state, target.id, reveal);
  const baseState: MatchState = {
    ...state,
    activeSubphase: null,
    players,
    revision: state.revision + 1,
  };
  const actions = discussionPanelDrafts(baseState, content);
  const disruptedWithoutPenalty =
    reveal === "TASK" &&
    state.phase === "CONDITION_DISCUSSION" &&
    (() => {
      const phaseKey = `${state.phase}:${String(state.phaseIteration)}`;
      const priorOfferPhases = new Set(
        state.deals
          .filter(({ initiatorPlayerId }) => initiatorPlayerId === target.id)
          .map(({ phase, phaseIteration }) => `${phase}:${String(phaseIteration)}`),
      );
      switch (target.cards.taskId) {
        case "task_show_item_twice":
        case "task_trade_then_show":
          return (
            target.itemShowPhaseKeys.length === 0 ||
            (target.itemShowPhaseKeys.includes(phaseKey) && target.itemShowPhaseKeys.length < 2)
          );
        case "task_two_offers":
          return priorOfferPhases.size === 0;
        case "task_decline_then_act":
          return true;
        default:
          return false;
      }
    })();
  return finalize(
    state,
    {
      callbacks: actions.callbacks,
      events: [
        {
          audience: "public",
          payload: {
            reason,
            reveal,
            phase: state.phase,
            revealedCardId:
              reveal === "ITEM" ? (target.cards.itemId ?? "") : (target.cards.taskId ?? ""),
            disruptedWithoutPenalty,
            targetPlayerId: target.id,
          },
          targetPlayerId: target.id,
          type: "PRESSURE_RESOLVED",
        },
      ],
      nextState: baseState,
      outbox: [
        {
          audience: "public",
          key: `pressure-resolved:${target.id}`,
          payload: {
            chat_id: state.groupChatId,
            text: formatPressureReveal(target, reveal, content),
          },
        },
        ...actions.outbox.filter(({ audience }) => audience !== "public"),
      ],
      publicReasons: [reason === "AUTO_TIMEOUT" ? "PRESSURE_AUTO_SELECTED" : "PRESSURE_SELECTED"],
    },
    context,
  );
}

function resolvePressureChoice(
  state: MatchState,
  command: Extract<T09ActionCommand, { type: "RESOLVE_PRESSURE" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const subphase = state.activeSubphase;
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  if (subphase?.kind !== "PRESSURE") return reject(state, "STALE_ACTION");
  if (actor?.id !== subphase.targetPlayerId) return reject(state, "FORBIDDEN_ACTION");
  return finishPressure(state, command.payload.reveal, "PLAYER_CHOICE", content, context);
}

function startRiot(
  state: MatchState,
  command: Extract<T09ActionCommand, { type: "START_RIOT" }>,
  context: ResolutionContext,
): ResolutionResult {
  if (
    state.phase === null ||
    !DISCUSSION_PHASES.includes(state.phase as (typeof DISCUSSION_PHASES)[number]) ||
    state.activeSubphase !== null ||
    !state.usedPowers.includes("PRESSURE") ||
    state.usedPowers.includes("RIOT")
  ) {
    return reject(state, "STALE_ACTION");
  }
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  if (actor?.participation !== "ACTIVE") return reject(state, "FORBIDDEN_ACTION");
  const voteId = `riot:${state.id}`;
  const nextState: MatchState = {
    ...state,
    activeSubphase: {
      deadlineAt: addSeconds(context.now, 45),
      initiatedByPlayerId: actor.id,
      kind: "RIOT_DISCUSSION",
    },
    deadlineAt: shiftPhaseDeadline(state, 75),
    revision: state.revision + 1,
    usedPowers: [...state.usedPowers, "RIOT"],
    votes: [
      ...state.votes,
      { ballots: {}, id: voteId, kind: "RIOT", phase: state.phase, status: "OPEN" },
    ],
  };
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: "public",
          payload: { discussionSeconds: 45, voteSeconds: 30 },
          type: "RIOT_STARTED",
        },
      ],
      nextState,
      outbox: [
        {
          audience: "public",
          key: "riot-started",
          payload: {
            chat_id: state.groupChatId,
            text: `${playerLabel(actor)} объявил беспредел. Обсуждение · 45 секунд, затем голосование · 30 секунд.`,
          },
        },
      ],
      publicReasons: ["RIOT_STARTED"],
    },
    context,
  );
}

function riotVotePanels(
  state: MatchState,
  deadlineAt: string,
): Readonly<{ callbacks: readonly CallbackDraft[]; outbox: readonly OutboxDraft[] }> {
  const callbacks: CallbackDraft[] = [];
  const outbox: OutboxDraft[] = [];
  const vote = state.votes.find(({ id }) => id === `riot:${state.id}`);
  if (vote !== undefined && vote.kind !== "RIOT") {
    throw new TypeError("Riot vote ID belongs to another vote kind");
  }
  for (const player of activePlayers(state).filter(({ id }) => vote?.ballots[id] === undefined)) {
    const start = callbacks.length;
    callbacks.push(
      ...(["YES", "NO", "ABSTAIN"] as const).map((value): CallbackDraft => ({
        actionType: "CAST_RIOT_VOTE",
        actorId: player.userId,
        expiresAt: deadlineAt,
        payload: { vote: value },
      })),
    );
    outbox.push({
      audience: `player:${player.id}`,
      key: `riot-vote:${player.id}:${String(Object.keys(vote?.ballots ?? {}).length)}`,
      payload: {
        chat_id: player.userId,
        reply_markup: {
          inline_keyboard: [
            [
              { callback_data: `__CALLBACK_${String(start)}__`, text: "За" },
              { callback_data: `__CALLBACK_${String(start + 1)}__`, text: "Против" },
              { callback_data: `__CALLBACK_${String(start + 2)}__`, text: "Воздержаться" },
            ],
          ],
        },
        text: "Беспредел: голосование длится 30 секунд. Молчание и воздержание считаются против.",
      },
    });
  }
  return { callbacks, outbox };
}

function beginRiotVote(state: MatchState, context: ResolutionContext): ResolutionResult {
  const subphase = state.activeSubphase;
  if (subphase?.kind !== "RIOT_DISCUSSION") return reject(state, "STALE_ACTION");
  const deadlineAt = addSeconds(context.now, 30);
  const nextState: MatchState = {
    ...state,
    activeSubphase: {
      deadlineAt,
      initiatedByPlayerId: subphase.initiatedByPlayerId,
      kind: "RIOT_VOTE",
      voteId: `riot:${state.id}`,
    },
    revision: state.revision + 1,
  };
  const panels = riotVotePanels(nextState, deadlineAt);
  return finalize(
    state,
    {
      callbacks: panels.callbacks,
      events: [phaseTransitionEvent(state.phase, state.phase ?? "FINAL_DISCUSSION")],
      nextState,
      outbox: [
        {
          audience: "public",
          key: "riot-vote-started",
          payload: {
            chat_id: state.groupChatId,
            text: "Беспредел · голосование началось · 30 секунд.",
          },
        },
        ...panels.outbox,
      ],
      publicReasons: ["RIOT_VOTE_STARTED"],
    },
    context,
  );
}

function publishDelayedLettersOnAuthorityLoss(
  state: MatchState,
  content: GameContentBundle,
): Readonly<{ letters: readonly MatchLetterState[]; outbox: readonly OutboxDraft[] }> {
  const outbox: OutboxDraft[] = [];
  const letters = state.letters.map((letter) => {
    if (letter.status !== "DELAYED") return letter;
    const published = { ...letter, status: "PUBLIC" as const };
    outbox.push(letterPublicationDraft(state, content, published, `authority-loss:${letter.id}`));
    return published;
  });
  return { letters, outbox };
}

function finishRiot(
  state: MatchState,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const subphase = state.activeSubphase;
  if (subphase?.kind !== "RIOT_VOTE") return reject(state, "STALE_ACTION");
  const vote = state.votes.find(({ id }) => id === subphase.voteId);
  if (vote?.kind !== "RIOT" || vote.status !== "OPEN") return reject(state, "STALE_ACTION");
  const electorate = activePlayers(state);
  const yes = electorate.filter(({ id }) => vote.ballots[id] === "YES").length;
  const success = yes > electorate.length / 2;
  const formerLeader = state.leaderPlayerId;
  const transferred = success && formerLeader !== null;
  const leaderPlayerId = transferred
    ? selectLeaderPlayerId(state, content, [formerLeader])
    : state.leaderPlayerId;
  const delayed = transferred
    ? publishDelayedLettersOnAuthorityLoss(state, content)
    : { letters: state.letters, outbox: [] };
  const nextState: MatchState = {
    ...state,
    activeSubphase: null,
    leaderPlayerId,
    letters: delayed.letters,
    revision: state.revision + 1,
    usedPowers: transferred ? [...state.usedPowers, `DEPOSED:${formerLeader}`] : state.usedPowers,
    votes: state.votes.map((candidate) =>
      candidate.id === vote.id ? { ...candidate, status: "RESOLVED" as const } : candidate,
    ),
  };
  const events: EventDraft[] = [
    {
      audience: "public",
      payload: { electorate: electorate.length, success, yes },
      type: "RIOT_RESOLVED",
    },
  ];
  if (transferred) {
    events.push({
      audience: "public",
      payload: { fromPlayerId: formerLeader, toPlayerId: leaderPlayerId },
      type: "AUTHORITY_TRANSFERRED",
    });
  }
  return finalize(
    state,
    {
      events,
      nextState,
      outbox: [
        {
          audience: "public",
          key: "riot-resolved",
          payload: {
            chat_id: state.groupChatId,
            text: success
              ? `Беспредел успешен: за ${String(yes)} из ${String(electorate.length)}. Власть передана.`
              : `Беспредел провален: за ${String(yes)} из ${String(electorate.length)}.`,
          },
        },
        ...delayed.outbox,
      ],
      publicReasons: [success ? "RIOT_SUCCEEDED" : "RIOT_FAILED"],
    },
    context,
  );
}

function castRiotVote(
  state: MatchState,
  command: Extract<T09ActionCommand, { type: "CAST_RIOT_VOTE" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const subphase = state.activeSubphase;
  if (subphase?.kind !== "RIOT_VOTE") return reject(state, "STALE_ACTION");
  const actor = state.players.find(({ userId }) => userId === command.actorId);
  if (actor?.participation !== "ACTIVE") {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const vote = state.votes.find(({ id }) => id === subphase.voteId);
  if (vote?.kind !== "RIOT" || vote.status !== "OPEN" || vote.ballots[actor.id] !== undefined) {
    return reject(state, "STALE_ACTION");
  }
  const updatedVote = {
    ...vote,
    ballots: { ...vote.ballots, [actor.id]: command.payload.vote },
  };
  const intermediate: MatchState = {
    ...state,
    revision: state.revision + 1,
    votes: state.votes.map((candidate) => (candidate.id === vote.id ? updatedVote : candidate)),
  };
  if (activePlayers(state).every(({ id }) => updatedVote.ballots[id] !== undefined)) {
    return finishRiot({ ...intermediate, revision: state.revision }, content, context);
  }
  const panels = riotVotePanels(intermediate, subphase.deadlineAt);
  return finalize(
    state,
    {
      callbacks: panels.callbacks,
      events: [
        {
          actorPlayerId: actor.id,
          audience: "public",
          payload: { playerId: actor.id },
          type: "RIOT_VOTE_CAST",
        },
      ],
      nextState: intermediate,
      outbox: panels.outbox,
      publicReasons: ["RIOT_VOTE_RECORDED"],
    },
    context,
  );
}

export function resolveT09Action(
  state: MatchState,
  command: T09ActionCommand,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  switch (command.type) {
    case "LETTER_INTERFERENCE":
      return resolveInterference(state, command, context);
    case "LETTER_CHIEF_DECISION":
      return chiefDecision(state, command, content, context);
    case "PUBLISH_LETTER_COPY":
      return publishLetterCopy(state, command, content, context);
    case "START_PRESSURE":
      return startPressure(state, command, context);
    case "RESOLVE_PRESSURE":
      return resolvePressureChoice(state, command, content, context);
    case "START_RIOT":
      return startRiot(state, command, context);
    case "CAST_RIOT_VOTE":
      return castRiotVote(state, command, content, context);
  }
}

export interface T09DeadlineInput {
  readonly type: ScheduledJobIntent["type"];
}

export function resolveT09Deadline(
  state: MatchState,
  input: T09DeadlineInput,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult | null {
  if (input.type === "REVEAL_STEP") return revealStep(state, content, context);
  if (input.type === "PRESSURE_DEADLINE") {
    const subphase = state.activeSubphase;
    if (subphase?.kind !== "PRESSURE") return reject(state, "STALE_ACTION");
    const target = state.players.find(({ id }) => id === subphase.targetPlayerId);
    if (target === undefined) return reject(state, "STALE_ACTION");
    return finishPressure(
      state,
      deterministicPressureChoice(state, target),
      "AUTO_TIMEOUT",
      content,
      context,
    );
  }
  if (input.type === "RIOT_DISCUSSION_DEADLINE") return beginRiotVote(state, context);
  if (input.type === "RIOT_VOTE_DEADLINE") return finishRiot(state, content, context);
  switch (state.phase) {
    case "STATUS_REVEAL": {
      const nextState = enterRevealPhase(state, "SKILL_REVEAL", context.now);
      return finalize(
        state,
        {
          events: [phaseTransitionEvent(state.phase, "SKILL_REVEAL")],
          nextState,
          outbox: [
            {
              audience: "public",
              key: "skill-reveal-start",
              payload: { chat_id: state.groupChatId, text: "Начинается раскрытие умений." },
            },
          ],
          publicReasons: ["SKILL_REVEAL_STARTED"],
        },
        context,
      );
    }
    case "SKILL_DISCUSSION":
      return enterInterference(state, "LETTER_1_INTERFERENCE", content, context);
    case "EXCLUSION_1":
      return enterInterference(state, "LETTER_2_INTERFERENCE", content, context);
    case "LETTER_1_INTERFERENCE":
    case "LETTER_2_INTERFERENCE":
      return enterChiefDecision(state, content, context);
    case "LETTER_1_CHIEF":
    case "LETTER_2_CHIEF":
      return chiefDecision(
        state,
        {
          actionId: "00000000-0000-4000-8000-000000000000",
          actorId: state.players.find(({ id }) => id === state.leaderPlayerId)?.userId ?? "system",
          expectedRevision: state.revision,
          issuedAt: context.now,
          matchId: state.id,
          payload: { decision: "DELAY" },
          type: "LETTER_CHIEF_DECISION",
        },
        content,
        context,
      );
    default:
      return null;
  }
}
