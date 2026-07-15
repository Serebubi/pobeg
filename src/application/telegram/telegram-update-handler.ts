import { createHash, randomBytes, randomUUID } from "node:crypto";

import type {
  LobbyCallbackInspection,
  PlayerPreflight,
  TelegramApiGateway,
  TelegramChatMember,
  TelegramLobbyRepository,
  TelegramMessage,
  TelegramUpdate,
  TelegramUpdateReceipt,
} from "./contracts.js";

const LOBBY_TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1_000;

export const PRIVACY_TEXT = [
  "Какие данные хранит «Побег»: Telegram ID и имя профиля, участие в матчах, системные игровые действия, профильная статистика и сообщения штатного релея Штрафной хаты.",
  "Свободные сообщения супергруппы бот не сохраняет. Данные релея удаляются или обезличиваются не позднее 30 дней.",
  "Удаление профиля: /deleteprofile, затем /deleteprofile confirm. Во время активной партии удаление недоступно; после завершения идентификаторы обезличиваются без повреждения истории матча и статистики.",
].join("\n\n");

function bigintId(value: number): bigint {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError("Telegram IDs must be safe integers");
  }
  return BigInt(value);
}

function command(
  text: string | undefined,
): { readonly name: string; readonly argument: string } | null {
  if (text?.startsWith("/") !== true) {
    return null;
  }
  const [rawName = "", ...rest] = text.trim().split(/\s+/u);
  const name = rawName.slice(1).split("@")[0]?.toLowerCase() ?? "";
  return name.length === 0 ? null : { argument: rest.join(" "), name };
}

function token(): string {
  return randomBytes(24).toString("base64url");
}

function tokenHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function displayTitle(message: TelegramMessage): string {
  return message.chat.title?.trim() ?? "Супергруппа";
}

function isRequiredBotMember(member: TelegramChatMember): boolean {
  return (
    member.status === "administrator" &&
    member.can_invite_users === true &&
    member.can_restrict_members === true
  );
}

function ignored(): TelegramUpdateReceipt {
  return { code: "IGNORED" };
}

export interface TelegramUpdateHandlerOptions {
  readonly botIdentity: Readonly<{ id: number; username: string }>;
  readonly botUsername: string;
  readonly gateway: TelegramApiGateway;
  readonly now?: () => Date;
  readonly onDuplicate?: () => void;
  readonly repository: TelegramLobbyRepository;
}

export class TelegramUpdateHandler {
  readonly #botIdentity: Readonly<{ id: number; username: string }>;
  readonly #botUsername: string;
  readonly #gateway: TelegramApiGateway;
  readonly #now: () => Date;
  readonly #onDuplicate: (() => void) | undefined;
  readonly #repository: TelegramLobbyRepository;

  public constructor(options: TelegramUpdateHandlerOptions) {
    this.#botIdentity = options.botIdentity;
    this.#botUsername = options.botUsername;
    this.#gateway = options.gateway;
    this.#now = options.now ?? (() => new Date());
    this.#onDuplicate = options.onDuplicate;
    this.#repository = options.repository;
  }

  public async handle(update: TelegramUpdate): Promise<TelegramUpdateReceipt> {
    if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) {
      throw new TypeError("Telegram update_id must be a non-negative safe integer");
    }

    const updateId = BigInt(update.update_id);
    const processed = await this.#repository.findProcessedUpdate(updateId);
    if (processed !== null) {
      this.#onDuplicate?.();
      return processed;
    }

    if (update.my_chat_member !== undefined) {
      const memberUpdate = update.my_chat_member;
      if (memberUpdate.chat.type !== "supergroup") {
        return ignored();
      }
      return this.#repository.recordChatInstallation({
        botUserId: bigintId(this.#botIdentity.id),
        chatId: bigintId(memberUpdate.chat.id),
        chatTitle: memberUpdate.chat.title?.trim() ?? "Супергруппа",
        member: memberUpdate.new_chat_member,
        now: this.#now(),
        updateId,
      });
    }

    if (update.chat_member !== undefined) {
      const memberUpdate = update.chat_member;
      if (memberUpdate.chat.type !== "supergroup") {
        return ignored();
      }
      return this.#repository.recordChatMember({
        chatId: bigintId(memberUpdate.chat.id),
        member: memberUpdate.new_chat_member,
        now: this.#now(),
        updateId,
      });
    }

    if (update.callback_query !== undefined) {
      return this.#handleCallback(updateId, update.callback_query);
    }

    if (update.message !== undefined) {
      return this.#handleMessage(updateId, update.message);
    }

    return ignored();
  }

  async #handleMessage(updateId: bigint, message: TelegramMessage): Promise<TelegramUpdateReceipt> {
    const parsed = command(message.text);
    if (message.from === undefined) {
      // Free group messages are intentionally neither persisted nor analyzed.
      return ignored();
    }

    if (parsed === null) {
      if (message.chat.type !== "private" || message.text === undefined) return ignored();
      return this.#repository.handlePrivateText({
        chatId: bigintId(message.chat.id),
        now: this.#now(),
        text: message.text,
        updateId,
        user: message.from,
      });
    }

    if (parsed.name === "start" && message.chat.type === "private") {
      return this.#repository.bindPrivateChat({
        callbackToken: token(),
        chatId: bigintId(message.chat.id),
        lobbyTokenHash: parsed.argument.length === 0 ? null : tokenHash(parsed.argument),
        now: this.#now(),
        updateId,
        user: message.from,
      });
    }

    if (parsed.name === "leave" && message.chat.type === "private") {
      return this.#repository.leaveLobby({
        now: this.#now(),
        updateId,
        user: message.from,
      });
    }

    if (parsed.name === "privacy" && message.chat.type === "private") {
      const receipt = await this.#repository.recordInformationalCommand(updateId);
      await this.#gateway.sendDirectMessage?.(bigintId(message.chat.id), PRIVACY_TEXT);
      return receipt;
    }

    if (parsed.name === "deleteprofile" && message.chat.type === "private") {
      if (parsed.argument.toLowerCase() !== "confirm") {
        const receipt = await this.#repository.recordInformationalCommand(updateId);
        await this.#gateway.sendDirectMessage?.(
          bigintId(message.chat.id),
          "Удаление необратимо. Для подтверждения отправьте /deleteprofile confirm. Активную партию удалить нельзя.",
        );
        return receipt;
      }
      const receipt = await this.#repository.deleteProfile({
        now: this.#now(),
        updateId,
        user: message.from,
      });
      await this.#gateway.sendDirectMessage?.(
        bigintId(message.chat.id),
        receipt.code === "PROFILE_ACTIVE_MATCH"
          ? "Профиль участвует в активной партии. Завершите матч и повторите запрос."
          : receipt.code === "PROFILE_ANONYMIZED"
            ? "Профиль удалён. История матчей и статистика сохранены только в обезличенном виде."
            : "Профиль не найден или уже удалён.",
      );
      return receipt;
    }

    if (parsed.name === "extend") {
      if (message.chat.type !== "supergroup") return { code: "INVALID_CHAT" };
      return this.#repository.extendDeadline({
        chatId: bigintId(message.chat.id),
        now: this.#now(),
        updateId,
        user: message.from,
      });
    }

    if (parsed.name === "game") {
      if (message.chat.type !== "private") return { code: "INVALID_CHAT" };
      return this.#repository.restoreGame({
        chatId: bigintId(message.chat.id),
        now: this.#now(),
        updateId,
        user: message.from,
      });
    }

    if (parsed.name !== "newgame") {
      return ignored();
    }
    if (message.chat.type !== "supergroup") {
      return { code: "INVALID_CHAT" };
    }

    const chatId = bigintId(message.chat.id);
    const actorId = bigintId(message.from.id);
    const [botMember, actorMember] = await Promise.all([
      this.#gateway.getChatMember(chatId, bigintId(this.#botIdentity.id)),
      this.#gateway.getChatMember(chatId, actorId),
    ]);
    if (!isRequiredBotMember(botMember)) {
      // The repository records the safe error and current permission snapshot atomically.
    }

    const lobbyToken = token();
    const now = this.#now();
    return this.#repository.createLobby({
      actorMember,
      botMember,
      botUserId: bigintId(this.#botIdentity.id),
      callbackToken: token(),
      chatId,
      chatTitle: displayTitle(message),
      deepLink: `https://t.me/${this.#botUsername}?start=${lobbyToken}`,
      host: message.from,
      lobbyTokenExpiresAt: new Date(now.getTime() + LOBBY_TOKEN_LIFETIME_MS),
      lobbyTokenHash: tokenHash(lobbyToken),
      matchId: randomUUID(),
      now,
      seed: Math.floor(now.getTime() % 2_147_483_647),
      updateId,
    });
  }

  async #preflightParticipants(
    inspection: LobbyCallbackInspection,
    includeDm: boolean,
  ): Promise<readonly PlayerPreflight[]> {
    return Promise.all(
      inspection.participants.map(async (participant) => {
        const [member, canDirectMessage] = await Promise.all([
          this.#gateway.getChatMember(inspection.groupChatId, participant.telegramUserId),
          includeDm && participant.dmChatId !== null
            ? this.#gateway.canSendDirectMessage(participant.dmChatId)
            : Promise.resolve(!includeDm),
        ]);
        return {
          canDirectMessage,
          status: member.status,
          telegramUserId: participant.telegramUserId,
        };
      }),
    );
  }

  async #handleCallback(
    updateId: bigint,
    callback: NonNullable<TelegramUpdate["callback_query"]>,
  ): Promise<TelegramUpdateReceipt> {
    const rawToken = callback.data?.startsWith("t:") === true ? callback.data.slice(2) : null;
    if (rawToken === null || rawToken.length === 0) {
      await this.#gateway.answerCallbackQuery(callback.id, "Кнопка недействительна.");
      return { code: "INVALID_TOKEN" };
    }

    const inspection = await this.#repository.inspectCallback(rawToken);
    if (inspection === null) {
      await this.#gateway.answerCallbackQuery(callback.id, "Кнопка недействительна.");
      return { code: "INVALID_TOKEN" };
    }

    let botMember: TelegramChatMember | undefined;
    let playerPreflights: readonly PlayerPreflight[] = [];
    const actorTelegramId = bigintId(callback.from.id);
    if (!inspection.consumed && actorTelegramId === inspection.actorTelegramUserId) {
      if (inspection.kind === "JOIN_LOBBY" || inspection.kind === "READY") {
        const member = await this.#gateway.getChatMember(inspection.groupChatId, actorTelegramId);
        const participant = inspection.participants.find(
          (candidate) => candidate.telegramUserId === actorTelegramId,
        );
        playerPreflights = [
          {
            canDirectMessage:
              inspection.kind === "READY" &&
              participant?.dmChatId !== null &&
              participant?.dmChatId !== undefined
                ? await this.#gateway.canSendDirectMessage(participant.dmChatId)
                : true,
            status: member.status,
            telegramUserId: actorTelegramId,
          },
        ];
      } else if (inspection.kind === "BEGIN_READY_CHECK") {
        [botMember, playerPreflights] = await Promise.all([
          this.#gateway.getChatMember(inspection.groupChatId, bigintId(this.#botIdentity.id)),
          this.#preflightParticipants(inspection, false),
        ]);
      } else if (inspection.kind === "START_MATCH") {
        [botMember, playerPreflights] = await Promise.all([
          this.#gateway.getChatMember(inspection.groupChatId, bigintId(this.#botIdentity.id)),
          this.#preflightParticipants(inspection, true),
        ]);
      }
    }

    return this.#repository.applyCallback({
      actor: callback.from,
      ...(botMember === undefined ? {} : { botMember }),
      callbackChatId: callback.message === undefined ? null : bigintId(callback.message.chat.id),
      callbackChatType: callback.message?.chat.type ?? null,
      callbackQueryId: callback.id,
      now: this.#now(),
      playerPreflights,
      token: rawToken,
      updateId,
    });
  }
}
