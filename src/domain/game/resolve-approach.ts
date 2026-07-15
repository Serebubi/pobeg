import type {
  GameContentBundle,
  RuleEffect,
  ScenarioApproach,
  ScenarioStage,
} from "../../application/content/content-bundle.js";
import { applyRuleEffects } from "./apply-effects.js";
import type { MatchState } from "./contracts.js";
import { createFactProvider } from "./fact-provider.js";
import { deepFreeze } from "./immutable.js";
import { evaluateRuleExpression } from "./rule-expression.js";

export type ApproachResolutionErrorCode =
  | "APPROACH_CLOSED"
  | "INVALID_APPROACH"
  | "INVALID_ITEM"
  | "INVALID_PERFORMER"
  | "INVALID_STAGE"
  | "STAGE_ALREADY_COMPLETED"
  | "TERMINAL_STATE";

export interface ResolveApproachInput {
  readonly approachId: string;
  readonly performerPlayerId: string;
  readonly selectedItemId: null | string;
  readonly stageId: string;
}

export interface ApproachResolutionOptions {
  readonly suppressCausalTag?: "sabotage";
}

interface ApproachResolutionBase {
  readonly appliedEffects: readonly RuleEffect[];
  readonly publicReasons: readonly string[];
  readonly state: MatchState;
  readonly usedFacts: readonly string[];
}

export interface AcceptedApproachResolution extends ApproachResolutionBase {
  readonly branch: "failure" | "success";
  readonly code: "APPLIED";
  readonly ok: true;
  readonly requirementMatched: boolean;
  readonly sabotageApplied: boolean;
}

export interface RejectedApproachResolution extends ApproachResolutionBase {
  readonly code: ApproachResolutionErrorCode;
  readonly ok: false;
}

export type ApproachResolutionResult = AcceptedApproachResolution | RejectedApproachResolution;

interface LocatedApproach {
  readonly approach: ScenarioApproach;
  readonly stage: ScenarioStage;
}

const EMPTY_LIST = Object.freeze([]) as readonly never[];

function reject(state: MatchState, code: ApproachResolutionErrorCode): RejectedApproachResolution {
  return deepFreeze({
    appliedEffects: EMPTY_LIST,
    code,
    ok: false,
    publicReasons: EMPTY_LIST,
    state,
    usedFacts: EMPTY_LIST,
  });
}

function locateApproach(
  state: MatchState,
  input: ResolveApproachInput,
  content: GameContentBundle,
): LocatedApproach | undefined {
  const scenario = content.scenarios.scenarios.find(({ id }) => id === state.scenarioId);
  const stage = scenario?.stages.find(({ id }) => id === input.stageId);
  const approach = stage?.approaches.find(({ id }) => id === input.approachId);
  return stage === undefined || approach === undefined ? undefined : { approach, stage };
}

function activateSabotage(state: MatchState): MatchState {
  return state.escape.sabotageState === "armed"
    ? {
        ...state,
        escape: {
          ...state.escape,
          sabotageState: "active",
        },
      }
    : state;
}

function advanceStage(state: MatchState, stage: ScenarioStage): MatchState {
  const nextStage = Math.min(3, stage.order + 1) as 1 | 2 | 3;
  return {
    ...state,
    escape: {
      ...state.escape,
      currentStage: nextStage,
    },
  };
}

function restorePreviouslyDelayed(
  state: MatchState,
  delayedPlayerIds: ReadonlySet<string>,
  stage: ScenarioStage,
): MatchState {
  if (stage.order === 3 || state.escape.outcome !== null || delayedPlayerIds.size === 0) {
    return state;
  }

  return {
    ...state,
    players: state.players.map((player) =>
      delayedPlayerIds.has(player.id) && player.participation === "DELAYED"
        ? { ...player, participation: "ACTIVE" }
        : player,
    ),
  };
}

function assertContentIdentity(state: MatchState, content: GameContentBundle): void {
  if (
    state.bundleVersion !== content.bundleVersion ||
    state.contentHash !== content.contentHash ||
    state.rulesVersion !== content.rulesVersion ||
    state.schemaVersion !== content.schemaVersion
  ) {
    throw new TypeError("Match state does not belong to the supplied content bundle");
  }
}

export function resolveApproach(
  state: MatchState,
  input: ResolveApproachInput,
  content: GameContentBundle,
  options: ApproachResolutionOptions = {},
): ApproachResolutionResult {
  assertContentIdentity(state, content);

  if (state.escape.outcome !== null) {
    return reject(state, "TERMINAL_STATE");
  }

  const located = locateApproach(state, input, content);
  if (located === undefined) {
    const scenario = content.scenarios.scenarios.find(({ id }) => id === state.scenarioId);
    return reject(
      state,
      scenario?.stages.some(({ id }) => id === input.stageId) === true
        ? "INVALID_APPROACH"
        : "INVALID_STAGE",
    );
  }

  const { approach, stage } = located;
  if (stage.order !== state.escape.currentStage) {
    return reject(state, "INVALID_STAGE");
  }

  if (state.escape.completedStageIds.includes(stage.id)) {
    return reject(state, "STAGE_ALREADY_COMPLETED");
  }

  if (state.escape.closedApproachIds.includes(approach.id)) {
    return reject(state, "APPROACH_CLOSED");
  }

  const performer = state.players.find(({ id }) => id === input.performerPlayerId);
  if (
    performer?.participation !== "ACTIVE" ||
    !state.escape.teamPlayerIds.includes(input.performerPlayerId)
  ) {
    return reject(state, "INVALID_PERFORMER");
  }

  if (
    input.selectedItemId !== null &&
    (!approach.allowedItems.includes(input.selectedItemId) ||
      !state.escape.inventoryItemIds.includes(input.selectedItemId) ||
      !content.cards.items.some(({ id }) => id === input.selectedItemId))
  ) {
    return reject(state, "INVALID_ITEM");
  }

  const scenario = content.scenarios.scenarios.find(({ id }) => id === state.scenarioId);
  if (scenario === undefined) {
    return reject(state, "INVALID_STAGE");
  }

  const sabotageAtThisStage =
    options.suppressCausalTag !== "sabotage" &&
    scenario.snitch.applyAtStageId === stage.id &&
    (state.escape.sabotageState === "active" || state.escape.sabotageState === "armed");
  const sabotageState = sabotageAtThisStage ? activateSabotage(state) : state;
  const evaluationState: MatchState = {
    ...sabotageState,
    escape: {
      ...sabotageState.escape,
      flags: { ...sabotageState.escape.flags, selected_approach: approach.id },
    },
  };
  const provider = createFactProvider({
    allowedItemIds: approach.allowedItems,
    content,
    performerPlayerId: performer.id,
    selectedItemId: input.selectedItemId,
    state: evaluationState,
  });
  const requirement = evaluateRuleExpression(approach.requirements, provider);
  const countermeasure = sabotageAtThisStage
    ? evaluateRuleExpression(scenario.snitch.countermeasure, provider)
    : undefined;
  const sabotageApplied = countermeasure?.matched === false;
  const branch: AcceptedApproachResolution["branch"] =
    requirement.matched && !sabotageApplied ? "success" : "failure";
  const branchEffects = branch === "success" ? approach.successEffects : approach.failureEffects;
  const selectedItem = content.cards.items.find(({ id }) => id === input.selectedItemId);
  const automaticConsumption: readonly RuleEffect[] =
    branch === "success" &&
    selectedItem?.usage === "consumable" &&
    !branchEffects.some(({ type }) => type === "consume_selected_item")
      ? [
          {
            reason: "Расходуемый предмет использован при успешном применении.",
            type: "consume_selected_item",
          },
        ]
      : EMPTY_LIST;
  const effects = sabotageApplied
    ? [scenario.snitch.sabotageEffect, ...branchEffects, ...automaticConsumption]
    : [...branchEffects, ...automaticConsumption];
  const delayedAtStart = new Set(
    state.players.filter(({ participation }) => participation === "DELAYED").map(({ id }) => id),
  );
  const effectContext = {
    content,
    performerPlayerId: performer.id,
    selectedItemId: input.selectedItemId,
    stageId: stage.id,
  } as const;
  const applied = applyRuleEffects(evaluationState, effects, effectContext);
  let nextState = advanceStage(applied.state, stage);
  const terminalEffects =
    nextState.escape.alarm === 3
      ? scenario.terminal.failureEffects
      : stage.order === 3
        ? branch === "success"
          ? scenario.terminal.successEffects
          : scenario.terminal.failureEffects
        : EMPTY_LIST;
  const terminal = applyRuleEffects(nextState, terminalEffects, effectContext);
  nextState = restorePreviouslyDelayed(terminal.state, delayedAtStart, stage);

  return deepFreeze({
    appliedEffects: [...applied.appliedEffects, ...terminal.appliedEffects],
    branch,
    code: "APPLIED",
    ok: true,
    publicReasons: [...applied.publicReasons, ...terminal.publicReasons],
    requirementMatched: requirement.matched,
    sabotageApplied,
    state: nextState,
    usedFacts: [...requirement.usedFacts, ...(countermeasure?.usedFacts ?? EMPTY_LIST)],
  });
}
