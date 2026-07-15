import { resolve } from "node:path";

import { asc, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type {
  LobbyCallbackKind,
  TelegramApiGateway,
  TelegramChatMember,
  TelegramMemberStatus,
  TelegramUpdate,
  TelegramUser,
} from "../../../src/application/telegram/index.js";
import { TelegramUpdateHandler } from "../../../src/application/telegram/index.js";
import { selectScenarioId } from "../../../src/domain/game/index.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";
import {
  createDatabaseRuntime,
  type DatabaseRuntime,
} from "../../../src/infrastructure/database/database-runtime.js";
import { PostgresActionTransaction } from "../../../src/infrastructure/database/postgres-action-repository.js";
import { PostgresTelegramLobbyRepository } from "../../../src/infrastructure/database/postgres-telegram-lobby-repository.js";
import * as schema from "../../../src/infrastructure/database/schema.js";

const BOT_ID = 777_000;
const CHAT_ID = -1_008_000_000_001;
const NOW = new Date("2026-07-15T12:00:00.000Z");
const databaseUrl = process.env["TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const integrationDescribe = databaseUrl === undefined ? describe.skip : describe;

function user(id: number): TelegramUser {
  return { first_name: `Игрок ${String(id)}`, id, language_code: "ru" };
}

function member(id: number, status: TelegramMemberStatus): TelegramChatMember {
  return { status, user: user(id) };
}

function botMember(requiredRights: boolean): TelegramChatMember {
  return {
    can_invite_users: requiredRights,
    can_restrict_members: requiredRights,
    status: "administrator",
    user: { first_name: "Побег", id: BOT_ID, username: "pobeg_test_bot" },
  };
}

function privateMessage(updateId: number, actorId: number, text: string): TelegramUpdate {
  return {
    message: {
      chat: { id: actorId, type: "private" },
      date: Math.floor(NOW.getTime() / 1_000),
      from: user(actorId),
      message_id: updateId,
      text,
    },
    update_id: updateId,
  };
}

function groupMessage(updateId: number, actorId: number, text: string): TelegramUpdate {
  return {
    message: {
      chat: { id: CHAT_ID, title: "T08 супергруппа", type: "supergroup" },
      date: Math.floor(NOW.getTime() / 1_000),
      from: user(actorId),
      message_id: updateId,
      text,
    },
    update_id: updateId,
  };
}

function callbackUpdate(
  updateId: number,
  actorId: number,
  callbackToken: string,
  chat: "private" | "supergroup",
): TelegramUpdate {
  return {
    callback_query: {
      data: `t:${callbackToken}`,
      from: user(actorId),
      id: `callback-${String(updateId)}`,
      message: {
        chat:
          chat === "private"
            ? { id: actorId, type: "private" }
            : { id: CHAT_ID, title: "T08 супергруппа", type: "supergroup" },
        date: Math.floor(NOW.getTime() / 1_000),
        message_id: updateId,
      },
    },
    update_id: updateId,
  };
}

async function clearDatabase(database: DatabaseRuntime): Promise<void> {
  await database.orm.delete(schema.callbackTokens);
  await database.orm.delete(schema.activePlayerClaims);
  await database.orm.delete(schema.lobbyTokens);
  await database.orm.delete(schema.outbox);
  await database.orm.delete(schema.scheduledJobs);
  await database.orm.delete(schema.gameEvents);
  await database.orm.delete(schema.actionReceipts);
  await database.orm.delete(schema.processedUpdates);
  await database.orm.delete(schema.matchPlayers);
  await database.orm.delete(schema.matches);
  await database.orm.delete(schema.profiles);
  await database.orm.delete(schema.users);
  await database.orm.delete(schema.chatInstallations);
  await database.orm.delete(schema.contentBundles);
}

async function callbackToken(
  database: DatabaseRuntime,
  kind: LobbyCallbackKind,
  actorId: number,
): Promise<string> {
  const rows = await database.orm
    .select()
    .from(schema.callbackTokens)
    .where(eq(schema.callbackTokens.actorId, `tg:${String(actorId)}`))
    .orderBy(asc(schema.callbackTokens.createdAt));
  const found = [...rows]
    .reverse()
    .find((row) => row.actionTemplate["kind"] === kind && row.consumedAt === null);
  if (found === undefined) {
    throw new Error(`Missing ${kind} callback for ${String(actorId)}`);
  }
  return found.token;
}

function deepLinkToken(payload: Readonly<Record<string, unknown>>): string {
  const markup = payload["reply_markup"];
  if (typeof markup !== "object" || markup === null || Array.isArray(markup)) {
    throw new Error("Lobby message has no reply markup");
  }
  const keyboard = (markup as Record<string, unknown>)["inline_keyboard"];
  if (!Array.isArray(keyboard)) {
    throw new Error("Lobby message has no inline keyboard");
  }
  const firstRow: unknown = (keyboard as unknown[])[0];
  const firstButton: unknown = Array.isArray(firstRow) ? (firstRow as unknown[])[0] : undefined;
  if (typeof firstButton !== "object" || firstButton === null) {
    throw new Error("Lobby message has no deep link button");
  }
  const url = (firstButton as Record<string, unknown>)["url"];
  if (typeof url !== "string") {
    throw new Error("Lobby deep link is missing");
  }
  const start = new URL(url).searchParams.get("start");
  if (start === null) {
    throw new Error("Lobby deep link has no opaque token");
  }
  return start;
}

integrationDescribe("PostgreSQL Telegram installation and lobby", () => {
  let database: DatabaseRuntime;

  beforeAll(async () => {
    if (databaseUrl === undefined) {
      throw new Error("The integration suite requires DATABASE_URL or TEST_DATABASE_URL");
    }
    database = createDatabaseRuntime(databaseUrl);
    await migrate(database.orm, { migrationsFolder: resolve(process.cwd(), "drizzle") });
  });

  afterAll(async () => {
    await clearDatabase(database);
    await database.close();
  });

  it("takes six players through secure installation, lobby, deal acknowledgement, and STATUS_REVEAL", async () => {
    await clearDatabase(database);
    const content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
    const statuses = new Map<number, TelegramMemberStatus>();
    const dmAvailable = new Map<number, boolean>();
    for (let id = 1; id <= 10; id += 1) {
      statuses.set(id, "member");
      dmAvailable.set(id, true);
    }
    let requiredBotRights = false;
    const gateway: TelegramApiGateway = {
      answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
      canSendDirectMessage: vi.fn((chatId: bigint) =>
        Promise.resolve(dmAvailable.get(Number(chatId)) ?? false),
      ),
      configureWebhook: vi.fn().mockResolvedValue(undefined),
      getChatMember: vi.fn((_chatId: bigint, telegramUserId: bigint) => {
        const id = Number(telegramUserId);
        return Promise.resolve(
          id === BOT_ID ? botMember(requiredBotRights) : member(id, statuses.get(id) ?? "left"),
        );
      }),
      getMe: vi.fn().mockResolvedValue({ id: BOT_ID, username: "pobeg_test_bot" }),
    };
    const repository = new PostgresTelegramLobbyRepository(database.orm, content);
    const handler = new TelegramUpdateHandler({
      botIdentity: { id: BOT_ID, username: "pobeg_test_bot" },
      botUsername: "pobeg_test_bot",
      gateway,
      now: () => new Date(NOW),
      repository,
    });
    let updateId = 80_000;
    const nextUpdate = (): number => {
      updateId += 1;
      return updateId;
    };

    await expect(handler.handle(privateMessage(nextUpdate(), 1, "/start"))).resolves.toMatchObject({
      code: "APPLIED",
    });
    await handler.handle({
      my_chat_member: {
        chat: { id: CHAT_ID, title: "T08 супергруппа", type: "supergroup" },
        date: Math.floor(NOW.getTime() / 1_000),
        from: user(1),
        new_chat_member: botMember(false),
        old_chat_member: member(BOT_ID, "left"),
      },
      update_id: nextUpdate(),
    });
    await expect(handler.handle(groupMessage(nextUpdate(), 1, "/newgame"))).resolves.toEqual({
      code: "BOT_PERMISSIONS_MISSING",
    });
    expect(await database.orm.select().from(schema.matches)).toHaveLength(0);

    requiredBotRights = true;
    await handler.handle({
      my_chat_member: {
        chat: { id: CHAT_ID, title: "T08 супергруппа", type: "supergroup" },
        date: Math.floor(NOW.getTime() / 1_000),
        from: user(1),
        new_chat_member: botMember(true),
        old_chat_member: botMember(false),
      },
      update_id: nextUpdate(),
    });
    const created = await handler.handle(groupMessage(nextUpdate(), 1, "/newgame"));
    expect(created).toMatchObject({ code: "APPLIED", revision: 0 });
    const matchId = created.matchId;
    if (matchId === undefined) {
      throw new Error("Lobby creation returned no match ID");
    }
    const [lobbyOutbox] = await database.orm
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.dedupeKey, `match:${matchId}:lobby-created`));
    if (lobbyOutbox === undefined) {
      throw new Error("Lobby creation returned no deep link");
    }
    const startToken = deepLinkToken(lobbyOutbox.payload);
    expect(startToken).not.toContain(matchId);

    const processedBeforeFreeText = await database.orm.select().from(schema.processedUpdates);
    await expect(
      handler.handle(groupMessage(nextUpdate(), 1, "обычная групповая переписка")),
    ).resolves.toEqual({ code: "IGNORED" });
    expect(await database.orm.select().from(schema.processedUpdates)).toHaveLength(
      processedBeforeFreeText.length,
    );

    const join = async (id: number): Promise<string> => {
      await handler.handle(privateMessage(nextUpdate(), id, `/start ${startToken}`));
      return callbackToken(database, "JOIN_LOBBY", id);
    };

    statuses.set(7, "creator");
    const creatorJoin = await join(7);
    await expect(
      handler.handle(callbackUpdate(nextUpdate(), 7, creatorJoin, "private")),
    ).resolves.toMatchObject({ code: "MEMBERSHIP_FORBIDDEN" });
    expect(await database.orm.select().from(schema.matchPlayers)).toHaveLength(0);
    statuses.set(7, "member");
    await expect(
      handler.handle(callbackUpdate(nextUpdate(), 7, creatorJoin, "private")),
    ).resolves.toMatchObject({ code: "APPLIED" });

    statuses.set(8, "administrator");
    const formerAdministratorJoin = await join(8);
    await expect(
      handler.handle(callbackUpdate(nextUpdate(), 8, formerAdministratorJoin, "private")),
    ).resolves.toMatchObject({ code: "MEMBERSHIP_FORBIDDEN" });
    statuses.set(8, "member");
    await expect(
      handler.handle(callbackUpdate(nextUpdate(), 8, formerAdministratorJoin, "private")),
    ).resolves.toMatchObject({ code: "APPLIED" });

    for (let id = 1; id <= 6; id += 1) {
      const joinToken = await join(id);
      if (id === 2) {
        const wrongActorUpdate = nextUpdate();
        await expect(
          handler.handle(callbackUpdate(wrongActorUpdate, 3, joinToken, "private")),
        ).resolves.toMatchObject({ code: "CALLBACK_FORBIDDEN" });
      }
      const joinUpdate = callbackUpdate(nextUpdate(), id, joinToken, "private");
      const first = await handler.handle(joinUpdate);
      const duplicate = await handler.handle(joinUpdate);
      expect(first).toMatchObject({ code: "APPLIED" });
      expect(duplicate).toEqual(first);
    }
    expect(await database.orm.select().from(schema.matchPlayers)).toHaveLength(8);

    await expect(handler.handle(privateMessage(nextUpdate(), 7, "/leave"))).resolves.toMatchObject({
      code: "APPLIED",
    });
    await expect(handler.handle(privateMessage(nextUpdate(), 8, "/leave"))).resolves.toMatchObject({
      code: "APPLIED",
    });
    expect(await database.orm.select().from(schema.matchPlayers)).toHaveLength(6);

    const staleJoin = await join(9);
    const expiredJoin = await join(10);
    await database.orm
      .update(schema.callbackTokens)
      .set({ expiresAt: new Date(NOW.getTime() - 1) })
      .where(eq(schema.callbackTokens.token, expiredJoin));
    await expect(
      handler.handle(callbackUpdate(nextUpdate(), 10, expiredJoin, "private")),
    ).resolves.toMatchObject({ code: "CALLBACK_EXPIRED" });

    const beginReady = await callbackToken(database, "BEGIN_READY_CHECK", 1);
    await expect(
      handler.handle(callbackUpdate(nextUpdate(), 1, beginReady, "supergroup")),
    ).resolves.toMatchObject({ code: "APPLIED", revision: 1 });
    await expect(
      handler.handle(callbackUpdate(nextUpdate(), 9, staleJoin, "private")),
    ).resolves.toMatchObject({ code: "STALE_ACTION", revision: 1 });

    await handler.handle({
      chat_member: {
        chat: { id: CHAT_ID, title: "T08 супергруппа", type: "supergroup" },
        date: Math.floor(NOW.getTime() / 1_000),
        from: user(1),
        new_chat_member: member(6, "administrator"),
        old_chat_member: member(6, "member"),
      },
      update_id: nextUpdate(),
    });
    statuses.set(6, "administrator");
    const readySix = await callbackToken(database, "READY", 6);
    await expect(
      handler.handle(callbackUpdate(nextUpdate(), 6, readySix, "private")),
    ).resolves.toMatchObject({ code: "MEMBERSHIP_FORBIDDEN" });
    statuses.set(6, "member");

    dmAvailable.set(5, false);
    const readyFive = await callbackToken(database, "READY", 5);
    await expect(
      handler.handle(callbackUpdate(nextUpdate(), 5, readyFive, "private")),
    ).resolves.toMatchObject({ code: "DM_UNAVAILABLE" });
    dmAvailable.set(5, true);

    for (let id = 1; id <= 6; id += 1) {
      const readyToken = await callbackToken(database, "READY", id);
      const readyUpdate = callbackUpdate(nextUpdate(), id, readyToken, "private");
      await expect(handler.handle(readyUpdate)).resolves.toMatchObject({ code: "APPLIED" });
      if (id === 1) {
        await expect(
          handler.handle(callbackUpdate(nextUpdate(), id, readyToken, "private")),
        ).resolves.toMatchObject({
          code: "APPLIED",
        });
      }
    }

    const startMatch = await callbackToken(database, "START_MATCH", 1);
    requiredBotRights = false;
    await expect(
      handler.handle(callbackUpdate(nextUpdate(), 1, startMatch, "private")),
    ).resolves.toMatchObject({ code: "BOT_PERMISSIONS_MISSING", revision: 1 });
    requiredBotRights = true;
    await expect(
      handler.handle(callbackUpdate(nextUpdate(), 2, startMatch, "private")),
    ).resolves.toMatchObject({ code: "CALLBACK_FORBIDDEN" });
    await expect(
      handler.handle(callbackUpdate(nextUpdate(), 1, startMatch, "private")),
    ).resolves.toMatchObject({ code: "APPLIED", revision: 2 });

    const [privateDeal] = await database.orm
      .select()
      .from(schema.matches)
      .where(eq(schema.matches.id, matchId));
    expect(privateDeal).toMatchObject({ phase: "PRIVATE_DEAL", revision: 2, status: "ACTIVE" });
    expect(privateDeal?.stateJson.scenarioId).toBe(
      selectScenarioId(Math.floor(NOW.getTime() % 2_147_483_647), content),
    );
    const dealtPlayers = await database.orm
      .select()
      .from(schema.matchPlayers)
      .where(eq(schema.matchPlayers.matchId, matchId));
    const ranks = new Map(content.cards.statuses.map((status) => [status.id, status.rank]));
    const highestStatusPlayer = [...dealtPlayers].sort(
      (left, right) =>
        (ranks.get(right.secretJson.cards.statusId ?? "") ?? -1) -
        (ranks.get(left.secretJson.cards.statusId ?? "") ?? -1),
    )[0];
    expect(privateDeal?.stateJson.leaderPlayerId).toBe(highestStatusPlayer?.playerId);

    const publicPayloads = (await database.orm.select().from(schema.outbox))
      .filter((row) => row.audience === "public")
      .map((row) => JSON.stringify(row.payload))
      .join("\n");
    expect(publicPayloads).not.toMatch(/SNITCH|PRISONER|status_[a-z]|item_[a-z]|task_[a-z]/u);
    const privateCardMessages = (await database.orm.select().from(schema.outbox)).filter(
      (row) =>
        row.audience.startsWith("player:") &&
        String(row.payload["text"]).includes("Ваш личный набор"),
    );
    expect(privateCardMessages).toHaveLength(6);

    for (let id = 1; id <= 6; id += 1) {
      const acknowledge = await callbackToken(database, "ACK_CARDS", id);
      if (id === 1) {
        await expect(
          handler.handle(callbackUpdate(nextUpdate(), id, acknowledge, "supergroup")),
        ).resolves.toMatchObject({ code: "CALLBACK_FORBIDDEN" });
      }
      await expect(
        handler.handle(callbackUpdate(nextUpdate(), id, acknowledge, "private")),
      ).resolves.toMatchObject({ code: "APPLIED" });
    }

    const [revealing] = await database.orm
      .select()
      .from(schema.matches)
      .where(eq(schema.matches.id, matchId));
    expect(revealing).toMatchObject({ phase: "STATUS_REVEAL", revision: 3, status: "ACTIVE" });
    const deadlineBeforeExtension = revealing?.deadlineAt;
    await expect(handler.handle(groupMessage(nextUpdate(), 2, "/extend"))).resolves.toMatchObject({
      code: "CALLBACK_FORBIDDEN",
      revision: 3,
    });
    await expect(handler.handle(groupMessage(nextUpdate(), 1, "/extend"))).resolves.toMatchObject({
      code: "APPLIED",
      revision: 4,
    });
    await expect(handler.handle(groupMessage(nextUpdate(), 1, "/extend"))).resolves.toMatchObject({
      code: "STALE_ACTION",
      revision: 4,
    });
    expect(
      (await database.orm.select().from(schema.matchPlayers)).every(
        (row) => row.publicState.acknowledgedCards,
      ),
    ).toBe(true);

    const loadedState = await database.orm.transaction((transaction) =>
      new PostgresActionTransaction(transaction).loadMatchForUpdate(matchId),
    );
    expect(loadedState).toMatchObject({
      hostExtensionUsed: true,
      leaderPlayerId: highestStatusPlayer?.playerId,
      phase: "STATUS_REVEAL",
      revision: 4,
      seatCount: 6,
    });
    expect(
      Date.parse(loadedState?.deadlineAt ?? "") - (deadlineBeforeExtension?.getTime() ?? 0),
    ).toBe(60_000);
    expect(loadedState?.players).toHaveLength(6);
    expect(loadedState?.players.every((player) => player.acknowledgedCards)).toBe(true);
    expect(await database.orm.select().from(schema.activePlayerClaims)).toHaveLength(6);
  });
});
