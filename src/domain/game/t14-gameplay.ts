import type { GameContentBundle } from "../../application/content/content-bundle.js";
import type {
  AcceptedResolution,
  CallbackIntent,
  DebriefProjection,
  GameEvent,
  MatchPlayerState,
  MatchState,
  OutboxIntent,
  ProfileCounters,
  ResolutionContext,
  TaskEvaluation,
  T14Artifacts,
} from "./contracts.js";
import { deepFreeze } from "./immutable.js";
import { normalizeEscapeState } from "./t13-gameplay.js";

export const TELEGRAM_TEXT_LIMIT = 4_096;
const TELEGRAM_SAFE_TEXT_LIMIT = 3_900;
const CALLBACK_LIFETIME_SECONDS = 30 * 24 * 60 * 60;

export const PROFILE_COUNTER_KEYS = Object.freeze([
  "matchesPlayed",
  "prisonerWins",
  "snitchWins",
  "successfulTeamEscapes",
  "finalTeamAppearances",
  "personalEscapes",
  "tasksCompleted",
  "formalDeals",
  "formalDealsBroken",
] as const satisfies readonly (keyof ProfileCounters)[]);

const ZERO_PROFILE_COUNTERS: ProfileCounters = Object.freeze({
  finalTeamAppearances: 0,
  formalDeals: 0,
  formalDealsBroken: 0,
  matchesPlayed: 0,
  personalEscapes: 0,
  prisonerWins: 0,
  snitchWins: 0,
  successfulTeamEscapes: 0,
  tasksCompleted: 0,
});

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function displayValue(value: unknown, fallback: string): string {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : fallback;
}

function unique<T>(values: readonly T[]): readonly T[] {
  return [...new Set(values)];
}

function orderedEvents(events: readonly GameEvent[]): readonly GameEvent[] {
  return [...new Map(events.map((event) => [event.eventId, event])).values()].sort(
    (left, right) => left.sequence - right.sequence || left.eventId.localeCompare(right.eventId),
  );
}

function playerLabel(player: MatchPlayerState): string {
  const displayName = player.displayName?.trim();
  return displayName === undefined || displayName.length === 0
    ? `Игрок ${String(player.seat)}`
    : displayName;
}

function labelForPlayerId(state: MatchState, playerId: string | null): string {
  if (playerId === null) return "нет";
  const player = state.players.find(({ id }) => id === playerId);
  return player === undefined ? "неизвестный игрок" : playerLabel(player);
}

function eventsForActor(
  events: readonly GameEvent[],
  playerId: string,
  ...types: readonly string[]
): readonly GameEvent[] {
  return events.filter((event) => event.actorPlayerId === playerId && types.includes(event.type));
}

function eventsForTarget(
  events: readonly GameEvent[],
  playerId: string,
  ...types: readonly string[]
): readonly GameEvent[] {
  return events.filter((event) => event.targetPlayerId === playerId && types.includes(event.type));
}

function dealIncludesPlayer(event: GameEvent, playerId: string): boolean {
  return (
    event.actorPlayerId === playerId ||
    event.targetPlayerId === playerId ||
    event.payload["initiatorPlayerId"] === playerId ||
    event.payload["partnerPlayerId"] === playerId
  );
}

function honestDealEvents(events: readonly GameEvent[], playerId: string): readonly GameEvent[] {
  return events.filter(
    (event) =>
      event.type === "DEAL_RESOLVED" &&
      event.payload["resolution"] === "SWAPPED" &&
      dealIncludesPlayer(event, playerId),
  );
}

function itemShowEvents(events: readonly GameEvent[], playerId: string): readonly GameEvent[] {
  return eventsForActor(events, playerId, "ITEM_SHOWN");
}

function exclusionVoteEvents(events: readonly GameEvent[], playerId: string): readonly GameEvent[] {
  return eventsForActor(events, playerId, "EXCLUSION_VOTE_CAST");
}

function exclusionChoices(state: MatchState, playerId: string): readonly string[] {
  return state.votes.flatMap((vote) => {
    if (vote.kind !== "EXCLUSION") return [];
    return [
      ...vote.rounds.flatMap((round) => {
        const choice = round.ballots[playerId];
        return choice === undefined ? [] : [choice];
      }),
      ...(vote.ballots[playerId] === undefined ? [] : [vote.ballots[playerId]]),
    ];
  });
}

function hadAllAvailableExclusionVotes(
  state: MatchState,
  events: readonly GameEvent[],
  playerId: string,
): boolean {
  const excludedAt = events.find(
    (event) =>
      event.targetPlayerId === playerId &&
      ["PLAYER_AUTO_EXCLUDED", "PLAYER_EXCLUDED"].includes(event.type),
  )?.sequence;
  const phases = unique(
    events
      .filter(
        (event) =>
          event.type === "EXCLUSION_VOTE_STARTED" &&
          (excludedAt === undefined || event.sequence < excludedAt),
      )
      .map((event) => stringValue(event.payload["phase"]))
      .filter((phase): phase is string => phase !== null),
  );
  if (phases.length === 0) return false;
  const votedPhases = new Set<string>();
  for (const event of exclusionVoteEvents(events, playerId)) {
    const voteId = stringValue(event.payload["voteId"]);
    const phase = state.votes.find(
      (vote) => vote.kind === "EXCLUSION" && vote.id === voteId,
    )?.phase;
    if (phase !== undefined) votedPhases.add(phase);
  }
  return phases.every((phase) => votedPhases.has(phase));
}

function taskResult(
  state: MatchState,
  player: MatchPlayerState,
  sourceEvents: readonly GameEvent[],
  content: GameContentBundle,
): TaskEvaluation {
  const events = orderedEvents(sourceEvents);
  const taskId = player.cards.taskId ?? "task_missing";
  const shows = itemShowEvents(events, player.id);
  const votes = exclusionVoteEvents(events, player.id);
  const choices = exclusionChoices(state, player.id);
  const offers = eventsForActor(events, player.id, "DEAL_OFFERED");
  const honestDeals = honestDealEvents(events, player.id);
  const allVotes = hadAllAvailableExclusionVotes(state, events, player.id);
  const receivedSecret = events.filter(
    (event) => event.type === "ITEM_SHOWN" && event.targetPlayerId === player.id,
  );
  for (const letter of state.letters.filter(
    ({ recipientPlayerId }) => recipientPlayerId === player.id,
  )) {
    const letterEvent = events.find(
      (event) =>
        event.type === "LETTER_DECIDED" &&
        event.payload["decision"] === "FORWARD" &&
        event.payload["letterId"] === letter.id,
    );
    if (letterEvent !== undefined && !receivedSecret.includes(letterEvent)) {
      receivedSecret.push(letterEvent);
    }
  }
  const completion = { value: false };
  let evidence: readonly GameEvent[] = [];
  let explanation = "Условие задания не подтверждено системным журналом.";
  const complete = (matched: readonly GameEvent[], text: string): void => {
    completion.value = true;
    evidence = matched;
    explanation = text;
  };

  switch (taskId) {
    case "task_show_item_once":
      if (shows.length >= 1) complete(shows.slice(0, 1), "Предмет показан системной кнопкой.");
      break;
    case "task_show_item_twice": {
      const recipients = unique(
        shows.map((event) => event.targetPlayerId).filter((id): id is string => id !== undefined),
      );
      if (recipients.length >= 2)
        complete(shows, "Предмет показан двум разным системным адресатам.");
      break;
    }
    case "task_receive_secret":
      if (receivedSecret.length > 0)
        complete(receivedSecret.slice(0, 1), "Получена личная системная копия.");
      break;
    case "task_offer_deal":
      if (offers.length > 0) complete(offers.slice(0, 1), "Формальное предложение отправлено.");
      break;
    case "task_confirm_deal": {
      const matches = events.filter(
        (event) => event.type === "DEAL_CONFIRMED" && dealIncludesPlayer(event, player.id),
      );
      if (matches.length > 0) complete(matches, "Игрок стал стороной подтверждённой сделки.");
      break;
    }
    case "task_honest_deal":
      if (honestDeals.length > 0) complete(honestDeals, "Правдивая сделка исполнена.");
      break;
    case "task_two_offers": {
      const phases = unique(
        offers.map((event) => stringValue(event.payload["phase"]) ?? String(event.revision)),
      );
      if (phases.length >= 2) complete(offers, "Предложения сделаны в двух разных этапах.");
      break;
    }
    case "task_decline_then_act": {
      const declined = eventsForActor(events, player.id, "DEAL_DECLINED")[0];
      const next =
        declined === undefined
          ? undefined
          : events.find(
              (event) =>
                event.sequence > declined.sequence &&
                event.actorPlayerId === player.id &&
                ["DEAL_OFFERED", "ITEM_SHOWN"].includes(event.type),
            );
      if (declined !== undefined && next !== undefined)
        complete([declined, next], "После отказа выполнено собственное системное действие.");
      break;
    }
    case "task_vote_twice":
      if (votes.length >= 2) complete(votes.slice(0, 2), "Поданы два действительных голоса.");
      break;
    case "task_vote_all_available":
      if (allVotes) complete(votes, "Все доступные плановые голосования посещены.");
      break;
    case "task_change_vote": {
      const changed = events.find(
        (event) =>
          event.actorPlayerId === player.id &&
          ((event.type === "EXCLUSION_VOTE_CAST" && event.payload["changed"] === true) ||
            event.type === "DEAL_OFFER_EDITED"),
      );
      if (changed !== undefined) complete([changed], "Тайное решение изменено до дедлайна.");
      break;
    }
    case "task_vote_against_chief": {
      const chiefVotes = votes.filter((event) => {
        const voteId = stringValue(event.payload["voteId"]);
        const target =
          stringValue(event.payload["candidatePlayerId"]) ??
          event.targetPlayerId ??
          (voteId === null
            ? undefined
            : state.votes.find((vote) => vote.kind === "EXCLUSION" && vote.id === voteId)?.ballots[
                player.id
              ]);
        return target !== undefined && target === event.payload["leaderPlayerId"];
      });
      const explicit = eventsForActor(events, player.id, "VOTE_AGAINST_CHIEF");
      if (chiefVotes.length + explicit.length > 0)
        complete([...chiefVotes, ...explicit], "Зафиксирован голос против действующего Главного.");
      break;
    }
    case "task_back_winner": {
      const backed = votes.filter((vote) => {
        const candidate = stringValue(vote.payload["candidatePlayerId"]) ?? vote.targetPlayerId;
        return events.some(
          (event) =>
            event.type === "PLAYER_EXCLUDED" &&
            event.targetPlayerId === candidate &&
            event.payload["reason"] === "VOTE" &&
            event.payload["phase"] !== "FINAL_EXCLUSION",
        );
      });
      if (backed.length > 0) complete(backed, "Голос совпал с обычным исключением.");
      break;
    }
    case "task_different_targets":
      if (unique(choices).length >= 2) complete(votes, "В голосованиях выбраны разные кандидаты.");
      break;
    case "task_publish_copy": {
      const publications = events.filter(
        (event) =>
          event.actorPlayerId === player.id &&
          (event.type === "LETTER_PUBLISHED" ||
            (event.type === "PENALTY_LETTER_DELIVERED" &&
              event.payload["attribution"] === "SIGNED")),
      );
      if (publications.length > 0)
        complete(publications, "Личная или подписанная системная малява опубликована.");
      break;
    }
    case "task_keep_item": {
      const kept =
        state.escape.teamPlayerIds.includes(player.id) &&
        player.cards.itemId !== null &&
        state.escape.inventoryItemIds.includes(player.cards.itemId);
      if (kept || honestDeals.length > 0)
        complete(honestDeals, kept ? "Предмет сохранён до команды." : "Предмет честно обменян.");
      break;
    }
    case "task_trade_then_show": {
      const trade = honestDeals[0];
      const shownAfter =
        trade === undefined ? undefined : shows.find((event) => event.sequence > trade.sequence);
      const recipients = unique(shows.map(({ targetPlayerId }) => targetPlayerId));
      if (trade !== undefined && shownAfter !== undefined)
        complete([trade, shownAfter], "После честного обмена новый предмет показан.");
      else if (recipients.length >= 2)
        complete(shows, "Стартовый предмет показан двум разным игрокам.");
      break;
    }
    case "task_support_route": {
      const selected = events.filter((event) => event.type === "ESCAPE_APPROACH_SELECTED");
      const matches = eventsForActor(events, player.id, "ESCAPE_APPROACH_VOTE_CAST").filter(
        (vote) =>
          selected.some((result) => result.payload["approachId"] === vote.payload["approachId"]),
      );
      if (matches.length >= 2) complete(matches.slice(0, 2), "Поддержаны два победивших маршрута.");
      else if (allVotes) complete(votes, "Использована альтернатива полной явки.");
      break;
    }
    case "task_nominate_two": {
      const nominations = eventsForActor(events, player.id, "ESCAPE_ASSIGNMENT_VOTE_CAST");
      const performers = unique(
        nominations
          .map((event) => stringValue(event.payload["performerPlayerId"]))
          .filter((id): id is string => id !== null),
      );
      if (performers.length >= 2) complete(nominations, "Поддержаны два разных исполнителя.");
      else if (unique(choices).length >= 2)
        complete(votes, "До команды выбраны два разных кандидата.");
      break;
    }
    case "task_be_executor": {
      const stages = events.filter(
        (event) =>
          event.type === "ESCAPE_STAGE_RESOLVED" &&
          event.payload["performerPlayerId"] === player.id,
      );
      if (stages.length > 0) complete(stages, "Игрок стал исполнителем этапа.");
      else if (honestDeals.length > 0) complete(honestDeals, "Использована честная сделка.");
      break;
    }
    case "task_use_information": {
      const supported = eventsForActor(events, player.id, "ESCAPE_ASSIGNMENT_VOTE_CAST").filter(
        (event) =>
          content.cards.items.find(({ id }) => id === event.payload["selectedItemId"])?.category ===
          "information",
      );
      if (supported.length > 0)
        complete(supported, "Поддержано применение информационного предмета.");
      else if (receivedSecret.length > 0)
        complete(receivedSecret, "Получена личная системная копия.");
      break;
    }
    case "task_join_investigation": {
      const investigation = eventsForActor(events, player.id, "INVESTIGATION_VOTE_CAST");
      if (investigation.length > 0) complete(investigation, "Подан голос в расследовании.");
      else if (allVotes) complete(votes, "Использована альтернатива полной явки.");
      break;
    }
    case "task_take_public_stand": {
      const riot = eventsForActor(events, player.id, "RIOT_VOTE_CAST");
      const against = votes.filter((event) => {
        const target = stringValue(event.payload["candidatePlayerId"]) ?? event.targetPlayerId;
        return target !== undefined && target === event.payload["leaderPlayerId"];
      });
      if (riot.length > 0) complete(riot, "Подан открытый голос в беспределе.");
      else if (against.length > 0) complete(against, "Подан голос против Главного.");
      break;
    }
    case "task_return_after_warning": {
      const recovered = eventsForTarget(events, player.id, "INACTIVITY_CLEARED", "MISS_RECOVERED");
      if (recovered.length > 0)
        complete(recovered, "После предупреждения следующее действие совершено вовремя.");
      else if (votes.length >= 2)
        complete(votes.slice(0, 2), "Без предупреждения поданы два действительных голоса.");
      break;
    }
    default:
      explanation = "Неизвестный ID задания отклонён детерминированным evaluator.";
  }

  if (completion.value) {
    return {
      eventIds: unique(evidence.map(({ eventId }) => eventId)),
      explanation,
      playerId: player.id,
      status: "completed",
      taskId,
    };
  }
  const disruption = events.find(
    (event) =>
      event.type === "PRESSURE_RESOLVED" &&
      event.targetPlayerId === player.id &&
      event.payload["reveal"] === "TASK" &&
      event.payload["disruptedWithoutPenalty"] === true,
  );
  return {
    eventIds: disruption === undefined ? [] : [disruption.eventId],
    explanation:
      disruption === undefined
        ? explanation
        : "Задание стало недостижимо из-за системного принуждения и не штрафуется.",
    playerId: player.id,
    status: disruption === undefined ? "failed" : "disrupted_without_penalty",
    taskId,
  };
}

export function evaluatePersonalTasks(
  state: MatchState,
  events: readonly GameEvent[],
  content: GameContentBundle,
): readonly TaskEvaluation[] {
  return deepFreeze(state.players.map((player) => taskResult(state, player, events, content)));
}

export function normalizeProfileCounters(value: unknown): ProfileCounters {
  const source = isRecord(value) ? value : {};
  return Object.fromEntries(
    PROFILE_COUNTER_KEYS.map((key) => {
      const candidate = source[key];
      return [
        key,
        typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0
          ? candidate
          : 0,
      ];
    }),
  ) as unknown as ProfileCounters;
}

export function addProfileCounters(current: unknown, delta: ProfileCounters): ProfileCounters {
  const normalized = normalizeProfileCounters(current);
  return Object.fromEntries(
    PROFILE_COUNTER_KEYS.map((key) => {
      const addition = delta[key];
      if (!Number.isSafeInteger(addition) || addition < 0)
        throw new TypeError(`Profile counter delta ${key} must be a non-negative integer`);
      const next = normalized[key] + addition;
      if (!Number.isSafeInteger(next)) throw new TypeError(`Profile counter ${key} overflowed`);
      return [key, next];
    }),
  ) as unknown as ProfileCounters;
}

function profileDelta(
  state: MatchState,
  player: MatchPlayerState,
  task: TaskEvaluation,
): ProfileCounters {
  const terminal = normalizeEscapeState(state.escape).terminalResult;
  if (terminal === null) return ZERO_PROFILE_COUNTERS;
  const won = terminal.individualWins[player.id] === true;
  const confirmedDeals = state.deals.filter(
    (deal) =>
      deal.participantPlayerIds.includes(player.id) &&
      (deal.status === "CONFIRMED" || deal.status === "RESOLVED"),
  );
  return {
    finalTeamAppearances: state.escape.teamPlayerIds.includes(player.id) ? 1 : 0,
    formalDeals: confirmedDeals.length,
    formalDealsBroken: confirmedDeals.filter(({ resolution }) => resolution === "CANCELLED").length,
    matchesPlayed: 1,
    personalEscapes: player.participation === "ESCAPED" ? 1 : 0,
    prisonerWins: player.role === "PRISONER" && won ? 1 : 0,
    snitchWins: player.role === "SNITCH" && won ? 1 : 0,
    successfulTeamEscapes: terminal.actualOutcome === "escape_success" ? 1 : 0,
    tasksCompleted: task.status === "completed" ? 1 : 0,
  };
}

function titleFor(
  content: GameContentBundle,
  kind: "condition" | "item" | "past" | "skill" | "status" | "task",
  id: null | string,
): string {
  if (id === null) return "нет";
  const collection =
    kind === "condition"
      ? content.cards.conditions
      : kind === "item"
        ? content.cards.items
        : kind === "past"
          ? content.cards.pasts
          : kind === "skill"
            ? content.cards.skills
            : kind === "status"
              ? content.cards.statuses
              : content.cards.tasks;
  return collection.find((entry) => entry.id === id)?.title ?? id;
}

function outcomeLabel(state: MatchState): string {
  const outcome = normalizeEscapeState(state.escape).terminalResult?.outcome;
  if (outcome === "escape_success") return "побег завершён успешно";
  if (outcome === "snitch_causal_win") return "Стукач победил причинным саботажем";
  return "обычное поражение команды";
}

function eventSummary(event: GameEvent, state: MatchState): string {
  const actor = labelForPlayerId(state, event.actorPlayerId ?? null);
  const target = labelForPlayerId(state, event.targetPlayerId ?? null);
  switch (event.type) {
    case "SABOTAGE_TRIGGERED":
      return `Сценарный триггер Стукача зафиксирован для ${target}.`;
    case "SABOTAGE_APPLIED":
      return "Саботажный эффект реально применён.";
    case "ESCAPE_STAGE_RESOLVED":
      return `Этап ${displayValue(event.payload["stageId"], "неизвестный этап")} разрешён: ${displayValue(event.payload["branch"], "результат")}.`;
    case "COUNTERFACTUAL_REPLAYED":
      return `Контрфактический прогон дал ${displayValue(event.payload["counterfactualOutcome"], "результат")}.`;
    case "TERMINAL_OUTCOME_RESOLVED":
      return `Терминальный исход: ${displayValue(event.payload["outcome"], "завершение")}.`;
    case "PLAYER_EXCLUDED":
    case "PLAYER_AUTO_EXCLUDED":
      return `${target} исключён (${displayValue(event.payload["reason"], "правило")}).`;
    case "PLAYER_DETAINED":
      return `${target} задержан (${displayValue(event.payload["reason"], "нормативный default")}).`;
    case "MANDATORY_ACTION_MISSED":
      return `${target} пропустил обязательное действие; применён ${displayValue(event.payload["default"], "NORMATIVE_DEFAULT")}.`;
    case "EXCLUSION_ARBITER_SELECTED":
      return `Арбитр исключения: ${target}.`;
    case "EXCLUSION_TIE_RECORDED":
      return `Зафиксирована ничья исключения; применён ${displayValue(event.payload["default"], "нормативный tie-break")}.`;
    case "DEAL_RESOLVED":
      return `Формальная сделка разрешена: ${displayValue(event.payload["resolution"], "результат")}.`;
    case "LETTER_INTERFERENCE_DECIDED":
      return `Вмешательство в маляву: ${displayValue(event.payload["choice"], "решение")}.`;
    case "LETTER_DECIDED":
      return `Главный выбрал ${displayValue(event.payload["decision"], "решение")} для малявы.`;
    case "INVESTIGATION_RESOLVED":
      return `Расследование завершено: ${displayValue(event.payload["outcome"], "результат")}.`;
    case "ESCAPE_APPROACH_VOTE_CAST":
    case "ESCAPE_ASSIGNMENT_VOTE_CAST":
    case "EXCLUSION_VOTE_CAST":
    case "INVESTIGATION_VOTE_CAST":
    case "RIOT_VOTE_CAST":
      return `${actor} подал системный голос.`;
    default:
      return `${event.type.toLowerCase().replaceAll("_", " ")}${event.actorPlayerId === undefined ? "" : ` · ${actor}`}${event.targetPlayerId === undefined ? "" : ` → ${target}`}.`;
  }
}

function causalEvents(state: MatchState, sourceEvents: readonly GameEvent[]): readonly GameEvent[] {
  const events = orderedEvents(sourceEvents);
  const terminal = normalizeEscapeState(state.escape).terminalResult;
  if (terminal === null) return [];
  if (terminal.counterfactualOutcome !== null) {
    const types = [
      "SABOTAGE_TRIGGERED",
      "ESCAPE_STAGE_RESOLVED",
      "SABOTAGE_APPLIED",
      "COUNTERFACTUAL_REPLAYED",
      "TERMINAL_OUTCOME_RESOLVED",
    ];
    return types
      .map((type) =>
        type === "ESCAPE_STAGE_RESOLVED"
          ? events.find((event) => event.type === type && event.payload["sabotageApplied"] === true)
          : events.find((event) => event.type === type),
      )
      .filter((event): event is GameEvent => event !== undefined)
      .slice(0, 5);
  }
  return [
    ...events.filter((event) => event.type === "ESCAPE_STAGE_RESOLVED").slice(-4),
    ...events.filter((event) => event.type === "TERMINAL_OUTCOME_RESOLVED").slice(-1),
  ].slice(-5);
}

function chunkBlocks(
  blocks: readonly string[],
  limit = TELEGRAM_SAFE_TEXT_LIMIT,
): readonly string[] {
  if (!Number.isSafeInteger(limit) || limit < 128 || limit > TELEGRAM_TEXT_LIMIT)
    throw new TypeError("Telegram chunk limit is invalid");
  const chunks: string[] = [];
  let current = "";
  for (const block of blocks) {
    if (block.length > limit)
      throw new TypeError("A balanced Telegram HTML block exceeds the safe message limit");
    const candidate = current.length === 0 ? block : `${current}\n\n${block}`;
    if (candidate.length <= limit) current = candidate;
    else {
      if (current.length > 0) chunks.push(current);
      current = block;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function detailsBlocks(
  state: MatchState,
  content: GameContentBundle,
  tasks: readonly TaskEvaluation[],
  chain: readonly GameEvent[],
  events: readonly GameEvent[],
): readonly string[] {
  const scenario = content.scenarios.scenarios.find(({ id }) => id === state.scenarioId);
  const blocks: string[] = [
    `<b>Подробный разбор</b>\n${escapeHtml(outcomeLabel(state))}`,
    `<b>Главные причины</b>\n${chain
      .map(
        (event) =>
          `• <code>${escapeHtml(event.eventId)}</code> — ${escapeHtml(eventSummary(event, state))}`,
      )
      .join("\n")}`,
  ];
  for (const player of state.players) {
    const task = tasks.find(({ playerId }) => playerId === player.id);
    const won =
      normalizeEscapeState(state.escape).terminalResult?.individualWins[player.id] === true;
    blocks.push(
      `<b>${escapeHtml(playerLabel(player))}</b>\nРоль: ${player.role === "SNITCH" ? "Стукач" : "обычный игрок"}\nСтатус: ${escapeHtml(titleFor(content, "status", player.cards.statusId))}\nУмение: ${escapeHtml(titleFor(content, "skill", player.cards.skillId))}\nПрошлое: ${escapeHtml(titleFor(content, "past", player.cards.pastId))}\nСостояние: ${escapeHtml(titleFor(content, "condition", player.cards.conditionId))}\nПредмет: ${escapeHtml(titleFor(content, "item", player.cards.itemId))}\nЗадание: ${escapeHtml(titleFor(content, "task", player.cards.taskId))} — ${escapeHtml(task?.status ?? "failed")}\nЛичный исход: ${escapeHtml(player.participation.toLowerCase())}; ${won ? "победа" : "поражение"}.`,
    );
  }
  blocks.push(
    `<b>Малявы</b>\n${
      state.letters
        .map((letter) => {
          const source = scenario?.letters.find(({ id }) => id === letter.id);
          const original = source?.originalText ?? letter.id;
          const delivered = letter.altered ? (source?.alteredText ?? original) : original;
          return `• ${escapeHtml(source?.title ?? letter.id)}\n  Оригинал: ${escapeHtml(original)}\n  Доставлено: ${escapeHtml(delivered)}${letter.doubt ? " · целостность поставлена под сомнение" : ""}\n  Главный: ${escapeHtml(letter.chiefDecision ?? "нет решения")}; вмешательство Стукача: ${escapeHtml(letter.interference ?? "нет")}; доставка: ${escapeHtml(letter.status.toLowerCase())}${letter.recipientPlayerId === null ? "" : ` → ${escapeHtml(labelForPlayerId(state, letter.recipientPlayerId))}`}`;
        })
        .join("\n") || "нет"
    }`,
  );
  blocks.push(
    `<b>Сделки и «Кидала»</b>\n${
      state.deals
        .map((deal) => {
          const breakers = [
            ...(deal.initiatorTruthful === false ? [deal.initiatorPlayerId] : []),
            ...(deal.partnerTruthful === false ? [deal.partnerPlayerId] : []),
          ];
          return `• ${escapeHtml(labelForPlayerId(state, deal.initiatorPlayerId))} ↔ ${escapeHtml(labelForPlayerId(state, deal.partnerPlayerId))}: ${escapeHtml(deal.resolution ?? deal.status)}${breakers.length === 0 ? "" : ` · «Кидала»: ${breakers.map((id) => escapeHtml(labelForPlayerId(state, id))).join(", ")}`}`;
        })
        .join("\n") || "нет формальных сделок"
    }`,
  );
  const voteLines = state.votes.flatMap((vote) => {
    if (vote.kind === "RIOT") {
      return Object.entries(vote.ballots).map(
        ([playerId, choice]) =>
          `• Беспредел: ${escapeHtml(labelForPlayerId(state, playerId))} → ${escapeHtml(choice)}`,
      );
    }
    return [
      ...vote.rounds.flatMap((round) =>
        Object.entries(round.ballots).map(
          ([playerId, choice]) =>
            `• ${escapeHtml(vote.phase)} · раунд ${String(round.round)}: ${escapeHtml(labelForPlayerId(state, playerId))} → ${escapeHtml(labelForPlayerId(state, choice))}`,
        ),
      ),
      ...Object.entries(vote.ballots).map(
        ([playerId, choice]) =>
          `• ${escapeHtml(vote.phase)} · раунд ${String(vote.round)}: ${escapeHtml(labelForPlayerId(state, playerId))} → ${escapeHtml(labelForPlayerId(state, choice))}`,
      ),
    ];
  });
  const investigation = normalizeEscapeState(state.escape).investigation;
  const investigationLines = [
    ...investigation.rounds.flatMap((round) =>
      Object.entries(round.ballots).map(
        ([playerId, suspect]) =>
          `• Расследование · раунд ${String(round.round)}: ${escapeHtml(labelForPlayerId(state, playerId))} → ${escapeHtml(labelForPlayerId(state, suspect))}`,
      ),
    ),
    ...Object.entries(investigation.ballots).map(
      ([playerId, suspect]) =>
        `• Расследование · раунд ${String(investigation.round)}: ${escapeHtml(labelForPlayerId(state, playerId))} → ${escapeHtml(labelForPlayerId(state, suspect))}`,
    ),
  ];
  const defaultAndExclusionLines = orderedEvents(events)
    .filter((event) =>
      [
        "EXCLUSION_ARBITER_SELECTED",
        "EXCLUSION_TIE_RECORDED",
        "MANDATORY_ACTION_MISSED",
        "PLAYER_AUTO_EXCLUDED",
        "PLAYER_DETAINED",
        "PLAYER_EXCLUDED",
        "RIOT_RESOLVED",
      ].includes(event.type),
    )
    .map((event) => `• #${String(event.sequence)} · ${escapeHtml(eventSummary(event, state))}`);
  blocks.push(
    `<b>Голосования, defaults и исключения</b>\n${
      [...voteLines, ...investigationLines, ...defaultAndExclusionLines].join("\n") ||
      "нет голосов и автоматических решений"
    }`,
  );
  blocks.push(
    `<b>Побег и расследование</b>\n${
      normalizeEscapeState(state.escape)
        .stageRecords.map(
          (record) =>
            `• ${escapeHtml(record.stageId)}: ${escapeHtml(record.approachId)}, исполнитель ${escapeHtml(labelForPlayerId(state, record.performerPlayerId))}, предмет ${escapeHtml(titleFor(content, "item", record.selectedItemId))}, ${escapeHtml(record.branch)}${record.sabotageApplied ? " · саботаж применён" : ""}`,
        )
        .join("\n") || "этапы не зафиксированы"
    }\nСледы: ${state.escape.visibleClueIds.map(escapeHtml).join(", ") || "нет"}\nРасследование: ${escapeHtml(investigation.status)}.\nФактический исход: ${escapeHtml(normalizeEscapeState(state.escape).terminalResult?.actualOutcome ?? "нет")}\nКонтрфактический исход: ${escapeHtml(normalizeEscapeState(state.escape).terminalResult?.counterfactualOutcome ?? "не требовался")}.`,
  );
  return blocks;
}

const FORBIDDEN_AUDIT_KEY = /(?:telegram|callback|lease|secret_json|secretJson|outbox)/u;

function safeAuditValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(safeAuditValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !FORBIDDEN_AUDIT_KEY.test(key))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, safeAuditValue(entry)]),
  );
}

function auditPayload(event: GameEvent): string {
  return JSON.stringify(
    safeAuditValue({
      actorPlayerId: event.actorPlayerId ?? null,
      payload: event.payload,
      revision: event.revision,
      targetPlayerId: event.targetPlayerId ?? null,
    }),
  );
}

function systemLogBlocks(state: MatchState, events: readonly GameEvent[]): readonly string[] {
  return [
    "<b>Полный системный журнал</b>\nПорядок определяется sequence; свободный чат и устные обещания не являются системными фактами.",
    ...orderedEvents(events).map(
      (event) =>
        `<b>#${String(event.sequence)} · ${escapeHtml(event.type)}</b>\n<code>${escapeHtml(event.eventId)}</code>${event.causalParentId === undefined ? "" : `\nПричина: <code>${escapeHtml(event.causalParentId)}</code>`}\n${escapeHtml(eventSummary(event, state))}\n<code>${escapeHtml(auditPayload(event))}</code>`,
    ),
  ];
}

export function buildDebriefProjection(
  state: MatchState,
  sourceEvents: readonly GameEvent[],
  content: GameContentBundle,
): DebriefProjection {
  const terminal = normalizeEscapeState(state.escape).terminalResult;
  if (state.phase !== "DEBRIEF" || state.status !== "COMPLETED" || terminal === null)
    throw new TypeError("Debrief projection requires a normally completed DEBRIEF state");
  const events = orderedEvents(sourceEvents);
  if (events.length !== state.eventSequence)
    throw new TypeError("Debrief requires the complete contiguous game event stream");
  events.forEach((event, index) => {
    if (event.sequence !== index + 1 || event.matchId !== state.id)
      throw new TypeError("Debrief event stream is not contiguous or belongs to another match");
  });
  const tasks = evaluatePersonalTasks(state, events, content);
  const chainEvents = causalEvents(state, events);
  if (chainEvents.length < 3 || chainEvents.length > 5) {
    throw new TypeError("Debrief causal chain must contain between three and five events");
  }
  const eventIds = new Set(events.map(({ eventId }) => eventId));
  for (const event of chainEvents) {
    if (
      !eventIds.has(event.eventId) ||
      (event.causalParentId !== undefined && !eventIds.has(event.causalParentId))
    )
      throw new TypeError("Debrief causal chain references a missing event");
  }
  const winners = state.players
    .filter((player) => terminal.individualWins[player.id] === true)
    .map(playerLabel);
  const shortHtml = `<b>Финальный итог</b>\n${escapeHtml(outcomeLabel(state))}.\nПобедители: ${winners.length === 0 ? "нет" : winners.map(escapeHtml).join(", ")}.\n\n<b>Основные причины</b>\n${chainEvents.map((event) => `• ${escapeHtml(eventSummary(event, state))}`).join("\n")}`;
  const details = chunkBlocks(detailsBlocks(state, content, tasks, chainEvents, events));
  const log = chunkBlocks(systemLogBlocks(state, events));
  const playerViews = Object.fromEntries(
    state.players.map((player) => {
      const task = tasks.find(({ playerId }) => playerId === player.id);
      if (task === undefined) throw new TypeError("Player task evaluation is absent");
      const delta = profileDelta(state, player, task);
      const won = terminal.individualWins[player.id] === true;
      const changed = PROFILE_COUNTER_KEYS.filter((key) => delta[key] > 0)
        .map((key) => `${key}: +${String(delta[key])}`)
        .join(", ");
      const summaryHtml = `<b>Ваш итог · ${escapeHtml(playerLabel(player))}</b>\n${won ? "Победа" : "Поражение"}; состояние: ${escapeHtml(player.participation.toLowerCase())}.\nРоль: ${player.role === "SNITCH" ? "Стукач" : "обычный игрок"}.\nКарты: ${escapeHtml(titleFor(content, "status", player.cards.statusId))}; ${escapeHtml(titleFor(content, "skill", player.cards.skillId))}; ${escapeHtml(titleFor(content, "past", player.cards.pastId))}; ${escapeHtml(titleFor(content, "condition", player.cards.conditionId))}; ${escapeHtml(titleFor(content, "item", player.cards.itemId))}.\nЗадание «${escapeHtml(titleFor(content, "task", player.cards.taskId))}»: ${escapeHtml(task.status)}. ${escapeHtml(task.explanation)}\nИзменения профиля: ${changed || "нет"}.`;
      return [
        player.id,
        { detailedHtmlChunks: details, profileDelta: delta, summaryHtml },
      ] as const;
    }),
  );
  return deepFreeze({
    causalChain: chainEvents.map((event) => ({
      eventId: event.eventId,
      parentEventId: event.causalParentId ?? null,
      summary: escapeHtml(eventSummary(event, state)),
      type: event.type,
    })),
    detailedHtmlChunks: details,
    generatedFromSequence: state.eventSequence,
    matchId: state.id,
    outcome: terminal.outcome,
    playerViews,
    shortHtml,
    systemLogHtmlChunks: log,
    taskEvaluations: tasks,
    version: 1,
  });
}

function addSeconds(instant: string, seconds: number): string {
  return new Date(Date.parse(instant) + seconds * 1_000).toISOString();
}

function button(text: string, token: string): Readonly<Record<string, string>> {
  return { callback_data: `t:${token}`, text };
}

export function appendT14Artifacts(
  previousState: MatchState,
  resolution: AcceptedResolution,
  persistedEvents: readonly GameEvent[],
  content: GameContentBundle,
  context: ResolutionContext,
): AcceptedResolution {
  const state = resolution.state;
  if (
    resolution.t14 !== undefined ||
    previousState.phase === "DEBRIEF" ||
    state.phase !== "DEBRIEF" ||
    state.status !== "COMPLETED" ||
    normalizeEscapeState(state.escape).terminalResult === null
  ) {
    return resolution;
  }
  const projection = buildDebriefProjection(state, persistedEvents, content);
  const callbacks: CallbackIntent[] = [];
  const outbox: OutboxIntent[] = [
    {
      audience: "public",
      dedupeKey: `match:${state.id}:t14:public-summary`,
      id: context.createId("OUTBOX", state.revision * 100_000 + 14_000),
      payload: { chat_id: state.groupChatId, parse_mode: "HTML", text: projection.shortHtml },
      type: "sendMessage",
    },
  ];
  let ordinal = 14_001;
  for (const player of state.players) {
    const view = projection.playerViews[player.id];
    if (view === undefined) throw new TypeError("Debrief player view is absent");
    const detailToken = context.createId("CALLBACK", state.revision * 100_000 + ordinal++);
    const logToken = context.createId("CALLBACK", state.revision * 100_000 + ordinal++);
    for (const [actionType, token] of [
      ["VIEW_DEBRIEF", detailToken],
      ["VIEW_SYSTEM_LOG", logToken],
    ] as const) {
      callbacks.push({
        actionType,
        actorId: player.userId,
        expectedRevision: state.revision,
        expiresAt: addSeconds(context.now, CALLBACK_LIFETIME_SECONDS),
        matchId: state.id,
        payload: { playerId: player.id },
        token,
      });
    }
    outbox.push({
      audience: `player:${player.id}`,
      dedupeKey: `match:${state.id}:t14:personal:${player.id}`,
      id: context.createId("OUTBOX", state.revision * 100_000 + ordinal++),
      payload: {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [button("Подробный разбор", detailToken)],
            [button("Полный журнал", logToken)],
          ],
        },
        text: view.summaryHtml,
      },
      type: "sendMessage",
    });
  }
  const artifacts: T14Artifacts = {
    profileApplications: state.statsEligibility
      ? state.players.map((player) => ({
          delta: projection.playerViews[player.id]?.profileDelta ?? ZERO_PROFILE_COUNTERS,
          playerId: player.id,
          userId: player.userId,
        }))
      : [],
    projection,
  };
  return deepFreeze({
    ...resolution,
    callbackIntents: [...(resolution.callbackIntents ?? []), ...callbacks],
    outboxIntents: [...resolution.outboxIntents, ...outbox],
    t14: artifacts,
  });
}
