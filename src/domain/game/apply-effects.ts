import type { GameContentBundle, RuleEffect } from "../../application/content/content-bundle.js";
import type { MatchPlayerState, MatchState } from "./contracts.js";
import { deepFreeze } from "./immutable.js";

const MIN_ALARM = 0;
const MAX_ALARM = 3;
const MIN_TEMPO = 0;
const MAX_TEMPO = 2;

export interface EffectApplicationContext {
  readonly content: GameContentBundle;
  readonly performerPlayerId: string;
  readonly selectedItemId: null | string;
  readonly stageId: string;
}

export interface EffectApplicationResult {
  readonly appliedEffects: readonly RuleEffect[];
  readonly publicReasons: readonly string[];
  readonly state: MatchState;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function updateEscape(state: MatchState, escape: Partial<MatchState["escape"]>): MatchState {
  return {
    ...state,
    escape: {
      ...state.escape,
      ...escape,
    },
  };
}

function updatePerformer(
  state: MatchState,
  performerPlayerId: string,
  update: (player: MatchPlayerState) => MatchPlayerState,
): MatchState {
  return {
    ...state,
    players: state.players.map((player) =>
      player.id === performerPlayerId ? update(player) : player,
    ),
  };
}

function appendUnique(values: readonly string[], value: string): readonly string[] {
  return values.includes(value) ? values : [...values, value];
}

function removeItem(state: MatchState, itemId: null | string): MatchState {
  if (itemId === null || !state.escape.inventoryItemIds.includes(itemId)) {
    return state;
  }

  return updateEscape(state, {
    inventoryItemIds: state.escape.inventoryItemIds.filter((candidate) => candidate !== itemId),
  });
}

function applyDeltaEffect(state: MatchState, effect: RuleEffect): MatchState {
  if (effect.type === "alarm_delta") {
    return updateEscape(state, {
      alarm: clamp(state.escape.alarm + effect.amount, MIN_ALARM, MAX_ALARM),
    });
  }

  if (effect.type !== "tempo_delta") {
    return state;
  }

  if (effect.amount < 0 && state.escape.tempo === MIN_TEMPO) {
    return updateEscape(state, {
      alarm: clamp(state.escape.alarm + 1, MIN_ALARM, MAX_ALARM),
    });
  }

  return updateEscape(state, {
    tempo: clamp(state.escape.tempo + effect.amount, MIN_TEMPO, MAX_TEMPO),
  });
}

function applyEffect(
  state: MatchState,
  effect: RuleEffect,
  context: EffectApplicationContext,
): MatchState {
  switch (effect.type) {
    case "alarm_delta":
    case "tempo_delta":
      return applyDeltaEffect(state, effect);
    case "set_flag":
      return updateEscape(state, {
        flags: {
          ...state.escape.flags,
          [effect.key]: effect.value,
        },
      });
    case "consume_selected_item": {
      if (context.selectedItemId === null) {
        return state;
      }

      const item = context.content.cards.items.find(({ id }) => id === context.selectedItemId);
      return item?.usage === "consumable" ? removeItem(state, item.id) : state;
    }
    case "delay_performer":
      return updatePerformer(state, context.performerPlayerId, (player) => ({
        ...player,
        participation: player.participation === "ACTIVE" ? "DELAYED" : player.participation,
      }));
    case "detain_performer": {
      const performer = state.players.find(({ id }) => id === context.performerPlayerId);
      const detained = updatePerformer(state, context.performerPlayerId, (player) => ({
        ...player,
        participation: "DETAINED",
      }));
      return removeItem(detained, performer?.cards.itemId ?? null);
    }
    case "reveal_clue":
      return updateEscape(state, {
        visibleClueIds: appendUnique(state.escape.visibleClueIds, effect.clueId),
      });
    case "close_approach":
      return updateEscape(state, {
        closedApproachIds: appendUnique(state.escape.closedApproachIds, effect.approachId),
      });
    case "arm_sabotage":
      return state.escape.sabotageState === "dormant"
        ? updateEscape(state, { sabotageState: "armed" })
        : state;
    case "apply_sabotage":
      return state.escape.sabotageState === "neutralized"
        ? state
        : updateEscape(state, { sabotageState: "applied" });
    case "neutralize_sabotage":
      return updateEscape(state, { sabotageState: "neutralized" });
    case "complete_stage":
      return updateEscape(state, {
        completedStageIds: appendUnique(state.escape.completedStageIds, context.stageId),
      });
    case "escape_active_players":
      return {
        ...updateEscape(state, { outcome: "escape_success" }),
        players: state.players.map((player) =>
          state.escape.teamPlayerIds.includes(player.id) && player.participation === "ACTIVE"
            ? { ...player, participation: "ESCAPED" }
            : player,
        ),
      };
    case "terminal_failure":
      return updateEscape(state, { outcome: "terminal_failure" });
  }
}

function assertEffect(effect: RuleEffect): void {
  if (
    (effect.type === "alarm_delta" || effect.type === "tempo_delta") &&
    (!Number.isInteger(effect.amount) || effect.amount < -3 || effect.amount > 3)
  ) {
    throw new TypeError(`${effect.type} amount must be an integer from -3 to 3`);
  }

  if (effect.reason.length === 0) {
    throw new TypeError("Rule effect reason must not be empty");
  }
}

export function applyRuleEffects(
  state: MatchState,
  effects: readonly RuleEffect[],
  context: EffectApplicationContext,
): EffectApplicationResult {
  let nextState = updateEscape(state, {
    alarm: clamp(state.escape.alarm, MIN_ALARM, MAX_ALARM),
    tempo: clamp(state.escape.tempo, MIN_TEMPO, MAX_TEMPO),
  });

  for (const effect of effects) {
    assertEffect(effect);
    nextState = applyEffect(nextState, effect, context);
  }

  return deepFreeze({
    appliedEffects: [...effects],
    publicReasons: effects.map(({ reason }) => reason),
    state: nextState,
  });
}
