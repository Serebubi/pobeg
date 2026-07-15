import type {
  ContentTag,
  GameContentBundle,
  ItemCard,
  RuleFact,
} from "../../application/content/content-bundle.js";
import type { MatchPlayerState, MatchState } from "./contracts.js";

export interface FactProvider {
  readonly evaluate: (fact: RuleFact) => boolean;
}

export interface FactProviderInput {
  readonly allowedItemIds: readonly string[];
  readonly content: GameContentBundle;
  readonly performerPlayerId: string;
  readonly selectedItemId: null | string;
  readonly state: MatchState;
}

function getPerformer(input: FactProviderInput): MatchPlayerState | undefined {
  return input.state.players.find(({ id }) => id === input.performerPlayerId);
}

function getSelectedItem(input: FactProviderInput): ItemCard | undefined {
  if (
    input.selectedItemId === null ||
    !input.allowedItemIds.includes(input.selectedItemId) ||
    !input.state.escape.inventoryItemIds.includes(input.selectedItemId)
  ) {
    return undefined;
  }

  return input.content.cards.items.find(({ id }) => id === input.selectedItemId);
}

function hasUsableTag(
  input: FactProviderInput,
  performer: MatchPlayerState | undefined,
  selectedItem: ItemCard | undefined,
  tag: ContentTag,
): boolean {
  if (performer?.cards.skillId === null || performer?.cards.skillId === undefined) {
    return false;
  }

  const skill = input.content.cards.skills.find(({ id }) => id === performer.cards.skillId);
  if (skill?.tags.includes(tag) !== true) {
    return false;
  }

  if (performer.cards.conditionId === null) {
    return true;
  }

  const condition = input.content.cards.conditions.find(
    ({ id }) => id === performer.cards.conditionId,
  );
  if (condition?.blockedTags.includes(tag) !== true) {
    return true;
  }

  if (condition.severity !== "manageable" || selectedItem === undefined) {
    return false;
  }

  return condition.reliefItemCategories.includes(selectedItem.category);
}

export function createFactProvider(input: FactProviderInput): FactProvider {
  const performer = getPerformer(input);
  const selectedItem = getSelectedItem(input);

  return Object.freeze({
    evaluate: (fact: RuleFact): boolean => {
      switch (fact.kind) {
        case "performer_has_usable_tag":
          return hasUsableTag(input, performer, selectedItem, fact.value);
        case "team_has_item":
          return input.state.escape.inventoryItemIds.includes(fact.value);
        case "selected_item_is":
          return selectedItem?.id === fact.value;
        case "selected_item_category_is":
          return selectedItem?.category === fact.value;
        case "alarm_at_most":
          return input.state.escape.alarm <= fact.number;
        case "alarm_at_least":
          return input.state.escape.alarm >= fact.number;
        case "tempo_at_least":
          return input.state.escape.tempo >= fact.number;
        case "flag_is":
          return Object.is(input.state.escape.flags[fact.key], fact.value);
        case "player_state_is":
          return performer?.participation.toLowerCase() === fact.value;
        case "sabotage_state_is":
          return input.state.escape.sabotageState === fact.value;
        case "clue_visible":
          return input.state.escape.visibleClueIds.includes(fact.value);
      }
    },
  });
}
