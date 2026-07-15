import type {
  AcceptedResolution,
  ActionCommand,
  GameEvent,
  MatchState,
  ResolutionResult,
} from "../../domain/game/index.js";

export type ActionResultCode = ResolutionResult["code"];

export interface ActionReceipt {
  readonly actionId: string;
  readonly createdAt: string;
  readonly eventIds: readonly string[];
  readonly jobIds: readonly string[];
  readonly matchId: string;
  readonly outboxIds: readonly string[];
  readonly publicReasons: readonly string[];
  readonly resultCode: ActionResultCode;
  readonly revision: number;
  readonly telegramUpdateId: string;
}

export interface ActionTransaction {
  claimTelegramUpdate(telegramUpdateId: bigint, actionId: string): Promise<boolean>;
  findReceiptByActionId(actionId: string): Promise<ActionReceipt | null>;
  findReceiptByTelegramUpdateId(telegramUpdateId: bigint): Promise<ActionReceipt | null>;
  loadGameEvents(matchId: string): Promise<readonly GameEvent[]>;
  loadMatchForUpdate(matchId: string): Promise<MatchState | null>;
  persistAcceptedResolution(
    previousState: MatchState,
    resolution: AcceptedResolution,
  ): Promise<void>;
  saveReceipt(receipt: ActionReceipt): Promise<void>;
}

export interface ActionTransactionRepository {
  withTransaction<T>(operation: (transaction: ActionTransaction) => Promise<T>): Promise<T>;
}

export interface SubmitActionInput {
  readonly command: ActionCommand;
  readonly telegramUpdateId: bigint;
}
