import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

import type {
  ConditionCard,
  ContentTag,
  GameContentBundle,
  ScenarioContent,
  SkillCard,
} from "../../../src/application/content/content-bundle.js";
import {
  buildDeal,
  DEAL_BUILD_ATTEMPT_LIMIT,
  type DealLoadoutSlot,
  validateDealLoadout,
} from "../../../src/domain/game/build-deal.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const CARD_FIELDS = ["statusId", "skillId", "pastId", "conditionId", "itemId", "taskId"] as const;

let content: GameContentBundle;

function playerIds(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `player-${String(index + 1)}`);
}

function valueAt<T>(values: readonly T[], index: number): T {
  const value = values[index];

  if (value === undefined) {
    throw new Error(`Missing value at index ${String(index)}`);
  }

  return value;
}

function fallbackSlots(scenario: ScenarioContent, count: 6 | 7 | 8): DealLoadoutSlot[] {
  const fallback = scenario.fallbackLoadouts[String(count) as "6" | "7" | "8"];

  return Array.from({ length: count }, (_, index) => ({
    conditionId: valueAt(fallback.conditionIds, index),
    itemId: valueAt(fallback.itemIds, index),
    pastId: valueAt(fallback.pastIds, index),
    skillId: valueAt(fallback.skillIds, index),
    statusId: valueAt(fallback.statusIds, index),
    taskId: valueAt(fallback.taskIds, index),
  }));
}

function createFallbackExerciseBundle(bundle: GameContentBundle): GameContentBundle {
  const scenario = valueAt(bundle.scenarios.scenarios, 0);
  const tags: readonly ContentTag[] = [
    "locks",
    "strength",
    "navigation",
    "electronics",
    "observation",
    "stealth",
  ];
  const skills: SkillCard[] = tags.map((tag) => ({
    id: `test_skill_${tag}`,
    tags: [tag],
    version: "test",
  }));
  const conditions: ConditionCard[] = tags.map((tag) => ({
    blockedTags: tags.filter((candidate) => candidate !== tag),
    id: `test_condition_${tag}`,
    reliefItemCategories: [],
    severity: "normal",
    version: "test",
  }));
  const fallback = scenario.fallbackLoadouts["6"];
  const replacement: ScenarioContent = {
    ...scenario,
    allowedIds: {
      ...scenario.allowedIds,
      conditionIds: conditions.map(({ id }) => id),
      skillIds: skills.map(({ id }) => id),
    },
    fallbackLoadouts: {
      ...scenario.fallbackLoadouts,
      "6": {
        ...fallback,
        conditionIds: conditions.map(({ id }) => id),
        skillIds: skills.map(({ id }) => id),
      },
    },
  };

  return {
    ...bundle,
    cards: {
      ...bundle.cards,
      conditions: [...bundle.cards.conditions, ...conditions],
      skills: [...bundle.cards.skills, ...skills],
    },
    scenarios: {
      ...bundle.scenarios,
      scenarios: bundle.scenarios.scenarios.map((candidate) =>
        candidate.id === replacement.id ? replacement : candidate,
      ),
    },
  };
}

beforeAll(async () => {
  content = await loadContentBundle({
    bundleDirectoryPath: resolve(projectRoot, "content"),
    schemaDirectoryPath: resolve(projectRoot, "schemas"),
  });
});

describe("deterministic deal builder", () => {
  it("reproduces cards, role, reveal order and seed exactly", () => {
    const input = {
      playerIds: playerIds(6),
      scenarioId: "scn_old_collector",
      seed: 0x5eed,
    } as const;
    const first = buildDeal(input, content);
    const second = buildDeal(input, content);

    expect(first).toEqual(second);
    expect(first.ok).toBe(true);
    expect(Object.isFrozen(first)).toBe(true);

    if (!first.ok) {
      return;
    }

    expect(first.seed).toBe(input.seed);
    expect(first.revealOrder).toHaveLength(input.playerIds.length);
    expect(new Set(first.revealOrder)).toEqual(new Set(input.playerIds));
    expect(first.slots.filter(({ role }) => role === "SNITCH")).toHaveLength(1);
    expect(first.slots.find(({ role }) => role === "SNITCH")?.playerId).toBe(first.snitchPlayerId);
  });

  it("assigns the role after cards without changing the slot loadout", () => {
    const ids = playerIds(6);
    const reversed = [...ids].reverse();
    const direct = buildDeal(
      { playerIds: ids, scenarioId: "scn_old_collector", seed: 12_345 },
      content,
    );
    const reordered = buildDeal(
      { playerIds: reversed, scenarioId: "scn_old_collector", seed: 12_345 },
      content,
    );

    expect(direct.ok).toBe(true);
    expect(reordered.ok).toBe(true);

    if (!direct.ok || !reordered.ok) {
      return;
    }

    expect(direct.slots.map(({ cards }) => cards)).toEqual(
      reordered.slots.map(({ cards }) => cards),
    );
    expect(direct.slots.findIndex(({ role }) => role === "SNITCH")).toBe(
      reordered.slots.findIndex(({ role }) => role === "SNITCH"),
    );
  });

  it(
    "builds 100 seeds for every scenario and player count within the attempt limit",
    { timeout: 60_000 },
    () => {
      const failures: string[] = [];
      const roleCounts = new Map<string, number>();

      for (let seed = 0; seed < 100; seed += 1) {
        for (const scenario of content.scenarios.scenarios) {
          for (const count of [6, 7, 8] as const) {
            const ids = playerIds(count);
            const result = buildDeal({ playerIds: ids, scenarioId: scenario.id, seed }, content);

            if (!result.ok) {
              failures.push(`${scenario.id}/${String(count)}/${String(seed)}: fallback invalid`);
              continue;
            }

            if (result.attempts < 1 || result.attempts > DEAL_BUILD_ATTEMPT_LIMIT) {
              failures.push(`${scenario.id}/${String(count)}/${String(seed)}: attempts`);
            }

            if (result.slots.length !== count || result.revealOrder.length !== count) {
              failures.push(`${scenario.id}/${String(count)}/${String(seed)}: slot count`);
            }

            if (new Set(result.revealOrder).size !== count) {
              failures.push(`${scenario.id}/${String(count)}/${String(seed)}: reveal order`);
            }

            for (const field of CARD_FIELDS) {
              if (new Set(result.slots.map(({ cards }) => cards[field])).size !== count) {
                failures.push(
                  `${scenario.id}/${String(count)}/${String(seed)}: duplicate ${field}`,
                );
              }
            }

            const snitches = result.slots.filter(({ role }) => role === "SNITCH");
            if (snitches.length !== 1 || snitches[0]?.playerId !== result.snitchPlayerId) {
              failures.push(`${scenario.id}/${String(count)}/${String(seed)}: snitch`);
            }

            const roleIndex = result.slots.findIndex(({ role }) => role === "SNITCH");
            const roleKey = `${String(count)}:${String(roleIndex)}`;
            roleCounts.set(roleKey, (roleCounts.get(roleKey) ?? 0) + 1);
          }
        }
      }

      for (const count of [6, 7, 8] as const) {
        const expected = 300 / count;

        for (let index = 0; index < count; index += 1) {
          const actual = roleCounts.get(`${String(count)}:${String(index)}`) ?? 0;

          if (Math.abs(actual - expected) > 25) {
            failures.push(
              `${String(count)} players: role index ${String(index)} has ${String(actual)} assignments`,
            );
          }
        }
      }

      expect(failures).toEqual([]);
    },
  );

  it("validates every author fallback for 6 to 8 players", () => {
    for (const scenario of content.scenarios.scenarios) {
      for (const count of [6, 7, 8] as const) {
        expect(validateDealLoadout(fallbackSlots(scenario, count), scenario.id, content)).toEqual({
          issues: [],
          valid: true,
        });
      }
    }
  });

  it("uses only the author fallback after exactly 200 unsuccessful candidates", () => {
    const fallbackBundle = createFallbackExerciseBundle(content);
    const scenarioId = valueAt(fallbackBundle.scenarios.scenarios, 0).id;
    const result = buildDeal({ playerIds: playerIds(6), scenarioId, seed: 0 }, fallbackBundle);

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    expect(result.source).toBe("fallback");
    expect(result.attempts).toBe(DEAL_BUILD_ATTEMPT_LIMIT);
    expect(
      validateDealLoadout(
        result.slots.map(({ cards }) => cards),
        scenarioId,
        fallbackBundle,
      ),
    ).toMatchObject({ valid: true });
  });

  it("rejects malformed setup instead of silently changing its scope", () => {
    expect(() =>
      buildDeal({ playerIds: playerIds(5), scenarioId: "scn_old_collector", seed: 1 }, content),
    ).toThrow("playerIds must contain 6 to 8 entries");
    expect(() =>
      buildDeal({ playerIds: playerIds(6), scenarioId: "missing", seed: 1 }, content),
    ).toThrow("scenarioId must reference");
    expect(() =>
      buildDeal({ playerIds: playerIds(6), scenarioId: "scn_old_collector", seed: -1 }, content),
    ).toThrow("seed must be a non-negative safe integer");
  });
});
