import type { GameContentBundle } from "../../application/content/content-bundle.js";

function mixSeed(seed: number): number {
  let value = seed >>> 0;
  value ^= value >>> 16;
  value = Math.imul(value, 0x7feb352d);
  value ^= value >>> 15;
  value = Math.imul(value, 0x846ca68b);
  return (value ^ (value >>> 16)) >>> 0;
}

export function selectScenarioId(seed: number, content: GameContentBundle): string {
  if (!Number.isSafeInteger(seed) || seed < 0) {
    throw new TypeError("seed must be a non-negative safe integer");
  }

  const scenarioIds = content.scenarios.scenarios.map(({ id }) => id).sort();
  if (scenarioIds.length === 0) {
    throw new TypeError("content bundle must contain at least one scenario");
  }

  const scenarioId = scenarioIds[mixSeed(seed) % scenarioIds.length];
  if (scenarioId === undefined) {
    throw new TypeError("deterministic scenario selection produced no scenario");
  }

  return scenarioId;
}
