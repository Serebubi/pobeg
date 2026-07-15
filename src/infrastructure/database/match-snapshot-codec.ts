import type {
  CounterfactualReplayState,
  DealDiscussionPhase,
  MatchDealState,
  MatchExclusionVoteState,
  MatchPenaltyLetterCycle,
  MatchPenaltyProposal,
  MatchPlayerState,
  MatchState,
  PenaltyRoomState,
} from "../../domain/game/index.js";

export type StoredPenaltyLetterCycle = Pick<
  MatchPenaltyLetterCycle,
  "attribution" | "delivered" | "phaseKey"
>;
export type StoredPenaltyRoomState = Omit<PenaltyRoomState, "letterCycles"> &
  Readonly<{ letterCycles?: readonly StoredPenaltyLetterCycle[] }>;
export type StoredMatchSnapshot = Omit<MatchState, "deals" | "penaltyRoom" | "players"> &
  Readonly<{ deals: readonly MatchDealState[]; penaltyRoom: StoredPenaltyRoomState }>;
export type StoredMatchPlayerPublicState = Omit<
  MatchPlayerState,
  "cards" | "role" | "snitch" | "userId"
>;
export type StoredMatchPlayerSecretState = Pick<MatchPlayerState, "cards" | "role" | "snitch"> &
  Readonly<{
    deals?: readonly MatchDealState[];
    investigationBallots?: Readonly<Record<string, string>>;
    penaltyBallots?: Readonly<Record<string, string>>;
    penaltyProposals?: readonly (MatchPenaltyProposal & Readonly<{ selected?: boolean }>)[];
    secretBallots?: Readonly<Record<string, Readonly<Record<string, string>>>>;
    snitchCounterfactualReplay?: CounterfactualReplayState | null;
    snitchEscapeState?: MatchState["escape"]["sabotageState"];
  }>;

export interface StoredMatchPlayer {
  readonly playerId: string;
  readonly publicState: StoredMatchPlayerPublicState;
  readonly secretState: StoredMatchPlayerSecretState;
  readonly slot: number;
  readonly userId: string;
}

export interface EncodedMatchState {
  readonly players: readonly StoredMatchPlayer[];
  readonly snapshot: StoredMatchSnapshot;
}

export function encodeMatchState(state: MatchState): EncodedMatchState {
  const { deals, penaltyRoom, players, ...snapshot } = state;

  return {
    players: players.map((player) => {
      const { cards, role, snitch, userId, ...publicState } = player;
      const ownedDealSecrets = deals.filter(
        ({ initiatorPlayerId }) => initiatorPlayerId === player.id,
      );
      const secretBallots = Object.fromEntries(
        state.votes.flatMap((vote) => {
          if (vote.kind !== "EXCLUSION" || !vote.secret || vote.status === "RESOLVED") return [];
          const rounds: Record<string, string> = {};
          for (const round of vote.rounds) {
            const ballot = round.ballots[player.id];
            if (ballot !== undefined) rounds[String(round.round)] = ballot;
          }
          const current = vote.ballots[player.id];
          if (current !== undefined) rounds[String(vote.round)] = current;
          return Object.keys(rounds).length === 0 ? [] : [[vote.id, rounds] as const];
        }),
      );
      const penaltyProposals = (penaltyRoom.letterCycles ?? []).flatMap((cycle) =>
        cycle.proposals
          .filter(({ authorPlayerId }) => authorPlayerId === player.id)
          .map((proposal) => ({
            ...proposal,
            ...(cycle.winnerProposalId === proposal.id ? { selected: true } : {}),
          })),
      );
      const penaltyBallots = Object.fromEntries(
        (penaltyRoom.letterCycles ?? []).flatMap((cycle) => {
          const proposalId = cycle.ballots[player.id];
          return proposalId === undefined ? [] : [[cycle.phaseKey, proposalId] as const];
        }),
      );
      const investigation = state.escape.investigation;
      const investigationBallots = Object.fromEntries(
        [
          ...(investigation?.rounds ?? []).map(
            (round) => [String(round.round), round.ballots[player.id]] as const,
          ),
          ...(investigation === undefined
            ? []
            : [[String(investigation.round), investigation.ballots[player.id]] as const]),
        ].filter((entry): entry is readonly [string, string] => entry[1] !== undefined),
      );

      return {
        playerId: player.id,
        publicState,
        secretState: {
          cards,
          ...(ownedDealSecrets.length === 0 ? {} : { deals: ownedDealSecrets }),
          ...(Object.keys(investigationBallots).length === 0 ? {} : { investigationBallots }),
          ...(Object.keys(penaltyBallots).length === 0 ? {} : { penaltyBallots }),
          ...(penaltyProposals.length === 0 ? {} : { penaltyProposals }),
          role,
          ...(Object.keys(secretBallots).length === 0 ? {} : { secretBallots }),
          ...(snitch === undefined ? {} : { snitch }),
          ...(role === "SNITCH"
            ? {
                snitchCounterfactualReplay: state.escape.counterfactualReplay ?? null,
                snitchEscapeState: state.escape.sabotageState,
              }
            : {}),
        },
        slot: player.seat,
        userId,
      };
    }),
    snapshot: {
      ...snapshot,
      // A proposal is private until both promises are confirmed. Full deal state is stored
      // above in the initiator's secret_json and is never copied into the public snapshot.
      deals: deals.filter(({ status }) => status === "CONFIRMED" || status === "RESOLVED"),
      escape: {
        ...snapshot.escape,
        counterfactualReplay: null,
        ...(snapshot.escape.investigation === undefined
          ? {}
          : {
              investigation: {
                ...snapshot.escape.investigation,
                ballots: {},
                rounds: snapshot.escape.investigation.rounds.map((round) => ({
                  ...round,
                  ballots: {},
                })),
              },
            }),
        sabotageState: "dormant",
      },
      penaltyRoom: {
        ...penaltyRoom,
        letterCycles: (penaltyRoom.letterCycles ?? []).map(
          ({ attribution, delivered, phaseKey }) => ({ attribution, delivered, phaseKey }),
        ),
      },
      votes: snapshot.votes.map((vote) =>
        vote.kind !== "EXCLUSION" || !vote.secret || vote.status === "RESOLVED"
          ? vote
          : {
              ...vote,
              ballots: {},
              rounds: vote.rounds.map((round) => ({ ...round, ballots: {} })),
            },
      ),
    },
  };
}

function isDealDiscussionPhase(value: unknown): value is DealDiscussionPhase {
  return ["SKILL_DISCUSSION", "PAST_DISCUSSION", "CONDITION_DISCUSSION"].includes(String(value));
}

function normalizeDeal(
  value: MatchDealState,
  fallbackPhase: MatchState["phase"],
  fallbackIteration: number,
): MatchDealState {
  type LegacyDeal = Pick<MatchDealState, "id" | "participantPlayerIds" | "status"> &
    Partial<Omit<MatchDealState, "id" | "participantPlayerIds" | "status">>;
  const legacy: LegacyDeal = value;
  const initiatorPlayerId = legacy.initiatorPlayerId ?? legacy.participantPlayerIds[0] ?? "";
  const partnerPlayerId = legacy.partnerPlayerId ?? legacy.participantPlayerIds[1] ?? "";
  return {
    confirmedByPlayerIds:
      legacy.confirmedByPlayerIds ??
      (legacy.status === "CONFIRMED" || legacy.status === "RESOLVED"
        ? [initiatorPlayerId, partnerPlayerId]
        : [initiatorPlayerId]),
    createdAtRevision: legacy.createdAtRevision ?? 0,
    id: legacy.id,
    initiatorActualItemId: legacy.initiatorActualItemId ?? null,
    initiatorPlayerId,
    initiatorPromisedItemId: legacy.initiatorPromisedItemId ?? "",
    initiatorTruthful: legacy.initiatorTruthful ?? null,
    participantPlayerIds: legacy.participantPlayerIds,
    partnerActualItemId: legacy.partnerActualItemId ?? null,
    partnerPlayerId,
    partnerPromisedItemId: legacy.partnerPromisedItemId ?? null,
    partnerTruthful: legacy.partnerTruthful ?? null,
    phase: isDealDiscussionPhase(legacy.phase)
      ? legacy.phase
      : isDealDiscussionPhase(fallbackPhase)
        ? fallbackPhase
        : "SKILL_DISCUSSION",
    phaseIteration: legacy.phaseIteration ?? fallbackIteration,
    resolution: legacy.resolution ?? null,
    resolvedAtRevision: legacy.resolvedAtRevision ?? null,
    status: legacy.status,
  };
}

export function decodeMatchState(
  snapshot: StoredMatchSnapshot,
  storedPlayers: readonly StoredMatchPlayer[],
): MatchState {
  const players = [...storedPlayers]
    .sort((left, right) => left.slot - right.slot)
    .map(({ playerId, publicState, secretState, slot, userId }) => {
      if (publicState.id !== playerId || publicState.seat !== slot) {
        throw new TypeError("Stored player columns do not match public_state");
      }

      const legacyReveals = publicState.publicReveals as Omit<
        typeof publicState.publicReveals,
        "item" | "task"
      > &
        Partial<Pick<typeof publicState.publicReveals, "item" | "task">>;
      type LegacyPublicState = Omit<
        typeof publicState,
        "dealBreaker" | "itemShowPhaseKeys" | "returnWindow"
      > &
        Partial<Pick<MatchPlayerState, "dealBreaker" | "itemShowPhaseKeys" | "returnWindow">>;
      const legacyPublicState: LegacyPublicState = publicState;
      return {
        ...publicState,
        dealBreaker: legacyPublicState.dealBreaker ?? false,
        itemShowPhaseKeys: legacyPublicState.itemShowPhaseKeys ?? [],
        publicReveals: {
          ...legacyReveals,
          item: legacyReveals.item ?? false,
          task: legacyReveals.task ?? false,
        },
        returnWindow: legacyPublicState.returnWindow ?? null,
        cards: secretState.cards,
        role: secretState.role,
        ...(secretState.snitch === undefined ? {} : { snitch: secretState.snitch }),
        userId,
      };
    });

  if (players.length !== snapshot.seatCount) {
    throw new TypeError("Stored player count does not match match snapshot");
  }

  type LegacySnapshot = Omit<
    StoredMatchSnapshot,
    "activeSubphase" | "deals" | "hostExtensionUsed" | "nextRevealAt"
  > &
    Partial<Pick<MatchState, "activeSubphase" | "deals" | "hostExtensionUsed" | "nextRevealAt">>;
  const legacySnapshot: LegacySnapshot = snapshot;
  const secretDeals = storedPlayers.flatMap(({ secretState }) => secretState.deals ?? []);
  const sourceDeals = secretDeals.length > 0 ? secretDeals : (legacySnapshot.deals ?? []);
  const restoreSecretVote = (vote: MatchState["votes"][number]): MatchState["votes"][number] => {
    if (vote.kind !== "EXCLUSION" || !vote.secret || vote.status === "RESOLVED") return vote;
    const ballotsForRound = (round: 1 | 2): Readonly<Record<string, string>> =>
      Object.fromEntries(
        storedPlayers.flatMap(({ playerId, secretState }) => {
          const ballot = secretState.secretBallots?.[vote.id]?.[String(round)];
          return ballot === undefined ? [] : [[playerId, ballot] as const];
        }),
      );
    return {
      ...vote,
      ballots: ballotsForRound(vote.round),
      rounds: vote.rounds.map((round) => ({
        ...round,
        ballots: ballotsForRound(round.round),
      })),
    } satisfies MatchExclusionVoteState;
  };
  const storedPenaltyRoom = snapshot.penaltyRoom;
  const storedInvestigation = snapshot.escape.investigation;
  const restoreInvestigationBallots = (round: 1 | 2): Readonly<Record<string, string>> =>
    Object.fromEntries(
      storedPlayers.flatMap(({ playerId, secretState }) => {
        const suspect = secretState.investigationBallots?.[String(round)];
        return suspect === undefined ? [] : [[playerId, suspect] as const];
      }),
    );
  const proposalSecrets = storedPlayers.flatMap(
    ({ secretState }) => secretState.penaltyProposals ?? [],
  );
  const restoredPenaltyCycles: readonly MatchPenaltyLetterCycle[] = (
    storedPenaltyRoom.letterCycles ?? []
  ).map((cycle) => ({
    ...cycle,
    ballots: Object.fromEntries(
      storedPlayers.flatMap(({ playerId, secretState }) => {
        const proposalId = secretState.penaltyBallots?.[cycle.phaseKey];
        return proposalId === undefined ? [] : [[playerId, proposalId] as const];
      }),
    ),
    proposals: proposalSecrets
      .filter(({ phaseKey }) => phaseKey === cycle.phaseKey)
      .map(({ authorPlayerId, createdAtRevision, id, phaseKey, text }) => ({
        authorPlayerId,
        createdAtRevision,
        id,
        phaseKey,
        text,
      })),
    winnerProposalId:
      proposalSecrets.find(
        ({ phaseKey, selected }) => phaseKey === cycle.phaseKey && selected === true,
      )?.id ?? null,
  }));
  return {
    ...snapshot,
    activeSubphase: legacySnapshot.activeSubphase ?? null,
    deals: sourceDeals.map((deal) => normalizeDeal(deal, snapshot.phase, snapshot.phaseIteration)),
    escape: {
      ...snapshot.escape,
      ...(storedInvestigation === undefined
        ? {}
        : {
            investigation: {
              ...storedInvestigation,
              ballots: restoreInvestigationBallots(storedInvestigation.round),
              rounds: storedInvestigation.rounds.map((round) => ({
                ...round,
                ballots: restoreInvestigationBallots(round.round),
              })),
            },
          }),
      sabotageState:
        storedPlayers.find(({ secretState }) => secretState.role === "SNITCH")?.secretState
          .snitchEscapeState ?? snapshot.escape.sabotageState,
      counterfactualReplay:
        storedPlayers.find(({ secretState }) => secretState.role === "SNITCH")?.secretState
          .snitchCounterfactualReplay ??
        snapshot.escape.counterfactualReplay ??
        null,
    },
    hostExtensionUsed: legacySnapshot.hostExtensionUsed ?? false,
    nextRevealAt: legacySnapshot.nextRevealAt ?? null,
    penaltyRoom: {
      ...storedPenaltyRoom,
      inputModes: storedPenaltyRoom.inputModes ?? {},
      letterCycles: restoredPenaltyCycles,
      observerInvites: storedPenaltyRoom.observerInvites ?? [],
      relayAcceptedAt: storedPenaltyRoom.relayAcceptedAt ?? {},
      replyDeliveredPhaseKeys: storedPenaltyRoom.replyDeliveredPhaseKeys ?? [],
    },
    players,
    votes: snapshot.votes.map(restoreSecretVote),
  };
}
