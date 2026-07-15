import type { MatchPhase } from "./match-phase.js";

export type MatchStatus = "LOBBY" | "ACTIVE" | "COMPLETED" | "ABORTED";
export type PlayerRole = "PRISONER" | "SNITCH";
export type ParticipationState =
  "ACTIVE" | "EXCLUDED" | "DELAYED" | "DETAINED" | "SNITCH_REMOVED" | "ESCAPED";
export type DealDiscussionPhase = "SKILL_DISCUSSION" | "PAST_DISCUSSION" | "CONDITION_DISCUSSION";

export interface PlayerCards {
  readonly conditionId: null | string;
  readonly itemId: null | string;
  readonly pastId: null | string;
  readonly skillId: null | string;
  readonly statusId: null | string;
  readonly taskId: null | string;
}

export interface MatchPlayerState {
  readonly acknowledgedCards: boolean;
  readonly cards: PlayerCards;
  readonly consecutiveMisses: number;
  readonly dealBreaker: boolean;
  readonly dealStatus: "NONE" | "PROPOSED" | "CONFIRMED";
  readonly displayName?: string;
  readonly id: string;
  readonly itemRevealed: boolean;
  readonly itemShowPhaseKeys: readonly string[];
  readonly membership: "MEMBER" | "LEFT" | "RESTRICTED";
  readonly participation: ParticipationState;
  readonly pendingAutoExclusion: boolean;
  readonly publicReveals: Readonly<{
    condition: boolean;
    item: boolean;
    past: boolean;
    skill: boolean;
    status: boolean;
    task: boolean;
  }>;
  readonly ready: boolean;
  readonly returnWindow: null | Readonly<{
    readonly deadlineAt: string;
    readonly leftAt: string;
  }>;
  readonly role: null | PlayerRole;
  readonly seat: number;
  readonly snitch?: Readonly<{
    readonly triggerEventId: null | string;
    readonly triggerReached: boolean;
  }>;
  readonly userId: string;
}

export interface MatchLetterState {
  readonly altered: boolean;
  readonly chiefDecision: null | "DELAY" | "FORWARD" | "PUBLISH";
  readonly doubt: boolean;
  readonly id: string;
  readonly interference: null | "ALTER" | "DELAY" | "DOUBT" | "PASS";
  readonly recipientPlayerId: null | string;
  readonly status: "PENDING" | "PRIVATE" | "DELAYED" | "PUBLIC";
}

export interface MatchDealState {
  readonly confirmedByPlayerIds: readonly string[];
  readonly createdAtRevision: number;
  readonly id: string;
  readonly initiatorActualItemId: null | string;
  readonly initiatorPlayerId: string;
  readonly initiatorPromisedItemId: string;
  readonly initiatorTruthful: boolean | null;
  readonly participantPlayerIds: readonly string[];
  readonly partnerActualItemId: null | string;
  readonly partnerPlayerId: string;
  readonly partnerPromisedItemId: null | string;
  readonly partnerTruthful: boolean | null;
  readonly phase: DealDiscussionPhase;
  readonly phaseIteration: number;
  readonly resolution: "CANCELLED" | "SWAPPED" | null;
  readonly resolvedAtRevision: number | null;
  readonly status: "PROPOSED" | "CONFIRMED" | "RESOLVED" | "EXPIRED";
}

export interface MatchRiotVoteState {
  readonly ballots: Readonly<Record<string, "ABSTAIN" | "NO" | "YES">>;
  readonly id: string;
  readonly kind: "RIOT";
  readonly phase: MatchPhase;
  readonly status: "OPEN" | "RESOLVED";
}

export interface ExclusionVoteRound {
  readonly ballots: Readonly<Record<string, string>>;
  readonly candidates: readonly string[];
  readonly round: 1 | 2;
}

export interface MatchExclusionVoteState {
  readonly arbiterPlayerId: null | string;
  readonly ballots: Readonly<Record<string, string>>;
  readonly candidates: readonly string[];
  readonly id: string;
  readonly kind: "EXCLUSION";
  readonly phase: "EXCLUSION_1" | "EXCLUSION_2" | "FINAL_EXCLUSION";
  readonly resultPlayerId: null | string;
  readonly round: 1 | 2;
  readonly rounds: readonly ExclusionVoteRound[];
  readonly secret: boolean;
  readonly status: "ARBITER" | "OPEN" | "RESOLVED";
}

export type MatchVoteState = MatchExclusionVoteState | MatchRiotVoteState;

export type MatchSubphase =
  | Readonly<{
      deadlineAt: string;
      initiatedByPlayerId: string;
      kind: "PRESSURE";
      targetPlayerId: string;
    }>
  | Readonly<{
      deadlineAt: string;
      initiatedByPlayerId: string;
      kind: "RIOT_DISCUSSION";
    }>
  | Readonly<{
      deadlineAt: string;
      initiatedByPlayerId: string;
      kind: "RIOT_VOTE";
      voteId: string;
    }>
  | Readonly<{
      arbiterPlayerId: string;
      candidatePlayerIds: readonly string[];
      deadlineAt: string;
      kind: "EXCLUSION_ARBITER";
      voteId: string;
    }>
  | Readonly<{
      deadlineAt: string;
      kind: "ESCAPE_DISCUSSION";
      stageId: string;
    }>
  | Readonly<{
      deadlineAt: string;
      kind: "ESCAPE_APPROACH_VOTE";
      stageId: string;
    }>
  | Readonly<{
      approachId: string;
      deadlineAt: string;
      kind: "ESCAPE_ASSIGNMENT_VOTE";
      stageId: string;
    }>
  | Readonly<{
      deadlineAt: string;
      kind: "INVESTIGATION_DISCUSSION";
      resumeStageId: string;
    }>
  | Readonly<{
      candidatePlayerIds: readonly string[];
      deadlineAt: string;
      kind: "INVESTIGATION_VOTE";
      resumeStageId: string;
      round: 1 | 2;
    }>;

export interface MatchPenaltyProposal {
  readonly authorPlayerId: string;
  readonly createdAtRevision: number;
  readonly id: string;
  readonly phaseKey: "CONDITION" | "FINAL";
  readonly text: string;
}

export interface MatchPenaltyLetterCycle {
  readonly attribution: null | "ANONYMOUS" | "SIGNED";
  readonly ballots: Readonly<Record<string, string>>;
  readonly delivered: boolean;
  readonly phaseKey: MatchPenaltyProposal["phaseKey"];
  readonly proposals: readonly MatchPenaltyProposal[];
  readonly winnerProposalId: null | string;
}

export interface PenaltyObserverInviteState {
  readonly expiresAt: string;
  readonly playerId: string;
  readonly status:
    "PENDING_UNBAN" | "PENDING_CREATE" | "ACTIVE" | "REVOKE_PENDING" | "REVOKED" | "FAILED";
}

export interface PenaltyRoomState {
  readonly inputModes?: Readonly<Record<string, "PROPOSAL" | "RELAY" | "REPLY">>;
  readonly letterCycles?: readonly MatchPenaltyLetterCycle[];
  readonly observerInvites?: readonly PenaltyObserverInviteState[];
  readonly playerIds: readonly string[];
  readonly relayAcceptedAt?: Readonly<Record<string, readonly string[]>>;
  readonly relayOpen: boolean;
  readonly replyDeliveredPhaseKeys?: readonly MatchPenaltyProposal["phaseKey"][];
}

export interface EscapeState {
  readonly alarm: number;
  readonly closedApproachIds: readonly string[];
  readonly completedStageIds: readonly string[];
  readonly counterfactualReplay?: CounterfactualReplayState | null;
  readonly currentStage: 0 | 1 | 2 | 3;
  readonly flags: Readonly<Record<string, boolean | number | string>>;
  readonly inventoryItemIds: readonly string[];
  readonly investigation?: EscapeInvestigationState;
  readonly outcome: "escape_success" | "terminal_failure" | null;
  readonly sabotageState: "active" | "applied" | "armed" | "dormant" | "neutralized";
  readonly stageRecords?: readonly EscapeStageRecord[];
  readonly teamPlayerIds: readonly string[];
  readonly terminalResult?: EscapeTerminalResult | null;
  readonly tempo: number;
  readonly visibleClueIds: readonly string[];
  readonly voting?: EscapeVotingState;
}

export interface EscapeAssignmentChoice {
  readonly performerPlayerId: string;
  readonly selectedItemId: null | string;
  readonly tieBreakPerformerPlayerId: string;
  readonly tieBreakSelectedItemId: null | string;
}

export interface EscapeVotingState {
  readonly approachBallots: Readonly<Record<string, string>>;
  readonly approachTieBreaks: Readonly<Record<string, string>>;
  readonly assignmentBallots: Readonly<Record<string, EscapeAssignmentChoice>>;
  readonly selectedApproachId: null | string;
  readonly stageId: null | string;
}

export interface InvestigationRound {
  readonly ballots: Readonly<Record<string, string>>;
  readonly candidatePlayerIds: readonly string[];
  readonly round: 1 | 2;
}

export interface EscapeInvestigationState {
  readonly ballots: Readonly<Record<string, string>>;
  readonly candidatePlayerIds: readonly string[];
  readonly resultPlayerId: null | string;
  readonly round: 1 | 2;
  readonly rounds: readonly InvestigationRound[];
  readonly status:
    | "UNAVAILABLE"
    | "AVAILABLE"
    | "DEFERRED"
    | "DISCUSSION"
    | "VOTING"
    | "REVOTING"
    | "CORRECT"
    | "FALSE"
    | "NO_VERDICT";
}

export interface EscapeStageRecord {
  readonly approachId: string;
  readonly appliedEffectTypes: readonly string[];
  readonly branch: "failure" | "success";
  readonly performerPlayerId: string;
  readonly publicReasons: readonly string[];
  readonly requirementMatched: boolean;
  readonly resolvedAtRevision: number;
  readonly sabotageApplied: boolean;
  readonly selectedItemId: null | string;
  readonly stageId: string;
  readonly usedFacts: readonly string[];
}

export interface CounterfactualSnapshot {
  readonly alarm: number;
  readonly completedStageIds: readonly string[];
  readonly flags: Readonly<Record<string, boolean | number | string>>;
  readonly inventoryItemIds: readonly string[];
  readonly playerStates: Readonly<Record<string, ParticipationState>>;
  readonly sabotageState: EscapeState["sabotageState"];
  readonly stageId: string;
  readonly tempo: number;
}

export interface CounterfactualBranchState {
  readonly alarm: number;
  readonly closedApproachIds: readonly string[];
  readonly completedStageIds: readonly string[];
  readonly currentStage: EscapeState["currentStage"];
  readonly flags: Readonly<Record<string, boolean | number | string>>;
  readonly inventoryItemIds: readonly string[];
  readonly outcome: EscapeState["outcome"];
  readonly playerStates: Readonly<Record<string, ParticipationState>>;
  readonly sabotageState: EscapeState["sabotageState"];
  readonly tempo: number;
  readonly visibleClueIds: readonly string[];
}

export interface CounterfactualReplayState {
  readonly branch: CounterfactualBranchState;
  readonly eventIds: readonly string[];
  readonly replayedChoiceCount: number;
  readonly replayedFromEventId: string;
  readonly snapshot: CounterfactualSnapshot;
}

export interface EscapeTerminalResult {
  readonly actualOutcome: "escape_success" | "terminal_failure";
  readonly counterfactualOutcome: "escape_success" | "terminal_failure" | null;
  readonly eventIds: readonly string[];
  readonly individualWins: Readonly<Record<string, boolean>>;
  readonly outcome: "escape_success" | "ordinary_failure" | "snitch_causal_win";
  readonly replayedChoiceCount: number;
  readonly sabotageNecessary: boolean;
  readonly snapshot: CounterfactualSnapshot | null;
  readonly snitchWon: boolean;
}

export type TaskEvaluationStatus = "completed" | "disrupted_without_penalty" | "failed";

export interface TaskEvaluation {
  readonly eventIds: readonly string[];
  readonly explanation: string;
  readonly playerId: string;
  readonly status: TaskEvaluationStatus;
  readonly taskId: string;
}

export interface ProfileCounters {
  readonly finalTeamAppearances: number;
  readonly formalDeals: number;
  readonly formalDealsBroken: number;
  readonly matchesPlayed: number;
  readonly personalEscapes: number;
  readonly prisonerWins: number;
  readonly snitchWins: number;
  readonly successfulTeamEscapes: number;
  readonly tasksCompleted: number;
}

export interface DebriefProjection {
  readonly causalChain: readonly Readonly<{
    readonly eventId: string;
    readonly parentEventId: null | string;
    readonly summary: string;
    readonly type: GameEvent["type"];
  }>[];
  readonly detailedHtmlChunks: readonly string[];
  readonly generatedFromSequence: number;
  readonly matchId: string;
  readonly outcome: EscapeTerminalResult["outcome"];
  readonly playerViews: Readonly<
    Record<
      string,
      Readonly<{
        readonly detailedHtmlChunks: readonly string[];
        readonly profileDelta: ProfileCounters;
        readonly summaryHtml: string;
      }>
    >
  >;
  readonly shortHtml: string;
  readonly systemLogHtmlChunks: readonly string[];
  readonly taskEvaluations: readonly TaskEvaluation[];
  readonly version: 1;
}

export interface T14Artifacts {
  readonly profileApplications: readonly Readonly<{
    readonly delta: ProfileCounters;
    readonly playerId: string;
    readonly userId: string;
  }>[];
  readonly projection: DebriefProjection;
}

export interface MatchState {
  readonly activeSubphase: MatchSubphase | null;
  readonly bundleVersion: string;
  readonly contentHash: string;
  readonly deadlineAt: null | string;
  readonly deals: readonly MatchDealState[];
  readonly escape: EscapeState;
  readonly eventSequence: number;
  readonly groupChatId: string;
  readonly hostExtensionUsed: boolean;
  readonly hostPlayerId: string;
  readonly id: string;
  readonly leaderPlayerId: null | string;
  readonly letters: readonly MatchLetterState[];
  readonly nextRevealAt: null | string;
  readonly penaltyRoom: PenaltyRoomState;
  readonly phase: MatchPhase | null;
  readonly phaseIteration: number;
  readonly players: readonly MatchPlayerState[];
  readonly remainingExclusionSlots: number;
  readonly revealOrder: readonly string[];
  readonly revision: number;
  readonly rulesVersion: string;
  readonly scenarioId: string;
  readonly schemaVersion: string;
  readonly seatCount: number;
  readonly seed: number;
  readonly statsEligibility: boolean;
  readonly status: MatchStatus;
  readonly usedPowers: readonly string[];
  readonly votes: readonly MatchVoteState[];
}

interface ActionCommandBase {
  readonly actionId: string;
  readonly actorId: string;
  readonly expectedRevision: number;
  readonly issuedAt: string;
  readonly matchId: string;
}

export interface StartReadyCheckCommand extends ActionCommandBase {
  readonly payload: Readonly<Record<string, never>>;
  readonly type: "START_READY_CHECK";
}

export interface AdvancePhaseCommand extends ActionCommandBase {
  readonly payload: Readonly<{
    phase: MatchPhase;
    resolution: "READY_CHECK_FAILED" | "STUBBED_DECISIONS";
  }>;
  readonly type: "ADVANCE_PHASE";
}

export type LetterInterferenceChoice = "ALTER" | "DELAY" | "DOUBT" | "PASS";

export interface LetterInterferenceCommand extends ActionCommandBase {
  readonly payload: Readonly<{ choice: LetterInterferenceChoice }>;
  readonly type: "LETTER_INTERFERENCE";
}

export interface LetterChiefDecisionCommand extends ActionCommandBase {
  readonly payload: Readonly<{
    decision: "DELAY" | "FORWARD" | "PUBLISH";
    recipientPlayerId?: string;
  }>;
  readonly type: "LETTER_CHIEF_DECISION";
}

export interface PublishLetterCopyCommand extends ActionCommandBase {
  readonly payload: Readonly<{ letterId: string }>;
  readonly type: "PUBLISH_LETTER_COPY";
}

export interface StartPressureCommand extends ActionCommandBase {
  readonly payload: Readonly<{ targetPlayerId: string }>;
  readonly type: "START_PRESSURE";
}

export interface ResolvePressureCommand extends ActionCommandBase {
  readonly payload: Readonly<{ reveal: "ITEM" | "TASK" }>;
  readonly type: "RESOLVE_PRESSURE";
}

export interface StartRiotCommand extends ActionCommandBase {
  readonly payload: Readonly<Record<string, never>>;
  readonly type: "START_RIOT";
}

export interface CastRiotVoteCommand extends ActionCommandBase {
  readonly payload: Readonly<{ vote: "ABSTAIN" | "NO" | "YES" }>;
  readonly type: "CAST_RIOT_VOTE";
}

export interface ShowItemCommand extends ActionCommandBase {
  readonly payload: Readonly<{ recipientPlayerId: string }>;
  readonly type: "SHOW_ITEM";
}

export interface OfferDealCommand extends ActionCommandBase {
  readonly payload: Readonly<{
    partnerPlayerId: string;
    promisedItemId: string;
  }>;
  readonly type: "OFFER_DEAL";
}

export interface ConfirmDealCommand extends ActionCommandBase {
  readonly payload: Readonly<{
    dealId: string;
    promisedItemId: string;
  }>;
  readonly type: "CONFIRM_DEAL";
}

export interface CastExclusionVoteCommand extends ActionCommandBase {
  readonly payload: Readonly<{ candidatePlayerId: string }>;
  readonly type: "CAST_EXCLUSION_VOTE";
}

export interface ResolveExclusionTieCommand extends ActionCommandBase {
  readonly payload: Readonly<{ candidatePlayerId: string }>;
  readonly type: "RESOLVE_EXCLUSION_TIE";
}

export interface ConfirmReturnCommand extends ActionCommandBase {
  readonly payload: Readonly<Record<string, never>>;
  readonly type: "CONFIRM_RETURN";
}

export interface ExtendDeadlineCommand extends ActionCommandBase {
  readonly payload: Readonly<Record<string, never>>;
  readonly type: "EXTEND_DEADLINE";
}

export interface EnterPenaltyRelayCommand extends ActionCommandBase {
  readonly payload: Readonly<Record<string, never>>;
  readonly type: "ENTER_PENALTY_RELAY";
}

export interface ExitPenaltyRelayCommand extends ActionCommandBase {
  readonly payload: Readonly<Record<string, never>>;
  readonly type: "EXIT_PENALTY_RELAY";
}

export interface SendPenaltyRelayCommand extends ActionCommandBase {
  readonly payload: Readonly<{ text: string }>;
  readonly type: "SEND_PENALTY_RELAY";
}

export interface StartPenaltyProposalCommand extends ActionCommandBase {
  readonly payload: Readonly<Record<string, never>>;
  readonly type: "START_PENALTY_PROPOSAL";
}

export interface ProposePenaltyLetterCommand extends ActionCommandBase {
  readonly payload: Readonly<{ text: string }>;
  readonly type: "PROPOSE_PENALTY_LETTER";
}

export interface VotePenaltyLetterCommand extends ActionCommandBase {
  readonly payload: Readonly<{ proposalId: string }>;
  readonly type: "VOTE_PENALTY_LETTER";
}

export interface PublishPenaltyLetterCommand extends ActionCommandBase {
  readonly payload: Readonly<{ attribution: "ANONYMOUS" | "SIGNED" }>;
  readonly type: "PUBLISH_PENALTY_LETTER";
}

export interface CastEscapeApproachVoteCommand extends ActionCommandBase {
  readonly payload: Readonly<{ approachId: string; tieBreakApproachId: string }>;
  readonly type: "CAST_ESCAPE_APPROACH_VOTE";
}

export interface CastEscapeAssignmentVoteCommand extends ActionCommandBase {
  readonly payload: Readonly<{
    consumableConfirmed: boolean;
    performerPlayerId: string;
    selectedItemId: null | string;
    tieBreakPerformerPlayerId: string;
    tieBreakSelectedItemId: null | string;
  }>;
  readonly type: "CAST_ESCAPE_ASSIGNMENT_VOTE";
}

export interface StartInvestigationCommand extends ActionCommandBase {
  readonly payload: Readonly<{ confirmed: true }>;
  readonly type: "START_INVESTIGATION";
}

export interface DeferInvestigationCommand extends ActionCommandBase {
  readonly payload: Readonly<Record<string, never>>;
  readonly type: "DEFER_INVESTIGATION";
}

export interface CastInvestigationVoteCommand extends ActionCommandBase {
  readonly payload: Readonly<{ suspectPlayerId: string }>;
  readonly type: "CAST_INVESTIGATION_VOTE";
}

export interface StartPenaltyReplyCommand extends ActionCommandBase {
  readonly payload: Readonly<Record<string, never>>;
  readonly type: "START_PENALTY_REPLY";
}

export interface SendPenaltyReplyCommand extends ActionCommandBase {
  readonly payload: Readonly<{ text: string }>;
  readonly type: "SEND_PENALTY_REPLY";
}

export type T09ActionCommand =
  | CastRiotVoteCommand
  | LetterChiefDecisionCommand
  | LetterInterferenceCommand
  | PublishLetterCopyCommand
  | ResolvePressureCommand
  | StartPressureCommand
  | StartRiotCommand;

export type T10ActionCommand = ConfirmDealCommand | OfferDealCommand | ShowItemCommand;

export type T11ActionCommand =
  | CastExclusionVoteCommand
  | ConfirmReturnCommand
  | ExtendDeadlineCommand
  | ResolveExclusionTieCommand;

export type T12ActionCommand =
  | EnterPenaltyRelayCommand
  | ExitPenaltyRelayCommand
  | ProposePenaltyLetterCommand
  | PublishPenaltyLetterCommand
  | SendPenaltyRelayCommand
  | SendPenaltyReplyCommand
  | StartPenaltyProposalCommand
  | StartPenaltyReplyCommand
  | VotePenaltyLetterCommand;

export type T13ActionCommand =
  | CastEscapeApproachVoteCommand
  | CastEscapeAssignmentVoteCommand
  | CastInvestigationVoteCommand
  | DeferInvestigationCommand
  | StartInvestigationCommand;

export type ActionCommand =
  | AdvancePhaseCommand
  | StartReadyCheckCommand
  | T09ActionCommand
  | T10ActionCommand
  | T11ActionCommand
  | T12ActionCommand
  | T13ActionCommand;

export type GameEventAudience = "debrief" | "penalty" | "public" | "system" | `player:${string}`;

export interface GameEvent {
  readonly actorPlayerId?: string;
  readonly audience: GameEventAudience;
  readonly causalParentId?: string;
  readonly eventId: string;
  readonly matchId: string;
  readonly occurredAt: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly revision: number;
  readonly sequence: number;
  readonly targetPlayerId?: string;
  readonly type:
    | "AUTHORITY_TRANSFERRED"
    | "DEAL_BREAKER_MARKED"
    | "DEAL_CONFIRMED"
    | "DEAL_DECLINED"
    | "DEAL_EXPIRED"
    | "DEAL_OFFER_EDITED"
    | "DEAL_OFFERED"
    | "DEAL_RESOLVED"
    | "DELIVERY_FAILED"
    | "EXCLUSION_ARBITER_SELECTED"
    | "EXCLUSION_TIE_RECORDED"
    | "EXCLUSION_VOTE_CAST"
    | "EXCLUSION_VOTE_STARTED"
    | "HOST_DEADLINE_EXTENDED"
    | "INACTIVITY_CLEARED"
    | "ITEM_SHOWN"
    | "LETTER_DECIDED"
    | "LETTER_INTERFERENCE_DECIDED"
    | "LETTER_PUBLISHED"
    | "MANDATORY_ACTION_MISSED"
    | "MATCH_CANCELLED"
    | "PLAYER_AUTO_EXCLUDED"
    | "PLAYER_DETAINED"
    | "PLAYER_EXCLUDED"
    | "PLAYER_LEFT_GROUP"
    | "PLAYER_MEMBERSHIP_RESTORED"
    | "PLAYER_RETURN_CONFIRMED"
    | "PENALTY_LETTER_DELIVERED"
    | "PENALTY_LETTER_PROPOSED"
    | "PENALTY_LETTER_VOTE_CAST"
    | "PENALTY_ROOM_JOINED"
    | "PENALTY_RELAY_CLOSED"
    | "PENALTY_RELAY_ENTERED"
    | "PENALTY_RELAY_EXITED"
    | "PENALTY_RELAY_MESSAGE_ACCEPTED"
    | "PENALTY_REPLY_DELIVERED"
    | "OBSERVER_UNBANNED"
    | "OBSERVER_INVITE_CREATED"
    | "OBSERVER_INVITE_REVOKED"
    | "RETURN_WINDOW_EXPIRED"
    | "PHASE_TRANSITIONED"
    | "PRESSURE_RESOLVED"
    | "PRESSURE_STARTED"
    | "READY_CHECK_FAILED"
    | "REVEAL_PUBLISHED"
    | "RIOT_RESOLVED"
    | "RIOT_STARTED"
    | "RIOT_VOTE_CAST"
    | "TEAM_FORMED"
    | "CLUE_REVEALED"
    | "COUNTERFACTUAL_REPLAYED"
    | "ESCAPE_APPROACH_SELECTED"
    | "ESCAPE_APPROACH_VOTE_CAST"
    | "ESCAPE_ASSIGNMENT_SELECTED"
    | "ESCAPE_ASSIGNMENT_VOTE_CAST"
    | "ESCAPE_STAGE_RESOLVED"
    | "INVESTIGATION_DEFERRED"
    | "INVESTIGATION_RESOLVED"
    | "INVESTIGATION_REVOTE_STARTED"
    | "INVESTIGATION_STARTED"
    | "INVESTIGATION_VOTE_CAST"
    | "SABOTAGE_APPLIED"
    | "SABOTAGE_TRIGGERED"
    | "TERMINAL_OUTCOME_RESOLVED";
}

export interface ScheduledJobIntent {
  readonly expectedRevision: number;
  readonly id: string;
  readonly matchId: string;
  readonly phase: MatchPhase;
  readonly runAt: string;
  readonly type:
    | "PHASE_DEADLINE"
    | "PRESSURE_DEADLINE"
    | "REVEAL_STEP"
    | "RIOT_DISCUSSION_DEADLINE"
    | "RIOT_VOTE_DEADLINE"
    | "EXCLUSION_ARBITER_DEADLINE"
    | "RETURN_DEADLINE";
}

export interface CallbackIntent {
  readonly actionType:
    | (
        T09ActionCommand | T10ActionCommand | T11ActionCommand | T12ActionCommand | T13ActionCommand
      )["type"]
    | "VIEW_DEBRIEF"
    | "VIEW_SYSTEM_LOG";
  readonly actorId: string;
  readonly expectedRevision: number;
  readonly expiresAt: string;
  readonly matchId: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly token: string;
}

export interface OutboxIntent {
  readonly audience: GameEventAudience;
  readonly dedupeKey: string;
  readonly id: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly type: string;
}

export interface CounterfactualResult {
  readonly actualOutcome?: string;
  readonly outcome: string;
  readonly replayedFromEventId: string;
  readonly sabotageNecessary?: boolean;
}

export type ResolutionErrorCode = "FORBIDDEN_ACTION" | "INVALID_ACTION" | "STALE_ACTION";

interface ResolutionBase {
  readonly callbackIntents?: readonly CallbackIntent[];
  readonly events: readonly GameEvent[];
  readonly jobs: readonly ScheduledJobIntent[];
  readonly outboxIntents: readonly OutboxIntent[];
  readonly publicReasons: readonly string[];
  readonly state: MatchState;
  readonly usedFacts: readonly string[];
}

export interface AcceptedResolution extends ResolutionBase {
  readonly code: "APPLIED";
  readonly counterfactualResult?: CounterfactualResult;
  readonly ok: true;
  readonly t14?: T14Artifacts;
}

export interface RejectedResolution extends ResolutionBase {
  readonly code: ResolutionErrorCode;
  readonly ok: false;
}

export type ResolutionResult = AcceptedResolution | RejectedResolution;

export type GeneratedIdKind = "CALLBACK" | "DEAL" | "EVENT" | "JOB" | "OUTBOX";

export interface ResolutionContext {
  readonly createId: (kind: GeneratedIdKind, ordinal: number) => string;
  readonly now: string;
}
