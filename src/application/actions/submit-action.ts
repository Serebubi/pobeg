import { randomUUID } from "node:crypto";

import type { GameContentBundle } from "../content/content-bundle.js";
import type {
  ActionCommand,
  MatchState,
  ResolutionContext,
  ResolutionResult,
} from "../../domain/game/index.js";
import { resolveAction } from "../../domain/game/index.js";
import { appendT14Artifacts } from "../../domain/game/index.js";
import type {
  ActionReceipt,
  ActionTransactionRepository,
  SubmitActionInput,
} from "./action-transaction-repository.js";

export type ActionResolver = (
  state: MatchState,
  command: ActionCommand,
  content: GameContentBundle,
  context: ResolutionContext,
) => ResolutionResult;

export interface SubmitActionDependencies {
  readonly content: GameContentBundle;
  readonly createResolutionContext?: () => ResolutionContext;
  readonly repository: ActionTransactionRepository;
  readonly resolver?: ActionResolver;
}

export class ActionPersistenceInvariantError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ActionPersistenceInvariantError";
  }
}

export class MatchNotFoundError extends Error {
  public readonly matchId: string;

  public constructor(matchId: string) {
    super(`Match ${matchId} was not found`);
    this.matchId = matchId;
    this.name = "MatchNotFoundError";
  }
}

function defaultResolutionContext(): ResolutionContext {
  return {
    createId: () => randomUUID(),
    now: new Date().toISOString(),
  };
}

function makeReceipt(
  input: SubmitActionInput,
  result: ResolutionResult,
  createdAt: string,
): ActionReceipt {
  return {
    actionId: input.command.actionId,
    createdAt,
    eventIds: result.events.map((event) => event.eventId),
    jobIds: result.jobs.map((job) => job.id),
    matchId: input.command.matchId,
    outboxIds: result.outboxIntents.map((intent) => intent.id),
    publicReasons: result.publicReasons,
    resultCode: result.code,
    revision: result.state.revision,
    telegramUpdateId: input.telegramUpdateId.toString(),
  };
}

function assertRejectedResolutionIsSideEffectFree(
  previousState: MatchState,
  result: ResolutionResult,
): void {
  if (result.ok) {
    return;
  }

  if (
    result.state !== previousState ||
    (result.callbackIntents?.length ?? 0) !== 0 ||
    result.events.length !== 0 ||
    result.jobs.length !== 0 ||
    result.outboxIntents.length !== 0
  ) {
    throw new ActionPersistenceInvariantError(
      "A rejected resolution must preserve the locked state and emit no persistence intents",
    );
  }
}

export class SubmitAction {
  readonly #content: GameContentBundle;
  readonly #createResolutionContext: () => ResolutionContext;
  readonly #repository: ActionTransactionRepository;
  readonly #resolver: ActionResolver;

  public constructor(dependencies: SubmitActionDependencies) {
    this.#content = dependencies.content;
    this.#createResolutionContext =
      dependencies.createResolutionContext ?? defaultResolutionContext;
    this.#repository = dependencies.repository;
    this.#resolver = dependencies.resolver ?? resolveAction;
  }

  public async execute(input: SubmitActionInput): Promise<ActionReceipt> {
    if (input.telegramUpdateId < 0n) {
      throw new TypeError("telegramUpdateId must be non-negative");
    }

    return this.#repository.withTransaction(async (transaction) => {
      const claimed = await transaction.claimTelegramUpdate(
        input.telegramUpdateId,
        input.command.actionId,
      );

      if (!claimed) {
        const duplicateReceipt = await transaction.findReceiptByTelegramUpdateId(
          input.telegramUpdateId,
        );
        if (duplicateReceipt === null) {
          throw new ActionPersistenceInvariantError(
            "A processed Telegram update must reference a committed action receipt",
          );
        }

        return duplicateReceipt;
      }

      const existingReceipt = await transaction.findReceiptByActionId(input.command.actionId);
      if (existingReceipt !== null) {
        return existingReceipt;
      }

      const state = await transaction.loadMatchForUpdate(input.command.matchId);
      if (state === null) {
        throw new MatchNotFoundError(input.command.matchId);
      }

      // A concurrent transaction with the same action ID may have committed while this one
      // waited for the match row. Re-read the receipt after acquiring FOR UPDATE.
      const receiptAfterLock = await transaction.findReceiptByActionId(input.command.actionId);
      if (receiptAfterLock !== null) {
        return receiptAfterLock;
      }

      const context = this.#createResolutionContext();
      let result = this.#resolver(state, input.command, this.#content, context);
      assertRejectedResolutionIsSideEffectFree(state, result);

      if (result.ok) {
        if (state.phase !== "DEBRIEF" && result.state.phase === "DEBRIEF") {
          const priorEvents = await transaction.loadGameEvents(state.id);
          result = appendT14Artifacts(
            state,
            result,
            [...priorEvents, ...result.events],
            this.#content,
            context,
          );
        }
        await transaction.persistAcceptedResolution(state, result);
      }

      const receipt = makeReceipt(input, result, context.now);
      await transaction.saveReceipt(receipt);
      return receipt;
    });
  }
}
