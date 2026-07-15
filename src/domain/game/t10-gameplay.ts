import type { GameContentBundle, ItemCard } from "../../application/content/content-bundle.js";
import type {
  AcceptedResolution,
  CallbackIntent,
  DealDiscussionPhase,
  GameEvent,
  MatchDealState,
  MatchPlayerState,
  MatchState,
  OutboxIntent,
  RejectedResolution,
  ResolutionContext,
  ResolutionResult,
  ScheduledJobIntent,
  T10ActionCommand,
} from "./contracts.js";
import { deepFreeze } from "./immutable.js";

const DEAL_PHASES = Object.freeze([
  "SKILL_DISCUSSION",
  "PAST_DISCUSSION",
  "CONDITION_DISCUSSION",
] as const satisfies readonly DealDiscussionPhase[]);

export interface T10EventDraft {
  readonly actorPlayerId?: string;
  readonly audience: GameEvent["audience"];
  readonly payload: Readonly<Record<string, unknown>>;
  readonly targetPlayerId?: string;
  readonly type: GameEvent["type"];
}

export interface T10OutboxDraft {
  readonly audience: OutboxIntent["audience"];
  readonly key: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly type?: string;
}

export interface T10CallbackDraft {
  readonly actionType: T10ActionCommand["type"];
  readonly actorId: string;
  readonly expiresAt: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface T10PanelDrafts {
  readonly callbacks: readonly T10CallbackDraft[];
  readonly outbox: readonly T10OutboxDraft[];
}

export interface T10DiscussionSettlement {
  readonly events: readonly T10EventDraft[];
  readonly nextState: MatchState;
  readonly outbox: readonly T10OutboxDraft[];
  readonly publicReasons: readonly string[];
}

interface T10ResolutionDraft {
  readonly events: readonly T10EventDraft[];
  readonly nextState: MatchState;
  readonly outbox?: readonly T10OutboxDraft[];
  readonly publicReasons: readonly string[];
}

function isDealPhase(phase: MatchState["phase"]): phase is DealDiscussionPhase {
  return DEAL_PHASES.includes(phase as DealDiscussionPhase);
}

function phaseKey(state: MatchState): string {
  return `${state.phase ?? "NONE"}:${String(state.phaseIteration)}`;
}

function activePlayer(state: MatchState, playerId: string): MatchPlayerState | undefined {
  return state.players.find(
    (player) => player.id === playerId && player.participation === "ACTIVE",
  );
}

function actorPlayer(state: MatchState, actorId: string): MatchPlayerState | undefined {
  return state.players.find(
    (player) => player.userId === actorId && player.participation === "ACTIVE",
  );
}

function playerLabel(player: MatchPlayerState): string {
  return `Игрок ${String(player.seat)}`;
}

function itemById(content: GameContentBundle, itemId: string): ItemCard | undefined {
  return content.cards.items.find(({ id }) => id === itemId);
}

function itemTitle(content: GameContentBundle, itemId: null | string): string {
  if (itemId === null) return "предмет отсутствует";
  const item = itemById(content, itemId);
  if (item === undefined) throw new TypeError(`Unknown item ${itemId}`);
  return item.title ?? item.id;
}

function hasConfirmedDeal(state: MatchState, playerId: string): boolean {
  return state.deals.some(
    (deal) =>
      deal.phase === state.phase &&
      deal.phaseIteration === state.phaseIteration &&
      deal.status === "CONFIRMED" &&
      deal.participantPlayerIds.includes(playerId),
  );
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

function jobDraftsForState(
  state: MatchState,
): readonly Pick<ScheduledJobIntent, "runAt" | "type">[] {
  if (state.phase === null) return [];
  const jobs: Pick<ScheduledJobIntent, "runAt" | "type">[] = [];
  if (state.nextRevealAt !== null) {
    jobs.push({ runAt: state.nextRevealAt, type: "REVEAL_STEP" });
    return jobs;
  }
  if (state.deadlineAt !== null) jobs.push({ runAt: state.deadlineAt, type: "PHASE_DEADLINE" });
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

function replaceCallbackPlaceholders(
  value: Readonly<Record<string, unknown>>,
  callbacks: readonly CallbackIntent[],
): Readonly<Record<string, unknown>> {
  const replaced = callbacks.reduce(
    (result, callback, index) =>
      result.replaceAll(`__CALLBACK_${String(index)}__`, `t:${callback.token}`),
    JSON.stringify(value),
  );
  return JSON.parse(replaced) as Readonly<Record<string, unknown>>;
}

function chunks<T>(values: readonly T[], size: number): readonly (readonly T[])[] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}

export function buildT10PanelDrafts(state: MatchState, content: GameContentBundle): T10PanelDrafts {
  if (state.status !== "ACTIVE" || !isDealPhase(state.phase) || state.deadlineAt === null) {
    return { callbacks: [], outbox: [] };
  }

  const callbacks: T10CallbackDraft[] = [];
  const outbox: T10OutboxDraft[] = [];
  const active = state.players.filter(({ participation }) => participation === "ACTIVE");
  const key = phaseKey(state);

  if (state.activeSubphase === null) {
    for (const owner of active) {
      if (owner.cards.itemId === null || owner.itemShowPhaseKeys.includes(key)) continue;
      const recipients = active.filter(({ id }) => id !== owner.id);
      for (const [page, recipientPage] of chunks(recipients, 5).entries()) {
        const start = callbacks.length;
        callbacks.push(
          ...recipientPage.map((recipient): T10CallbackDraft => ({
            actionType: "SHOW_ITEM",
            actorId: owner.userId,
            expiresAt: state.deadlineAt ?? "",
            payload: { recipientPlayerId: recipient.id },
          })),
        );
        outbox.push({
          audience: `player:${owner.id}`,
          key: `item-show:${owner.id}:${String(page)}`,
          payload: {
            chat_id: owner.userId,
            reply_markup: {
              inline_keyboard: recipientPage.map((recipient, index) => [
                {
                  callback_data: `__CALLBACK_${String(start + index)}__`,
                  text: `Показать: ${playerLabel(recipient)}`,
                },
              ]),
            },
            text: "Личный показ предмета доступен один раз за этот этап раскрытия.",
          },
        });
      }
    }
  }

  for (const deal of state.deals) {
    if (
      deal.status !== "PROPOSED" ||
      deal.phase !== state.phase ||
      deal.phaseIteration !== state.phaseIteration
    ) {
      continue;
    }
    const initiator = activePlayer(state, deal.initiatorPlayerId);
    const partner = activePlayer(state, deal.partnerPlayerId);
    if (
      initiator === undefined ||
      partner === undefined ||
      initiator.dealBreaker ||
      partner.dealBreaker ||
      hasConfirmedDeal(state, initiator.id) ||
      hasConfirmedDeal(state, partner.id)
    ) {
      continue;
    }
    for (const [page, itemPage] of chunks(content.cards.items, 5).entries()) {
      const start = callbacks.length;
      callbacks.push(
        ...itemPage.map((item): T10CallbackDraft => ({
          actionType: "CONFIRM_DEAL",
          actorId: partner.userId,
          expiresAt: state.deadlineAt ?? "",
          payload: { dealId: deal.id, promisedItemId: item.id },
        })),
      );
      outbox.push({
        audience: `player:${partner.id}`,
        key: `deal-confirm:${deal.id}:${String(page)}`,
        payload: {
          chat_id: partner.userId,
          reply_markup: {
            inline_keyboard: itemPage.map((item, index) => [
              {
                callback_data: `__CALLBACK_${String(start + index)}__`,
                text: item.title ?? item.id,
              },
            ]),
          },
          text:
            `Приватное предложение от ${playerLabel(initiator)}: обещан ` +
            `«${itemTitle(content, deal.initiatorPromisedItemId)}».\n` +
            "Выберите встречное обещание. Подтверждение необратимо: проверка пройдёт в конце текущего обсуждения.",
        },
      });
    }
  }

  return { callbacks, outbox };
}

export function appendT10PanelsToResolution(
  resolution: ResolutionResult,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  if (!resolution.ok) return resolution;
  const panels = buildT10PanelDrafts(resolution.state, content);
  if (panels.callbacks.length === 0 && panels.outbox.length === 0) return resolution;

  const existingCallbacks = [...(resolution.callbackIntents ?? [])];
  const offset = existingCallbacks.length;
  const addedCallbacks = panels.callbacks.map((callback, index): CallbackIntent => ({
    actionType: callback.actionType,
    actorId: callback.actorId,
    expectedRevision: resolution.state.revision,
    expiresAt: callback.expiresAt,
    matchId: resolution.state.id,
    payload: callback.payload,
    token: context.createId("CALLBACK", resolution.state.revision * 10_000 + offset + index),
  }));
  const callbacks = [...existingCallbacks, ...addedCallbacks];
  const addedOutbox = panels.outbox.map((intent, index): OutboxIntent => {
    const shiftedPayload = JSON.parse(
      JSON.stringify(intent.payload).replace(
        /__CALLBACK_(\d+)__/gu,
        (_match: string, callbackIndex: string) =>
          `__CALLBACK_${String(Number(callbackIndex) + offset)}__`,
      ),
    ) as Readonly<Record<string, unknown>>;
    return {
      audience: intent.audience,
      dedupeKey: `match:${resolution.state.id}:revision:${String(resolution.state.revision)}:t10-panel:${intent.key}`,
      id: context.createId("OUTBOX", resolution.state.revision * 10_000 + index),
      payload: replaceCallbackPlaceholders(shiftedPayload, callbacks),
      type: intent.type ?? "sendMessage",
    };
  });
  return deepFreeze({
    ...resolution,
    callbackIntents: callbacks,
    outboxIntents: [...resolution.outboxIntents, ...addedOutbox],
  });
}

function finalize(
  previousState: MatchState,
  draft: T10ResolutionDraft,
  content: GameContentBundle,
  context: ResolutionContext,
): AcceptedResolution {
  const revision = previousState.revision + 1;
  if (draft.nextState.revision !== revision) {
    throw new TypeError("T10 resolution must increment the match revision exactly once");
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
  const panels = buildT10PanelDrafts(state, content);
  const callbackIntents = panels.callbacks.map((callback, index): CallbackIntent => ({
    actionType: callback.actionType,
    actorId: callback.actorId,
    expectedRevision: revision,
    expiresAt: callback.expiresAt,
    matchId: state.id,
    payload: callback.payload,
    token: context.createId("CALLBACK", revision * 1_000 + index),
  }));
  const outboxDrafts = [...(draft.outbox ?? []), ...panels.outbox];
  const outboxIntents = outboxDrafts.map((intent, index): OutboxIntent => ({
    audience: intent.audience,
    dedupeKey: `match:${state.id}:revision:${String(revision)}:t10:${intent.key}`,
    id: context.createId("OUTBOX", revision * 1_000 + index),
    payload: replaceCallbackPlaceholders(intent.payload, callbackIntents),
    type: intent.type ?? "sendMessage",
  }));
  const jobs = jobDraftsForState(state).map((job, index): ScheduledJobIntent => ({
    expectedRevision: revision,
    id: context.createId("JOB", revision * 10 + index),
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

function showItem(
  state: MatchState,
  command: Extract<T10ActionCommand, { type: "SHOW_ITEM" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  if (!isDealPhase(state.phase) || state.status !== "ACTIVE") return reject(state, "STALE_ACTION");
  const owner = actorPlayer(state, command.actorId);
  const recipient = activePlayer(state, command.payload.recipientPlayerId);
  if (owner === undefined || recipient === undefined || owner.id === recipient.id) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  const item = owner.cards.itemId === null ? undefined : itemById(content, owner.cards.itemId);
  if (item === undefined) return reject(state, "INVALID_ACTION");
  const key = phaseKey(state);
  if (owner.itemShowPhaseKeys.includes(key)) return reject(state, "FORBIDDEN_ACTION");

  const nextState: MatchState = {
    ...state,
    players: state.players.map((player) =>
      player.id === owner.id
        ? { ...player, itemShowPhaseKeys: [...player.itemShowPhaseKeys, key] }
        : player,
    ),
    revision: state.revision + 1,
  };
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: owner.id,
          audience: "system",
          payload: { recipientPlayerId: recipient.id },
          targetPlayerId: recipient.id,
          type: "ITEM_SHOWN",
        },
      ],
      nextState,
      outbox: [
        {
          audience: `player:${recipient.id}`,
          key: `item-shown:${owner.id}:${recipient.id}`,
          payload: {
            chat_id: recipient.userId,
            text:
              `Системная копия предмета · владелец ${playerLabel(owner)}\n` +
              `${item.title ?? item.id}\n${item.publicText ?? item.id}\n` +
              `Использование: ${item.usage}.`,
          },
        },
      ],
      publicReasons: [],
    },
    content,
    context,
  );
}

function offerDeal(
  state: MatchState,
  command: Extract<T10ActionCommand, { type: "OFFER_DEAL" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  if (!isDealPhase(state.phase) || state.status !== "ACTIVE") return reject(state, "STALE_ACTION");
  const initiator = actorPlayer(state, command.actorId);
  const partner = activePlayer(state, command.payload.partnerPlayerId);
  if (
    initiator === undefined ||
    partner === undefined ||
    initiator.id === partner.id ||
    initiator.dealBreaker ||
    partner.dealBreaker ||
    hasConfirmedDeal(state, initiator.id) ||
    hasConfirmedDeal(state, partner.id)
  ) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  if (itemById(content, command.payload.promisedItemId) === undefined) {
    return reject(state, "INVALID_ACTION");
  }

  const deal: MatchDealState = {
    confirmedByPlayerIds: [initiator.id],
    createdAtRevision: state.revision + 1,
    id: context.createId("DEAL", state.revision * 100 + state.deals.length),
    initiatorActualItemId: null,
    initiatorPlayerId: initiator.id,
    initiatorPromisedItemId: command.payload.promisedItemId,
    initiatorTruthful: null,
    participantPlayerIds: [initiator.id, partner.id],
    partnerActualItemId: null,
    partnerPlayerId: partner.id,
    partnerPromisedItemId: null,
    partnerTruthful: null,
    phase: state.phase,
    phaseIteration: state.phaseIteration,
    resolution: null,
    resolvedAtRevision: null,
    status: "PROPOSED",
  };
  const nextState: MatchState = {
    ...state,
    deals: [...state.deals, deal],
    revision: state.revision + 1,
  };
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: initiator.id,
          audience: `player:${partner.id}`,
          payload: {
            dealId: deal.id,
            initiatorPlayerId: initiator.id,
            phase: state.phase,
            promisedItemId: deal.initiatorPromisedItemId,
          },
          targetPlayerId: partner.id,
          type: "DEAL_OFFERED",
        },
      ],
      nextState,
      outbox: [
        {
          audience: `player:${initiator.id}`,
          key: `deal-offered:${deal.id}:initiator`,
          payload: {
            chat_id: initiator.userId,
            text: `Приватное предложение отправлено ${playerLabel(partner)}. До встречного подтверждения группа его не увидит.`,
          },
        },
      ],
      publicReasons: [],
    },
    content,
    context,
  );
}

function confirmDeal(
  state: MatchState,
  command: Extract<T10ActionCommand, { type: "CONFIRM_DEAL" }>,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  if (!isDealPhase(state.phase) || state.status !== "ACTIVE") return reject(state, "STALE_ACTION");
  const deal = state.deals.find(({ id }) => id === command.payload.dealId);
  if (
    deal?.status !== "PROPOSED" ||
    deal.phase !== state.phase ||
    deal.phaseIteration !== state.phaseIteration
  ) {
    return reject(state, "STALE_ACTION");
  }
  const initiator = activePlayer(state, deal.initiatorPlayerId);
  const partner = actorPlayer(state, command.actorId);
  if (
    initiator === undefined ||
    partner?.id !== deal.partnerPlayerId ||
    initiator.dealBreaker ||
    partner.dealBreaker ||
    hasConfirmedDeal(state, initiator.id) ||
    hasConfirmedDeal(state, partner.id)
  ) {
    return reject(state, "FORBIDDEN_ACTION");
  }
  if (itemById(content, command.payload.promisedItemId) === undefined) {
    return reject(state, "INVALID_ACTION");
  }

  const confirmed: MatchDealState = {
    ...deal,
    confirmedByPlayerIds: [deal.initiatorPlayerId, deal.partnerPlayerId],
    partnerPromisedItemId: command.payload.promisedItemId,
    status: "CONFIRMED",
  };
  const nextState: MatchState = {
    ...state,
    deals: state.deals.map((candidate) => (candidate.id === deal.id ? confirmed : candidate)),
    players: state.players.map((player) =>
      deal.participantPlayerIds.includes(player.id)
        ? { ...player, dealStatus: "CONFIRMED" }
        : player,
    ),
    revision: state.revision + 1,
  };
  return finalize(
    state,
    {
      events: [
        {
          actorPlayerId: partner.id,
          audience: "public",
          payload: {
            dealId: deal.id,
            initiatorPlayerId: initiator.id,
            initiatorPromisedItemId: deal.initiatorPromisedItemId,
            partnerPlayerId: partner.id,
            partnerPromisedItemId: command.payload.promisedItemId,
          },
          type: "DEAL_CONFIRMED",
        },
      ],
      nextState,
      outbox: [
        {
          audience: "public",
          key: `deal-confirmed:${deal.id}`,
          payload: {
            chat_id: state.groupChatId,
            text:
              "Формальная сделка заключена\n" +
              `${playerLabel(initiator)} обещал «${itemTitle(content, deal.initiatorPromisedItemId)}».\n` +
              `${playerLabel(partner)} обещал «${itemTitle(content, command.payload.promisedItemId)}».\n` +
              "Проверка — в конце текущего этапа.",
          },
        },
      ],
      publicReasons: ["DEAL_CONFIRMED"],
    },
    content,
    context,
  );
}

export function resolveT10Action(
  state: MatchState,
  command: T10ActionCommand,
  content: GameContentBundle,
  context: ResolutionContext,
): ResolutionResult {
  switch (command.type) {
    case "SHOW_ITEM":
      return showItem(state, command, content, context);
    case "OFFER_DEAL":
      return offerDeal(state, command, content, context);
    case "CONFIRM_DEAL":
      return confirmDeal(state, command, content, context);
  }
}

function updateDealStatusAfterSettlement(
  players: readonly MatchPlayerState[],
): readonly MatchPlayerState[] {
  return players.map((player) => ({ ...player, dealStatus: "NONE" as const }));
}

export function settleDiscussionDeals(
  state: MatchState,
  content: GameContentBundle,
): T10DiscussionSettlement {
  if (!isDealPhase(state.phase)) {
    return { events: [], nextState: state, outbox: [], publicReasons: [] };
  }

  let players: readonly MatchPlayerState[] = state.players;
  const events: T10EventDraft[] = [];
  const outbox: T10OutboxDraft[] = [];
  const publicReasons: string[] = [];
  const deals = state.deals.map((deal): MatchDealState => {
    if (deal.phase !== state.phase || deal.phaseIteration !== state.phaseIteration) return deal;
    const initiator = players.find(({ id }) => id === deal.initiatorPlayerId);
    const partner = players.find(({ id }) => id === deal.partnerPlayerId);
    if (initiator === undefined || partner === undefined) {
      throw new TypeError(`Deal ${deal.id} references an unknown player`);
    }

    if (deal.status === "PROPOSED") {
      events.push({
        audience: "system",
        payload: {
          dealId: deal.id,
          initiatorPlayerId: deal.initiatorPlayerId,
          partnerPlayerId: deal.partnerPlayerId,
        },
        type: "DEAL_EXPIRED",
      });
      for (const participant of [initiator, partner]) {
        outbox.push({
          audience: `player:${participant.id}`,
          key: `deal-expired:${deal.id}:${participant.id}`,
          payload: {
            chat_id: participant.userId,
            text: "Неподтверждённое предложение сделки истекло и не было опубликовано.",
          },
        });
      }
      return { ...deal, status: "EXPIRED" };
    }

    if (deal.status !== "CONFIRMED" || deal.partnerPromisedItemId === null) return deal;
    const initiatorActualItemId = initiator.cards.itemId;
    const partnerActualItemId = partner.cards.itemId;
    const initiatorTruthful = initiatorActualItemId === deal.initiatorPromisedItemId;
    const partnerTruthful = partnerActualItemId === deal.partnerPromisedItemId;
    const resolution = initiatorTruthful && partnerTruthful ? "SWAPPED" : "CANCELLED";

    if (resolution === "SWAPPED") {
      players = players.map((player) =>
        player.id === initiator.id
          ? { ...player, cards: { ...player.cards, itemId: partnerActualItemId } }
          : player.id === partner.id
            ? { ...player, cards: { ...player.cards, itemId: initiatorActualItemId } }
            : player,
      );
    } else {
      const liarIds = [
        ...(initiatorTruthful ? [] : [initiator.id]),
        ...(partnerTruthful ? [] : [partner.id]),
      ];
      players = players.map((player) =>
        liarIds.includes(player.id)
          ? {
              ...player,
              dealBreaker: true,
              publicReveals: { ...player.publicReveals, item: true },
            }
          : player,
      );
      for (const liarId of liarIds) {
        const actualItemId = liarId === initiator.id ? initiatorActualItemId : partnerActualItemId;
        events.push({
          audience: "public",
          payload: { actualItemId, dealId: deal.id, playerId: liarId },
          targetPlayerId: liarId,
          type: "DEAL_BREAKER_MARKED",
        });
      }
    }

    events.push({
      audience: "public",
      payload: {
        dealId: deal.id,
        initiatorActualItemId,
        initiatorPlayerId: initiator.id,
        initiatorPromisedItemId: deal.initiatorPromisedItemId,
        initiatorTruthful,
        partnerActualItemId,
        partnerPlayerId: partner.id,
        partnerPromisedItemId: deal.partnerPromisedItemId,
        partnerTruthful,
        resolution,
      },
      type: "DEAL_RESOLVED",
    });
    outbox.push({
      audience: "public",
      key: `deal-resolved:${deal.id}`,
      payload: {
        chat_id: state.groupChatId,
        text:
          resolution === "SWAPPED"
            ? `Сделка исполнена: ${playerLabel(initiator)} и ${playerLabel(partner)} обменялись обещанными предметами.`
            : `Сделка отменена целиком. ${
                initiatorTruthful
                  ? ""
                  : `${playerLabel(initiator)} обещал «${itemTitle(content, deal.initiatorPromisedItemId)}», ` +
                    `но владел «${itemTitle(content, initiatorActualItemId)}» и получает постоянную метку «Кидала». `
              }${
                partnerTruthful
                  ? ""
                  : `${playerLabel(partner)} обещал «${itemTitle(content, deal.partnerPromisedItemId)}», ` +
                    `но владел «${itemTitle(content, partnerActualItemId)}» и получает постоянную метку «Кидала».`
              }`.trim(),
      },
    });
    publicReasons.push(resolution === "SWAPPED" ? "DEAL_SWAPPED" : "DEAL_CANCELLED");
    return {
      ...deal,
      initiatorActualItemId,
      initiatorTruthful,
      partnerActualItemId,
      partnerTruthful,
      resolution,
      resolvedAtRevision: state.revision + 1,
      status: "RESOLVED",
    };
  });

  return {
    events,
    nextState: {
      ...state,
      deals,
      players: updateDealStatusAfterSettlement(players),
    },
    outbox,
    publicReasons,
  };
}
