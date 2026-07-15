import { describe, expect, it, vi } from "vitest";

import {
  TelegramUpdateHandler,
  type TelegramApiGateway,
  type TelegramLobbyRepository,
  type TelegramUpdate,
} from "../../src/application/telegram/index.js";

function dependencies() {
  const repository = {
    applyCallback: vi.fn().mockResolvedValue({ code: "APPLIED", revision: 14 }),
    bindPrivateChat: vi.fn(),
    createLobby: vi.fn(),
    deleteProfile: vi.fn(),
    extendDeadline: vi.fn(),
    findProcessedUpdate: vi.fn().mockResolvedValue(null),
    handlePrivateText: vi.fn(),
    inspectCallback: vi.fn().mockResolvedValue({
      actorTelegramUserId: 13n,
      consumed: false,
      groupChatId: -10013n,
      kind: "CAST_INVESTIGATION_VOTE",
      matchId: "00000000-0000-4000-8000-000000001313",
      participants: [],
    }),
    leaveLobby: vi.fn(),
    recordChatInstallation: vi.fn(),
    recordChatMember: vi.fn(),
    recordInformationalCommand: vi.fn(),
    restoreGame: vi.fn().mockResolvedValue({ code: "APPLIED", revision: 13 }),
  } satisfies TelegramLobbyRepository;
  const gateway = {
    answerCallbackQuery: vi.fn(),
    canSendDirectMessage: vi.fn(),
    configureWebhook: vi.fn(),
    getChatMember: vi.fn(),
    getMe: vi.fn(),
  } satisfies TelegramApiGateway;
  return { gateway, repository };
}

describe("TelegramUpdateHandler T13 panels", () => {
  it("routes /game in private chat to an idempotent panel restore", async () => {
    const { gateway, repository } = dependencies();
    const handler = new TelegramUpdateHandler({
      botIdentity: { id: 1, username: "pobeg" },
      botUsername: "pobeg",
      gateway,
      now: () => new Date("2026-07-15T21:45:00.000Z"),
      repository,
    });
    const update: TelegramUpdate = {
      message: {
        chat: { id: 13, type: "private" },
        date: 1_789_000_000,
        from: { first_name: "<T13 & player>", id: 13 },
        message_id: 1,
        text: "/game",
      },
      update_id: 13,
    };
    await expect(handler.handle(update)).resolves.toMatchObject({ code: "APPLIED", revision: 13 });
    expect(repository.restoreGame).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 13n, updateId: 13n }),
    );
  });

  it("routes opaque T13 callbacks without preflight calls or secret payload inspection", async () => {
    const { gateway, repository } = dependencies();
    const handler = new TelegramUpdateHandler({
      botIdentity: { id: 1, username: "pobeg" },
      botUsername: "pobeg",
      gateway,
      repository,
    });
    const update: TelegramUpdate = {
      callback_query: {
        data: "t:opaque-t13-token",
        from: { first_name: "T13", id: 13 },
        id: "callback-13",
        message: {
          chat: { id: 13, type: "private" },
          date: 1_789_000_000,
          message_id: 2,
        },
      },
      update_id: 14,
    };
    await expect(handler.handle(update)).resolves.toMatchObject({ code: "APPLIED", revision: 14 });
    expect(repository.inspectCallback).toHaveBeenCalledWith("opaque-t13-token");
    expect(repository.applyCallback).toHaveBeenCalledOnce();
    expect(gateway.getChatMember).not.toHaveBeenCalled();
  });
});
