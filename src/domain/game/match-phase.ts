export const MATCH_PHASES = Object.freeze([
  "READY_CHECK",
  "PRIVATE_DEAL",
  "STATUS_REVEAL",
  "SKILL_REVEAL",
  "SKILL_DISCUSSION",
  "LETTER_1_INTERFERENCE",
  "LETTER_1_CHIEF",
  "PAST_REVEAL",
  "PAST_DISCUSSION",
  "EXCLUSION_1",
  "LETTER_2_INTERFERENCE",
  "LETTER_2_CHIEF",
  "CONDITION_REVEAL",
  "CONDITION_DISCUSSION",
  "EXCLUSION_2",
  "FINAL_DISCUSSION",
  "FINAL_EXCLUSION",
  "TEAM_REVEAL",
  "ESCAPE_STAGE_1",
  "ESCAPE_STAGE_2",
  "ESCAPE_STAGE_3",
  "DEBRIEF",
] as const);

export type MatchPhase = (typeof MATCH_PHASES)[number];

const FIXED_PHASE_DURATION_SECONDS = {
  CONDITION_DISCUSSION: 75,
  CONDITION_REVEAL: 0,
  DEBRIEF: null,
  ESCAPE_STAGE_1: 120,
  ESCAPE_STAGE_2: 120,
  ESCAPE_STAGE_3: 120,
  EXCLUSION_1: 95,
  EXCLUSION_2: 95,
  FINAL_DISCUSSION: 90,
  FINAL_EXCLUSION: 75,
  LETTER_1_CHIEF: 25,
  LETTER_1_INTERFERENCE: 15,
  LETTER_2_CHIEF: 25,
  LETTER_2_INTERFERENCE: 15,
  PAST_DISCUSSION: 75,
  PAST_REVEAL: 0,
  PRIVATE_DEAL: 45,
  READY_CHECK: 60,
  SKILL_DISCUSSION: 75,
  SKILL_REVEAL: 0,
  STATUS_REVEAL: 15,
  TEAM_REVEAL: 30,
} as const satisfies Readonly<Record<MatchPhase, null | number>>;

export function isMatchPhase(value: unknown): value is MatchPhase {
  return typeof value === "string" && MATCH_PHASES.some((phase) => phase === value);
}

export function getNextPhase(phase: MatchPhase): MatchPhase | null {
  const phaseIndex = MATCH_PHASES.indexOf(phase);
  return MATCH_PHASES[phaseIndex + 1] ?? null;
}

export function getPhaseDurationSeconds(phase: MatchPhase, seatCount: number): number | null {
  if (phase === "SKILL_REVEAL" || phase === "PAST_REVEAL" || phase === "CONDITION_REVEAL") {
    return 10 * seatCount;
  }

  return FIXED_PHASE_DURATION_SECONDS[phase];
}
