import { resolve } from "node:path";

import fc from "fast-check";
import { beforeAll, describe, expect, it, vi } from "vitest";

import type { GameContentBundle } from "../../../src/application/content/content-bundle.js";
import {
  createLobbyState,
  getPhaseDurationSeconds,
  MATCH_PHASES,
  resolveAction,
  resolveDeadline,
  type AcceptedResolution,
  type ActionCommand,
  type AdvancePhaseCommand,
  type MatchState,
  type ResolutionContext,
  type ResolutionResult,
  type StartReadyCheckCommand,
} from "../../../src/domain/game/index.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";

const MATCH_ID = "00000000-0000-4000-8000-000000000001";
const START_AT = "2026-07-15T00:00:00.000Z";

function uuidFor(ordinal: number): string {
  return `00000000-0000-4000-8000-${String(ordinal).padStart(12, "0")}`;
}

function createContext(now: string): ResolutionContext {
  return {
    createId: (kind, ordinal) => `${kind.toLowerCase()}-${String(ordinal)}`,
    now,
  };
}

function createStartCommand(state: MatchState): StartReadyCheckCommand {
  return {
    actionId: uuidFor(100 + state.revision),
    actorId: "user-1",
    expectedRevision: state.revision,
    issuedAt: START_AT,
    matchId: state.id,
    payload: {},
    type: "START_READY_CHECK",
  };
}

function createAdvanceCommand(
  state: MatchState,
  resolution: AdvancePhaseCommand["payload"]["resolution"] = "STUBBED_DECISIONS",
): AdvancePhaseCommand {
  if (state.phase === null) {
    throw new TypeError("Cannot create an advance command without an active phase");
  }

  return {
    actionId: uuidFor(100 + state.revision),
    actorId: "user-1",
    expectedRevision: state.revision,
    issuedAt: START_AT,
    matchId: state.id,
    payload: {
      phase: state.phase,
      resolution,
    },
    type: "ADVANCE_PHASE",
  };
}

function requireAccepted(result: ResolutionResult): AcceptedResolution {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`Expected an accepted resolution, received ${result.code}`);
  }

  return result;
}

function createLobby(content: GameContentBundle, seatCount = 6, seed = 20_260_715): MatchState {
  const players = Array.from({ length: seatCount }, (_, index) => ({
    id: `p${String(index + 1)}`,
    seat: index + 1,
    userId: `user-${String(index + 1)}`,
  }));

  return createLobbyState(
    {
      groupChatId: "-1001234567890",
      hostPlayerId: "p1",
      id: MATCH_ID,
      players,
      revealOrder: players.map((player) => player.id).reverse(),
      scenarioId: content.verticalSlice.scenarioId,
      seed,
    },
    content,
  );
}

interface SimulationTrace {
  readonly results: readonly AcceptedResolution[];
  readonly states: readonly MatchState[];
}

function simulateToDebrief(initialState: MatchState, content: GameContentBundle): SimulationTrace {
  const results: AcceptedResolution[] = [];
  let result = requireAccepted(
    resolveAction(initialState, createStartCommand(initialState), content, createContext(START_AT)),
  );
  results.push(result);

  while (result.state.phase !== "DEBRIEF") {
    const now = result.state.deadlineAt;
    if (now === null) {
      throw new Error("A non-terminal phase must have a deadline");
    }

    if (
      result.state.phase === "EXCLUSION_1" ||
      result.state.phase === "EXCLUSION_2" ||
      result.state.phase === "FINAL_EXCLUSION"
    ) {
      let votingState = result.state;
      const active = votingState.players.filter(({ participation }) => participation === "ACTIVE");
      const target = active[0];
      const fallback = active[1];
      if (target === undefined || fallback === undefined)
        throw new Error("Exclusion needs candidates");
      for (const voter of active) {
        const candidate = voter.id === target.id ? fallback : target;
        const voteResult = requireAccepted(
          resolveAction(
            votingState,
            {
              actionId: uuidFor(10_000 + votingState.revision),
              actorId: voter.userId,
              expectedRevision: votingState.revision,
              issuedAt: now,
              matchId: votingState.id,
              payload: { candidatePlayerId: candidate.id },
              type: "CAST_EXCLUSION_VOTE",
            },
            content,
            createContext(now),
          ),
        );
        votingState = voteResult.state;
      }
      result = requireAccepted(
        resolveDeadline(
          votingState,
          {
            expectedRevision: votingState.revision,
            matchId: votingState.id,
            phase: votingState.phase ?? "DEBRIEF",
          },
          content,
          createContext(votingState.deadlineAt ?? now),
        ),
      );
    } else {
      result = requireAccepted(
        resolveAction(
          result.state,
          createAdvanceCommand(result.state),
          content,
          createContext(now),
        ),
      );
    }
    results.push(result);
  }

  return {
    results,
    states: results.map((entry) => entry.state),
  };
}

describe("base match automaton", () => {
  let content: GameContentBundle;

  beforeAll(async () => {
    content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
  });

  it("snapshots every normative phase from lobby to DEBRIEF", () => {
    const { states } = simulateToDebrief(createLobby(content), content);
    const snapshot = states.map((state) =>
      [
        String(state.revision),
        state.status,
        String(state.phase),
        `deadline=${state.deadlineAt ?? "none"}`,
        `slots=${String(state.remainingExclusionSlots)}`,
        `stage=${String(state.escape.currentStage)}`,
      ].join(" "),
    );

    expect(snapshot).toMatchInlineSnapshot(`
      [
        "1 LOBBY READY_CHECK deadline=2026-07-15T00:01:00.000Z slots=3 stage=0",
        "2 ACTIVE PRIVATE_DEAL deadline=2026-07-15T00:01:45.000Z slots=3 stage=0",
        "3 ACTIVE STATUS_REVEAL deadline=2026-07-15T00:02:00.000Z slots=3 stage=0",
        "4 ACTIVE SKILL_REVEAL deadline=2026-07-15T00:03:00.000Z slots=3 stage=0",
        "5 ACTIVE SKILL_DISCUSSION deadline=2026-07-15T00:04:15.000Z slots=3 stage=0",
        "6 ACTIVE LETTER_1_INTERFERENCE deadline=2026-07-15T00:04:30.000Z slots=3 stage=0",
        "7 ACTIVE LETTER_1_CHIEF deadline=2026-07-15T00:04:55.000Z slots=3 stage=0",
        "8 ACTIVE PAST_REVEAL deadline=2026-07-15T00:05:55.000Z slots=3 stage=0",
        "9 ACTIVE PAST_DISCUSSION deadline=2026-07-15T00:07:10.000Z slots=3 stage=0",
        "10 ACTIVE EXCLUSION_1 deadline=2026-07-15T00:07:55.000Z slots=3 stage=0",
        "17 ACTIVE LETTER_2_INTERFERENCE deadline=2026-07-15T00:08:10.000Z slots=2 stage=0",
        "18 ACTIVE LETTER_2_CHIEF deadline=2026-07-15T00:08:35.000Z slots=2 stage=0",
        "19 ACTIVE CONDITION_REVEAL deadline=2026-07-15T00:09:35.000Z slots=2 stage=0",
        "20 ACTIVE CONDITION_DISCUSSION deadline=2026-07-15T00:10:50.000Z slots=2 stage=0",
        "21 ACTIVE EXCLUSION_2 deadline=2026-07-15T00:11:35.000Z slots=2 stage=0",
        "27 ACTIVE FINAL_DISCUSSION deadline=2026-07-15T00:13:05.000Z slots=1 stage=0",
        "28 ACTIVE FINAL_EXCLUSION deadline=2026-07-15T00:13:50.000Z slots=1 stage=0",
        "33 ACTIVE TEAM_REVEAL deadline=2026-07-15T00:14:20.000Z slots=0 stage=0",
        "34 ACTIVE ESCAPE_STAGE_1 deadline=2026-07-15T00:16:20.000Z slots=0 stage=1",
        "35 ACTIVE ESCAPE_STAGE_2 deadline=2026-07-15T00:18:20.000Z slots=0 stage=2",
        "36 ACTIVE ESCAPE_STAGE_3 deadline=2026-07-15T00:20:20.000Z slots=0 stage=3",
        "37 COMPLETED DEBRIEF deadline=none slots=0 stage=3",
      ]
    `);
  });

  it("returns to the lobby when the ready check fails", () => {
    const lobby = createLobby(content);
    const readyCheck = requireAccepted(
      resolveAction(lobby, createStartCommand(lobby), content, createContext(START_AT)),
    );
    const failed = requireAccepted(
      resolveAction(
        readyCheck.state,
        createAdvanceCommand(readyCheck.state, "READY_CHECK_FAILED"),
        content,
        createContext("2026-07-15T00:01:00.000Z"),
      ),
    );

    expect(failed.state).toMatchObject({
      deadlineAt: null,
      phase: null,
      phaseIteration: 0,
      revision: 2,
      status: "LOBBY",
    });
    expect(failed.events).toHaveLength(1);
    expect(failed.events[0]?.type).toBe("READY_CHECK_FAILED");
    expect(failed.jobs).toEqual([]);

    const restarted = resolveAction(
      failed.state,
      createStartCommand(failed.state),
      content,
      createContext("2026-07-15T00:02:00.000Z"),
    );
    expect(restarted).toMatchObject({ ok: true, state: { phase: "READY_CHECK", revision: 3 } });
  });

  it("rejects invalid, forbidden, and stale transitions without changing state", () => {
    const lobby = createLobby(content);
    const validStart = createStartCommand(lobby);
    const invalid = resolveAction(
      lobby,
      { ...validStart, payload: { unexpected: true } },
      content,
      createContext(START_AT),
    );
    const unknownField = resolveAction(
      lobby,
      { ...validStart, unexpected: true },
      content,
      createContext(START_AT),
    );
    const forbidden = resolveAction(
      lobby,
      { ...validStart, actorId: "user-2" },
      content,
      createContext(START_AT),
    );
    const stale = resolveAction(
      lobby,
      { ...validStart, expectedRevision: 1 },
      content,
      createContext(START_AT),
    );

    for (const [result, code] of [
      [invalid, "INVALID_ACTION"],
      [unknownField, "INVALID_ACTION"],
      [forbidden, "FORBIDDEN_ACTION"],
      [stale, "STALE_ACTION"],
    ] as const) {
      expect(result).toMatchObject({
        code,
        events: [],
        jobs: [],
        ok: false,
        outboxIntents: [],
        publicReasons: [],
        usedFacts: [],
      });
      expect(result.state).toBe(lobby);
      expect(result.state.revision).toBe(0);
    }
  });

  it("rejects commands outside their phase allowlist", () => {
    const lobby = createLobby(content);
    const advanceFromLobby: ActionCommand = {
      actionId: uuidFor(200),
      actorId: "user-1",
      expectedRevision: 0,
      issuedAt: START_AT,
      matchId: lobby.id,
      payload: {
        phase: "READY_CHECK",
        resolution: "STUBBED_DECISIONS",
      },
      type: "ADVANCE_PHASE",
    };
    expect(resolveAction(lobby, advanceFromLobby, content, createContext(START_AT))).toMatchObject({
      code: "STALE_ACTION",
      ok: false,
      state: { revision: 0 },
    });

    const readyCheck = requireAccepted(
      resolveAction(lobby, createStartCommand(lobby), content, createContext(START_AT)),
    );
    expect(
      resolveAction(
        readyCheck.state,
        createStartCommand(readyCheck.state),
        content,
        createContext(START_AT),
      ),
    ).toMatchObject({ code: "STALE_ACTION", ok: false, state: { revision: 1 } });

    const wrongPhase = {
      ...createAdvanceCommand(readyCheck.state),
      payload: {
        phase: "PRIVATE_DEAL",
        resolution: "STUBBED_DECISIONS",
      },
    } satisfies AdvancePhaseCommand;
    expect(
      resolveAction(readyCheck.state, wrongPhase, content, createContext(START_AT)),
    ).toMatchObject({ code: "STALE_ACTION", ok: false, state: { revision: 1 } });

    const { states } = simulateToDebrief(createLobby(content), content);
    const debrief = states.at(-1);
    if (debrief === undefined) {
      throw new Error("Simulation did not produce a terminal state");
    }
    expect(
      resolveAction(
        debrief,
        createAdvanceCommand(debrief),
        content,
        createContext("2026-07-15T00:23:00.000Z"),
      ),
    ).toMatchObject({ code: "STALE_ACTION", ok: false, state: { revision: 37 } });
  });

  it("uses only injected time and IDs and leaves the previous snapshot untouched", () => {
    const lobby = createLobby(content);
    const before = structuredClone(lobby);
    const randomSpy = vi.spyOn(Math, "random").mockImplementation(() => {
      throw new Error("global randomness is forbidden");
    });
    const clockSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      throw new Error("the operating-system clock is forbidden");
    });

    try {
      const command = createStartCommand(lobby);
      const first = resolveAction(lobby, command, content, createContext(START_AT));
      const repeated = resolveAction(lobby, command, content, createContext(START_AT));

      expect(first).toEqual(repeated);
      expect(lobby).toEqual(before);
      expect(lobby.revision).toBe(0);
      expect(first.state).not.toBe(lobby);
      expect(Object.isFrozen(first)).toBe(true);
      expect(Object.isFrozen(first.state)).toBe(true);
      expect(Object.isFrozen(first.state.players)).toBe(true);
      expect(Object.isFrozen(first.state.escape)).toBe(true);
      expect(Object.isFrozen(MATCH_PHASES)).toBe(true);
    } finally {
      randomSpy.mockRestore();
      clockSpy.mockRestore();
    }
  });

  it("preserves phase order and normative deadlines for every supported seat count", () => {
    fc.assert(
      fc.property(
        fc.integer({ max: 8, min: 6 }),
        fc.integer({ max: 0x7fff_ffff, min: 0 }),
        (seatCount, seed) => {
          const { results, states } = simulateToDebrief(
            createLobby(content, seatCount, seed),
            content,
          );

          expect(states.map((state) => state.phase)).toEqual(MATCH_PHASES);
          expect(states.map((state) => state.revision)).toEqual(
            [...states.map((state) => state.revision)].sort((left, right) => left - right),
          );
          expect(new Set(states.map((state) => state.revision)).size).toBe(states.length);

          for (const result of results) {
            const phase = result.state.phase;
            if (phase === null) {
              throw new Error("Successful straight-line simulation cannot return to lobby");
            }

            const expectedDuration =
              phase === "EXCLUSION_1" || phase === "EXCLUSION_2" || phase === "FINAL_EXCLUSION"
                ? 45
                : getPhaseDurationSeconds(phase, seatCount);
            const event = result.events[0];
            if (event === undefined) {
              throw new Error("Every applied transition must emit an event");
            }

            if (expectedDuration === null) {
              expect(result.state.deadlineAt).toBeNull();
              expect(result.jobs).toEqual([]);
            } else {
              expect(Date.parse(result.state.deadlineAt ?? "") - Date.parse(event.occurredAt)).toBe(
                expectedDuration * 1000,
              );
              expect(result.jobs).toEqual([
                expect.objectContaining({
                  expectedRevision: result.state.revision,
                  phase,
                  runAt: result.state.deadlineAt,
                }),
              ]);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("rejects an invalid lobby setup before the match exists", () => {
    const valid = createLobby(content);
    const players = valid.players.map((player) => ({
      id: player.id,
      seat: player.seat,
      userId: player.userId,
    }));

    expect(() =>
      createLobbyState(
        {
          groupChatId: valid.groupChatId,
          hostPlayerId: valid.hostPlayerId,
          id: valid.id,
          players,
          revealOrder: valid.revealOrder,
          scenarioId: "scn_missing",
          seed: valid.seed,
        },
        content,
      ),
    ).toThrow("scenarioId must reference the loaded content bundle");
  });
});
