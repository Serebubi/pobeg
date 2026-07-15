import { resolve } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import type { GameContentBundle } from "../../../src/application/content/content-bundle.js";
import {
  createLobbyState,
  resolveAction,
  resolveDeadline,
  selectLeaderPlayerId,
  type AcceptedResolution,
  type MatchState,
  type ResolutionContext,
  type T10ActionCommand,
} from "../../../src/domain/game/index.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";

const MATCH_ID = "00000000-0000-4000-8000-000000001010";
const NOW = "2026-07-15T16:00:00.000Z";

function uuidFor(value: number): string {
  return `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
}

function context(now = NOW, namespace = 1_010_000): ResolutionContext {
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

function accepted(result: ReturnType<typeof resolveAction>): AcceptedResolution {
  if (!result.ok) throw new Error(`Expected APPLIED, received ${result.code}`);
  return result;
}

function dealtState(content: GameContentBundle): MatchState {
  const lobby = createLobbyState(
    {
      groupChatId: "-1001010",
      hostPlayerId: "p1",
      id: MATCH_ID,
      players: Array.from({ length: 6 }, (_, index) => ({
        id: `p${String(index + 1)}`,
        seat: index + 1,
        userId: `u${String(index + 1)}`,
      })),
      revealOrder: ["p1", "p2", "p3", "p4", "p5", "p6"],
      scenarioId: content.verticalSlice.scenarioId,
      seed: content.verticalSlice.testOverrides.seed,
    },
    content,
  );
  const slots = new Map(content.verticalSlice.slots.map((slot) => [slot.slotId, slot]));
  const dealt: MatchState = {
    ...lobby,
    deadlineAt: "2026-07-15T16:01:15.000Z",
    phase: "SKILL_DISCUSSION",
    phaseIteration: 1,
    players: lobby.players.map((player) => {
      const slot = slots.get(player.id);
      if (slot === undefined) throw new Error(`Missing slot ${player.id}`);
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
        role:
          player.id === content.verticalSlice.testOverrides.snitchSlotId
            ? ("SNITCH" as const)
            : ("PRISONER" as const),
      };
    }),
    status: "ACTIVE",
  };
  return { ...dealt, leaderPlayerId: selectLeaderPlayerId(dealt, content) };
}

function command<T extends T10ActionCommand["type"]>(
  state: MatchState,
  type: T,
  actorId: string,
  payload: Extract<T10ActionCommand, { type: T }>["payload"],
  ordinal = state.revision,
): Extract<T10ActionCommand, { type: T }> {
  return {
    actionId: uuidFor(1_900_000 + ordinal),
    actorId,
    expectedRevision: state.revision,
    issuedAt: NOW,
    matchId: state.id,
    payload,
    type,
  } as Extract<T10ActionCommand, { type: T }>;
}

function apply<T extends T10ActionCommand["type"]>(
  state: MatchState,
  content: GameContentBundle,
  type: T,
  actorId: string,
  payload: Extract<T10ActionCommand, { type: T }>["payload"],
): AcceptedResolution {
  return accepted(
    resolveAction(state, command(state, type, actorId, payload as never), content, context()),
  );
}

function itemId(state: MatchState, playerId: string): string {
  const value = state.players.find(({ id }) => id === playerId)?.cards.itemId;
  if (value === null || value === undefined) throw new Error(`Missing item for ${playerId}`);
  return value;
}

function anotherItem(content: GameContentBundle, excluded: string): string {
  const value = content.cards.items.find(({ id }) => id !== excluded)?.id;
  if (value === undefined) throw new Error("Expected a second catalog item");
  return value;
}

function offerAndConfirm(
  state: MatchState,
  content: GameContentBundle,
  initiatorPromise: string,
  partnerPromise: string,
): MatchState {
  const offered = apply(state, content, "OFFER_DEAL", "u1", {
    partnerPlayerId: "p2",
    promisedItemId: initiatorPromise,
  });
  const deal = offered.state.deals.at(-1);
  if (deal === undefined) throw new Error("Deal was not created");
  return apply(offered.state, content, "CONFIRM_DEAL", "u2", {
    dealId: deal.id,
    promisedItemId: partnerPromise,
  }).state;
}

function deadline(state: MatchState, content: GameContentBundle): AcceptedResolution {
  const result = resolveDeadline(
    state,
    {
      expectedRevision: state.revision,
      matchId: state.id,
      phase: state.phase ?? "DEBRIEF",
      type: "PHASE_DEADLINE",
    },
    content,
    context(state.deadlineAt ?? NOW, 1_500_000 + state.revision * 10_000),
  );
  if (!result.ok) throw new Error(`Deadline failed with ${result.code}`);
  return result;
}

describe("T10 item shows and formal deals", () => {
  let content: GameContentBundle;

  beforeAll(async () => {
    content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
  });

  it("shows the exact item privately without changing ownership or leaking content publicly", () => {
    const state = dealtState(content);
    const ownerItem = itemId(state, "p1");
    const result = apply(state, content, "SHOW_ITEM", "u1", { recipientPlayerId: "p2" });

    expect(itemId(result.state, "p1")).toBe(ownerItem);
    expect(result.events).toEqual([
      expect.objectContaining({
        actorPlayerId: "p1",
        audience: "system",
        payload: { recipientPlayerId: "p2" },
        targetPlayerId: "p2",
        type: "ITEM_SHOWN",
      }),
    ]);
    const privatePayload = JSON.stringify(
      result.outboxIntents.filter(({ audience }) => audience === "player:p2"),
    );
    const publicPayload = JSON.stringify(
      result.outboxIntents.filter(({ audience }) => audience === "public"),
    );
    expect(privatePayload).toContain(content.cards.items.find(({ id }) => id === ownerItem)?.title);
    expect(privatePayload).toContain("Использование:");
    expect(publicPayload).not.toContain(ownerItem);
    expect(JSON.stringify(result.events)).not.toContain(ownerItem);
  });

  it("enforces one show per reveal stage and resets the limit at the next reveal stage", () => {
    const state = dealtState(content);
    const shown = apply(state, content, "SHOW_ITEM", "u1", { recipientPlayerId: "p2" }).state;
    expect(
      resolveAction(
        shown,
        command(shown, "SHOW_ITEM", "u1", { recipientPlayerId: "p3" }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });

    const nextStage: MatchState = {
      ...shown,
      deadlineAt: "2026-07-15T16:03:00.000Z",
      phase: "PAST_DISCUSSION",
      revision: shown.revision + 1,
    };
    expect(
      resolveAction(
        nextStage,
        command(nextStage, "SHOW_ITEM", "u1", { recipientPlayerId: "p3" }),
        content,
        context(),
      ).ok,
    ).toBe(true);
  });

  it("rejects shows outside allowed phases, by inactive owners, and to invalid recipients", () => {
    const state = dealtState(content);
    const wrongPhase = { ...state, phase: "FINAL_DISCUSSION" as const };
    expect(
      resolveAction(
        wrongPhase,
        command(wrongPhase, "SHOW_ITEM", "u1", { recipientPlayerId: "p2" }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "STALE_ACTION", ok: false });

    const inactive = {
      ...state,
      players: state.players.map((player) =>
        player.id === "p1" ? { ...player, participation: "EXCLUDED" as const } : player,
      ),
    };
    expect(
      resolveAction(
        inactive,
        command(inactive, "SHOW_ITEM", "u1", { recipientPlayerId: "p2" }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });
    expect(
      resolveAction(
        state,
        command(state, "SHOW_ITEM", "u1", { recipientPlayerId: "p1" }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });
  });

  it("keeps an offer private, preserves the discussion deadline, and expires it without publication", () => {
    const state = dealtState(content);
    const offered = apply(state, content, "OFFER_DEAL", "u1", {
      partnerPlayerId: "p2",
      promisedItemId: content.cards.items[0]?.id ?? "",
    });
    expect(offered.state.deadlineAt).toBe(state.deadlineAt);
    expect(offered.state.deals[0]?.status).toBe("PROPOSED");
    expect(offered.events[0]?.audience).toBe("player:p2");
    expect(offered.outboxIntents.some(({ audience }) => audience === "public")).toBe(false);

    const resolved = deadline(offered.state, content);
    expect(resolved.state.deals[0]?.status).toBe("EXPIRED");
    expect(resolved.events.some(({ type }) => type === "DEAL_EXPIRED")).toBe(true);
    const publicPayload = JSON.stringify(
      resolved.outboxIntents.filter(({ audience }) => audience === "public"),
    );
    expect(publicPayload).not.toContain("Формальная сделка");
    expect(publicPayload).not.toContain(offered.state.deals[0]?.initiatorPromisedItemId);
  });

  it("rejects self-deals, unknown catalog IDs, wrong actors, stale revisions, and callback replay", () => {
    const state = dealtState(content);
    expect(
      resolveAction(
        state,
        command(state, "OFFER_DEAL", "u1", {
          partnerPlayerId: "p1",
          promisedItemId: content.cards.items[0]?.id ?? "",
        }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });
    expect(
      resolveAction(
        state,
        command(state, "OFFER_DEAL", "u1", {
          partnerPlayerId: "p2",
          promisedItemId: "item_unknown",
        }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "INVALID_ACTION", ok: false });

    const offered = apply(state, content, "OFFER_DEAL", "u1", {
      partnerPlayerId: "p2",
      promisedItemId: content.cards.items[0]?.id ?? "",
    });
    const dealId = offered.state.deals[0]?.id ?? "";
    expect(
      resolveAction(
        offered.state,
        command(offered.state, "CONFIRM_DEAL", "u3", {
          dealId,
          promisedItemId: content.cards.items[1]?.id ?? "",
        }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });

    const confirm = command(offered.state, "CONFIRM_DEAL", "u2", {
      dealId,
      promisedItemId: content.cards.items[1]?.id ?? "",
    });
    const confirmed = accepted(resolveAction(offered.state, confirm, content, context()));
    expect(resolveAction(confirmed.state, confirm, content, context())).toMatchObject({
      code: "STALE_ACTION",
      ok: false,
    });
  });

  it("publishes only after double confirmation and transactionally reserves both players", () => {
    const state = dealtState(content);
    const p1Item = itemId(state, "p1");
    const p2Item = itemId(state, "p2");
    const confirmed = offerAndConfirm(state, content, p1Item, p2Item);
    expect(confirmed.deals[0]).toMatchObject({
      confirmedByPlayerIds: ["p1", "p2"],
      status: "CONFIRMED",
    });
    expect(confirmed.players.find(({ id }) => id === "p1")?.dealStatus).toBe("CONFIRMED");
    expect(confirmed.players.find(({ id }) => id === "p2")?.dealStatus).toBe("CONFIRMED");

    expect(
      resolveAction(
        confirmed,
        command(confirmed, "OFFER_DEAL", "u1", {
          partnerPlayerId: "p3",
          promisedItemId: p1Item,
        }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });
    expect(
      resolveAction(
        confirmed,
        command(confirmed, "OFFER_DEAL", "u3", {
          partnerPlayerId: "p2",
          promisedItemId: itemId(confirmed, "p3"),
        }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });
  });

  it.each([
    [true, true, "SWAPPED"],
    [true, false, "CANCELLED"],
    [false, true, "CANCELLED"],
    [false, false, "CANCELLED"],
  ] as const)(
    "resolves promises truthfully=%s/%s as %s with exact ownership and sanctions",
    (initiatorTruthful, partnerTruthful, expectedResolution) => {
      const state = dealtState(content);
      const originalP1 = itemId(state, "p1");
      const originalP2 = itemId(state, "p2");
      const initiatorPromise = initiatorTruthful ? originalP1 : anotherItem(content, originalP1);
      const partnerPromise = partnerTruthful ? originalP2 : anotherItem(content, originalP2);
      const confirmed = offerAndConfirm(state, content, initiatorPromise, partnerPromise);
      const result = deadline(confirmed, content);
      const deal = result.state.deals[0];
      expect(deal).toMatchObject({
        initiatorActualItemId: originalP1,
        initiatorTruthful,
        partnerActualItemId: originalP2,
        partnerTruthful,
        resolution: expectedResolution,
        status: "RESOLVED",
      });
      expect(itemId(result.state, "p1")).toBe(
        expectedResolution === "SWAPPED" ? originalP2 : originalP1,
      );
      expect(itemId(result.state, "p2")).toBe(
        expectedResolution === "SWAPPED" ? originalP1 : originalP2,
      );
      expect(result.state.players.find(({ id }) => id === "p1")?.dealBreaker).toBe(
        !initiatorTruthful,
      );
      expect(result.state.players.find(({ id }) => id === "p2")?.dealBreaker).toBe(
        !partnerTruthful,
      );
      expect(result.state.players.find(({ id }) => id === "p1")?.publicReveals.item).toBe(
        !initiatorTruthful,
      );
      expect(result.state.players.find(({ id }) => id === "p2")?.publicReveals.item).toBe(
        !partnerTruthful,
      );
      expect(result.events.find(({ type }) => type === "DEAL_RESOLVED")?.payload).toMatchObject({
        initiatorActualItemId: originalP1,
        initiatorTruthful,
        partnerActualItemId: originalP2,
        partnerTruthful,
      });
    },
  );

  it("permanently blocks a deal breaker as initiator and as recipient", () => {
    const state = dealtState(content);
    const falsePromise = anotherItem(content, itemId(state, "p1"));
    const resolved = deadline(
      offerAndConfirm(state, content, falsePromise, itemId(state, "p2")),
      content,
    ).state;
    const nextStage: MatchState = {
      ...resolved,
      deadlineAt: "2026-07-15T16:04:00.000Z",
      phase: "PAST_DISCUSSION",
      revision: resolved.revision + 1,
    };
    expect(
      resolveAction(
        nextStage,
        command(nextStage, "OFFER_DEAL", "u1", {
          partnerPlayerId: "p3",
          promisedItemId: itemId(nextStage, "p1"),
        }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });
    expect(
      resolveAction(
        nextStage,
        command(nextStage, "OFFER_DEAL", "u3", {
          partnerPlayerId: "p1",
          promisedItemId: itemId(nextStage, "p3"),
        }),
        content,
        context(),
      ),
    ).toMatchObject({ code: "FORBIDDEN_ACTION", ok: false });
  });

  it("checks ownership at resolution, keeps the normative deadline, and makes stale deadline replay inert", () => {
    const state = dealtState(content);
    const originalP1 = itemId(state, "p1");
    const originalP2 = itemId(state, "p2");
    const confirmed = offerAndConfirm(state, content, originalP1, originalP2);
    expect(confirmed.deadlineAt).toBe(state.deadlineAt);
    const changedOwnership: MatchState = {
      ...confirmed,
      players: confirmed.players.map((player) =>
        player.id === "p1"
          ? { ...player, cards: { ...player.cards, itemId: anotherItem(content, originalP1) } }
          : player,
      ),
    };
    const input = {
      expectedRevision: changedOwnership.revision,
      matchId: changedOwnership.id,
      phase: changedOwnership.phase ?? "DEBRIEF",
      type: "PHASE_DEADLINE" as const,
    };
    const first = resolveDeadline(
      changedOwnership,
      input,
      content,
      context(changedOwnership.deadlineAt ?? NOW),
    );
    if (!first.ok) throw new Error(`First deadline failed with ${first.code}`);
    expect(first.state.deals[0]?.resolution).toBe("CANCELLED");
    const repeated = resolveDeadline(first.state, input, content, context(NOW));
    expect(repeated).toMatchObject({ code: "STALE_ACTION", events: [], ok: false });
    expect(repeated.state).toBe(first.state);
  });
});
