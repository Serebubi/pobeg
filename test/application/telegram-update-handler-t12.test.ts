import { describe, expect, it, vi } from "vitest";

import {
  TelegramUpdateHandler,
  type DeleteProfileInput,
  type TelegramApiGateway,
  type TelegramLobbyRepository,
  type TelegramUpdate,
  type TelegramUpdateReceipt,
} from "../../src/application/telegram/index.js";

function privateMessage(updateId: number, text: string): TelegramUpdate {
  return {
    message: {
      chat: { id: 1212, type: "private" },
      date: 1_789_000_000,
      from: { first_name: "T12", id: 12 },
      message_id: updateId,
      text,
    },
    update_id: updateId,
  };
}

describe("TelegramUpdateHandler T12 private text routing", () => {
  it("never forwards ordinary DM commands and routes only command-free private text", async () => {
    const handlePrivateText = vi.fn().mockResolvedValue({ code: "APPLIED" });
    const restoreGame = vi.fn().mockResolvedValue({ code: "APPLIED" });
    const repository = {
      applyCallback: vi.fn(),
      bindPrivateChat: vi.fn(),
      createLobby: vi.fn(),
      deleteProfile: vi.fn(),
      extendDeadline: vi.fn(),
      findProcessedUpdate: vi.fn().mockResolvedValue(null),
      handlePrivateText,
      inspectCallback: vi.fn(),
      leaveLobby: vi.fn(),
      recordChatInstallation: vi.fn(),
      recordChatMember: vi.fn(),
      recordInformationalCommand: vi.fn(),
      restoreGame,
    } satisfies TelegramLobbyRepository;
    const gateway = {
      answerCallbackQuery: vi.fn(),
      canSendDirectMessage: vi.fn(),
      configureWebhook: vi.fn(),
      getChatMember: vi.fn(),
      getMe: vi.fn(),
    } satisfies TelegramApiGateway;
    const handler = new TelegramUpdateHandler({
      botIdentity: { id: 1, username: "pobeg" },
      botUsername: "pobeg",
      gateway,
      now: () => new Date("2026-07-15T20:00:00.000Z"),
      repository,
    });

    await expect(handler.handle(privateMessage(1, "/game"))).resolves.toEqual({
      code: "APPLIED",
    });
    expect(restoreGame).toHaveBeenCalledOnce();
    await expect(handler.handle(privateMessage(2, "/rules"))).resolves.toEqual({
      code: "IGNORED",
    });
    expect(handlePrivateText).not.toHaveBeenCalled();

    await expect(handler.handle(privateMessage(3, "сообщение релея"))).resolves.toEqual({
      code: "APPLIED",
    });
    expect(handlePrivateText).toHaveBeenCalledOnce();
    expect(handlePrivateText).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 1212n, text: "сообщение релея", updateId: 3n }),
    );
  });

  it("provides privacy text and a confirmed profile-deletion UX", async () => {
    const sendDirectMessage = vi
      .fn<(chatId: bigint, text: string) => Promise<void>>()
      .mockResolvedValue(undefined);
    const deleteProfile = vi
      .fn<(input: DeleteProfileInput) => Promise<TelegramUpdateReceipt>>()
      .mockResolvedValue({ code: "PROFILE_ANONYMIZED" });
    const repository = {
      applyCallback: vi.fn(),
      bindPrivateChat: vi.fn(),
      createLobby: vi.fn(),
      deleteProfile,
      extendDeadline: vi.fn(),
      findProcessedUpdate: vi.fn().mockResolvedValue(null),
      handlePrivateText: vi.fn(),
      inspectCallback: vi.fn(),
      leaveLobby: vi.fn(),
      recordChatInstallation: vi.fn(),
      recordChatMember: vi.fn(),
      recordInformationalCommand: vi.fn().mockResolvedValue({ code: "APPLIED" }),
      restoreGame: vi.fn(),
    } satisfies TelegramLobbyRepository;
    const handler = new TelegramUpdateHandler({
      botIdentity: { id: 1, username: "pobeg" },
      botUsername: "pobeg",
      gateway: {
        answerCallbackQuery: vi.fn(),
        canSendDirectMessage: vi.fn(),
        configureWebhook: vi.fn(),
        getChatMember: vi.fn(),
        getMe: vi.fn(),
        sendDirectMessage,
      },
      repository,
    });

    await handler.handle(privateMessage(10, "/privacy"));
    await handler.handle(privateMessage(11, "/deleteprofile"));
    expect(deleteProfile).not.toHaveBeenCalled();
    await handler.handle(privateMessage(12, "/deleteprofile confirm"));

    expect(sendDirectMessage).toHaveBeenCalledTimes(3);
    expect(sendDirectMessage.mock.calls[0]?.[1]).toContain("30 дней");
    expect(deleteProfile.mock.calls[0]?.[0].updateId).toBe(12n);
    expect(deleteProfile.mock.calls[0]?.[0].user.id).toBe(12);
  });
});
