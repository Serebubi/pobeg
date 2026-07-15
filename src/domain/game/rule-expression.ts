import type { RuleExpression, RuleFact } from "../../application/content/content-bundle.js";
import type { FactProvider } from "./fact-provider.js";
import { deepFreeze } from "./immutable.js";

export interface EvaluatedRuleFact {
  readonly fact: RuleFact;
  readonly value: boolean;
}

export interface RuleEvaluation {
  readonly evaluatedFacts: readonly EvaluatedRuleFact[];
  readonly matched: boolean;
  readonly usedFacts: readonly string[];
}

export function formatRuleFact(fact: RuleFact): string {
  switch (fact.kind) {
    case "alarm_at_least":
    case "alarm_at_most":
    case "tempo_at_least":
      return `${fact.kind}:${String(fact.number)}`;
    case "flag_is":
      return `${fact.kind}:${fact.key}=${String(fact.value)}`;
    case "clue_visible":
    case "performer_has_usable_tag":
    case "player_state_is":
    case "sabotage_state_is":
    case "selected_item_category_is":
    case "selected_item_is":
    case "team_has_item":
      return `${fact.kind}:${fact.value}`;
  }
}

export function evaluateRuleExpression(
  expression: RuleExpression,
  facts: FactProvider,
): RuleEvaluation {
  const evaluatedFacts: EvaluatedRuleFact[] = [];

  const evaluate = (node: RuleExpression): boolean => {
    if ("all" in node) {
      return node.all.every(evaluate);
    }

    if ("any" in node) {
      return node.any.some(evaluate);
    }

    if ("not" in node) {
      return !evaluate(node.not);
    }

    const value = facts.evaluate(node.fact);
    evaluatedFacts.push({ fact: node.fact, value });
    return value;
  };

  const matched = evaluate(expression);
  return deepFreeze({
    evaluatedFacts,
    matched,
    usedFacts: evaluatedFacts.map(({ fact, value }) => `${formatRuleFact(fact)}=${String(value)}`),
  });
}
