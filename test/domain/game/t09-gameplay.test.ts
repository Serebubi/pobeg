import { resolve } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import type { GameContentBundle } from "../../../src/application/content/content-bundle.js";
import {
  beginStatusReveal,
  createLobbyState,
  resolveAction,
  resolveDeadline,
  selectLeaderPlayerId,
  type AcceptedResolution,
  type MatchLetterState,
  type MatchState,
  type ResolutionContext,
  type ResolutionResult,
  type ScheduledJobIntent,
  type T09ActionCommand,
} from "../../../src/domain/game/index.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";

const MATCH_ID = "00000000-0000-4000-8000-000000000901";
const BASE_AT = "2026-07-15T12:00:00.000Z";

function uuidFor(ordinal: number): string {
  return `00000000-0000-4000-8000-${String(ordinal).padStart(12, "0")}`;
}

function context(now: string, namespace = 900_000): ResolutionContext {
  return {
    createId: (kind, ordinal) => {
      const offset =
        kind === "EVENT" ? 0 : kind === "JOB" ? 10_000 : kind === "OUTBOX" ? 20_000 : 30_000;
      return uuidFor(namespace + offset + ordinal);
    },
    now,
  };
}

function accepted(result: ResolutionResult): AcceptedResolution {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`Expected APPLIED, received ${result.code}`);
  return result;
}

function dealtState(content: GameContentBundle, snitchPlayerId?: string): MatchState {
  const players = Array.from({ length: 6 }, (_, index) => ({
    id: `p${String(index + 1)}`,
    seat: index + 1,
    userId: `user-${String(index + 1)}`,
  }));
  const lobby = createLobbyState(
    {
      groupChatId: "-1009000000901",
      hostPlayerId: "p1",
      id: MATCH_ID,
      players,
      revealOrder: ["p4", "p2", "p6", "p1", "p5", "p3"],
      scenarioId: content.verticalSlice.scenarioId,
      seed: content.verticalSlice.testOverrides.seed,
    },
    content,
  );
  const slots = new Map(content.verticalSlice.slots.map((slot) => [slot.slotId, slot]));
  const snitch = snitchPlayerId ?? content.verticalSlice.testOverrides.snitchSlotId;
  const dealt: MatchState = {
    ...lobby,
    deadlineAt: "2026-07-15T12:00:45.000Z",
    phase: "PRIVATE_DEAL",
    phaseIteration: 1,
    players: lobby.players.map((player) => {
      const slot = slots.get(player.id);
      if (slot === undefined) throw new Error(`Missing vertical-slice slot ${player.id}`);
      return {
        ...player,
        acknowledgedCards: true,
        cards: {
          conditionId: slot.conditionId,
          itemId: slot.itemId,
          pastId: slot.pastId,
          skillId: slot.skillId,
          statusId: slot.statusId,
          taskId: slot.taskId,
        },
        role: player.id === snitch ? ("SNITCH" as const) : ("PRISONER" as const),
      };
    }),
    status: "ACTIVE",
  };
  return { ...dealt, leaderPlayerId: selectLeaderPlayerId(dealt, content) };
}

function deadline(
  state: MatchState,
  content: GameContentBundle,
  type: ScheduledJobIntent["type"] = "PHASE_DEADLINE",
  now = type === "REVEAL_STEP"
    ? state.nextRevealAt
    : (state.activeSubphase?.deadlineAt ?? state.deadlineAt),
): AcceptedResolution {
  if (state.phase === null || now === null) throw new Error("A deadline requires an active phase");
  return accepted(
    resolveDeadline(
      state,
      { expectedRevision: state.revision, matchId: state.id, phase: state.phase, type },
      content,
      context(now, 910_000 + state.revision * 1_000),
    ),
  );
}

function command(
  state: MatchState,
  type: T09ActionCommand["type"],
  actorId: string,
  payload: Readonly<Record<string, unknown>>,
): T09ActionCommand {
  return {
    actionId: uuidFor(950_000 + state.revision),
    actorId,
    expectedRevision: state.revision,
    issuedAt: BASE_AT,
    matchId: state.id,
    payload,
    type,
  } as T09ActionCommand;
}

function apply<T extends T09ActionCommand["type"]>(
  state: MatchState,
  content: GameContentBundle,
  type: T,
  actorId: string,
  payload: Extract<T09ActionCommand, { type: T }>["payload"],
  now = BASE_AT,
): AcceptedResolution {
  return accepted(
    resolveAction(
      state,
      command(state, type, actorId, payload),
      content,
      context(now, 960_000 + state.revision * 1_000),
    ),
  );
}

function skillDiscussion(content: GameContentBundle): MatchState {
  let result = accepted(beginStatusReveal(dealtState(content), content, context(BASE_AT, 970_000)));
  result = deadline(result.state, content);
  while (result.state.phase === "SKILL_REVEAL") {
    result = deadline(result.state, content, "REVEAL_STEP");
  }
  expect(result.state.phase).toBe("SKILL_DISCUSSION");
  return result.state;
}

function chiefWindow(
  content: GameContentBundle,
  choice: "ALTER" | "DOUBT" | "PASS" = "PASS",
): MatchState {
  const discussion = skillDiscussion(content);
  const interference = deadline(discussion, content).state;
  const snitch = interference.players.find(({ role }) => role === "SNITCH");
  if (snitch === undefined) throw new Error("Expected a snitch");
  const decided = apply(interference, content, "LETTER_INTERFERENCE", snitch.userId, {
    choice,
  }).state;
  return deadline(decided, content).state;
}

describe("T09 reveals, authority, letters, pressure and riot", () => {
  let content: GameContentBundle;

  beforeAll(async () => {
    content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
  });

  it("tracks only mandatory T09 timeouts and resets the counter on the next mandatory response", () => {
    let state = skillDiscussion(content);
    const leader = state.players.find(({ id }) => id === state.leaderPlayerId);
    const target =
      state.players.find(({ id }) => id !== state.leaderPlayerId && id === "p2") ??
      state.players.find(({ id }) => id !== state.leaderPlayerId);
    if (leader === undefined || target === undefined)
      throw new Error("Pressure participants missing");
    state = apply(state, content, "START_PRESSURE", leader.userId, {
      targetPlayerId: target.id,
    }).state;
    state = deadline(state, content, "PRESSURE_DEADLINE").state;
    expect(state.players.find(({ id }) => id === target.id)).toMatchObject({
      consecutiveMisses: 1,
      pendingAutoExclusion: false,
    });

    const riotStarter = state.players.find(
      ({ id, participation }) => participation === "ACTIVE" && id !== target.id,
    );
    if (riotStarter === undefined) throw new Error("Riot starter missing");
    state = apply(state, content, "START_RIOT", riotStarter.userId, {}).state;
    state = deadline(state, content, "RIOT_DISCUSSION_DEADLINE").state;
    state = apply(state, content, "CAST_RIOT_VOTE", target.userId, { vote: "ABSTAIN" }).state;
    expect(state.players.find(({ id }) => id === target.id)?.consecutiveMisses).toBe(0);
  });

  it("marks a second consecutive T09 miss while optional interference silence stays neutral", () => {
    let state = skillDiscussion(content);
    const leader = state.players.find(({ id }) => id === state.leaderPlayerId);
    const target = state.players.find(({ id }) => id !== state.leaderPlayerId);
    if (leader === undefined || target === undefined)
      throw new Error("Pressure participants missing");
    state = {
      ...state,
      players: state.players.map((player) =>
        player.id === target.id ? { ...player, consecutiveMisses: 1 } : player,
      ),
    };
    state = apply(state, content, "START_PRESSURE", leader.userId, {
      targetPlayerId: target.id,
    }).state;
    state = deadline(state, content, "PRESSURE_DEADLINE").state;
    expect(state.players.find(({ id }) => id === target.id)).toMatchObject({
      consecutiveMisses: 2,
      pendingAutoExclusion: true,
    });

    const interference = deadline(skillDiscussion(content), content).state;
    const snitch = interference.players.find(({ role }) => role === "SNITCH");
    if (snitch === undefined) throw new Error("Snitch missing");
    const afterOptionalTimeout = deadline(interference, content).state;
    expect(afterOptionalTimeout.players.find(({ id }) => id === snitch.id)?.consecutiveMisses).toBe(
      0,
    );
  });

  it("publishes a safe status table and reveals each active player once in fixed order every 10 seconds", () => {
    const started = accepted(
      beginStatusReveal(dealtState(content), content, context(BASE_AT, 980_000)),
    );
    expect(started.state.players.every(({ publicReveals }) => publicReveals.status)).toBe(true);
    const statusPayload = JSON.stringify(started.outboxIntents);
    expect(statusPayload).toContain("Статусы");
    expect(statusPayload).not.toContain("SNITCH");
    expect(statusPayload).not.toContain("item_");
    expect(statusPayload).not.toContain("task_");
    expect(statusPayload).not.toContain("role");

    let result = deadline(started.state, content);
    const revealed: string[] = [];
    const occurredAt: string[] = [];
    while (result.state.phase === "SKILL_REVEAL") {
      result = deadline(result.state, content, "REVEAL_STEP");
      const event = result.events.find(({ type }) => type === "REVEAL_PUBLISHED");
      if (event !== undefined) {
        revealed.push(String(event.payload["playerId"]));
        occurredAt.push(event.occurredAt);
      }
    }
    expect(revealed).toEqual(["p4", "p2", "p6", "p1", "p5", "p3"]);
    expect(new Set(revealed).size).toBe(6);
    expect(
      occurredAt
        .slice(1)
        .map((instant, index) => Date.parse(instant) - Date.parse(occurredAt[index] ?? "")),
    ).toEqual([10_000, 10_000, 10_000, 10_000, 10_000]);
    expect(result.state.players.every(({ publicReveals }) => publicReveals.skill)).toBe(true);
    expect(result.state.phase).toBe("SKILL_DISCUSSION");
  });

  it("keeps the public interference window identical and applies every interference variant", () => {
    for (const choice of ["PASS", "ALTER", "DELAY", "DOUBT"] as const) {
      const discussion = skillDiscussion(content);
      const opened = deadline(discussion, content);
      expect(opened.state.phase).toBe("LETTER_1_INTERFERENCE");
      expect(opened.state.deadlineAt).toBe(
        new Date(Date.parse(opened.events[0]?.occurredAt ?? "") + 15_000).toISOString(),
      );
      const publicPayload = JSON.stringify(
        opened.outboxIntents.filter(({ audience }) => audience === "public"),
      );
      expect(publicPayload).toContain("Проверяется канал доставки · 15 секунд");
      expect(publicPayload).not.toContain("SNITCH");

      const snitch = opened.state.players.find(({ role }) => role === "SNITCH");
      if (snitch === undefined) throw new Error("Expected a snitch");
      const decided = apply(opened.state, content, "LETTER_INTERFERENCE", snitch.userId, {
        choice,
      });
      expect(decided.state.deadlineAt).toBe(opened.state.deadlineAt);
      expect(decided.state.usedPowers.includes("LETTER_INTERFERENCE")).toBe(choice !== "PASS");
      const afterWindow = deadline(decided.state, content);
      expect(afterWindow.state.phase).toBe(choice === "DELAY" ? "PAST_REVEAL" : "LETTER_1_CHIEF");
      if (choice === "DELAY") {
        expect(afterWindow.state.letters[0]?.status).toBe("PUBLIC");
      }
    }
  });

  it("applies all four variants to the second letter and preserves intervention after pass", () => {
    const scenario = content.scenarios.scenarios.find(
      ({ id }) => id === content.verticalSlice.scenarioId,
    );
    const first = scenario?.letters[0];
    const second = scenario?.letters[1];
    if (first === undefined || second === undefined) throw new Error("Expected two letters");
    for (const choice of ["PASS", "ALTER", "DELAY", "DOUBT"] as const) {
      const base = dealtState(content);
      const state: MatchState = {
        ...base,
        deadlineAt: "2026-07-15T12:00:15.000Z",
        letters: [
          {
            altered: false,
            chiefDecision: "PUBLISH",
            doubt: false,
            id: first.id,
            interference: "PASS",
            recipientPlayerId: null,
            status: "PUBLIC",
          },
          {
            altered: false,
            chiefDecision: null,
            doubt: false,
            id: second.id,
            interference: null,
            recipientPlayerId: null,
            status: "PENDING",
          },
        ],
        phase: "LETTER_2_INTERFERENCE",
      };
      const snitch = state.players.find(({ role }) => role === "SNITCH");
      if (snitch === undefined) throw new Error("Expected a snitch");
      const decided = apply(state, content, "LETTER_INTERFERENCE", snitch.userId, { choice });
      expect(decided.state.letters[1]?.interference).toBe(choice);
      expect(decided.state.usedPowers.includes("LETTER_INTERFERENCE")).toBe(choice !== "PASS");
      const advanced = deadline(decided.state, content);
      expect(advanced.state.phase).toBe(choice === "DELAY" ? "CONDITION_REVEAL" : "LETTER_2_CHIEF");
    }
  });

  it("supports a snitch chief, forbids self-forwarding, and lets a valid recipient publish a system copy", () => {
    const chief = chiefWindow(content);
    const leader = chief.players.find(({ id }) => id === chief.leaderPlayerId);
    if (leader === undefined) throw new Error("Expected a leader");
    const snitchChief = {
      ...chief,
      players: chief.players.map((player) => ({
        ...player,
        role: player.id === leader.id ? ("SNITCH" as const) : ("PRISONER" as const),
      })),
    };
    expect(snitchChief.players.find(({ id }) => id === snitchChief.leaderPlayerId)?.role).toBe(
      "SNITCH",
    );

    expect(
      resolveAction(
        chief,
        command(chief, "LETTER_CHIEF_DECISION", leader.userId, {
          decision: "FORWARD",
          recipientPlayerId: leader.id,
        }),
        content,
        context(BASE_AT, 990_000),
      ),
    ).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });

    const recipient = chief.players.find(({ id }) => id !== leader.id);
    if (recipient === undefined) throw new Error("Expected a recipient");
    const forwarded = apply(chief, content, "LETTER_CHIEF_DECISION", leader.userId, {
      decision: "FORWARD",
      recipientPlayerId: recipient.id,
    });
    const letter = forwarded.state.letters[0];
    expect(letter).toMatchObject({ recipientPlayerId: recipient.id, status: "PRIVATE" });
    expect(forwarded.outboxIntents.some(({ audience }) => audience === "public")).toBe(false);
    expect(forwarded.callbackIntents).toEqual([
      expect.objectContaining({ actionType: "PUBLISH_LETTER_COPY", actorId: recipient.userId }),
    ]);

    const refreshed = deadline(forwarded.state, content, "REVEAL_STEP");
    expect(refreshed.callbackIntents).toEqual([
      expect.objectContaining({ actionType: "PUBLISH_LETTER_COPY", actorId: recipient.userId }),
    ]);

    const published = apply(refreshed.state, content, "PUBLISH_LETTER_COPY", recipient.userId, {
      letterId: letter?.id ?? "",
    });
    expect(published.state.letters[0]?.status).toBe("PUBLIC");
    expect(published.outboxIntents).toEqual([expect.objectContaining({ audience: "public" })]);
  });

  it("delays on chief timeout and publishes before the first reveal of the next stage", () => {
    const chief = chiefWindow(content, "DOUBT");
    const timedOut = deadline(chief, content);
    expect(timedOut.state.phase).toBe("PAST_REVEAL");
    expect(timedOut.state.letters[0]).toMatchObject({ chiefDecision: "DELAY", status: "PUBLIC" });
    expect(timedOut.events.map(({ type }) => type)).toContain("LETTER_PUBLISHED");
    expect(timedOut.state.players.every(({ publicReveals }) => !publicReveals.past)).toBe(true);
    expect(timedOut.state.nextRevealAt).not.toBeNull();
  });

  it("uses highest status rank for authority, permits a snitch leader, and transfers to the next active rank", () => {
    const ordinary = dealtState(content);
    expect(ordinary.leaderPlayerId).toBe("p1");
    const snitchLeader = dealtState(content, "p1");
    expect(snitchLeader.players.find(({ id }) => id === "p1")?.role).toBe("SNITCH");
    expect(selectLeaderPlayerId(snitchLeader, content)).toBe("p1");
    expect(selectLeaderPlayerId(snitchLeader, content, ["p1"])).toBe("p2");
    const excluded = {
      ...ordinary,
      players: ordinary.players.map((player) =>
        player.id === "p1" ? { ...player, participation: "EXCLUDED" as const } : player,
      ),
    };
    expect(selectLeaderPlayerId(excluded, content)).toBe("p2");
  });

  it("applies pressure once, reveals only an admissible choice, and shifts the main deadline by exactly 30 seconds", () => {
    const discussion = skillDiscussion(content);
    const leader = discussion.players.find(({ id }) => id === discussion.leaderPlayerId);
    const target = discussion.players.find(({ id }) => id !== discussion.leaderPlayerId);
    if (leader === undefined || target === undefined) throw new Error("Expected leader and target");
    const started = apply(discussion, content, "START_PRESSURE", leader.userId, {
      targetPlayerId: target.id,
    });
    expect(
      Date.parse(started.state.deadlineAt ?? "") - Date.parse(discussion.deadlineAt ?? ""),
    ).toBe(30_000);
    expect(started.state.activeSubphase).toMatchObject({
      kind: "PRESSURE",
      targetPlayerId: target.id,
    });
    expect(started.callbackIntents).toHaveLength(2);

    const resolved = apply(started.state, content, "RESOLVE_PRESSURE", target.userId, {
      reveal: "ITEM",
    });
    const updated = resolved.state.players.find(({ id }) => id === target.id);
    expect(updated?.publicReveals).toMatchObject({ item: true, task: false });
    expect(JSON.stringify(resolved.events)).toContain(target.cards.itemId);
    expect(JSON.stringify(resolved.events)).not.toContain(target.cards.taskId);
    expect(
      resolveAction(
        resolved.state,
        command(resolved.state, "START_PRESSURE", leader.userId, { targetPlayerId: target.id }),
        content,
        context(BASE_AT, 991_000),
      ),
    ).toMatchObject({ code: "STALE_ACTION", ok: false });
  });

  it("makes pressure timeout deterministic and records the automatic reason", () => {
    const discussion = skillDiscussion(content);
    const leader = discussion.players.find(({ id }) => id === discussion.leaderPlayerId);
    const target = discussion.players.find(({ id }) => id !== discussion.leaderPlayerId);
    if (leader === undefined || target === undefined) throw new Error("Expected leader and target");
    const started = apply(discussion, content, "START_PRESSURE", leader.userId, {
      targetPlayerId: target.id,
    }).state;
    const first = deadline(started, content, "PRESSURE_DEADLINE");
    const repeated = deadline(started, content, "PRESSURE_DEADLINE");
    expect(first.state.players).toEqual(repeated.state.players);
    expect(first.events[0]?.payload["reason"]).toBe("AUTO_TIMEOUT");
  });

  it.each([
    [4, true],
    [3, false],
  ] as const)("resolves a six-player riot with %i yes votes (success=%s)", (yesVotes, succeeds) => {
    const discussion = { ...skillDiscussion(content), usedPowers: ["PRESSURE"] };
    const initiator = discussion.players[1];
    if (initiator === undefined) throw new Error("Expected an initiator");
    const started = apply(discussion, content, "START_RIOT", initiator.userId, {});
    expect(
      Date.parse(started.state.deadlineAt ?? "") - Date.parse(discussion.deadlineAt ?? ""),
    ).toBe(75_000);
    let current = deadline(started.state, content, "RIOT_DISCUSSION_DEADLINE").state;
    for (const [index, player] of current.players.entries()) {
      const vote = index < yesVotes ? "YES" : index === yesVotes ? "ABSTAIN" : "NO";
      current = apply(current, content, "CAST_RIOT_VOTE", player.userId, { vote }).state;
    }
    const riot = current.votes.at(-1);
    expect(riot?.status).toBe("RESOLVED");
    expect(current.usedPowers.filter((power) => power === "RIOT")).toHaveLength(1);
    expect(current.leaderPlayerId).toBe(succeeds ? "p2" : "p1");
    expect(current.players.find(({ id }) => id === "p1")?.participation).toBe("ACTIVE");
  });

  it("rejects foreign, expired-equivalent stale, and wrong-revision actions without secrets or side effects", () => {
    const discussion = skillDiscussion(content);
    const leader = discussion.players.find(({ id }) => id === discussion.leaderPlayerId);
    const target = discussion.players.find(({ id }) => id !== discussion.leaderPlayerId);
    if (leader === undefined || target === undefined) throw new Error("Expected leader and target");
    const foreign = resolveAction(
      discussion,
      command(discussion, "START_PRESSURE", target.userId, { targetPlayerId: leader.id }),
      content,
      context(BASE_AT, 992_000),
    );
    expect(foreign).toMatchObject({
      code: "FORBIDDEN_ACTION",
      events: [],
      ok: false,
      outboxIntents: [],
    });
    expect(foreign.state).toBe(discussion);

    const staleCommand = {
      ...command(discussion, "START_PRESSURE", leader.userId, { targetPlayerId: target.id }),
      expectedRevision: discussion.revision - 1,
    };
    const stale = resolveAction(discussion, staleCommand, content, context(BASE_AT, 993_000));
    expect(stale).toMatchObject({ code: "STALE_ACTION", events: [], ok: false, outboxIntents: [] });
    expect(stale.state).toBe(discussion);
  });

  it("publishes a delayed letter immediately when a successful riot removes the chief's authority", () => {
    const base = { ...skillDiscussion(content), usedPowers: ["PRESSURE"] };
    const scenarioLetter = content.scenarios.scenarios.find(({ id }) => id === base.scenarioId)
      ?.letters[0];
    if (scenarioLetter === undefined) throw new Error("Expected a letter");
    const delayed: MatchLetterState = {
      altered: false,
      chiefDecision: "DELAY",
      doubt: false,
      id: scenarioLetter.id,
      interference: "PASS",
      recipientPlayerId: null,
      status: "DELAYED",
    };
    const withLetter = { ...base, letters: [delayed] };
    const initiator = withLetter.players[1];
    if (initiator === undefined) throw new Error("Expected an initiator");
    let current = apply(withLetter, content, "START_RIOT", initiator.userId, {}).state;
    current = deadline(current, content, "RIOT_DISCUSSION_DEADLINE").state;
    for (const [index, player] of current.players.entries()) {
      current = apply(current, content, "CAST_RIOT_VOTE", player.userId, {
        vote: index < 4 ? "YES" : "NO",
      }).state;
    }
    expect(current.letters[0]?.status).toBe("PUBLIC");
  });
});
