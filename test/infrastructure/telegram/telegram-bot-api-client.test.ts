import { describe, expect, it, vi } from "vitest";

import {
  PermanentTelegramDeliveryError,
  TelegramFloodWaitError,
  TransientTelegramDeliveryError,
  type OutboxDelivery,
} from "../../../src/application/outbox/index.js";
import { TelegramBotApiClient } from "../../../src/infrastructure/telegram/telegram-bot-api-client.js";

function delivery(overrides: Partial<OutboxDelivery> = {}): OutboxDelivery {
  return {
    attempts: 1,
    audience: "public",
    dedupeKey: "match:m1:event:1:public",
    id: "00000000-0000-4000-8000-000000000001",
    leaseToken: "00000000-0000-4000-8000-000000000002",
    matchId: "00000000-0000-4000-8000-000000000003",
    method: "sendMessage",
    payload: { chat_id: "-1001", text: "public text" },
    ...overrides,
  };
}

function fetchResponse(body: unknown, status: number): typeof fetch {
  return vi.fn(() =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
        status,
      }),
    ),
  );
}

describe("TelegramBotApiClient", () => {
  it("posts only the selected outbox payload", async () => {
    const fetchMock = fetchResponse({ ok: true, result: { message_id: 1 } }, 200);
    const client = new TelegramBotApiClient("test-token", fetchMock);
    const message = delivery({ audience: "player:p1", payload: { chat_id: "7", text: "private" } });

    await expect(client.send(message)).resolves.toEqual({ message_id: 1 });
    expect(fetchMock).toHaveBeenCalledOnce();
    const request = vi.mocked(fetchMock).mock.calls[0]?.[1];
    const requestBody = request?.body;
    expect(requestBody).toBe(JSON.stringify(message.payload));
    if (typeof requestBody !== "string") {
      throw new TypeError("Expected a string request body");
    }
    expect(requestBody).not.toContain(message.audience);
    expect(requestBody).not.toContain(message.dedupeKey);
  });

  it("falls back to a new phase panel when Telegram can no longer edit the old one", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ description: "Bad Request: message to edit not found", ok: false }),
          { headers: { "content-type": "application/json" }, status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, result: { message_id: 22 } }), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      );
    const client = new TelegramBotApiClient("test-token", fetchMock);

    await expect(
      client.send(
        delivery({
          method: "editMessageText",
          payload: { chat_id: "-1001", message_id: 11, text: "new phase" },
        }),
      ),
    ).resolves.toEqual({ message_id: 22 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const calls = fetchMock.mock.calls as unknown as Parameters<typeof fetch>[];
    expect(calls[0]?.[0]).toContain("editMessageText");
    expect(calls[1]?.[0]).toContain("sendMessage");
    expect(calls[1]?.[1]?.body).toBe(JSON.stringify({ chat_id: "-1001", text: "new phase" }));
  });

  it("maps Telegram 429 retry_after to an authoritative flood wait", async () => {
    const client = new TelegramBotApiClient(
      "test-token",
      fetchResponse(
        {
          description: "Too Many Requests",
          error_code: 429,
          ok: false,
          parameters: { retry_after: 9 },
        },
        429,
      ),
    );

    const error = await client.send(delivery()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TelegramFloodWaitError);
    expect(error).toMatchObject({ retryAfterMs: 9_000 });
  });

  it("maps a private 403 to a permanent DM failure", async () => {
    const client = new TelegramBotApiClient(
      "test-token",
      fetchResponse(
        { description: "Forbidden: bot was blocked by the user", error_code: 403, ok: false },
        403,
      ),
    );

    const error = await client
      .send(delivery({ audience: "player:p1" }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PermanentTelegramDeliveryError);
    expect(error).toMatchObject({ code: "TELEGRAM_DM_FORBIDDEN", statusCode: 403 });
  });

  it("maps network failures to transient delivery errors without exposing the token", async () => {
    const fetchMock = vi.fn(() => Promise.reject(new Error("socket closed")));
    const client = new TelegramBotApiClient("sensitive-token", fetchMock);

    const error = await client.send(delivery()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TransientTelegramDeliveryError);
    expect(String(error)).not.toContain("sensitive-token");
  });

  it("configures the webhook with the exact allowed_updates and secret token", async () => {
    const fetchMock = fetchResponse({ ok: true, result: true }, 200);
    const client = new TelegramBotApiClient("test-token", fetchMock);

    await client.configureWebhook("https://example.test/telegram/webhook", "webhook-secret");

    const request = vi.mocked(fetchMock).mock.calls[0];
    expect(request?.[0]).toBe("https://api.telegram.org/bottest-token/setWebhook");
    const requestBody = request?.[1]?.body;
    if (typeof requestBody !== "string") {
      throw new TypeError("Expected setWebhook to use a JSON request body");
    }
    expect(JSON.parse(requestBody)).toEqual({
      allowed_updates: ["message", "callback_query", "my_chat_member", "chat_member"],
      secret_token: "webhook-secret",
      url: "https://example.test/telegram/webhook",
    });
  });

  it("checks current membership and DM availability", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            result: { status: "member", user: { first_name: "Игрок", id: 42 } },
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            description: "Forbidden: bot was blocked by the user",
            error_code: 403,
            ok: false,
          }),
          { headers: { "content-type": "application/json" }, status: 403 },
        ),
      );
    const client = new TelegramBotApiClient("test-token", fetchMock);

    await expect(client.getChatMember(-100n, 42n)).resolves.toMatchObject({ status: "member" });
    await expect(client.canSendDirectMessage(42n)).resolves.toBe(false);
  });
});
