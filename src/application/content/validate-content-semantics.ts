import {
  CONTENT_ITEM_CATEGORIES,
  CONTENT_TAGS,
  RULE_EFFECT_TYPES,
  RULE_FACT_KINDS,
  RULE_PLAYER_STATES,
  RULE_SABOTAGE_STATES,
  type CardsContent,
  type ContentManifest,
  type RuleEffect,
  type RuleExpression,
  type ScenarioContent,
  type ScenariosContent,
  type VerticalSliceContent,
} from "./content-bundle.js";
import {
  ContentValidationError,
  type ContentValidationErrorCode,
  type ContentValidationIssue,
} from "./content-validation-error.js";

interface ValidationIssues {
  readonly counts: ContentValidationIssue[];
  readonly duplicates: ContentValidationIssue[];
  readonly references: ContentValidationIssue[];
  readonly semantics: ContentValidationIssue[];
  readonly versions: ContentValidationIssue[];
}

interface RuntimeRuleFact {
  readonly key?: unknown;
  readonly kind: string;
  readonly number?: unknown;
  readonly value?: unknown;
}

interface RuntimeRuleEffect {
  readonly amount?: unknown;
  readonly approachId?: unknown;
  readonly causalTag?: unknown;
  readonly clueId?: unknown;
  readonly key?: unknown;
  readonly type: string;
  readonly value?: unknown;
}

function issue(location: string, message: string): ContentValidationIssue {
  return { location, message };
}

function throwIssues(
  code: ContentValidationErrorCode,
  message: string,
  issues: readonly ContentValidationIssue[],
): never {
  throw new ContentValidationError(code, message, issues);
}

function expectReferences(
  ids: readonly string[],
  available: ReadonlySet<string>,
  location: string,
  issues: ContentValidationIssue[],
): void {
  for (const [index, id] of ids.entries()) {
    if (!available.has(id)) {
      issues.push(issue(`${location}/${String(index)}`, `Unknown content reference: ${id}`));
    }
  }
}

function expectUniqueValues(
  values: readonly string[],
  location: string,
  issues: ContentValidationIssue[],
): void {
  const seen = new Set<string>();

  for (const [index, value] of values.entries()) {
    if (seen.has(value)) {
      issues.push(issue(`${location}/${String(index)}`, `Duplicate value: ${value}`));
    }

    seen.add(value);
  }
}

function validateExpression(
  expression: RuleExpression,
  location: string,
  itemIds: ReadonlySet<string>,
  clueIds: ReadonlySet<string>,
  issues: ValidationIssues,
): void {
  if ("all" in expression) {
    expression.all.forEach((child, index) => {
      validateExpression(
        child,
        `${location}/all/${String(index)}`,
        itemIds,
        clueIds,
        issues,
      );
    });
    return;
  }

  if ("any" in expression) {
    expression.any.forEach((child, index) => {
      validateExpression(
        child,
        `${location}/any/${String(index)}`,
        itemIds,
        clueIds,
        issues,
      );
    });
    return;
  }

  if ("not" in expression) {
    validateExpression(expression.not, `${location}/not`, itemIds, clueIds, issues);
    return;
  }

  const fact = expression.fact as unknown as RuntimeRuleFact;

  if (!(RULE_FACT_KINDS as readonly string[]).includes(fact.kind)) {
    issues.semantics.push(issue(`${location}/fact/kind`, `Unknown fact kind: ${fact.kind}`));
    return;
  }

  switch (fact.kind) {
    case "performer_has_usable_tag": {
      if (
        typeof fact.value !== "string" ||
        !(CONTENT_TAGS as readonly string[]).includes(fact.value)
      ) {
        issues.semantics.push(issue(`${location}/fact/value`, "Fact requires a known skill tag"));
      }
      break;
    }
    case "selected_item_is":
    case "team_has_item": {
      if (typeof fact.value !== "string" || !itemIds.has(fact.value)) {
        issues.references.push(
          issue(`${location}/fact/value`, `Unknown item reference: ${String(fact.value)}`),
        );
      }
      break;
    }
    case "selected_item_category_is": {
      if (
        typeof fact.value !== "string" ||
        !(CONTENT_ITEM_CATEGORIES as readonly string[]).includes(fact.value)
      ) {
        issues.semantics.push(
          issue(`${location}/fact/value`, "Fact requires a known item category"),
        );
      }
      break;
    }
    case "alarm_at_least":
    case "alarm_at_most": {
      if (
        typeof fact.number !== "number" ||
        !Number.isInteger(fact.number) ||
        fact.number < 0 ||
        fact.number > 3
      ) {
        issues.semantics.push(
          issue(`${location}/fact/number`, "Alarm fact requires an integer from 0 to 3"),
        );
      }
      break;
    }
    case "tempo_at_least": {
      if (
        typeof fact.number !== "number" ||
        !Number.isInteger(fact.number) ||
        fact.number < 0 ||
        fact.number > 2
      ) {
        issues.semantics.push(
          issue(`${location}/fact/number`, "Tempo fact requires an integer from 0 to 2"),
        );
      }
      break;
    }
    case "flag_is": {
      if (
        typeof fact.key !== "string" ||
        fact.key.length === 0 ||
        (typeof fact.value !== "boolean" && typeof fact.value !== "string")
      ) {
        issues.semantics.push(
          issue(`${location}/fact`, "Flag fact requires non-empty key and value"),
        );
      }
      break;
    }
    case "clue_visible": {
      if (typeof fact.value !== "string" || !clueIds.has(fact.value)) {
        issues.references.push(
          issue(`${location}/fact/value`, `Unknown clue reference: ${String(fact.value)}`),
        );
      }
      break;
    }
    case "player_state_is": {
      if (
        typeof fact.value !== "string" ||
        !(RULE_PLAYER_STATES as readonly string[]).includes(fact.value)
      ) {
        issues.semantics.push(
          issue(`${location}/fact/value`, "Fact requires a known player state"),
        );
      }
      break;
    }
    case "sabotage_state_is": {
      if (
        typeof fact.value !== "string" ||
        !(RULE_SABOTAGE_STATES as readonly string[]).includes(fact.value)
      ) {
        issues.semantics.push(
          issue(`${location}/fact/value`, "Fact requires a known sabotage state"),
        );
      }
      break;
    }
  }
}

function validateEffect(
  effect: RuleEffect,
  location: string,
  approachIds: ReadonlySet<string>,
  clueIds: ReadonlySet<string>,
  issues: ValidationIssues,
): void {
  const candidate = effect as unknown as RuntimeRuleEffect;

  if (!(RULE_EFFECT_TYPES as readonly string[]).includes(candidate.type)) {
    issues.semantics.push(issue(`${location}/type`, `Unknown effect type: ${candidate.type}`));
    return;
  }

  switch (candidate.type) {
    case "alarm_delta":
    case "tempo_delta": {
      if (
        typeof candidate.amount !== "number" ||
        !Number.isInteger(candidate.amount) ||
        candidate.amount < -3 ||
        candidate.amount > 3
      ) {
        issues.semantics.push(issue(`${location}/amount`, "Delta effect requires an amount"));
      }
      break;
    }
    case "set_flag": {
      if (
        typeof candidate.key !== "string" ||
        candidate.key.length === 0 ||
        (typeof candidate.value !== "boolean" &&
          typeof candidate.value !== "number" &&
          typeof candidate.value !== "string")
      ) {
        issues.semantics.push(issue(location, "set_flag requires non-empty key and value"));
      }
      break;
    }
    case "reveal_clue": {
      if (typeof candidate.clueId !== "string" || !clueIds.has(candidate.clueId)) {
        issues.references.push(
          issue(
            `${location}/clueId`,
            `Unknown clue reference: ${String(candidate.clueId)}`,
          ),
        );
      }
      break;
    }
    case "close_approach": {
      if (
        typeof candidate.approachId !== "string" ||
        !approachIds.has(candidate.approachId)
      ) {
        issues.references.push(
          issue(
            `${location}/approachId`,
            `Unknown approach reference: ${String(candidate.approachId)}`,
          ),
        );
      }
      break;
    }
    case "apply_sabotage": {
      if (candidate.causalTag !== "sabotage") {
        issues.semantics.push(
          issue(`${location}/causalTag`, "apply_sabotage requires causalTag=sabotage"),
        );
      }
      break;
    }
    case "arm_sabotage":
    case "complete_stage":
    case "consume_selected_item":
    case "delay_performer":
    case "detain_performer":
    case "escape_active_players":
    case "neutralize_sabotage":
    case "terminal_failure":
      break;
  }
}

function validateEffects(
  effects: readonly RuleEffect[],
  location: string,
  approachIds: ReadonlySet<string>,
  clueIds: ReadonlySet<string>,
  issues: ValidationIssues,
): void {
  effects.forEach((effect, index) => {
    validateEffect(
      effect,
      `${location}/${String(index)}`,
      approachIds,
      clueIds,
      issues,
    );
  });
}

function validateScenarioReferences(
  scenario: ScenarioContent,
  location: string,
  catalog: Readonly<{
    conditionIds: ReadonlySet<string>;
    itemIds: ReadonlySet<string>;
    pastIds: ReadonlySet<string>;
    skillIds: ReadonlySet<string>;
    statusIds: ReadonlySet<string>;
    taskIds: ReadonlySet<string>;
  }>,
  issues: ValidationIssues,
): void {
  expectReferences(
    scenario.allowedIds.skillIds,
    catalog.skillIds,
    `${location}/allowedIds/skillIds`,
    issues.references,
  );
  expectReferences(
    scenario.allowedIds.conditionIds,
    catalog.conditionIds,
    `${location}/allowedIds/conditionIds`,
    issues.references,
  );
  expectReferences(
    scenario.allowedIds.itemIds,
    catalog.itemIds,
    `${location}/allowedIds/itemIds`,
    issues.references,
  );

  const allowedSkillIds = new Set(scenario.allowedIds.skillIds);
  const allowedConditionIds = new Set(scenario.allowedIds.conditionIds);
  const allowedItemIds = new Set(scenario.allowedIds.itemIds);
  const letterIds = new Set(scenario.letters.map(({ id }) => id));
  const stageIds = new Set(scenario.stages.map(({ id }) => id));
  const approaches = scenario.stages.flatMap(({ approaches: stageApproaches }) => stageApproaches);
  const approachIds = new Set(approaches.map(({ id }) => id));
  const clueIds = new Set(scenario.snitch.clues.map(({ id }) => id));

  if (!stageIds.has(scenario.snitch.applyAtStageId)) {
    issues.references.push(
      issue(
        `${location}/snitch/applyAtStageId`,
        `Unknown stage reference: ${scenario.snitch.applyAtStageId}`,
      ),
    );
  }

  const { trigger } = scenario.snitch;

  if (trigger.letterId !== undefined && !letterIds.has(trigger.letterId)) {
    issues.references.push(
      issue(`${location}/snitch/trigger/letterId`, `Unknown letter reference: ${trigger.letterId}`),
    );
  }

  if (trigger.approachId !== undefined && !approachIds.has(trigger.approachId)) {
    issues.references.push(
      issue(
        `${location}/snitch/trigger/approachId`,
        `Unknown approach reference: ${trigger.approachId}`,
      ),
    );
  }

  if (trigger.itemId !== undefined && !allowedItemIds.has(trigger.itemId)) {
    issues.references.push(
      issue(`${location}/snitch/trigger/itemId`, `Unknown scenario item: ${trigger.itemId}`),
    );
  }

  scenario.stages.forEach((stage, stageIndex) => {
    const stageLocation = `${location}/stages/${String(stageIndex)}`;

    stage.approaches.forEach((approach, approachIndex) => {
      const approachLocation = `${stageLocation}/approaches/${String(approachIndex)}`;
      expectReferences(
        approach.allowedItems,
        allowedItemIds,
        `${approachLocation}/allowedItems`,
        issues.references,
      );
      validateExpression(
        approach.requirements,
        `${approachLocation}/requirements`,
        allowedItemIds,
        clueIds,
        issues,
      );
      validateEffects(
        approach.successEffects,
        `${approachLocation}/successEffects`,
        approachIds,
        clueIds,
        issues,
      );
      validateEffects(
        approach.failureEffects,
        `${approachLocation}/failureEffects`,
        approachIds,
        clueIds,
        issues,
      );
    });
  });

  validateExpression(
    scenario.snitch.countermeasure,
    `${location}/snitch/countermeasure`,
    allowedItemIds,
    clueIds,
    issues,
  );
  validateEffect(
    scenario.snitch.sabotageEffect,
    `${location}/snitch/sabotageEffect`,
    approachIds,
    clueIds,
    issues,
  );
  validateEffects(
    scenario.investigation.falseAccusationEffects,
    `${location}/investigation/falseAccusationEffects`,
    approachIds,
    clueIds,
    issues,
  );
  validateEffects(
    scenario.investigation.noVerdictEffects,
    `${location}/investigation/noVerdictEffects`,
    approachIds,
    clueIds,
    issues,
  );
  validateEffects(
    scenario.terminal.successEffects,
    `${location}/terminal/successEffects`,
    approachIds,
    clueIds,
    issues,
  );
  validateEffects(
    scenario.terminal.failureEffects,
    `${location}/terminal/failureEffects`,
    approachIds,
    clueIds,
    issues,
  );

  for (const playerCount of ["6", "7", "8"] as const) {
    const fallback = scenario.fallbackLoadouts[playerCount];
    const fallbackLocation = `${location}/fallbackLoadouts/${playerCount}`;
    const expectedLength = Number(playerCount);

    for (const [name, ids, available] of [
      ["statusIds", fallback.statusIds, catalog.statusIds],
      ["skillIds", fallback.skillIds, allowedSkillIds],
      ["pastIds", fallback.pastIds, catalog.pastIds],
      ["conditionIds", fallback.conditionIds, allowedConditionIds],
      ["itemIds", fallback.itemIds, allowedItemIds],
      ["taskIds", fallback.taskIds, catalog.taskIds],
    ] as const) {
      if (ids.length !== expectedLength) {
        issues.semantics.push(
          issue(
            `${fallbackLocation}/${name}`,
            `Fallback for ${playerCount} players must contain ${playerCount} entries`,
          ),
        );
      }

      expectReferences(ids, available, `${fallbackLocation}/${name}`, issues.references);
    }
  }
}

function collectIds(
  cards: CardsContent,
  scenarios: ScenariosContent,
  verticalSlice: VerticalSliceContent,
  issues: ValidationIssues,
): void {
  const registered = new Map<string, string>();
  const register = (id: string, location: string): void => {
    const previous = registered.get(id);

    if (previous !== undefined) {
      issues.duplicates.push(
        issue(location, `Duplicate content ID ${id}; first declared at ${previous}`),
      );
      return;
    }

    registered.set(id, location);
  };

  for (const [collectionName, entities] of [
    ["statuses", cards.statuses],
    ["skills", cards.skills],
    ["pasts", cards.pasts],
    ["conditions", cards.conditions],
    ["items", cards.items],
    ["tasks", cards.tasks],
  ] as const) {
    entities.forEach((entity, index) => {
      register(entity.id, `/cards/${collectionName}/${String(index)}/id`);
    });
  }

  scenarios.scenarios.forEach((scenario, scenarioIndex) => {
    const location = `/scenarios/scenarios/${String(scenarioIndex)}`;
    register(scenario.id, `${location}/id`);
    register(scenario.snitch.sabotageId, `${location}/snitch/sabotageId`);
    scenario.letters.forEach(({ id }, index) => {
      register(id, `${location}/letters/${String(index)}/id`);
    });
    scenario.stages.forEach((stage, stageIndex) => {
      register(stage.id, `${location}/stages/${String(stageIndex)}/id`);
      stage.approaches.forEach(({ id }, approachIndex) => {
        register(
          id,
          `${location}/stages/${String(stageIndex)}/approaches/${String(approachIndex)}/id`,
        );
      });
    });
    scenario.snitch.clues.forEach(({ id }, index) => {
      register(id, `${location}/snitch/clues/${String(index)}/id`);
    });
  });

  verticalSlice.requiredRuns.forEach(({ id }, index) => {
    register(id, `/verticalSlice/requiredRuns/${String(index)}/id`);
  });
}

function validateCardSemantics(cards: CardsContent, issues: ValidationIssues): void {
  const ranks = new Set<number>();

  cards.statuses.forEach(({ rank }, index) => {
    if (ranks.has(rank)) {
      issues.semantics.push(
        issue(`/cards/statuses/${String(index)}/rank`, `Duplicate status rank: ${String(rank)}`),
      );
    }
    ranks.add(rank);
  });

  cards.conditions.forEach((condition, index) => {
    const location = `/cards/conditions/${String(index)}`;

    if (
      condition.severity === "normal" &&
      (condition.blockedTags.length !== 0 || condition.reliefItemCategories.length !== 0)
    ) {
      issues.semantics.push(
        issue(location, "Normal condition cannot block tags or require relief"),
      );
    }

    if (
      condition.severity === "manageable" &&
      (condition.blockedTags.length !== 1 || condition.reliefItemCategories.length === 0)
    ) {
      issues.semantics.push(
        issue(location, "Manageable condition must block one tag and define relief"),
      );
    }

    if (
      condition.severity === "critical" &&
      (condition.blockedTags.length === 0 || condition.reliefItemCategories.length !== 0)
    ) {
      issues.semantics.push(
        issue(location, "Critical condition must block tags and cannot define ordinary relief"),
      );
    }
  });
}

function validateScenarioSemantics(
  scenarios: ScenariosContent,
  issues: ValidationIssues,
): void {
  scenarios.scenarios.forEach((scenario, index) => {
    const location = `/scenarios/scenarios/${String(index)}`;
    const stageOrders = [...scenario.stages.map(({ order }) => order)].sort();
    const letterArrivals = new Set(scenario.letters.map(({ arrivesAfter }) => arrivesAfter));

    if (stageOrders.join(",") !== "1,2,3") {
      issues.semantics.push(issue(`${location}/stages`, "Scenario stage orders must be 1,2,3"));
    }

    if (!letterArrivals.has("SKILL_DISCUSSION") || !letterArrivals.has("EXCLUSION_1")) {
      issues.semantics.push(
        issue(`${location}/letters`, "Scenario must contain one letter in each delivery window"),
      );
    }
  });
}

function validateVerticalSlice(
  verticalSlice: VerticalSliceContent,
  scenario: ScenarioContent | undefined,
  catalog: Readonly<{
    conditionIds: ReadonlySet<string>;
    itemIds: ReadonlySet<string>;
    pastIds: ReadonlySet<string>;
    skillIds: ReadonlySet<string>;
    statusIds: ReadonlySet<string>;
    taskIds: ReadonlySet<string>;
  }>,
  issues: ValidationIssues,
): void {
  if (scenario === undefined) {
    issues.references.push(
      issue(
        "/verticalSlice/scenarioId",
        `Unknown scenario reference: ${verticalSlice.scenarioId}`,
      ),
    );
    return;
  }

  const slotIds = verticalSlice.slots.map(({ slotId }) => slotId);
  const slotIdSet = new Set(slotIds);
  expectUniqueValues(slotIds, "/verticalSlice/slots", issues.duplicates);

  for (const [field, available] of [
    ["statusId", catalog.statusIds],
    ["skillId", catalog.skillIds],
    ["pastId", catalog.pastIds],
    ["conditionId", catalog.conditionIds],
    ["itemId", catalog.itemIds],
    ["taskId", catalog.taskIds],
  ] as const) {
    const values = verticalSlice.slots.map((slot) => slot[field]);
    expectUniqueValues(values, `/verticalSlice/slots/${field}`, issues.duplicates);
    expectReferences(values, available, `/verticalSlice/slots/${field}`, issues.references);
  }

  if (!slotIdSet.has(verticalSlice.testOverrides.snitchSlotId)) {
    issues.references.push(
      issue(
        "/verticalSlice/testOverrides/snitchSlotId",
        `Unknown slot reference: ${verticalSlice.testOverrides.snitchSlotId}`,
      ),
    );
  }

  const stageMap = new Map(scenario.stages.map((stage) => [stage.id, stage]));
  const outcomes = verticalSlice.requiredRuns.map(({ expectedOutcome }) => expectedOutcome);
  expectUniqueValues(outcomes, "/verticalSlice/requiredRuns/expectedOutcome", issues.duplicates);

  verticalSlice.requiredRuns.forEach((run, runIndex) => {
    const location = `/verticalSlice/requiredRuns/${String(runIndex)}/script`;
    const teamSlots = new Set(run.script.finalTeamSlotIds);
    expectReferences(
      run.script.finalTeamSlotIds,
      slotIdSet,
      `${location}/finalTeamSlotIds`,
      issues.references,
    );

    const teamItemIds = new Set(
      verticalSlice.slots
        .filter(({ slotId }) => teamSlots.has(slotId))
        .map(({ itemId }) => itemId),
    );
    const selectedStages = new Set<string>();

    run.script.stageChoices.forEach((choice, choiceIndex) => {
      const choiceLocation = `${location}/stageChoices/${String(choiceIndex)}`;
      const stage = stageMap.get(choice.stageId);

      if (stage === undefined) {
        issues.references.push(
          issue(`${choiceLocation}/stageId`, `Unknown stage reference: ${choice.stageId}`),
        );
        return;
      }

      selectedStages.add(choice.stageId);
      const approach = stage.approaches.find(({ id }) => id === choice.approachId);

      if (approach === undefined) {
        issues.references.push(
          issue(
            `${choiceLocation}/approachId`,
            `Approach ${choice.approachId} does not belong to stage ${choice.stageId}`,
          ),
        );
      }

      if (!teamSlots.has(choice.executorSlotId)) {
        issues.references.push(
          issue(
            `${choiceLocation}/executorSlotId`,
            `Executor is not in the final team: ${choice.executorSlotId}`,
          ),
        );
      }

      if (choice.selectedItemId !== null) {
        if (!teamItemIds.has(choice.selectedItemId)) {
          issues.references.push(
            issue(
              `${choiceLocation}/selectedItemId`,
              `Selected item is not in the final team: ${choice.selectedItemId}`,
            ),
          );
        } else if (approach !== undefined && !approach.allowedItems.includes(choice.selectedItemId)) {
          issues.references.push(
            issue(
              `${choiceLocation}/selectedItemId`,
              `Item ${choice.selectedItemId} is not allowed by approach ${approach.id}`,
            ),
          );
        }
      }
    });

    if (selectedStages.size !== scenario.stages.length) {
      issues.semantics.push(
        issue(`${location}/stageChoices`, "Run must choose every scenario stage exactly once"),
      );
    }

    if (
      (run.script.letter1Mode === "public" && run.script.letter1RecipientSlotId !== null) ||
      (run.script.letter1Mode === "private" &&
        (run.script.letter1RecipientSlotId === null ||
          !slotIdSet.has(run.script.letter1RecipientSlotId)))
    ) {
      issues.semantics.push(
        issue(
          `${location}/letter1RecipientSlotId`,
          "Letter recipient must match public/private delivery mode",
        ),
      );
    }

    if (
      run.script.suspectSlotId !== undefined &&
      run.script.suspectSlotId !== null &&
      !teamSlots.has(run.script.suspectSlotId)
    ) {
      issues.references.push(
        issue(
          `${location}/suspectSlotId`,
          `Investigation suspect is not in the final team: ${run.script.suspectSlotId}`,
        ),
      );
    }
  });
}

export function validateContentSemantics(
  manifest: ContentManifest,
  cards: CardsContent,
  scenarios: ScenariosContent,
  verticalSlice: VerticalSliceContent,
): void {
  const issues: ValidationIssues = {
    counts: [],
    duplicates: [],
    references: [],
    semantics: [],
    versions: [],
  };

  for (const [location, version] of [
    ["/cards/version", cards.version],
    ["/scenarios/version", scenarios.version],
    ["/verticalSlice/version", verticalSlice.version],
  ] as const) {
    if (version !== manifest.bundleVersion) {
      issues.versions.push(
        issue(location, `Version ${version} does not match bundle ${manifest.bundleVersion}`),
      );
    }
  }

  const actualCounts = {
    conditions: cards.conditions.length,
    items: cards.items.length,
    pasts: cards.pasts.length,
    scenarios: scenarios.scenarios.length,
    skills: cards.skills.length,
    statuses: cards.statuses.length,
    tasks: cards.tasks.length,
  };

  for (const [name, count] of Object.entries(actualCounts)) {
    const declared = manifest.counts[name as keyof typeof actualCounts];

    if (count !== declared) {
      issues.counts.push(
        issue(`/manifest/counts/${name}`, `Declared ${String(declared)}, found ${String(count)}`),
      );
    }
  }

  collectIds(cards, scenarios, verticalSlice, issues);
  validateCardSemantics(cards, issues);
  validateScenarioSemantics(scenarios, issues);

  const catalog = {
    conditionIds: new Set(cards.conditions.map(({ id }) => id)),
    itemIds: new Set(cards.items.map(({ id }) => id)),
    pastIds: new Set(cards.pasts.map(({ id }) => id)),
    skillIds: new Set(cards.skills.map(({ id }) => id)),
    statusIds: new Set(cards.statuses.map(({ id }) => id)),
    taskIds: new Set(cards.tasks.map(({ id }) => id)),
  };

  scenarios.scenarios.forEach((scenario, index) => {
    validateScenarioReferences(
      scenario,
      `/scenarios/scenarios/${String(index)}`,
      catalog,
      issues,
    );
  });

  const verticalScenario = scenarios.scenarios.find(({ id }) => id === verticalSlice.scenarioId);
  validateVerticalSlice(verticalSlice, verticalScenario, catalog, issues);

  if (issues.versions.length > 0) {
    throwIssues(
      "CONTENT_VERSION_MISMATCH",
      "Content files do not share the manifest bundle version",
      issues.versions,
    );
  }
  if (issues.counts.length > 0) {
    throwIssues(
      "CONTENT_COUNT_MISMATCH",
      "Content counts do not match the manifest",
      issues.counts,
    );
  }
  if (issues.duplicates.length > 0) {
    throwIssues("DUPLICATE_CONTENT_ID", "Content IDs must be unique", issues.duplicates);
  }
  if (issues.references.length > 0) {
    throwIssues(
      "MISSING_CONTENT_REFERENCE",
      "Content contains unresolved references",
      issues.references,
    );
  }
  if (issues.semantics.length > 0) {
    throwIssues(
      "CONTENT_SEMANTIC_INVALID",
      "Content violates semantic constraints",
      issues.semantics,
    );
  }
}
