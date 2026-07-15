import { resolve } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import type { GameContentBundle } from "../../../src/application/content/content-bundle.js";
import {
  createLobbyState,
  resolveAction,
  resolveDeadline,
  resolveMembershipChange,
  selectLeaderPlayerId,
  trackMandatoryAction,
  type AcceptedResolution,
  type ExclusionPhase,
  type MatchState,
  type ResolutionContext,
  type ResolutionResult,
  type T11ActionCommand,
} from "../../../src/domain/game/index.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";
import {
  decodeMatchState,
  encodeMatchState,
  type StoredMatchPlayer,
  type StoredMatchSnapshot,
} from "../../../src/infrastructure/database/match-snapshot-codec.js";

const MATCH_ID = "00000000-0000-4000-8000-000000001111";
const NOW = "2026-07-15T18:00:00.000Z";

function uuidFor(value: number): string {
  return `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
}

function context(now = NOW, namespace = 1_110_000): ResolutionContext {
  return {
    createId: (kind, ordinal) => {
      const offset =
        kind === "EVENT"
          ? 0
          : kind === "JOB"
            ? 100_000
            : kind === "CALLBACK"
              ? 200_000
              : kind === "OUTBOX"
                ? 300_000
                : 400_000;
      return uuidFor(namespace + offset + ordinal);
    },
    now,
  };
}

function accepted(result: ResolutionResult | null): AcceptedResolution {
  expect(result?.ok).toBe(true);
  if (!result?.ok) throw new Error("Expected an accepted T11 resolution");
  return result;
}

function sourcePhase(
  phase: ExclusionPhase,
): "CONDITION_DISCUSSION" | "FINAL_DISCUSSION" | "PAST_DISCUSSION" {
  if (phase === "EXCLUSION_1") return "PAST_DISCUSSION";
  if (phase === "EXCLUSION_2") return "CONDITION_DISCUSSION";
  return "FINAL_DISCUSSION";
}

function discussionState(
  content: GameContentBundle,
  phase: ExclusionPhase,
  seatCount = 6,
): MatchState {
  const players = Array.from({ length: seatCount }, (_, index) => ({
    id: `p${String(index + 1)}`,
    seat: index + 1,
    userId: `u${String(index + 1)}`,
  }));
  const lobby = createLobbyState(
    {
      groupChatId: "-1001111",
      hostPlayerId: "p1",
      id: MATCH_ID,
      players,
      revealOrder: players.map(({ id }) => id),
      scenarioId: content.verticalSlice.scenarioId,
      seed: content.verticalSlice.testOverrides.seed,
    },
    content,
  );
  const alreadyExcluded = phase === "EXCLUSION_1" ? 0 : phase === "EXCLUSION_2" ? 1 : 2;
  const state: MatchState = {
    ...lobby,
    deadlineAt: "2026-07-15T18:01:15.000Z",
    penaltyRoom: {
      playerIds: players.slice(0, alreadyExcluded).map(({ id }) => id),
      relayOpen: false,
    },
    phase: sourcePhase(phase),
    phaseIteration: 1,
    players: lobby.players.map((player, index) => ({
      ...player,
      acknowledgedCards: true,
      cards: {
        conditionId: content.cards.conditions[index % content.cards.conditions.length]?.id ?? null,
        itemId: content.cards.items[index % content.cards.items.length]?.id ?? null,
        pastId: content.cards.pasts[index % content.cards.pasts.length]?.id ?? null,
        skillId: content.cards.skills[index % content.cards.skills.length]?.id ?? null,
        statusId: content.cards.statuses[index % content.cards.statuses.length]?.id ?? null,
        taskId: content.cards.tasks[index % content.cards.tasks.length]?.id ?? null,
      },
      participation: index < alreadyExcluded ? ("EXCLUDED" as const) : ("ACTIVE" as const),
      role: index === seatCount - 1 ? ("SNITCH" as const) : ("PRISONER" as const),
    })),
    remainingExclusionSlots: 3 - alreadyExcluded,
    status: "ACTIVE",
  };
  return { ...state, leaderPlayerId: selectLeaderPlayerId(state, content) };
}

function openVote(
  content: GameContentBundle,
  phase: ExclusionPhase = "EXCLUSION_1",
  seatCount = 6,
  mutate?: (state: MatchState) => MatchState,
): AcceptedResolution {
  const source =
    mutate?.(discussionState(content, phase, seatCount)) ??
    discussionState(content, phase, seatCount);
  return deadline(source, content);
}

function command<T extends T11ActionCommand["type"]>(
  state: MatchState,
  type: T,
  actorPlayerId: string,
  payload: Extract<T11ActionCommand, { type: T }>["payload"],
): Extract<T11ActionCommand, { type: T }> {
  const actor = state.players.find(({ id }) => id === actorPlayerId);
  if (actor === undefined) throw new Error(`Unknown actor ${actorPlayerId}`);
  return {
    actionId: uuidFor(1_900_000 + state.revision),
    actorId: actor.userId,
    expectedRevision: state.revision,
    issuedAt: NOW,
    matchId: state.id,
    payload,
    type,
  } as Extract<T11ActionCommand, { type: T }>;
}

function apply<T extends T11ActionCommand["type"]>(
  state: MatchState,
  content: GameContentBundle,
  type: T,
  actorPlayerId: string,
  payload: Extract<T11ActionCommand, { type: T }>["payload"],
  now = NOW,
): AcceptedResolution {
  return accepted(
    resolveAction(
      state,
      command(state, type, actorPlayerId, payload as never),
      content,
      context(now, 1_200_000 + state.revision * 10_000),
    ),
  );
}

function deadline(
  state: MatchState,
  content: GameContentBundle,
  type: "EXCLUSION_ARBITER_DEADLINE" | "PHASE_DEADLINE" | "RETURN_DEADLINE" = "PHASE_DEADLINE",
  now = state.activeSubphase?.deadlineAt ?? state.deadlineAt ?? NOW,
): AcceptedResolution {
  if (state.phase === null) throw new Error("Deadline requires an active phase");
  return accepted(
    resolveDeadline(
      {
        ...state,
        deadlineAt: state.deadlineAt ?? now,
      },
      { expectedRevision: state.revision, matchId: state.id, phase: state.phase, type },
      content,
      context(now, 1_400_000 + state.revision * 10_000),
    ),
  );
}

function cast(
  state: MatchState,
  content: GameContentBundle,
  voterId: string,
  candidatePlayerId: string,
): MatchState {
  return apply(state, content, "CAST_EXCLUSION_VOTE", voterId, { candidatePlayerId }).state;
}

function tieBetween(
  state: MatchState,
  content: GameContentBundle,
  left: string,
  right: string,
): MatchState {
  let next = state;
  let outsideIndex = 0;
  for (const voter of state.players.filter(({ participation }) => participation === "ACTIVE")) {
    const candidate =
      voter.id === left
        ? right
        : voter.id === right
          ? left
          : outsideIndex++ % 2 === 0
            ? left
            : right;
    next = cast(next, content, voter.id, candidate);
  }
  return next;
}

describe("T11 exclusion votes and inactivity", () => {
  let content: GameContentBundle;

  beforeAll(async () => {
    content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
  });

  it("publishes an ordinary vote immediately and keeps it immutable", () => {
    const opened = openVote(content);
    const result = apply(opened.state, content, "CAST_EXCLUSION_VOTE", "p1", {
      candidatePlayerId: "p2",
    });
    expect(result.events.find(({ type }) => type === "EXCLUSION_VOTE_CAST")?.audience).toBe(
      "public",
    );
    expect(
      JSON.stringify(result.outboxIntents.filter(({ audience }) => audience === "public")),
    ).toContain("Игрок 1 → Игрок 2");
    const repeated = resolveAction(
      result.state,
      command(result.state, "CAST_EXCLUSION_VOTE", "p1", { candidatePlayerId: "p3" }),
      content,
      context(),
    );
    expect(repeated).toMatchObject({ code: "STALE_ACTION", ok: false });
  });

  it("keeps final ballots secret, allows changes, and restores them only from secret_json", () => {
    const opened = openVote(content, "FINAL_EXCLUSION");
    const first = apply(opened.state, content, "CAST_EXCLUSION_VOTE", "p3", {
      candidatePlayerId: "p4",
    });
    const changed = apply(first.state, content, "CAST_EXCLUSION_VOTE", "p3", {
      candidatePlayerId: "p5",
    });
    const publicEvents = changed.events.filter(({ audience }) => audience === "public");
    expect(JSON.stringify(publicEvents)).not.toContain("p5");
    expect(JSON.stringify(changed.outboxIntents)).not.toContain("candidatePlayerId");
    expect(
      JSON.stringify(changed.outboxIntents.filter(({ audience }) => audience === "public")),
    ).not.toContain("Игрок 5");
    const encoded = encodeMatchState(changed.state);
    const storedVote = encoded.snapshot.votes.at(-1);
    expect(storedVote?.kind).toBe("EXCLUSION");
    if (storedVote?.kind !== "EXCLUSION") throw new Error("Expected exclusion vote");
    expect(storedVote.ballots).toEqual({});
    expect(
      encoded.players.find(({ playerId }) => playerId === "p3")?.secretState.secretBallots,
    ).toBeDefined();
    expect(decodeMatchState(encoded.snapshot, encoded.players).votes.at(-1)).toMatchObject({
      ballots: { p3: "p5" },
    });
  });

  it("forbids self-votes in every exclusion", () => {
    const opened = openVote(content);
    const result = resolveAction(
      opened.state,
      command(opened.state, "CAST_EXCLUSION_VOTE", "p1", { candidatePlayerId: "p1" }),
      content,
      context(),
    );
    expect(result).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });
  });

  it("treats silence as abstention, records a miss, and excludes the unique winner once", () => {
    let state = openVote(content).state;
    for (const voterId of ["p2", "p3", "p4", "p5", "p6"])
      state = cast(state, content, voterId, "p1");
    const closed = deadline(state, content);
    expect(closed.state.players.find(({ id }) => id === "p1")?.participation).toBe("EXCLUDED");
    expect(closed.state.players.find(({ id }) => id === "p1")?.consecutiveMisses).toBe(1);
    expect(closed.state.remainingExclusionSlots).toBe(2);
    expect(closed.events.filter(({ type }) => type === "PLAYER_EXCLUDED")).toHaveLength(1);
  });

  it("opens a 30-second revote only between first-round leaders", () => {
    let state = openVote(content).state;
    state = tieBetween(state, content, "p1", "p2");
    const tied = deadline(state, content);
    const vote = tied.state.votes.at(-1);
    expect(vote).toMatchObject({ candidates: ["p1", "p2"], round: 2, status: "OPEN" });
    expect(
      Date.parse(tied.state.deadlineAt ?? "") - Date.parse(tied.events[0]?.occurredAt ?? ""),
    ).toBe(30_000);
  });

  it("uses the Chief as arbiter when the Chief is outside a repeated ordinary tie", () => {
    let state = openVote(content).state;
    const leader = state.leaderPlayerId;
    const candidates = state.players
      .filter(({ participation, id }) => participation === "ACTIVE" && id !== leader)
      .slice(0, 2)
      .map(({ id }) => id);
    state = tieBetween(state, content, candidates[0] ?? "p1", candidates[1] ?? "p2");
    state = deadline(state, content).state;
    state = tieBetween(state, content, candidates[0] ?? "p1", candidates[1] ?? "p2");
    const repeated = deadline(state, content);
    expect(repeated.state.activeSubphase).toMatchObject({
      arbiterPlayerId: leader,
      kind: "EXCLUSION_ARBITER",
    });
    expect(
      Date.parse(repeated.state.deadlineAt ?? "") -
        Date.parse(repeated.events[0]?.occurredAt ?? ""),
    ).toBe(20_000);
    const decided = apply(repeated.state, content, "RESOLVE_EXCLUSION_TIE", leader ?? "p1", {
      candidatePlayerId: candidates[0] ?? "p1",
    });
    expect(decided.state.players.find(({ id }) => id === candidates[0])?.participation).not.toBe(
      "ACTIVE",
    );
  });

  it("chooses the highest-status outsider when the Chief is tied", () => {
    let state = openVote(content).state;
    const leader = state.leaderPlayerId ?? "p1";
    const other =
      state.players.find(({ participation, id }) => participation === "ACTIVE" && id !== leader)
        ?.id ?? "p2";
    state = tieBetween(state, content, leader, other);
    state = deadline(state, content).state;
    state = tieBetween(state, content, leader, other);
    const repeated = deadline(state, content);
    expect(repeated.state.activeSubphase?.kind).toBe("EXCLUSION_ARBITER");
    if (repeated.state.activeSubphase?.kind !== "EXCLUSION_ARBITER")
      throw new Error("Missing arbiter");
    expect(repeated.state.activeSubphase.arbiterPlayerId).not.toBe(leader);
    expect([leader, other]).not.toContain(repeated.state.activeSubphase.arbiterPlayerId);
  });

  it("falls back to the lowest-status leader when an arbiter is absent or times out", () => {
    let state = openVote(content).state;
    const leader = state.leaderPlayerId;
    const candidates = state.players
      .filter(({ participation, id }) => participation === "ACTIVE" && id !== leader)
      .slice(0, 2)
      .map(({ id }) => id);
    state = tieBetween(state, content, candidates[0] ?? "p1", candidates[1] ?? "p2");
    state = deadline(state, content).state;
    state = tieBetween(state, content, candidates[0] ?? "p1", candidates[1] ?? "p2");
    const arbitration = deadline(state, content).state;
    const arbiterId =
      arbitration.activeSubphase?.kind === "EXCLUSION_ARBITER"
        ? arbitration.activeSubphase.arbiterPlayerId
        : null;
    const timedOut = deadline(arbitration, content, "EXCLUSION_ARBITER_DEADLINE");
    expect(timedOut.events.some(({ type }) => type === "PLAYER_EXCLUDED")).toBe(true);
    expect(timedOut.state.players.find(({ id }) => id === arbiterId)?.consecutiveMisses).toBe(1);

    const noOutsider: MatchState = {
      ...state,
      leaderPlayerId: candidates[0] ?? null,
      players: state.players.map((player) => ({
        ...player,
        participation: candidates.includes(player.id) ? ("ACTIVE" as const) : ("EXCLUDED" as const),
      })),
    };
    const noArbiter = deadline(noOutsider, content);
    expect(noArbiter.state.activeSubphase).toBeNull();
    expect(noArbiter.events.some(({ type }) => type === "PLAYER_EXCLUDED")).toBe(true);
  });

  it("resolves repeated final ties and zero turnout by the lowest-status rule", () => {
    let state = openVote(content, "FINAL_EXCLUSION").state;
    const active = state.players.filter(({ participation }) => participation === "ACTIVE");
    state = tieBetween(state, content, active[0]?.id ?? "p3", active[1]?.id ?? "p4");
    state = deadline(state, content).state;
    state = tieBetween(state, content, active[0]?.id ?? "p3", active[1]?.id ?? "p4");
    const resolved = deadline(state, content);
    expect(resolved.state.phase).toBe("TEAM_REVEAL");
    expect(
      resolved.events.some(
        ({ type, payload }) => type === "PLAYER_EXCLUDED" && payload["reason"] === "LOWEST_STATUS",
      ),
    ).toBe(true);

    let silent = openVote(content, "FINAL_EXCLUSION").state;
    silent = deadline(silent, content).state;
    expect(silent.votes.at(-1)).toMatchObject({ round: 2 });
    const silentResolved = deadline(silent, content);
    expect(silentResolved.state.phase).toBe("TEAM_REVEAL");
  });

  it("transfers authority before excluding the Chief", () => {
    const source = discussionState(content, "EXCLUSION_1");
    const formerLeader = source.leaderPlayerId;
    const opened = openVote(content, "EXCLUSION_1", 6, (state) => ({
      ...state,
      players: state.players.map((player) =>
        player.id === formerLeader
          ? { ...player, consecutiveMisses: 2, pendingAutoExclusion: true }
          : player,
      ),
    }));
    expect(opened.state.leaderPlayerId).not.toBe(formerLeader);
    const authorityIndex = opened.events.findIndex(({ type }) => type === "AUTHORITY_TRANSFERRED");
    const exclusionIndex = opened.events.findIndex(({ type }) => type === "PLAYER_AUTO_EXCLUDED");
    expect(authorityIndex).toBeGreaterThanOrEqual(0);
    expect(authorityIndex).toBeLessThan(exclusionIndex);
  });

  it("tracks first miss, successful recovery, and second consecutive miss", () => {
    const opened = openVote(content);
    const playerId = "p3";
    const first = trackMandatoryAction(opened, [playerId], [], context());
    if (!first.ok) throw new Error("Tracking unexpectedly rejected");
    expect(first.state.players.find(({ id }) => id === playerId)).toMatchObject({
      consecutiveMisses: 1,
      pendingAutoExclusion: false,
    });
    const reset = trackMandatoryAction(first, [], [playerId], context());
    if (!reset.ok) throw new Error("Tracking unexpectedly rejected");
    expect(reset.state.players.find(({ id }) => id === playerId)?.consecutiveMisses).toBe(0);
    const missedAgain = trackMandatoryAction(reset, [playerId], [], context());
    if (!missedAgain.ok) throw new Error("Tracking unexpectedly rejected");
    const second = trackMandatoryAction(missedAgain, [playerId], [], context());
    if (!second.ok) throw new Error("Tracking unexpectedly rejected");
    expect(second.state.players.find(({ id }) => id === playerId)).toMatchObject({
      consecutiveMisses: 2,
      pendingAutoExclusion: true,
    });
  });

  it.each([
    ["EXCLUSION_1", "LETTER_2_INTERFERENCE", 2],
    ["EXCLUSION_2", "FINAL_DISCUSSION", 1],
    ["FINAL_EXCLUSION", "TEAM_REVEAL", 0],
  ] as const)("replaces %s with a full auto-exclusion slot", (phase, nextPhase, slots) => {
    const result = openVote(content, phase, 6, (state) => ({
      ...state,
      players: state.players.map((player) =>
        player.participation === "ACTIVE" && player.id === `p${phase === "EXCLUSION_1" ? "2" : "3"}`
          ? { ...player, consecutiveMisses: 2, pendingAutoExclusion: true }
          : player,
      ),
    }));
    expect(result.state.phase).toBe(nextPhase);
    expect(result.state.remainingExclusionSlots).toBe(slots);
    expect(result.events.filter(({ type }) => type === "PLAYER_AUTO_EXCLUDED")).toHaveLength(1);
  });

  it("orders multiple auto-exclusion marks stably and cancels when marks exceed slots", () => {
    const result = openVote(content, "EXCLUSION_1", 6, (state) => ({
      ...state,
      players: state.players.map((player) =>
        player.id === "p2"
          ? { ...player, consecutiveMisses: 2, pendingAutoExclusion: true }
          : player.id === "p3"
            ? { ...player, consecutiveMisses: 3, pendingAutoExclusion: true }
            : player,
      ),
    }));
    expect(result.state.players.find(({ id }) => id === "p3")?.participation).not.toBe("ACTIVE");
    expect(result.state.players.find(({ id }) => id === "p2")?.pendingAutoExclusion).toBe(true);

    const cancelled = openVote(content, "FINAL_EXCLUSION", 6, (state) => ({
      ...state,
      players: state.players.map((player) =>
        player.participation === "ACTIVE" && ["p3", "p4"].includes(player.id)
          ? { ...player, consecutiveMisses: 2, pendingAutoExclusion: true }
          : player,
      ),
    }));
    expect(cancelled.state).toMatchObject({
      phase: null,
      statsEligibility: false,
      status: "ABORTED",
    });
  });

  it("enforces the 90-second return boundary and requires actual membership plus confirmation", () => {
    const source = discussionState(content, "EXCLUSION_1");
    const left = accepted(resolveMembershipChange(source, "p2", "LEFT", context(NOW)));
    expect(left.state.players.find(({ id }) => id === "p2")?.returnWindow?.deadlineAt).toBe(
      "2026-07-15T18:01:30.000Z",
    );
    const at89 = accepted(
      resolveMembershipChange(left.state, "p2", "MEMBER", context("2026-07-15T18:01:29.000Z")),
    );
    expect(at89.state.players.find(({ id }) => id === "p2")?.returnWindow).not.toBeNull();
    const confirmed = apply(
      at89.state,
      content,
      "CONFIRM_RETURN",
      "p2",
      {},
      "2026-07-15T18:01:29.000Z",
    );
    expect(confirmed.state.players.find(({ id }) => id === "p2")).toMatchObject({
      pendingAutoExclusion: false,
      returnWindow: null,
    });

    const leftAgain = accepted(resolveMembershipChange(source, "p2", "LEFT", context(NOW)));
    const expired = deadline(
      leftAgain.state,
      content,
      "RETURN_DEADLINE",
      "2026-07-15T18:01:31.000Z",
    );
    expect(expired.state.players.find(({ id }) => id === "p2")?.pendingAutoExclusion).toBe(true);
    const forbidden = resolveAction(
      expired.state,
      command(expired.state, "CONFIRM_RETURN", "p2", {}),
      content,
      context("2026-07-15T18:01:31.000Z"),
    );
    expect(forbidden).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });
    const restored = accepted(
      resolveMembershipChange(expired.state, "p2", "MEMBER", context("2026-07-15T18:01:31.000Z")),
    );
    expect(
      apply(restored.state, content, "CONFIRM_RETURN", "p2", {}).state.players.find(
        ({ id }) => id === "p2",
      ),
    ).toMatchObject({
      pendingAutoExclusion: false,
      returnWindow: null,
    });
  });

  it("detains a player who leaves after team formation, removes the item, and keeps the team seat", () => {
    const source = discussionState(content, "FINAL_EXCLUSION");
    const teamSource: MatchState = {
      ...source,
      escape: {
        ...source.escape,
        inventoryItemIds: source.players.flatMap(({ cards }) =>
          cards.itemId === null ? [] : [cards.itemId],
        ),
        teamPlayerIds: source.players
          .filter(({ participation }) => participation === "ACTIVE")
          .map(({ id }) => id),
      },
      phase: "TEAM_REVEAL",
    };
    const previousTeam = teamSource.escape.teamPlayerIds;
    const detained = accepted(resolveMembershipChange(teamSource, "p3", "LEFT", context()));
    expect(detained.state.players.find(({ id }) => id === "p3")).toMatchObject({
      cards: { itemId: null },
      participation: "DETAINED",
    });
    expect(detained.state.escape.teamPlayerIds).toEqual(previousTeam);
  });

  it("detains a player on the second consecutive miss after team formation", () => {
    const source = discussionState(content, "FINAL_EXCLUSION");
    const teamSource: MatchState = {
      ...source,
      escape: {
        ...source.escape,
        inventoryItemIds: source.players.flatMap(({ cards }) =>
          cards.itemId === null ? [] : [cards.itemId],
        ),
        teamPlayerIds: source.players
          .filter(({ participation }) => participation === "ACTIVE")
          .map(({ id }) => id),
      },
      phase: "TEAM_REVEAL",
    };
    const itemId = teamSource.players.find(({ id }) => id === "p3")?.cards.itemId;
    const first = trackMandatoryAction(
      accepted({
        callbackIntents: [],
        code: "APPLIED",
        events: [],
        jobs: [],
        ok: true,
        outboxIntents: [],
        publicReasons: [],
        state: teamSource,
        usedFacts: [],
      }),
      ["p3"],
      [],
      context(),
    );
    const second = trackMandatoryAction(first, ["p3"], [], context());
    if (!second.ok) throw new Error("Tracking unexpectedly rejected");
    expect(second.state.players.find(({ id }) => id === "p3")).toMatchObject({
      cards: { itemId: null },
      consecutiveMisses: 2,
      participation: "DETAINED",
    });
    if (itemId !== null && itemId !== undefined) {
      expect(second.state.escape.inventoryItemIds).not.toContain(itemId);
    }
    expect(second.events.some(({ type }) => type === "PLAYER_DETAINED")).toBe(true);
  });

  it("decodes pre-T11 snapshots with safe defaults", () => {
    const encoded = encodeMatchState(discussionState(content, "EXCLUSION_1"));
    const legacySnapshot = { ...encoded.snapshot } as Partial<StoredMatchSnapshot>;
    Reflect.deleteProperty(legacySnapshot, "hostExtensionUsed");
    const legacyPlayers = encoded.players.map((storedPlayer) => {
      const publicState = { ...storedPlayer.publicState } as Partial<
        StoredMatchPlayer["publicState"]
      >;
      Reflect.deleteProperty(publicState, "returnWindow");
      return { ...storedPlayer, publicState } as StoredMatchPlayer;
    });
    const decoded = decodeMatchState(legacySnapshot as StoredMatchSnapshot, legacyPlayers);
    expect(decoded.hostExtensionUsed).toBe(false);
    expect(decoded.players.every(({ returnWindow }) => returnWindow === null)).toBe(true);
  });

  it("lets only the host extend the active deadline once by exactly 60 seconds", () => {
    const opened = openVote(content);
    const oldDeadline = opened.state.deadlineAt;
    const forbidden = resolveAction(
      opened.state,
      command(opened.state, "EXTEND_DEADLINE", "p2", {}),
      content,
      context(),
    );
    expect(forbidden).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });
    const extended = apply(opened.state, content, "EXTEND_DEADLINE", "p1", {});
    expect(Date.parse(extended.state.deadlineAt ?? "") - Date.parse(oldDeadline ?? "")).toBe(
      60_000,
    );
    expect(extended.jobs.find(({ type }) => type === "PHASE_DEADLINE")?.runAt).toBe(
      extended.state.deadlineAt,
    );
    expect(
      resolveAction(
        extended.state,
        command(extended.state, "EXTEND_DEADLINE", "p1", {}),
        content,
        context(),
      ),
    ).toMatchObject({ code: "STALE_ACTION", ok: false });
  });

  it.each([6, 7, 8])("forms exactly N-3 team members for %i seats", (seatCount) => {
    let state = openVote(content, "FINAL_EXCLUSION", seatCount).state;
    const active = state.players.filter(({ participation }) => participation === "ACTIVE");
    const target = active[0];
    const fallback = active[1];
    if (target === undefined || fallback === undefined) throw new Error("Missing final candidates");
    for (const voter of active) {
      state = cast(state, content, voter.id, voter.id === target.id ? fallback.id : target.id);
    }
    const formed = deadline(state, content);
    expect(formed.state.phase).toBe("TEAM_REVEAL");
    expect(formed.state.escape.teamPlayerIds).toHaveLength(seatCount - 3);
    expect(formed.state.remainingExclusionSlots).toBe(0);
  });
});
