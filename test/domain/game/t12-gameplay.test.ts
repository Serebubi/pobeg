import { resolve } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import type { GameContentBundle } from "../../../src/application/content/content-bundle.js";
import {
  appendT12Lifecycle,
  createLobbyState,
  normalizePenaltyRoom,
  resolveAction,
  selectLeaderPlayerId,
  winningPenaltyProposal,
  type AcceptedResolution,
  type MatchState,
  type ResolutionContext,
  type ResolutionResult,
  type T12ActionCommand,
} from "../../../src/domain/game/index.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";
import {
  decodeMatchState,
  encodeMatchState,
  type StoredMatchPlayer,
  type StoredMatchSnapshot,
} from "../../../src/infrastructure/database/match-snapshot-codec.js";

const MATCH_ID = "00000000-0000-4000-8000-000000001212";
const NOW = "2026-07-15T20:00:00.000Z";

function uuidFor(value: number): string {
  return `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
}

function context(now = NOW, namespace = 1_212_000): ResolutionContext {
  return {
    createId: (_kind, ordinal) => uuidFor(namespace + ordinal),
    now,
  };
}

function accepted(result: ResolutionResult): AcceptedResolution {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`Expected accepted result, got ${result.code}`);
  return result;
}

function penaltyState(content: GameContentBundle, excludedCount = 2): MatchState {
  const inputs = Array.from({ length: 6 }, (_, index) => ({
    id: `p${String(index + 1)}`,
    seat: index + 1,
    userId: `u${String(index + 1)}`,
  }));
  const lobby = createLobbyState(
    {
      groupChatId: "-1001212",
      hostPlayerId: "p1",
      id: MATCH_ID,
      players: inputs,
      revealOrder: inputs.map(({ id }) => id),
      scenarioId: content.verticalSlice.scenarioId,
      seed: content.verticalSlice.testOverrides.seed,
    },
    content,
  );
  const state: MatchState = {
    ...lobby,
    deadlineAt: "2026-07-15T20:01:15.000Z",
    penaltyRoom: {
      inputModes: {},
      letterCycles: [],
      observerInvites: [],
      playerIds: inputs.slice(0, excludedCount).map(({ id }) => id),
      relayAcceptedAt: {},
      relayOpen: true,
      replyDeliveredPhaseKeys: [],
    },
    phase: "CONDITION_DISCUSSION",
    phaseIteration: 1,
    players: lobby.players.map((player, index) => ({
      ...player,
      acknowledgedCards: true,
      cards: {
        conditionId: content.cards.conditions[index]?.id ?? null,
        itemId: content.cards.items[index]?.id ?? null,
        pastId: content.cards.pasts[index]?.id ?? null,
        skillId: content.cards.skills[index]?.id ?? null,
        statusId: content.cards.statuses[index]?.id ?? null,
        taskId: content.cards.tasks[index]?.id ?? null,
      },
      displayName: index === 0 ? "<Первый & опасный>" : `T12 Player ${String(index + 1)}`,
      participation: index < excludedCount ? ("EXCLUDED" as const) : ("ACTIVE" as const),
      role: index === 5 ? ("SNITCH" as const) : ("PRISONER" as const),
    })),
    remainingExclusionSlots: 3 - excludedCount,
    status: "ACTIVE",
  };
  return { ...state, leaderPlayerId: selectLeaderPlayerId(state, content) };
}

function command<T extends T12ActionCommand["type"]>(
  state: MatchState,
  type: T,
  playerId: string,
  payload: Extract<T12ActionCommand, { type: T }>["payload"],
): Extract<T12ActionCommand, { type: T }> {
  const player = state.players.find(({ id }) => id === playerId);
  if (player === undefined) throw new Error(`Unknown player ${playerId}`);
  return {
    actionId: uuidFor(2_000_000 + state.revision),
    actorId: player.userId,
    expectedRevision: state.revision,
    issuedAt: NOW,
    matchId: state.id,
    payload,
    type,
  } as Extract<T12ActionCommand, { type: T }>;
}

function apply<T extends T12ActionCommand["type"]>(
  state: MatchState,
  content: GameContentBundle,
  type: T,
  playerId: string,
  payload: Extract<T12ActionCommand, { type: T }>["payload"],
  now = NOW,
): AcceptedResolution {
  return accepted(
    resolveAction(
      state,
      command(state, type, playerId, payload as never),
      content,
      context(now, 3_000_000 + state.revision * 10_000),
    ),
  );
}

function enter(state: MatchState, content: GameContentBundle, playerId: string): MatchState {
  return apply(state, content, "ENTER_PENALTY_RELAY", playerId, {}).state;
}

function propose(
  state: MatchState,
  content: GameContentBundle,
  playerId: string,
  text: string,
): MatchState {
  const composing = apply(state, content, "START_PENALTY_PROPOSAL", playerId, {}).state;
  return apply(composing, content, "PROPOSE_PENALTY_LETTER", playerId, { text }).state;
}

describe("T12 penalty room", () => {
  let content: GameContentBundle;

  beforeAll(async () => {
    content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
  });

  it("requires explicit relay entry, supports exit, and never treats an ordinary active player as a participant", () => {
    const source = penaltyState(content);
    expect(
      resolveAction(
        source,
        command(source, "SEND_PENALTY_RELAY", "p1", { text: "не должно уйти" }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });
    const entered = apply(source, content, "ENTER_PENALTY_RELAY", "p1", {});
    expect(normalizePenaltyRoom(entered.state.penaltyRoom).inputModes["p1"]).toBe("RELAY");
    const exited = apply(entered.state, content, "EXIT_PENALTY_RELAY", "p1", {});
    expect(normalizePenaltyRoom(exited.state.penaltyRoom).inputModes["p1"]).toBeUndefined();
    expect(
      resolveAction(source, command(source, "ENTER_PENALTY_RELAY", "p3", {}), content, context()),
    ).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });
  });

  it("relays signed escaped text only to the other excluded participants", () => {
    const state = enter(penaltyState(content, 3), content, "p1");
    const sent = apply(state, content, "SEND_PENALTY_RELAY", "p1", {
      text: "<b>не разметка</b> & проверка",
    });
    const deliveries = sent.outboxIntents.filter(({ dedupeKey }) => dedupeKey.includes(":relay:"));
    expect(deliveries.map(({ audience }) => audience).sort()).toEqual(["player:p2", "player:p3"]);
    expect(JSON.stringify(deliveries)).toContain("&lt;b&gt;не разметка&lt;/b&gt;");
    expect(JSON.stringify(deliveries)).toContain("&lt;Первый &amp; опасный&gt;");
    expect(JSON.stringify(deliveries)).not.toContain("player:p4");
  });

  it("accepts 1000 characters, rejects 1001, and keeps the 5/10-second rate limit in state", () => {
    let state = enter(penaltyState(content), content, "p1");
    expect(apply(state, content, "SEND_PENALTY_RELAY", "p1", { text: "я".repeat(1_000) }).ok).toBe(
      true,
    );
    expect(
      resolveAction(
        state,
        command(state, "SEND_PENALTY_RELAY", "p1", { text: "я".repeat(1_001) }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "INVALID_ACTION", ok: false });

    for (let index = 0; index < 5; index += 1) {
      state = apply(
        state,
        content,
        "SEND_PENALTY_RELAY",
        "p1",
        { text: `m${String(index)}` },
        new Date(Date.parse(NOW) + index * 1_000).toISOString(),
      ).state;
    }
    expect(
      resolveAction(
        state,
        command(state, "SEND_PENALTY_RELAY", "p1", { text: "sixth" }),
        content,
        context(new Date(Date.parse(NOW) + 5_000).toISOString()),
      ),
    ).toMatchObject({ code: "INVALID_ACTION", ok: false });
    expect(
      apply(
        state,
        content,
        "SEND_PENALTY_RELAY",
        "p1",
        { text: "after boundary" },
        new Date(Date.parse(NOW) + 10_001).toISOString(),
      ).ok,
    ).toBe(true);
  });

  it("accepts a 300-character proposal, rejects 301, and allows one proposal per author", () => {
    let state = penaltyState(content);
    state = apply(state, content, "START_PENALTY_PROPOSAL", "p1", {}).state;
    state = apply(state, content, "PROPOSE_PENALTY_LETTER", "p1", {
      text: "а".repeat(300),
    }).state;
    expect(normalizePenaltyRoom(state.penaltyRoom).letterCycles[0]?.proposals).toHaveLength(1);
    expect(
      resolveAction(state, command(state, "START_PENALTY_PROPOSAL", "p1", {}), content, context()),
    ).toMatchObject({ code: "STALE_ACTION", ok: false });

    const composing = apply(state, content, "START_PENALTY_PROPOSAL", "p2", {}).state;
    expect(
      resolveAction(
        composing,
        command(composing, "PROPOSE_PENALTY_LETTER", "p2", {
          text: "б".repeat(301),
        }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "INVALID_ACTION", ok: false });
  });

  it("uses relative majority, abstention, status, and stable seat order for proposal ties", () => {
    let state = propose(penaltyState(content, 3), content, "p1", "вариант один");
    state = propose(state, content, "p2", "вариант два");
    const cycle = normalizePenaltyRoom(state.penaltyRoom).letterCycles[0];
    if (cycle === undefined) throw new Error("Missing cycle");
    expect(winningPenaltyProposal(state, cycle, content)?.authorPlayerId).toBe("p2");

    const firstId = cycle.proposals.find(({ authorPlayerId }) => authorPlayerId === "p1")?.id;
    const secondId = cycle.proposals.find(({ authorPlayerId }) => authorPlayerId === "p2")?.id;
    if (firstId === undefined || secondId === undefined) throw new Error("Missing proposals");
    state = apply(state, content, "VOTE_PENALTY_LETTER", "p1", {
      proposalId: firstId,
    }).state;
    state = apply(state, content, "VOTE_PENALTY_LETTER", "p2", {
      proposalId: firstId,
    }).state;
    const majorityCycle = normalizePenaltyRoom(state.penaltyRoom).letterCycles[0];
    if (majorityCycle === undefined) throw new Error("Missing majority cycle");
    expect(winningPenaltyProposal(state, majorityCycle, content)?.id).toBe(firstId);

    const sameStatus: MatchState = {
      ...state,
      players: state.players.map((player) =>
        player.id === "p2"
          ? {
              ...player,
              cards: { ...player.cards, statusId: state.players[0]?.cards.statusId ?? null },
            }
          : player,
      ),
      penaltyRoom: {
        ...state.penaltyRoom,
        letterCycles: [{ ...majorityCycle, ballots: { p1: firstId, p2: secondId } }],
      },
    };
    const tied = normalizePenaltyRoom(sameStatus.penaltyRoom).letterCycles[0];
    if (tied === undefined) throw new Error("Missing tied cycle");
    expect(winningPenaltyProposal(sameStatus, tied, content)?.authorPlayerId).toBe("p1");
  });

  it("publishes signed or anonymous winner exactly once without leaking anonymous authorship", () => {
    let state = propose(penaltyState(content), content, "p1", "секретный авторский текст");
    const signed = apply(state, content, "PUBLISH_PENALTY_LETTER", "p1", {
      attribution: "SIGNED",
    });
    expect(
      JSON.stringify(signed.outboxIntents.filter(({ audience }) => audience === "public")),
    ).toContain("&lt;Первый &amp; опасный&gt;");
    expect(
      resolveAction(
        signed.state,
        command(signed.state, "PUBLISH_PENALTY_LETTER", "p1", {
          attribution: "ANONYMOUS",
        }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "STALE_ACTION", ok: false });

    state = propose(penaltyState(content), content, "p1", "анонимный текст");
    const anonymous = apply(state, content, "PUBLISH_PENALTY_LETTER", "p1", {
      attribution: "ANONYMOUS",
    });
    const publicMaterial = JSON.stringify({
      events: anonymous.events.filter(({ audience }) => audience === "public"),
      outbox: anonymous.outboxIntents.filter(({ audience }) => audience === "public"),
    });
    expect(publicMaterial).toContain("анонимный текст");
    expect(publicMaterial).not.toContain("p1");
    expect(publicMaterial).not.toContain("Первый");
  });

  it("lets only the current Chief publish one reply and chains penalty delivery after public send", () => {
    let state = penaltyState(content);
    const leader = state.leaderPlayerId;
    if (leader === null) throw new Error("Missing leader");
    const formerLeader = state.players.find(({ id }) => id === leader);
    if (formerLeader === undefined) throw new Error("Missing leader player");
    state = apply(state, content, "START_PENALTY_REPLY", leader, {}).state;
    const sent = apply(state, content, "SEND_PENALTY_REPLY", leader, { text: "Ответ камеры" });
    const publicReply = sent.outboxIntents.find(({ payload }) =>
      JSON.stringify(payload).includes("PENALTY_REPLY_PUBLIC"),
    );
    expect(publicReply).toMatchObject({ audience: "public", type: "sendMessage" });
    expect(
      sent.outboxIntents.filter(
        ({ audience, payload }) =>
          audience.startsWith("player:") && JSON.stringify(payload).includes("Ответ камеры"),
      ),
    ).toHaveLength(0);
    expect(
      resolveAction(
        sent.state,
        command(sent.state, "START_PENALTY_REPLY", leader, {}),
        content,
        context(),
      ),
    ).toMatchObject({ ok: false });
    const outsider = state.players.find(
      ({ participation, id }) => participation === "ACTIVE" && id !== leader,
    );
    if (outsider === undefined) throw new Error("Missing outsider");
    expect(
      resolveAction(
        state,
        command(state, "START_PENALTY_REPLY", outsider.id, {}),
        content,
        context(),
      ),
    ).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });
  });

  it("closes relay and both letter directions atomically at TEAM_REVEAL while preserving N-3", () => {
    const previous = {
      ...penaltyState(content),
      phase: "FINAL_EXCLUSION" as const,
      penaltyRoom: {
        ...penaltyState(content).penaltyRoom,
        inputModes: { p1: "RELAY" as const, p2: "RELAY" as const },
      },
    };
    const nextPlayers = previous.players.map((player) =>
      player.id === "p3" ? { ...player, participation: "EXCLUDED" as const } : player,
    );
    const baseResolution: AcceptedResolution = {
      callbackIntents: [],
      code: "APPLIED",
      events: [],
      jobs: [],
      ok: true,
      outboxIntents: [],
      publicReasons: ["TEAM_FORMED"],
      state: {
        ...previous,
        deadlineAt: "2026-07-15T20:00:30.000Z",
        escape: { ...previous.escape, teamPlayerIds: ["p4", "p5", "p6"] },
        penaltyRoom: { ...previous.penaltyRoom, playerIds: ["p1", "p2", "p3"] },
        phase: "TEAM_REVEAL",
        players: nextPlayers,
        remainingExclusionSlots: 0,
        revision: previous.revision + 1,
      },
      usedFacts: [],
    };
    const closed = accepted(
      appendT12Lifecycle(previous, baseResolution, content, context(NOW, 8_000_000)),
    );
    const room = normalizePenaltyRoom(closed.state.penaltyRoom);
    expect(room.relayOpen).toBe(false);
    expect(room.inputModes).toEqual({});
    expect(room.observerInvites).toHaveLength(3);
    expect(closed.state.escape.teamPlayerIds).toEqual(["p4", "p5", "p6"]);
    expect(closed.outboxIntents.filter(({ type }) => type === "banChatMember")).toHaveLength(1);
    expect(closed.outboxIntents.filter(({ type }) => type === "unbanChatMember")).toHaveLength(2);
    expect(JSON.stringify(closed.outboxIntents)).toContain("OBSERVER_UNBAN");
  });

  it("keeps proposal text and anonymous author out of the public snapshot and restores it from secrets", () => {
    const state = propose(penaltyState(content), content, "p1", "private-proposal-1212");
    const encoded = encodeMatchState(state);
    expect(JSON.stringify(encoded.snapshot)).not.toContain("private-proposal-1212");
    expect(JSON.stringify(encoded.snapshot)).not.toContain('"authorPlayerId"');
    expect(JSON.stringify(encoded.players)).toContain("private-proposal-1212");
    const storedPlayers: readonly StoredMatchPlayer[] = encoded.players;
    const decoded = decodeMatchState(encoded.snapshot, storedPlayers);
    expect(JSON.stringify(decoded.penaltyRoom.letterCycles)).toContain("private-proposal-1212");

    const legacy = {
      ...encoded.snapshot,
      penaltyRoom: { playerIds: ["p1", "p2"], relayOpen: true },
    } as StoredMatchSnapshot;
    const restoredLegacy = decodeMatchState(legacy, storedPlayers);
    expect(normalizePenaltyRoom(restoredLegacy.penaltyRoom)).toMatchObject({
      inputModes: {},
      letterCycles: [],
      observerInvites: [],
      relayAcceptedAt: {},
      replyDeliveredPhaseKeys: [],
    });
  });
});
