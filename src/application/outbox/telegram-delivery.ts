export interface OutboxDelivery {
  readonly attempts: number;
  readonly audience: string;
  readonly dedupeKey: string;
  readonly id: string;
  readonly leaseToken: string;
  readonly matchId: string;
  readonly method: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface TelegramDeliveryPort {
  send(delivery: OutboxDelivery): Promise<unknown>;
}

export class TelegramFloodWaitError extends Error {
  public readonly retryAfterMs: number;

  public constructor(retryAfterMs: number, message = "Telegram flood wait") {
    super(message);
    this.name = "TelegramFloodWaitError";
    this.retryAfterMs = retryAfterMs;
  }
}

export class PermanentTelegramDeliveryError extends Error {
  public readonly code: string;
  public readonly statusCode: number | null;

  public constructor(code: string, message: string, statusCode: number | null = null) {
    super(message);
    this.code = code;
    this.name = "PermanentTelegramDeliveryError";
    this.statusCode = statusCode;
  }
}

export class TransientTelegramDeliveryError extends Error {
  public readonly statusCode: number | null;

  public constructor(message: string, statusCode: number | null = null) {
    super(message);
    this.name = "TransientTelegramDeliveryError";
    this.statusCode = statusCode;
  }
}
