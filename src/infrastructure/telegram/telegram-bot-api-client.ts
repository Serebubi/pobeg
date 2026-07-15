import {
  PermanentTelegramDeliveryError,
  TelegramFloodWaitError,
  TransientTelegramDeliveryError,
  type OutboxDelivery,
  type TelegramDeliveryPort,
} from "../../application/outbox/index.js";
import {
  TELEGRAM_ALLOWED_UPDATES,
  type TelegramApiGateway,
  type TelegramBotIdentity,
  type TelegramChatMember,
} from "../../application/telegram/index.js";

type FetchImplementation = typeof fetch;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function description(body: unknown): string {
  return isRecord(body) && typeof body["description"] === "string"
    ? body["description"]
    : "Telegram Bot API rejected the request";
}

function errorCode(body: unknown, fallback: number): number {
  return isRecord(body) ? (integer(body["error_code"]) ?? fallback) : fallback;
}

function retryAfterMs(body: unknown): number {
  if (!isRecord(body) || !isRecord(body["parameters"])) {
    return 1_000;
  }

  const seconds = integer(body["parameters"]["retry_after"]);
  return seconds === null || seconds < 1 ? 1_000 : seconds * 1_000;
}

export class TelegramBotApiClient implements TelegramApiGateway, TelegramDeliveryPort {
  readonly #baseUrl: string;
  readonly #fetch: FetchImplementation;

  public constructor(botToken: string, fetchImplementation: FetchImplementation = fetch) {
    if (botToken.trim().length === 0) {
      throw new TypeError("Telegram bot token must not be empty");
    }

    this.#baseUrl = `https://api.telegram.org/bot${botToken}/`;
    this.#fetch = fetchImplementation;
  }

  public async send(delivery: OutboxDelivery): Promise<unknown> {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/u.test(delivery.method)) {
      throw new PermanentTelegramDeliveryError(
        "INVALID_TELEGRAM_METHOD",
        "Outbox contains an invalid Telegram method",
      );
    }

    const telegramPayload = Object.fromEntries(
      Object.entries(delivery.payload).filter(([key]) => key !== "_pobeg"),
    );
    let result: unknown;
    try {
      result = await this.#call(delivery.method, telegramPayload, delivery.audience);
    } catch (error) {
      if (
        delivery.method !== "editMessageText" ||
        !(error instanceof PermanentTelegramDeliveryError) ||
        error.statusCode !== 400
      ) {
        throw error;
      }
      if (error.message.toLowerCase().includes("message is not modified")) {
        return { message_id: telegramPayload["message_id"] };
      }
      const fallbackPayload = Object.fromEntries(
        Object.entries(telegramPayload).filter(([key]) => key !== "message_id"),
      );
      result = await this.#call("sendMessage", fallbackPayload, delivery.audience);
    }
    if (
      delivery.method === "createChatInviteLink" &&
      (!isRecord(result) || typeof result["invite_link"] !== "string")
    ) {
      throw new TransientTelegramDeliveryError("Telegram Bot API returned an invalid invite link");
    }
    return result;
  }

  public async answerCallbackQuery(callbackQueryId: string, text: string): Promise<void> {
    await this.#call("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      text: text.slice(0, 200),
    });
  }

  public async canSendDirectMessage(chatId: bigint): Promise<boolean> {
    try {
      await this.#call(
        "sendChatAction",
        { action: "typing", chat_id: chatId.toString() },
        "player:preflight",
      );
      return true;
    } catch (error) {
      if (
        error instanceof PermanentTelegramDeliveryError &&
        error.code === "TELEGRAM_DM_FORBIDDEN"
      ) {
        return false;
      }
      throw error;
    }
  }

  public async configureWebhook(url: string, secretToken: string): Promise<void> {
    await this.#call("setWebhook", {
      allowed_updates: TELEGRAM_ALLOWED_UPDATES,
      secret_token: secretToken,
      url,
    });
  }

  public async getChatMember(chatId: bigint, userId: bigint): Promise<TelegramChatMember> {
    const result = await this.#call("getChatMember", {
      chat_id: chatId.toString(),
      user_id: userId.toString(),
    });
    if (
      !isRecord(result) ||
      !isRecord(result["user"]) ||
      typeof result["user"]["id"] !== "number" ||
      typeof result["user"]["first_name"] !== "string" ||
      typeof result["status"] !== "string"
    ) {
      throw new TransientTelegramDeliveryError("Telegram Bot API returned an invalid ChatMember");
    }
    return result as unknown as TelegramChatMember;
  }

  public async getMe(): Promise<TelegramBotIdentity> {
    const result = await this.#call("getMe", {});
    if (
      !isRecord(result) ||
      typeof result["id"] !== "number" ||
      typeof result["username"] !== "string"
    ) {
      throw new TransientTelegramDeliveryError("Telegram Bot API returned an invalid bot identity");
    }
    return { id: result["id"], username: result["username"] };
  }

  public async sendDirectMessage(chatId: bigint, text: string): Promise<void> {
    await this.#call("sendMessage", { chat_id: chatId.toString(), text }, "player:privacy");
  }

  async #call(
    method: string,
    payload: Readonly<Record<string, unknown>>,
    audience?: string,
  ): Promise<unknown> {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/u.test(method)) {
      throw new PermanentTelegramDeliveryError(
        "INVALID_TELEGRAM_METHOD",
        "Telegram method name is invalid",
      );
    }

    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${method}`, {
        body: JSON.stringify(payload),
        headers: { "content-type": "application/json" },
        method: "POST",
        // Keep the network attempt shorter than the default 30-second outbox lease.
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new TransientTelegramDeliveryError("Telegram Bot API network error");
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new TransientTelegramDeliveryError(
        "Telegram Bot API returned invalid JSON",
        response.status,
      );
    }

    if (response.ok && isRecord(body) && body["ok"] === true) {
      return body["result"];
    }

    const statusCode = errorCode(body, response.status);
    const message = description(body);
    if (statusCode === 429) {
      // Telegram's retry_after is authoritative and intentionally bypasses ordinary backoff.
      throw new TelegramFloodWaitError(retryAfterMs(body), message);
    }

    if (statusCode === 403 && audience?.startsWith("player:") === true) {
      throw new PermanentTelegramDeliveryError("TELEGRAM_DM_FORBIDDEN", message, statusCode);
    }

    if (statusCode >= 400 && statusCode < 500 && statusCode !== 408) {
      throw new PermanentTelegramDeliveryError("TELEGRAM_REQUEST_REJECTED", message, statusCode);
    }

    throw new TransientTelegramDeliveryError(message, statusCode);
  }
}
