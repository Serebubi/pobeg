import { randomUUID } from "node:crypto";

import {
  PermanentTelegramDeliveryError,
  TelegramFloodWaitError,
  type OutboxDelivery,
  type TelegramDeliveryPort,
} from "./telegram-delivery.js";

export interface ClaimOutboxOptions {
  readonly leaseDurationMs: number;
  readonly limit: number;
  readonly now: Date;
}

export interface OutboxRetryInput {
  readonly availableAt: Date;
  readonly error: string;
  readonly failedAt: Date;
  readonly id: string;
  readonly leaseToken: string;
}

export interface OutboxPermanentFailureInput {
  readonly detail: string;
  readonly eventId: string;
  readonly failedAt: Date;
  readonly failureCode: string;
  readonly id: string;
  readonly leaseToken: string;
  readonly statusCode: number | null;
}

export interface OutboxRepository {
  claimDueOutbox(options: ClaimOutboxOptions): Promise<readonly OutboxDelivery[]>;
  isOutboxClaimCurrent(id: string, leaseToken: string): Promise<boolean>;
  markOutboxFailed(input: OutboxPermanentFailureInput): Promise<boolean>;
  markOutboxForRetry(input: OutboxRetryInput): Promise<boolean>;
  markOutboxSent(id: string, leaseToken: string, sentAt: Date, result?: unknown): Promise<boolean>;
}

export interface DeliverOutboxDependencies {
  readonly baseBackoffMs?: number;
  readonly batchSize?: number;
  readonly clock?: () => Date;
  readonly createId?: () => string;
  readonly leaseDurationMs?: number;
  readonly maxBackoffMs?: number;
  readonly random?: () => number;
  readonly repository: OutboxRepository;
  readonly sender: TelegramDeliveryPort;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown Telegram delivery error";
}

export function exponentialBackoffWithJitter(
  attempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number,
): number {
  const exponent = Math.max(0, Math.min(30, attempt - 1));
  const exponential = Math.min(maxMs, baseMs * 2 ** exponent);
  const randomValue = Math.max(0, Math.min(0.999_999, random()));
  return Math.max(1, Math.round(exponential * (0.5 + randomValue)));
}

export class DeliverOutbox {
  readonly #baseBackoffMs: number;
  readonly #batchSize: number;
  readonly #clock: () => Date;
  readonly #createId: () => string;
  readonly #leaseDurationMs: number;
  readonly #maxBackoffMs: number;
  readonly #random: () => number;
  readonly #repository: OutboxRepository;
  readonly #sender: TelegramDeliveryPort;

  public constructor(dependencies: DeliverOutboxDependencies) {
    this.#baseBackoffMs = dependencies.baseBackoffMs ?? 1_000;
    this.#batchSize = dependencies.batchSize ?? 10;
    this.#clock = dependencies.clock ?? (() => new Date());
    this.#createId = dependencies.createId ?? randomUUID;
    this.#leaseDurationMs = dependencies.leaseDurationMs ?? 30_000;
    this.#maxBackoffMs = dependencies.maxBackoffMs ?? 300_000;
    this.#random = dependencies.random ?? Math.random;
    this.#repository = dependencies.repository;
    this.#sender = dependencies.sender;
  }

  public async runOnce(): Promise<number> {
    const deliveries = await this.#repository.claimDueOutbox({
      leaseDurationMs: this.#leaseDurationMs,
      limit: this.#batchSize,
      now: this.#clock(),
    });

    for (const delivery of deliveries) {
      await this.#deliver(delivery);
    }

    return deliveries.length;
  }

  async #deliver(delivery: OutboxDelivery): Promise<void> {
    if (!(await this.#repository.isOutboxClaimCurrent(delivery.id, delivery.leaseToken))) {
      return;
    }

    let deliveryError: unknown;
    let deliveryResult: unknown;
    try {
      deliveryResult = await this.#sender.send(delivery);
    } catch (error) {
      deliveryError = error;
    }

    const finishedAt = this.#clock();
    if (deliveryError === undefined) {
      await this.#repository.markOutboxSent(
        delivery.id,
        delivery.leaseToken,
        finishedAt,
        deliveryResult,
      );
      return;
    }

    if (deliveryError instanceof PermanentTelegramDeliveryError) {
      await this.#repository.markOutboxFailed({
        detail: deliveryError.message,
        eventId: this.#createId(),
        failedAt: finishedAt,
        failureCode: deliveryError.code,
        id: delivery.id,
        leaseToken: delivery.leaseToken,
        statusCode: deliveryError.statusCode,
      });
      return;
    }

    const retryDelay =
      deliveryError instanceof TelegramFloodWaitError
        ? deliveryError.retryAfterMs
        : exponentialBackoffWithJitter(
            delivery.attempts,
            this.#baseBackoffMs,
            this.#maxBackoffMs,
            this.#random,
          );
    await this.#repository.markOutboxForRetry({
      availableAt: new Date(finishedAt.getTime() + retryDelay),
      error: errorMessage(deliveryError),
      failedAt: finishedAt,
      id: delivery.id,
      leaseToken: delivery.leaseToken,
    });
  }
}
