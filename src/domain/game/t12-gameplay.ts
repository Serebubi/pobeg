import type { GameContentBundle } from "../../application/content/content-bundle.js";
import type {
  AcceptedResolution,
  CallbackIntent,
  GameEvent,
  MatchPenaltyLetterCycle,
  MatchPenaltyProposal,
  MatchPlayerState,
  MatchState,
  OutboxIntent,
  PenaltyObserverInviteState,
  PenaltyRoomState,
  RejectedResolution,
  ResolutionContext,
  ResolutionResult,
  T12ActionCommand,
} from "./contracts.js";
import { deepFreeze } from "./immutable.js";

export const PENALTY_RELAY_MAX_CHARACTERS = 1_000;
export const PENALTY_LETTER_MAX_CHARACTERS = 300;
export const PENALTY_RELAY_RATE_LIMIT_COUNT = 5;
export const PENALTY_RELAY_RATE_LIMIT_WINDOW_MS = 10_000;
// The rules require a bounded link but do not prescribe its technical lifetime.
export const OBSERVER_INVITE_LIFETIME_SECONDS = 15 * 60;

type PenaltyPhaseKey = MatchPenaltyProposal["phaseKey"];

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

interface ResolutionDraft {
  readonly events: readonly EventDraft[];
  readonly nextState: MatchState;
  readonly outbox?: readonly OutboxDraft[];
  readonly publicReasons: readonly string[];
}

const EMPTY = Object.freeze([]) as readonly never[];

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function addSeconds(instant: string, seconds: number): string {
  return new Date(Date.parse(instant) + seconds * 1_000).toISOString();
}

function characterCount(value: string): number {
  return Array.from(value).length;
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

function validText(value: string, maximum: number): boolean {
  return value.trim().length > 0 && characterCount(value) <= maximum;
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

export function normalizePenaltyRoom(room: PenaltyRoomState): Required<PenaltyRoomState> {
  return {
    inputModes: room.inputModes ?? {},
    letterCycles: room.letterCycles ?? [],
    observerInvites: room.observerInvites ?? [],
    playerIds: room.playerIds,
    relayAcceptedAt: room.relayAcceptedAt ?? {},
    relayOpen: room.relayOpen,
    replyDeliveredPhaseKeys: room.replyDeliveredPhaseKeys ?? [],
  };
}

export function penaltyPhaseKey(state: MatchState): PenaltyPhaseKey | null {
  switch (state.phase) {
    case "LETTER_2_INTERFERENCE":
    case "LETTER_2_CHIEF":
    case "CONDITION_REVEAL":
    case "CONDITION_DISCUSSION":
    case "EXCLUSION_2":
      return "CONDITION";
    case "FINAL_DISCUSSION":
    case "FINAL_EXCLUSION":
      return "FINAL";
    default:
      return null;
  }
}

function actorPlayer(state: MatchState, actorId: string): MatchPlayerState | undefined {
  return state.players.find((player) => player.userId === actorId);
}

function cycleFor(
  room: Required<PenaltyRoomState>,
  phaseKey: PenaltyPhaseKey,
): MatchPenaltyLetterCycle {
  return (
    room.letterCycles.find((cycle) => cycle.phaseKey === phaseKey) ?? {
      attribution: null,
      ballots: {},
      delivered: false,
      phaseKey,
      proposals: [],
      winnerProposalId: null,
    }
  );
}

function replaceCycle(
  room: Required<PenaltyRoomState>,
  cycle: MatchPenaltyLetterCycle,
): Required<PenaltyRoomState> {
  return {
    ...room,
    letterCycles: [
      ...room.letterCycles.filter((candidate) => candidate.phaseKey !== cycle.phaseKey),
      cycle,
    ],
  };
}

function statusRank(player: MatchPlayerState, content: GameContentBundle): number {
  return (
    content.cards.statuses.find(({ id }) => id === player.cards.statusId)?.rank ??
    Number.NEGATIVE_INFINITY
  );
}

export function winningPenaltyProposal(
  state: MatchState,
  cycle: MatchPenaltyLetterCycle,
  content: GameContentBundle,
): MatchPenaltyProposal | null {
  if (cycle.proposals.length === 0) return null;
  const counts = new Map(cycle.proposals.map(({ id }) => [id, 0]));
  for (const proposalId of Object.values(cycle.ballots)) {
    if (counts.has(proposalId)) counts.set(proposalId, (counts.get(proposalId) ?? 0) + 1);
  }
  const byId = new Map(state.players.map((player) => [player.id, player]));
  return (
    [...cycle.proposals].sort((left, right) => {
      const votes = (counts.get(right.id) ?? 0) - (counts.get(left.id) ?? 0);
      if (votes !== 0) return votes;
      const leftAuthor = byId.get(left.authorPlayerId);
      const rightAuthor = byId.get(right.authorPlayerId);
      const rank =
        (rightAuthor === undefined ? Number.NEGATIVE_INFINITY : statusRank(rightAuthor, content)) -
        (leftAuthor === undefined ? Number.NEGATIVE_INFINITY : statusRank(leftAuthor, content));
      if (rank !== 0) return rank;
      return (
        (leftAuthor?.seat ?? Number.MAX_SAFE_INTEGER) -
        (rightAuthor?.seat ?? Number.MAX_SAFE_INTEGER)
      );
    })[0] ?? null
  );
}

function callbackExpiry(state: MatchState, now: string): string {
  return state.deadlineAt !== null && Date.parse(state.deadlineAt) > Date.parse(now)
    ? state.deadlineAt
    : addSeconds(now, 60);
}

function panelDrafts(
  state: MatchState,
  content: GameContentBundle,
  context: ResolutionContext,
): Readonly<{ callbacks: readonly CallbackIntent[]; outbox: readonly OutboxIntent[] }> {
  const room = normalizePenaltyRoom(state.penaltyRoom);
  if (!room.relayOpen || state.phase === "TEAM_REVEAL") return { callbacks: [], outbox: [] };
  const callbacks: CallbackIntent[] = [];
  const outbox: OutboxIntent[] = [];
  const phaseKey = penaltyPhaseKey(state);
  const currentCycle = phaseKey === null ? null : cycleFor(room, phaseKey);
  const winner =
    currentCycle === null ? null : winningPenaltyProposal(state, currentCycle, content);
  const participants = room.playerIds
    .map((playerId) => state.players.find(({ id }) => id === playerId))
    .filter((player): player is MatchPlayerState => player !== undefined);
  let callbackOrdinal = state.revision * 1_000_000 + 700_000;

  const addCallback = (
    player: MatchPlayerState,
    actionType: CallbackIntent["actionType"],
    payload: Readonly<Record<string, unknown>>,
  ): string => {
    const token = context.createId("CALLBACK", callbackOrdinal++);
    callbacks.push({
      actionType,
      actorId: player.userId,
      expectedRevision: state.revision,
      expiresAt: callbackExpiry(state, context.now),
      matchId: state.id,
      payload,
      token,
    });
    return token;
  };

  for (const player of participants) {
    const mode = room.inputModes[player.id];
    const toggleToken = addCallback(
      player,
      mode === "RELAY" ? "EXIT_PENALTY_RELAY" : "ENTER_PENALTY_RELAY",
      {},
    );
    const rows: Readonly<{ callback_data: string; text: string }>[][] = [
      [
        {
          callback_data: `t:${toggleToken}`,
          text: mode === "RELAY" ? "Выйти из релея" : "Войти в Штрафную хату",
        },
      ],
    ];
    if (phaseKey !== null && currentCycle?.delivered !== true) {
      const proposalToken = addCallback(player, "START_PENALTY_PROPOSAL", {});
      rows.push([{ callback_data: `t:${proposalToken}`, text: "Предложить маляву" }]);
      for (const proposal of currentCycle?.proposals ?? []) {
        const voteToken = addCallback(player, "VOTE_PENALTY_LETTER", {
          proposalId: proposal.id,
        });
        const author = state.players.find(({ id }) => id === proposal.authorPlayerId);
        rows.push([
          {
            callback_data: `t:${voteToken}`,
            text: `Выбрать: ${playerLabel(author ?? player)}`.slice(0, 64),
          },
        ]);
      }
      if (winner?.authorPlayerId === player.id) {
        const signed = addCallback(player, "PUBLISH_PENALTY_LETTER", {
          attribution: "SIGNED",
        });
        const anonymous = addCallback(player, "PUBLISH_PENALTY_LETTER", {
          attribution: "ANONYMOUS",
        });
        rows.push([
          { callback_data: `t:${signed}`, text: "Подписать" },
          { callback_data: `t:${anonymous}`, text: "Анонимно" },
        ]);
      }
    }
    outbox.push({
      audience: `player:${player.id}`,
      dedupeKey: `match:${state.id}:revision:${String(state.revision)}:t12-panel:${player.id}`,
      id: context.createId("OUTBOX", state.revision * 1_000_000 + 800_000 + outbox.length),
      payload: {
        chat_id: player.userId,
        reply_markup: { inline_keyboard: rows },
        text: [
          "Штрафная хата",
          `Участники: ${participants.map(playerLabel).join(", ")}`,
          `Релей: ${mode === "RELAY" ? "включён" : "выключен"}`,
          phaseKey === null ? "Обмен малявами сейчас закрыт." : `Окно малявы: ${phaseKey}.`,
        ].join("\n"),
      },
      type: "sendMessage",
    });
  }

  if (
    phaseKey !== null &&
    !room.replyDeliveredPhaseKeys.includes(phaseKey) &&
    state.leaderPlayerId !== null
  ) {
    const leader = state.players.find(({ id }) => id === state.leaderPlayerId);
    if (leader?.participation === "ACTIVE") {
      const replyToken = addCallback(leader, "START_PENALTY_REPLY", {});
      outbox.push({
        audience: `player:${leader.id}`,
        dedupeKey: `match:${state.id}:revision:${String(state.revision)}:t12-reply-panel:${leader.id}`,
        id: context.createId("OUTBOX", state.revision * 1_000_000 + 800_000 + outbox.length),
        payload: {
          chat_id: leader.userId,
          reply_markup: {
            inline_keyboard: [
              [{ callback_data: `t:${replyToken}`, text: "Ответить в Штрафную хату" }],
            ],
          },
          text: "Главный может отправить одну ответную маляву в текущем окне.",
        },
        type: "sendMessage",
      });
    }
  }
  return { callbacks, outbox };
}

function finalize(
  previousState: MatchState,
  draft: ResolutionDraft,
  content: GameContentBundle,
  context: ResolutionContext,
): AcceptedResolution {
  const revision = previousState.revision + 1;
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
  const state: MatchState = {
    ...draft.nextState,
    eventSequence: previousState.eventSequence + events.length,
    revision,
  };
  const outbox = (draft.outbox ?? []).map((intent, index): OutboxIntent => ({
    audience: intent.audience,
    dedupeKey: `match:${state.id}:revision:${String(revision)}:t12:${intent.key}`,
    id: context.createId("OUTBOX", revision * 1_000_000 + index),
    payload: intent.payload,
    type: intent.type ?? "sendMessage",
  }));
  const panels = panelDrafts(state, content, context);
  return deepFreeze({
    callbackIntents: panels.callbacks,
    code: "APPLIED",
    events,
    jobs: EMPTY,
    ok: true,
    outboxIntents: [...outbox, ...panels.outbox],
    publicReasons: draft.publicReasons,
    state,
    usedFacts: EMPTY,
  });
}

function participant(state: MatchState, actorId: string): MatchPlayerState | null {
  const actor = actorPlayer(state, actorId);
  return actor !== undefined && state.penaltyRoom.playerIds.includes(actor.id) ? actor : null;
}

function enterRelay(
  state: MatchState,
  command: Extract<T12ActionCommand, { type: "ENTER_PENALTY_RELAY" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const actor = participant(state, command.actorId);
  const room = normalizePenaltyRoom(state.penaltyRoom);
  if (actor === null || !room.relayOpen) return reject(state, "FORBIDDEN_ACTION");
  if (room.inputModes[actor.id] === "RELAY") return reject(state, "STALE_ACTION");
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: `player:${actor.id}`,
          payload: { playerId: actor.id },
          targetPlayerId: actor.id,
          type: "PENALTY_RELAY_ENTERED",
        },
      ],
      nextState: {
        ...state,
        penaltyRoom: { ...room, inputModes: { ...room.inputModes, [actor.id]: "RELAY" } },
      },
      publicReasons: ["PENALTY_RELAY_ENTERED"],
    },
    content,
    context,
  );
}

function exitRelay(
  state: MatchState,
  command: Extract<T12ActionCommand, { type: "EXIT_PENALTY_RELAY" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const actor = participant(state, command.actorId);
  const room = normalizePenaltyRoom(state.penaltyRoom);
  if (actor === null || room.inputModes[actor.id] === undefined) {
    return reject(state, "STALE_ACTION");
  }
  const inputModes = Object.fromEntries(
    Object.entries(room.inputModes).filter(([playerId]) => playerId !== actor.id),
  );
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: `player:${actor.id}`,
          payload: { playerId: actor.id },
          targetPlayerId: actor.id,
          type: "PENALTY_RELAY_EXITED",
        },
      ],
      nextState: { ...state, penaltyRoom: { ...room, inputModes } },
      publicReasons: ["PENALTY_RELAY_EXITED"],
    },
    content,
    context,
  );
}

function sendRelay(
  state: MatchState,
  command: Extract<T12ActionCommand, { type: "SEND_PENALTY_RELAY" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const actor = participant(state, command.actorId);
  const room = normalizePenaltyRoom(state.penaltyRoom);
  if (actor === null || !room.relayOpen || room.inputModes[actor.id] !== "RELAY") {
    return reject(state, "FORBIDDEN_ACTION");
  }
  if (!validText(command.payload.text, PENALTY_RELAY_MAX_CHARACTERS)) {
    return reject(state, "INVALID_ACTION");
  }
  const windowStart = Date.parse(context.now) - PENALTY_RELAY_RATE_LIMIT_WINDOW_MS;
  const acceptedAt = (room.relayAcceptedAt[actor.id] ?? []).filter(
    (instant) => Date.parse(instant) > windowStart,
  );
  if (acceptedAt.length >= PENALTY_RELAY_RATE_LIMIT_COUNT) {
    return reject(state, "INVALID_ACTION");
  }
  const text = command.payload.text.trim();
  const signedText = `<b>${escapeHtml(playerLabel(actor))}</b>\n${escapeHtml(text)}`;
  const recipients = room.playerIds.filter((playerId) => playerId !== actor.id);
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: "penalty",
          payload: { recipientPlayerIds: recipients, text },
          type: "PENALTY_RELAY_MESSAGE_ACCEPTED",
        },
      ],
      nextState: {
        ...state,
        penaltyRoom: {
          ...room,
          relayAcceptedAt: { ...room.relayAcceptedAt, [actor.id]: [...acceptedAt, context.now] },
        },
      },
      outbox: recipients.map((playerId) => ({
        audience: `player:${playerId}` as const,
        key: `relay:${actor.id}:${playerId}:${String(state.revision + 1)}`,
        payload: { chat_id: playerId, parse_mode: "HTML", text: signedText },
      })),
      publicReasons: ["PENALTY_RELAY_MESSAGE_ACCEPTED"],
    },
    content,
    context,
  );
}

function startProposal(
  state: MatchState,
  command: Extract<T12ActionCommand, { type: "START_PENALTY_PROPOSAL" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const actor = participant(state, command.actorId);
  const phaseKey = penaltyPhaseKey(state);
  const room = normalizePenaltyRoom(state.penaltyRoom);
  if (actor === null || phaseKey === null || !room.relayOpen) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const cycle = cycleFor(room, phaseKey);
  if (
    cycle.delivered ||
    cycle.proposals.some(({ authorPlayerId }) => authorPlayerId === actor.id)
  ) {
    return reject(state, "STALE_ACTION");
  }
  return finalize(
    state,
    {
      events: [],
      nextState: {
        ...state,
        penaltyRoom: { ...room, inputModes: { ...room.inputModes, [actor.id]: "PROPOSAL" } },
      },
      outbox: [
        {
          audience: `player:${actor.id}`,
          key: `proposal-prompt:${actor.id}:${phaseKey}`,
          payload: { chat_id: actor.userId, text: "Отправьте текст малявы до 300 символов." },
        },
      ],
      publicReasons: ["PENALTY_PROPOSAL_INPUT_STARTED"],
    },
    content,
    context,
  );
}

function proposeLetter(
  state: MatchState,
  command: Extract<T12ActionCommand, { type: "PROPOSE_PENALTY_LETTER" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const actor = participant(state, command.actorId);
  const phaseKey = penaltyPhaseKey(state);
  const room = normalizePenaltyRoom(state.penaltyRoom);
  if (
    actor === null ||
    phaseKey === null ||
    !room.relayOpen ||
    room.inputModes[actor.id] !== "PROPOSAL"
  ) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  if (!validText(command.payload.text, PENALTY_LETTER_MAX_CHARACTERS)) {
    return reject(state, "INVALID_ACTION");
  }
  const cycle = cycleFor(room, phaseKey);
  if (
    cycle.delivered ||
    cycle.proposals.some(({ authorPlayerId }) => authorPlayerId === actor.id)
  ) {
    return reject(state, "STALE_ACTION");
  }
  const proposal: MatchPenaltyProposal = {
    authorPlayerId: actor.id,
    createdAtRevision: state.revision + 1,
    id: context.createId("DEAL", state.revision * 1_000_000 + 12_000),
    phaseKey,
    text: command.payload.text.trim(),
  };
  const inputModes = { ...room.inputModes, [actor.id]: "RELAY" as const };
  const nextCycle = { ...cycle, proposals: [...cycle.proposals, proposal] };
  const recipients = room.playerIds.filter((playerId) => playerId !== actor.id);
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: "penalty",
          payload: { phaseKey, proposalId: proposal.id, text: proposal.text },
          type: "PENALTY_LETTER_PROPOSED",
        },
      ],
      nextState: {
        ...state,
        penaltyRoom: { ...replaceCycle(room, nextCycle), inputModes },
      },
      outbox: recipients.map((playerId) => ({
        audience: `player:${playerId}` as const,
        key: `proposal:${proposal.id}:${playerId}`,
        payload: {
          chat_id: playerId,
          parse_mode: "HTML",
          text: `<b>${escapeHtml(playerLabel(actor))}</b> предложил маляву:\n${escapeHtml(proposal.text)}`,
        },
      })),
      publicReasons: ["PENALTY_LETTER_PROPOSED"],
    },
    content,
    context,
  );
}

function voteLetter(
  state: MatchState,
  command: Extract<T12ActionCommand, { type: "VOTE_PENALTY_LETTER" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const actor = participant(state, command.actorId);
  const phaseKey = penaltyPhaseKey(state);
  const room = normalizePenaltyRoom(state.penaltyRoom);
  if (actor === null || phaseKey === null || !room.relayOpen) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const cycle = cycleFor(room, phaseKey);
  if (cycle.delivered || !cycle.proposals.some(({ id }) => id === command.payload.proposalId)) {
    return reject(state, "STALE_ACTION");
  }
  if (cycle.ballots[actor.id] === command.payload.proposalId) {
    return reject(state, "STALE_ACTION");
  }
  const nextCycle: MatchPenaltyLetterCycle = {
    ...cycle,
    ballots: { ...cycle.ballots, [actor.id]: command.payload.proposalId },
  };
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: "penalty",
          payload: { phaseKey, proposalId: command.payload.proposalId },
          type: "PENALTY_LETTER_VOTE_CAST",
        },
      ],
      nextState: { ...state, penaltyRoom: replaceCycle(room, nextCycle) },
      publicReasons: ["PENALTY_LETTER_VOTE_CAST"],
    },
    content,
    context,
  );
}

function publishLetter(
  state: MatchState,
  command: Extract<T12ActionCommand, { type: "PUBLISH_PENALTY_LETTER" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const actor = participant(state, command.actorId);
  const phaseKey = penaltyPhaseKey(state);
  const room = normalizePenaltyRoom(state.penaltyRoom);
  if (actor === null || phaseKey === null || !room.relayOpen) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const cycle = cycleFor(room, phaseKey);
  const winner = winningPenaltyProposal(state, cycle, content);
  if (cycle.delivered || winner === null) return reject(state, "STALE_ACTION");
  if (winner.authorPlayerId !== actor.id) return reject(state, "FORBIDDEN_ACTION");
  const signed = command.payload.attribution === "SIGNED";
  const nextCycle: MatchPenaltyLetterCycle = {
    ...cycle,
    attribution: command.payload.attribution,
    delivered: true,
    winnerProposalId: winner.id,
  };
  const event: EventDraft = {
    ...(signed ? { actorPlayerId: actor.id } : {}),
    audience: "public",
    payload: signed
      ? { attribution: "SIGNED", phaseKey, text: winner.text }
      : { attribution: "ANONYMOUS", phaseKey, text: winner.text },
    type: "PENALTY_LETTER_DELIVERED",
  };
  const heading = signed
    ? `Малява из Штрафной хаты · ${escapeHtml(playerLabel(actor))}`
    : "Малява из Штрафной хаты · анонимно";
  return finalize(
    state,
    {
      events: [event],
      nextState: { ...state, penaltyRoom: replaceCycle(room, nextCycle) },
      outbox: [
        {
          audience: "public",
          key: `letter:${phaseKey}`,
          payload: {
            chat_id: state.groupChatId,
            parse_mode: "HTML",
            text: `<b>${heading}</b>\n\n${escapeHtml(winner.text)}`,
          },
        },
      ],
      publicReasons: ["PENALTY_LETTER_DELIVERED"],
    },
    content,
    context,
  );
}

function startReply(
  state: MatchState,
  command: Extract<T12ActionCommand, { type: "START_PENALTY_REPLY" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const actor = actorPlayer(state, command.actorId);
  const phaseKey = penaltyPhaseKey(state);
  const room = normalizePenaltyRoom(state.penaltyRoom);
  if (
    actor?.id !== state.leaderPlayerId ||
    actor.participation !== "ACTIVE" ||
    phaseKey === null ||
    room.replyDeliveredPhaseKeys.includes(phaseKey)
  ) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  return finalize(
    state,
    {
      events: [],
      nextState: {
        ...state,
        penaltyRoom: { ...room, inputModes: { ...room.inputModes, [actor.id]: "REPLY" } },
      },
      outbox: [
        {
          audience: `player:${actor.id}`,
          key: `reply-prompt:${actor.id}:${phaseKey}`,
          payload: { chat_id: actor.userId, text: "Отправьте ответную маляву до 300 символов." },
        },
      ],
      publicReasons: ["PENALTY_REPLY_INPUT_STARTED"],
    },
    content,
    context,
  );
}

function sendReply(
  state: MatchState,
  command: Extract<T12ActionCommand, { type: "SEND_PENALTY_REPLY" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  const actor = actorPlayer(state, command.actorId);
  const phaseKey = penaltyPhaseKey(state);
  const room = normalizePenaltyRoom(state.penaltyRoom);
  if (
    actor?.id !== state.leaderPlayerId ||
    actor.participation !== "ACTIVE" ||
    phaseKey === null ||
    room.inputModes[actor.id] !== "REPLY" ||
    room.replyDeliveredPhaseKeys.includes(phaseKey)
  ) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  if (!validText(command.payload.text, PENALTY_LETTER_MAX_CHARACTERS)) {
    return reject(state, "INVALID_ACTION");
  }
  const text = command.payload.text.trim();
  const inputModes = Object.fromEntries(
    Object.entries(room.inputModes).filter(([playerId]) => playerId !== actor.id),
  );
  const rendered = `<b>Ответ Главного · ${escapeHtml(playerLabel(actor))}</b>\n\n${escapeHtml(text)}`;
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: actor.id,
          audience: "public",
          payload: { phaseKey, text },
          type: "PENALTY_REPLY_DELIVERED",
        },
      ],
      nextState: {
        ...state,
        penaltyRoom: {
          ...room,
          inputModes,
          replyDeliveredPhaseKeys: [...room.replyDeliveredPhaseKeys, phaseKey],
        },
      },
      outbox: [
        {
          audience: "public",
          key: `reply:${phaseKey}`,
          payload: {
            _pobeg: {
              kind: "PENALTY_REPLY_PUBLIC",
              phaseKey,
              playerIds: room.playerIds,
            },
            chat_id: state.groupChatId,
            parse_mode: "HTML",
            text: rendered,
          },
        },
      ],
      publicReasons: ["PENALTY_REPLY_DELIVERED"],
    },
    content,
    context,
  );
}

export function resolveT12Action(
  state: MatchState,
  command: T12ActionCommand,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  switch (command.type) {
    case "ENTER_PENALTY_RELAY":
      return enterRelay(state, command, content, context);
    case "EXIT_PENALTY_RELAY":
      return exitRelay(state, command, content, context);
    case "SEND_PENALTY_RELAY":
      return sendRelay(state, command, content, context);
    case "START_PENALTY_PROPOSAL":
      return startProposal(state, command, content, context);
    case "PROPOSE_PENALTY_LETTER":
      return proposeLetter(state, command, content, context);
    case "VOTE_PENALTY_LETTER":
      return voteLetter(state, command, content, context);
    case "PUBLISH_PENALTY_LETTER":
      return publishLetter(state, command, content, context);
    case "START_PENALTY_REPLY":
      return startReply(state, command, content, context);
    case "SEND_PENALTY_REPLY":
      return sendReply(state, command, content, context);
  }
}

function appendPanels(
  resolution: AcceptedResolution,
  content: GameContentBundle,
  context: ResolutionContext,
): AcceptedResolution {
  const panels = panelDrafts(resolution.state, content, context);
  return deepFreeze({
    ...resolution,
    callbackIntents: [...(resolution.callbackIntents ?? []), ...panels.callbacks],
    outboxIntents: [...resolution.outboxIntents, ...panels.outbox],
  });
}

export function appendT12Lifecycle(
  previousState: MatchState,
  resolution: ResolutionResult,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  if (!resolution.ok) return resolution;
  const newlyExcluded = resolution.state.penaltyRoom.playerIds.filter(
    (playerId) => !previousState.penaltyRoom.playerIds.includes(playerId),
  );
  const enteredTeamReveal =
    previousState.phase !== "TEAM_REVEAL" && resolution.state.phase === "TEAM_REVEAL";
  if (newlyExcluded.length === 0 && !enteredTeamReveal) return resolution;

  const room = normalizePenaltyRoom(resolution.state.penaltyRoom);
  const events = [...resolution.events];
  const outbox = [...resolution.outboxIntents];
  const revision = resolution.state.revision;
  let outboxOrdinal = revision * 1_000_000 + 900_000;
  const appendEvent = (draft: EventDraft): void => {
    const sequence = previousState.eventSequence + events.length + 1;
    events.push({
      ...(draft.actorPlayerId === undefined ? {} : { actorPlayerId: draft.actorPlayerId }),
      audience: draft.audience,
      eventId: context.createId("EVENT", sequence),
      matchId: previousState.id,
      occurredAt: context.now,
      payload: draft.payload,
      revision,
      sequence,
      ...(draft.targetPlayerId === undefined ? {} : { targetPlayerId: draft.targetPlayerId }),
      type: draft.type,
    });
  };
  const appendOutbox = (draft: OutboxDraft): void => {
    outbox.push({
      audience: draft.audience,
      dedupeKey: `match:${resolution.state.id}:revision:${String(revision)}:t12-lifecycle:${draft.key}`,
      id: context.createId("OUTBOX", outboxOrdinal++),
      payload: draft.payload,
      type: draft.type ?? "sendMessage",
    });
  };

  for (const playerId of newlyExcluded) {
    const player = resolution.state.players.find(({ id }) => id === playerId);
    if (player === undefined) continue;
    appendEvent({
      audience: `player:${player.id}`,
      payload: { playerId: player.id },
      targetPlayerId: player.id,
      type: "PENALTY_ROOM_JOINED",
    });
    appendOutbox({
      audience: "system",
      key: `ban:${player.id}`,
      payload: {
        ...(enteredTeamReveal
          ? {
              _pobeg: {
                expiresAt: addSeconds(context.now, OBSERVER_INVITE_LIFETIME_SECONDS),
                kind: "PENALTY_BAN",
                playerId: player.id,
                thenUnban: true,
              },
            }
          : {}),
        _target_player_id: player.id,
        chat_id: resolution.state.groupChatId,
        revoke_messages: false,
      },
      type: "banChatMember",
    });
    appendOutbox({
      audience: `player:${player.id}`,
      key: `warning:${player.id}`,
      payload: {
        chat_id: player.userId,
        text: "Вы исключены и временно заблокированы в супергруппе. Штрафная хата доступна только после явного входа в режим релея.",
      },
    });
  }

  let observerInvites: readonly PenaltyObserverInviteState[] = room.observerInvites;
  if (enteredTeamReveal) {
    const expiresAt = addSeconds(context.now, OBSERVER_INVITE_LIFETIME_SECONDS);
    observerInvites = room.playerIds.map((playerId) => ({
      expiresAt,
      playerId,
      status: "PENDING_UNBAN" as const,
    }));
    appendEvent({
      audience: "public",
      payload: { playerIds: room.playerIds },
      type: "PENALTY_RELAY_CLOSED",
    });
    for (const playerId of room.playerIds.filter(
      (candidate) => !newlyExcluded.includes(candidate),
    )) {
      appendOutbox({
        audience: "system",
        key: `unban:${playerId}`,
        payload: {
          _pobeg: { expiresAt, kind: "OBSERVER_UNBAN", playerId },
          _target_player_id: playerId,
          chat_id: resolution.state.groupChatId,
          only_if_banned: true,
        },
        type: "unbanChatMember",
      });
    }
  }

  const state: MatchState = {
    ...resolution.state,
    eventSequence: previousState.eventSequence + events.length,
    penaltyRoom: {
      ...room,
      inputModes: enteredTeamReveal ? {} : room.inputModes,
      observerInvites,
      relayOpen: enteredTeamReveal ? false : true,
    },
  };
  return appendPanels(
    deepFreeze({ ...resolution, events, outboxIntents: outbox, state }),
    content,
    context,
  );
}

export function isT12PrivateInputMode(value: unknown): value is "PROPOSAL" | "RELAY" | "REPLY" {
  return value === "PROPOSAL" || value === "RELAY" || value === "REPLY";
}

export function isObserverWorkflowMetadata(value: unknown): value is Readonly<{
  expiresAt?: string;
  kind:
    | "OBSERVER_UNBAN"
    | "OBSERVER_INVITE_CREATE"
    | "OBSERVER_INVITE_REVOKE"
    | "PENALTY_BAN"
    | "PENALTY_REPLY_PUBLIC";
  phaseKey?: string;
  playerId?: string;
  playerIds?: readonly string[];
  thenUnban?: boolean;
}> {
  if (!isRecord(value) || typeof value["kind"] !== "string") return false;
  return [
    "OBSERVER_UNBAN",
    "OBSERVER_INVITE_CREATE",
    "OBSERVER_INVITE_REVOKE",
    "PENALTY_BAN",
    "PENALTY_REPLY_PUBLIC",
  ].includes(value["kind"]);
}
