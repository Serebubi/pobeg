import { resolve } from "node:path";

import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";

import type {
  GameContentBundle,
  RuleEffect,
  RuleExpression,
  RuleFact,
} from "../../../src/application/content/content-bundle.js";
import {
  applyRuleEffects,
  createFactProvider,
  createLobbyState,
  evaluateRuleExpression,
  resolveApproach,
  type FactProvider,
  type MatchState,
} from "../../../src/domain/game/index.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";

const MATCH_ID = "00000000-0000-4000-8000-000000000004";

function createBaseState(content: GameContentBundle): MatchState {
  const players = content.verticalSlice.slots.map((slot, index) => ({
    id: slot.slotId,
    seat: index + 1,
    userId: `user-${String(index + 1)}`,
  }));
  const lobby = createLobbyState(
    {
      groupChatId: "-1001234567890",
      hostPlayerId: "p1",
      id: MATCH_ID,
      players,
      revealOrder: players.map(({ id }) => id),
      scenarioId: content.verticalSlice.scenarioId,
      seed: content.verticalSlice.testOverrides.seed,
    },
    content,
  );

  return {
    ...lobby,
    phase: "ESCAPE_STAGE_1",
    players: lobby.players.map((player) => {
      const slot = content.verticalSlice.slots.find(({ slotId }) => slotId === player.id);
      if (slot === undefined) {
        throw new Error(`Missing vertical-slice slot for ${player.id}`);
      }

      return {
        ...player,
        cards: {
          conditionId: slot.conditionId,
          itemId: slot.itemId,
          pastId: slot.pastId,
          skillId: slot.skillId,
          statusId: slot.statusId,
          taskId: slot.taskId,
        },
        participation: "ACTIVE",
        role:
          player.id === content.verticalSlice.testOverrides.snitchSlotId ? "SNITCH" : "PRISONER",
      };
    }),
    status: "ACTIVE",
  };
}

function withTeam(
  state: MatchState,
  teamPlayerIds: readonly string[],
  sabotageState: MatchState["escape"]["sabotageState"] = "dormant",
): MatchState {
  const team = new Set(teamPlayerIds);
  const players = state.players.map((player) => ({
    ...player,
    participation: team.has(player.id) ? ("ACTIVE" as const) : ("EXCLUDED" as const),
  }));

  return {
    ...state,
    escape: {
      ...state.escape,
      currentStage: 1,
      inventoryItemIds: players.flatMap(({ cards, id }) =>
        team.has(id) && cards.itemId !== null ? [cards.itemId] : [],
      ),
      sabotageState,
      teamPlayerIds: [...teamPlayerIds],
    },
    players,
  };
}

function requireApplied(result: ReturnType<typeof resolveApproach>) {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`Expected approach to be applied, received ${result.code}`);
  }

  return result;
}

function applyCounterEffects(
  state: MatchState,
  effects: readonly RuleEffect[],
  content: GameContentBundle,
): MatchState {
  return applyRuleEffects(state, effects, {
    content,
    performerPlayerId: "p1",
    selectedItemId: null,
    stageId: "stage_test",
  }).state;
}

describe("T04 rule engine", () => {
  let content: GameContentBundle;

  beforeAll(async () => {
    content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
  });

  it.each([
    [false, false, false, true],
    [false, false, true, false],
    [false, true, false, true],
    [false, true, true, false],
    [true, false, false, true],
    [true, false, true, false],
    [true, true, false, true],
    [true, true, true, true],
  ] as const)("evaluates the closed AST truth table for a=%s b=%s c=%s", (a, b, c, expected) => {
    const expression: RuleExpression = {
      any: [
        {
          all: [
            { fact: { key: "a", kind: "flag_is", value: true } },
            { fact: { key: "b", kind: "flag_is", value: true } },
          ],
        },
        { not: { fact: { key: "c", kind: "flag_is", value: true } } },
      ],
    };
    const values = { a, b, c };
    const provider: FactProvider = {
      evaluate: (fact) => fact.kind === "flag_is" && values[fact.key as keyof typeof values],
    };
    const before = structuredClone(expression);
    const result = evaluateRuleExpression(expression, provider);

    expect(result.matched).toBe(expected);
    expect(expression).toEqual(before);
    expect(Object.isFrozen(result)).toBe(true);
  });

  it("provides every closed fact from match state and the selected item", () => {
    const state = withTeam(createBaseState(content), ["p1", "p2"]);
    const factState: MatchState = {
      ...state,
      escape: {
        ...state.escape,
        alarm: 2,
        flags: { route_open: true },
        sabotageState: "armed",
        tempo: 1,
        visibleClueIds: ["clue_collector_mark_mismatch"],
      },
    };
    const provider = createFactProvider({
      allowedItemIds: ["item_wire_loop"],
      content,
      performerPlayerId: "p1",
      selectedItemId: "item_wire_loop",
      state: factState,
    });
    const facts: readonly [RuleFact, boolean][] = [
      [{ kind: "performer_has_usable_tag", value: "locks" }, true],
      [{ kind: "team_has_item", value: "item_flat_bar" }, true],
      [{ kind: "selected_item_is", value: "item_wire_loop" }, true],
      [{ kind: "selected_item_category_is", value: "tool" }, true],
      [{ kind: "alarm_at_most", number: 2 }, true],
      [{ kind: "alarm_at_least", number: 2 }, true],
      [{ kind: "tempo_at_least", number: 2 }, false],
      [{ key: "route_open", kind: "flag_is", value: true }, true],
      [{ kind: "player_state_is", value: "active" }, true],
      [{ kind: "sabotage_state_is", value: "armed" }, true],
      [{ kind: "clue_visible", value: "clue_collector_mark_mismatch" }, true],
    ];

    for (const [fact, expected] of facts) {
      expect(provider.evaluate(fact), JSON.stringify(fact)).toBe(expected);
    }
  });

  it("allows item relief for manageable conditions but never for critical conditions", () => {
    const base = withTeam(createBaseState(content), ["p1", "p3"]);
    const conditionState = (conditionId: string): MatchState => ({
      ...base,
      escape: {
        ...base.escape,
        inventoryItemIds: [...base.escape.inventoryItemIds, "item_first_aid"],
      },
      players: base.players.map((player) =>
        player.id === "p1"
          ? {
              ...player,
              cards: { ...player.cards, conditionId },
            }
          : player,
      ),
    });
    const usableLocks: RuleFact = { kind: "performer_has_usable_tag", value: "locks" };
    const providerFor = (
      state: MatchState,
      selectedItemId: null | string,
      allowedItemIds: readonly string[],
    ) =>
      createFactProvider({
        allowedItemIds,
        content,
        performerPlayerId: "p1",
        selectedItemId,
        state,
      });

    const manageable = conditionState("condition_hand_tremor");
    expect(providerFor(manageable, null, []).evaluate(usableLocks)).toBe(false);
    expect(
      providerFor(manageable, "item_first_aid", ["item_first_aid"]).evaluate(usableLocks),
    ).toBe(true);
    expect(providerFor(manageable, "item_first_aid", []).evaluate(usableLocks)).toBe(false);

    const critical = conditionState("condition_dislocated_wrist");
    expect(providerFor(critical, "item_first_aid", ["item_first_aid"]).evaluate(usableLocks)).toBe(
      false,
    );
  });

  it("applies effects in order, normalizes counters, and consumes an item once", () => {
    const base = withTeam(createBaseState(content), ["p1", "p2"]);
    const state: MatchState = {
      ...base,
      escape: {
        ...base.escape,
        alarm: 2,
        inventoryItemIds: [...base.escape.inventoryItemIds, "item_cutters"],
        tempo: 0,
      },
    };
    const effects: readonly RuleEffect[] = [
      { amount: -1, reason: "Темп уже исчерпан.", type: "tempo_delta" },
      { amount: 3, reason: "Тревога нормализуется.", type: "alarm_delta" },
      { key: "route", reason: "Маршрут отмечен.", type: "set_flag", value: "left" },
      { reason: "Кусачки использованы.", type: "consume_selected_item" },
      { reason: "Повторное применение безопасно.", type: "consume_selected_item" },
      {
        clueId: "clue_collector_mark_mismatch",
        reason: "След раскрыт.",
        type: "reveal_clue",
      },
      {
        approachId: "approach_collector_lift_grate",
        reason: "Подход закрыт.",
        type: "close_approach",
      },
      { reason: "Этап завершён.", type: "complete_stage" },
    ];
    const result = applyRuleEffects(state, effects, {
      content,
      performerPlayerId: "p1",
      selectedItemId: "item_cutters",
      stageId: "stage_collector_hatch",
    });

    expect(result.state.escape).toMatchObject({
      alarm: 3,
      closedApproachIds: ["approach_collector_lift_grate"],
      completedStageIds: ["stage_collector_hatch"],
      flags: { route: "left" },
      tempo: 0,
      visibleClueIds: ["clue_collector_mark_mismatch"],
    });
    expect(result.state.escape.inventoryItemIds).not.toContain("item_cutters");
    expect(state.escape.inventoryItemIds).toContain("item_cutters");
    expect(Object.isFrozen(result.state)).toBe(true);
  });

  it("preserves reusable items and applies player, sabotage, and terminal effects", () => {
    const state = withTeam(createBaseState(content), ["p1", "p2"]);
    const reusable = applyRuleEffects(
      state,
      [{ reason: "Петля остаётся пригодной.", type: "consume_selected_item" }],
      {
        content,
        performerPlayerId: "p1",
        selectedItemId: "item_wire_loop",
        stageId: "stage_collector_hatch",
      },
    );
    expect(reusable.state.escape.inventoryItemIds).toContain("item_wire_loop");

    const terminal = applyRuleEffects(
      reusable.state,
      [
        { reason: "Исполнитель задержан.", type: "delay_performer" },
        { reason: "Исполнитель выбыл.", type: "detain_performer" },
        { reason: "Саботаж подготовлен.", type: "arm_sabotage" },
        {
          causalTag: "sabotage",
          reason: "Саботаж применён.",
          type: "apply_sabotage",
        },
        { reason: "Саботаж нейтрализован.", type: "neutralize_sabotage" },
        { reason: "Побег завершился поражением.", type: "terminal_failure" },
      ],
      {
        content,
        performerPlayerId: "p1",
        selectedItemId: null,
        stageId: "stage_collector_grate",
      },
    );
    expect(terminal.state.players.find(({ id }) => id === "p1")?.participation).toBe("DETAINED");
    expect(terminal.state.escape.inventoryItemIds).not.toContain("item_wire_loop");
    expect(terminal.state.escape.sabotageState).toBe("neutralized");
    expect(terminal.state.escape.outcome).toBe("terminal_failure");
  });

  it("automatically consumes a selected consumable after a successful approach", () => {
    const base = withTeam(createBaseState(content), ["p3", "p6"]);
    const state: MatchState = {
      ...base,
      escape: {
        ...base.escape,
        currentStage: 2,
      },
    };
    const result = requireApplied(
      resolveApproach(
        state,
        {
          approachId: "approach_collector_pump_room",
          performerPlayerId: "p6",
          selectedItemId: "item_first_aid",
          stageId: "stage_collector_split",
        },
        content,
      ),
    );

    expect(result.branch).toBe("success");
    expect(result.appliedEffects.map(({ type }) => type)).toContain("consume_selected_item");
    expect(result.state.escape.inventoryItemIds).not.toContain("item_first_aid");
  });

  it("normalizes pre-existing counter values before applying effects", () => {
    const base = withTeam(createBaseState(content), ["p1", "p2"]);
    const state: MatchState = {
      ...base,
      escape: { ...base.escape, alarm: 20, tempo: -5 },
    };
    const normalized = applyCounterEffects(state, [], content);

    expect(normalized.escape).toMatchObject({ alarm: 3, tempo: 0 });
  });

  it("composes arbitrary counter effects sequentially and keeps counters in range", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 0, max: 2 }),
        fc.array(
          fc.record({
            amount: fc.integer({ min: -3, max: 3 }),
            kind: fc.constantFrom("alarm_delta", "tempo_delta"),
          }),
          { maxLength: 30 },
        ),
        (alarm, tempo, generated) => {
          const base = withTeam(createBaseState(content), ["p1", "p2"]);
          const state: MatchState = {
            ...base,
            escape: { ...base.escape, alarm, tempo },
          };
          const effects: RuleEffect[] = generated.map(({ amount, kind }) => ({
            amount,
            reason: "Генеративный эффект.",
            type: kind,
          }));
          const midpoint = Math.floor(effects.length / 2);
          const combined = applyCounterEffects(state, effects, content);
          const first = applyCounterEffects(state, effects.slice(0, midpoint), content);
          const composed = applyCounterEffects(first, effects.slice(midpoint), content);

          expect(combined.escape.alarm).toBe(composed.escape.alarm);
          expect(combined.escape.tempo).toBe(composed.escape.tempo);
          expect(combined.escape.alarm).toBeGreaterThanOrEqual(0);
          expect(combined.escape.alarm).toBeLessThanOrEqual(3);
          expect(combined.escape.tempo).toBeGreaterThanOrEqual(0);
          expect(combined.escape.tempo).toBeLessThanOrEqual(2);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("retains observable effect order when tempo loss is converted to alarm", () => {
    const base = withTeam(createBaseState(content), ["p1", "p2"]);
    const state: MatchState = {
      ...base,
      escape: { ...base.escape, alarm: 0, tempo: 0 },
    };
    const loss: RuleEffect = { amount: -1, reason: "Потеря темпа.", type: "tempo_delta" };
    const gain: RuleEffect = { amount: 1, reason: "Возврат темпа.", type: "tempo_delta" };

    expect(applyCounterEffects(state, [loss, gain], content).escape).toMatchObject({
      alarm: 1,
      tempo: 1,
    });
    expect(applyCounterEffects(state, [gain, loss], content).escape).toMatchObject({
      alarm: 0,
      tempo: 0,
    });
  });

  it("resolves all three stages of the fixed vertical slice to escape", () => {
    const run = content.verticalSlice.requiredRuns.find(({ id }) => id === "run_escape_success");
    if (run === undefined) {
      throw new Error("Missing successful vertical-slice run");
    }

    let state = withTeam(createBaseState(content), run.script.finalTeamSlotIds);
    for (const choice of run.script.stageChoices) {
      const result = requireApplied(
        resolveApproach(
          state,
          {
            approachId: choice.approachId,
            performerPlayerId: choice.executorSlotId,
            selectedItemId: choice.selectedItemId,
            stageId: choice.stageId,
          },
          content,
        ),
      );
      expect(result.branch).toBe("success");
      state = result.state;
    }

    expect(state.escape.completedStageIds).toEqual([
      "stage_collector_hatch",
      "stage_collector_split",
      "stage_collector_grate",
    ]);
    expect(state.escape.outcome).toBe("escape_success");
    expect(state.escape.inventoryItemIds).toContain("item_wire_loop");
    expect(
      state.players
        .filter(({ id }) => run.script.finalTeamSlotIds.includes(id))
        .map(({ participation }) => participation),
    ).toEqual(["ESCAPED", "ESCAPED", "ESCAPED"]);
  });

  it("forces only the designated final approach to fail when sabotage beats its countermeasure", () => {
    const run = content.verticalSlice.requiredRuns.find(({ id }) => id === "run_snitch_causal_win");
    if (run === undefined) {
      throw new Error("Missing sabotage vertical-slice run");
    }

    const play = (sabotageState: MatchState["escape"]["sabotageState"]) => {
      let state = withTeam(createBaseState(content), run.script.finalTeamSlotIds, sabotageState);
      const results = run.script.stageChoices.map((choice) => {
        const result = requireApplied(
          resolveApproach(
            state,
            {
              approachId: choice.approachId,
              performerPlayerId: choice.executorSlotId,
              selectedItemId: choice.selectedItemId,
              stageId: choice.stageId,
            },
            content,
          ),
        );
        state = result.state;
        return result;
      });
      return { results, state };
    };

    const actual = play("armed");
    const counterfactual = play("dormant");

    expect(actual.results.slice(0, 2).every(({ sabotageApplied }) => !sabotageApplied)).toBe(true);
    expect(actual.results[2]).toMatchObject({
      branch: "failure",
      sabotageApplied: true,
    });
    expect(actual.state.escape).toMatchObject({
      outcome: "terminal_failure",
      sabotageState: "applied",
    });
    expect(counterfactual.results[2]).toMatchObject({
      branch: "success",
      sabotageApplied: false,
    });
    expect(counterfactual.state.escape.outcome).toBe("escape_success");
  });

  it("rejects an incompatible item without changing the state", () => {
    const state = withTeam(createBaseState(content), ["p1", "p2", "p6"]);
    const result = resolveApproach(
      state,
      {
        approachId: "approach_collector_quiet_latch",
        performerPlayerId: "p1",
        selectedItemId: "item_flat_bar",
        stageId: "stage_collector_hatch",
      },
      content,
    );

    expect(result).toMatchObject({ code: "INVALID_ITEM", ok: false });
    expect(result.state).toBe(state);
    expect(result.appliedEffects).toEqual([]);
  });
});
