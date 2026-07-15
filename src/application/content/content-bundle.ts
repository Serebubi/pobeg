export const CONTENT_TAGS = [
  "locks",
  "stealth",
  "observation",
  "medicine",
  "strength",
  "navigation",
  "electronics",
  "negotiation",
] as const;

export const CONTENT_ITEM_CATEGORIES = [
  "tool",
  "medical",
  "bypass",
  "information",
  "resource",
] as const;

export const RULE_FACT_KINDS = [
  "performer_has_usable_tag",
  "team_has_item",
  "selected_item_is",
  "selected_item_category_is",
  "alarm_at_most",
  "alarm_at_least",
  "tempo_at_least",
  "flag_is",
  "player_state_is",
  "sabotage_state_is",
  "clue_visible",
] as const;

export const RULE_EFFECT_TYPES = [
  "alarm_delta",
  "tempo_delta",
  "set_flag",
  "consume_selected_item",
  "delay_performer",
  "detain_performer",
  "reveal_clue",
  "close_approach",
  "arm_sabotage",
  "apply_sabotage",
  "neutralize_sabotage",
  "complete_stage",
  "escape_active_players",
  "terminal_failure",
] as const;

export const RULE_PLAYER_STATES = [
  "active",
  "excluded",
  "delayed",
  "detained",
  "snitch_removed",
  "escaped",
] as const;

export const RULE_SABOTAGE_STATES = [
  "dormant",
  "armed",
  "active",
  "applied",
  "neutralized",
] as const;

export type ContentTag = (typeof CONTENT_TAGS)[number];
export type ItemCategory = (typeof CONTENT_ITEM_CATEGORIES)[number];
export type RuleFactKind = (typeof RULE_FACT_KINDS)[number];
export type RuleEffectType = (typeof RULE_EFFECT_TYPES)[number];
export type RulePlayerState = (typeof RULE_PLAYER_STATES)[number];
export type RuleSabotageState = (typeof RULE_SABOTAGE_STATES)[number];

export interface ContentCounts {
  readonly conditions: number;
  readonly items: number;
  readonly pasts: number;
  readonly scenarios: number;
  readonly skills: number;
  readonly statuses: number;
  readonly tasks: number;
}

export interface ContentManifest {
  readonly bundleVersion: string;
  readonly cardsPath: string;
  readonly contentHash: string;
  readonly counts: ContentCounts;
  readonly rulesVersion: string;
  readonly scenariosPath: string;
  readonly schemaVersion: string;
  readonly verticalSlicePath: string;
}

interface VersionedContent {
  readonly id: string;
  readonly title?: string;
  readonly version: string;
}

export interface StatusCard extends VersionedContent {
  readonly publicText?: string;
  readonly rank: number;
}

export interface SkillCard extends VersionedContent {
  readonly publicText?: string;
  readonly tags: readonly ContentTag[];
}

export interface PastCard extends VersionedContent {
  readonly fact?: string;
  readonly flaw?: string;
}

export interface ConditionCard extends VersionedContent {
  readonly blockedTags: readonly ContentTag[];
  readonly publicText?: string;
  readonly reliefItemCategories: readonly ItemCategory[];
  readonly severity: "normal" | "manageable" | "critical";
}

export interface ItemCard extends VersionedContent {
  readonly category: ItemCategory;
  readonly publicText?: string;
  readonly supportsTags: readonly ContentTag[];
  readonly usage: "consumable" | "reusable";
}

export interface TaskCard extends VersionedContent {
  readonly instruction: string;
  readonly publicText?: string;
  readonly verification: string;
}

export interface CardsContent {
  readonly conditions: readonly ConditionCard[];
  readonly items: readonly ItemCard[];
  readonly pasts: readonly PastCard[];
  readonly skills: readonly SkillCard[];
  readonly statuses: readonly StatusCard[];
  readonly tasks: readonly TaskCard[];
  readonly version: string;
}

export type RuleFact =
  | Readonly<{ kind: "performer_has_usable_tag"; value: ContentTag }>
  | Readonly<{ kind: "team_has_item"; value: string }>
  | Readonly<{ kind: "selected_item_is"; value: string }>
  | Readonly<{ kind: "selected_item_category_is"; value: ItemCategory }>
  | Readonly<{ kind: "alarm_at_most"; number: number }>
  | Readonly<{ kind: "alarm_at_least"; number: number }>
  | Readonly<{ kind: "tempo_at_least"; number: number }>
  | Readonly<{ key: string; kind: "flag_is"; value: boolean | string }>
  | Readonly<{ kind: "player_state_is"; value: RulePlayerState }>
  | Readonly<{ kind: "sabotage_state_is"; value: RuleSabotageState }>
  | Readonly<{ kind: "clue_visible"; value: string }>;

export type RuleExpression =
  | Readonly<{ all: readonly RuleExpression[] }>
  | Readonly<{ any: readonly RuleExpression[] }>
  | Readonly<{ fact: RuleFact }>
  | Readonly<{ not: RuleExpression }>;

interface RuleEffectBase {
  readonly causalTag?: "sabotage";
  readonly reason: string;
}

export type RuleEffect =
  | (RuleEffectBase & Readonly<{ amount: number; type: "alarm_delta" | "tempo_delta" }>)
  | (RuleEffectBase &
      Readonly<{ key: string; type: "set_flag"; value: boolean | number | string }>)
  | (RuleEffectBase & Readonly<{ type: "consume_selected_item" }>)
  | (RuleEffectBase & Readonly<{ type: "delay_performer" | "detain_performer" }>)
  | (RuleEffectBase & Readonly<{ clueId: string; type: "reveal_clue" }>)
  | (RuleEffectBase & Readonly<{ approachId: string; type: "close_approach" }>)
  | (RuleEffectBase &
      Readonly<{
        key?: string;
        type: "arm_sabotage" | "neutralize_sabotage";
        value?: boolean | number | string;
      }>)
  | (RuleEffectBase &
      Readonly<{
        causalTag: "sabotage";
        key?: string;
        type: "apply_sabotage";
        value?: boolean | number | string;
      }>)
  | (RuleEffectBase &
      Readonly<{
        type: "complete_stage" | "escape_active_players" | "terminal_failure";
      }>);

export interface ScenarioApproach {
  readonly allowedItems: readonly string[];
  readonly description: string;
  readonly failureEffects: readonly RuleEffect[];
  readonly id: string;
  readonly requirements: RuleExpression;
  readonly successEffects: readonly RuleEffect[];
  readonly title: string;
}

export interface ScenarioStage {
  readonly approaches: readonly ScenarioApproach[];
  readonly id: string;
  readonly order: number;
  readonly situation: string;
  readonly title: string;
}

export interface ScenarioLetter {
  readonly arrivesAfter: "SKILL_DISCUSSION" | "EXCLUSION_1";
  readonly alteredText?: string;
  readonly changedFragment?: string;
  readonly id: string;
  readonly originalText?: string;
  readonly title?: string;
}

export interface ScenarioClue {
  readonly id: string;
  readonly publicText: string;
  readonly revealOn: string;
  readonly title: string;
}

export interface ScenarioFallbackLoadout {
  readonly conditionIds: readonly string[];
  readonly itemIds: readonly string[];
  readonly pastIds: readonly string[];
  readonly skillIds: readonly string[];
  readonly statusIds: readonly string[];
  readonly taskIds: readonly string[];
}

export interface ScenarioContent extends VersionedContent {
  readonly allowedIds: Readonly<{
    conditionIds: readonly string[];
    itemIds: readonly string[];
    skillIds: readonly string[];
  }>;
  readonly fallbackLoadouts: Readonly<
    Record<"6" | "7" | "8", ScenarioFallbackLoadout>
  >;
  readonly investigation: Readonly<{
    falseAccusationEffects: readonly RuleEffect[];
    noVerdictEffects: readonly RuleEffect[];
  }>;
  readonly keyTags: readonly ContentTag[];
  readonly letters: readonly ScenarioLetter[];
  readonly snitch: Readonly<{
    applyAtStageId: string;
    clues: readonly ScenarioClue[];
    countermeasure: RuleExpression;
    sabotageId: string;
    sabotageEffect: RuleEffect;
    trigger: Readonly<{
      approachId?: string;
      itemId?: string;
      kind: string;
      letterId?: string;
    }>;
  }>;
  readonly stages: readonly ScenarioStage[];
  readonly startingState: Readonly<{
    alarm: number;
    tempo: number;
  }>;
  readonly terminal: Readonly<{
    failureEffects: readonly RuleEffect[];
    successEffects: readonly RuleEffect[];
  }>;
}

export interface ScenariosContent {
  readonly scenarios: readonly ScenarioContent[];
  readonly version: string;
}

export interface VerticalSliceSlot {
  readonly conditionId: string;
  readonly itemId: string;
  readonly pastId: string;
  readonly skillId: string;
  readonly slotId: string;
  readonly statusId: string;
  readonly taskId: string;
}

export interface VerticalSliceStageChoice {
  readonly approachId: string;
  readonly executorSlotId: string;
  readonly selectedItemId: null | string;
  readonly stageId: string;
}

export interface VerticalSliceRun {
  readonly expectedOutcome: "escape_success" | "ordinary_failure" | "snitch_causal_win";
  readonly id: string;
  readonly script: Readonly<{
    finalTeamSlotIds: readonly string[];
    investigation: string;
    letter1Mode: "private" | "public";
    letter1RecipientSlotId: null | string;
    stageChoices: readonly VerticalSliceStageChoice[];
    suspectSlotId?: null | string;
  }>;
}

export interface VerticalSliceContent {
  readonly requiredRuns: readonly VerticalSliceRun[];
  readonly scenarioId: string;
  readonly slots: readonly VerticalSliceSlot[];
  readonly testOverrides: Readonly<{ seed: number; snitchSlotId: string }>;
  readonly version: string;
}

export interface GameContentBundle {
  readonly bundleVersion: string;
  readonly cards: CardsContent;
  readonly cardsPath: string;
  readonly contentHash: string;
  readonly manifest: ContentManifest;
  readonly rulesVersion: string;
  readonly scenarios: ScenariosContent;
  readonly scenariosPath: string;
  readonly schemaVersion: string;
  readonly verticalSlice: VerticalSliceContent;
  readonly verticalSlicePath: string;
}
