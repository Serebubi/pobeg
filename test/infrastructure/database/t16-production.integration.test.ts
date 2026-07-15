import { resolve } from "node:path";

import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createLobbyState, type MatchState } from "../../../src/domain/game/index.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";
import {
  createDatabaseRuntime,
  type DatabaseRuntime,
} from "../../../src/infrastructure/database/database-runtime.js";
import { PostgresActionRepository } from "../../../src/infrastructure/database/postgres-action-repository.js";
import { PostgresOperatorRepository } from "../../../src/infrastructure/database/postgres-operator-repository.js";
import { PostgresPrivacyRepository } from "../../../src/infrastructure/database/postgres-privacy-repository.js";
import { ProductionReadinessProbe } from "../../../src/infrastructure/database/production-readiness-probe.js";
import { PostgresTelegramLobbyRepository } from "../../../src/infrastructure/database/postgres-telegram-lobby-repository.js";
import * as schema from "../../../src/infrastructure/database/schema.js";

const databaseUrl = process.env["TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const integrationDescribe = databaseUrl === undefined ? describe.skip : describe;
const NOW = new Date("2026-07-16T10:00:00.000Z");

async function clearDatabase(database: DatabaseRuntime): Promise<void> {
  await database.orm.delete(schema.operatorAuditEvents);
  await database.orm.delete(schema.runtimeControls);
  await database.orm.delete(schema.callbackTokens);
  await database.orm.delete(schema.activePlayerClaims);
  await database.orm.delete(schema.lobbyTokens);
  await database.orm.delete(schema.outbox);
  await database.orm.delete(schema.scheduledJobs);
  await database.orm.delete(schema.gameEvents);
  await database.orm.delete(schema.actionReceipts);
  await database.orm.delete(schema.processedUpdates);
  await database.orm.delete(schema.matchDebriefs);
  await database.orm.delete(schema.profileMatchApplications);
  await database.orm.delete(schema.profiles);
  await database.orm.delete(schema.matchPlayers);
  await database.orm.delete(schema.matches);
  await database.orm.delete(schema.users);
  await database.orm.delete(schema.chatInstallations);
  await database.orm.delete(schema.contentBundles);
}

integrationDescribe("T16 PostgreSQL production operations", () => {
  let database: DatabaseRuntime;
  let content: Awaited<ReturnType<typeof loadContentBundle>>;

  beforeAll(async () => {
    if (databaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required");
    database = createDatabaseRuntime(databaseUrl);
    await migrate(database.orm, { migrationsFolder: resolve(process.cwd(), "drizzle") });
    content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
  });

  beforeEach(async () => clearDatabase(database));
  afterAll(async () => {
    await clearDatabase(database);
    await database.close();
  });

  async function createMatch(
    matchId: string,
    firstTelegramId: number,
    status: MatchState["status"],
  ) {
    const chatId = BigInt(-1_600_000_000_000 - firstTelegramId);
    await database.orm.insert(schema.chatInstallations).values({
      chatId,
      permissionSnapshot: {},
      title: "T16",
    });
    await database.orm.insert(schema.contentBundles).values({
      active: true,
      hash: content.contentHash,
      manifestJson: { ...content.manifest },
      version: content.bundleVersion,
    });
    const players = Array.from({ length: 6 }, (_, index) => {
      const userId = `tg:${String(firstTelegramId + index)}`;
      return { id: `player:${userId}`, seat: index + 1, userId };
    });
    const host = players[0];
    if (host === undefined) throw new Error("T16 fixture requires a host");
    await database.orm.insert(schema.users).values(
      players.map(({ userId }, index) => ({
        displayName: index === 0 ? "Личные Данные" : `Игрок ${String(index + 1)}`,
        dmChatId: BigInt(firstTelegramId + index),
        id: userId,
        telegramUserId: BigInt(firstTelegramId + index),
      })),
    );
    const lobby = createLobbyState(
      {
        groupChatId: chatId.toString(),
        hostPlayerId: host.id,
        id: matchId,
        players,
        revealOrder: players.map(({ id }) => id),
        scenarioId: content.verticalSlice.scenarioId,
        seed: firstTelegramId,
      },
      content,
    );
    const state: MatchState = {
      ...lobby,
      phase: status === "COMPLETED" ? "DEBRIEF" : lobby.phase,
      statsEligibility: status !== "ABORTED",
      status,
    };
    await new PostgresActionRepository(database.orm).createMatch(state);
    return state;
  }

  it("blocks active deletion and anonymizes identifiers after completion without breaking references", async () => {
    const activeId = "00000000-0000-4000-8000-000000016001";
    await createMatch(activeId, 16_001, "LOBBY");
    const telegram = new PostgresTelegramLobbyRepository(database.orm, content);

    await expect(
      telegram.deleteProfile({
        now: NOW,
        updateId: 16_001n,
        user: { first_name: "Личные", id: 16_001 },
      }),
    ).resolves.toMatchObject({ code: "PROFILE_ACTIVE_MATCH", matchId: activeId });

    await clearDatabase(database);
    const completedId = "00000000-0000-4000-8000-000000016101";
    await createMatch(completedId, 16_101, "COMPLETED");
    await expect(
      telegram.deleteProfile({
        now: NOW,
        updateId: 16_101n,
        user: { first_name: "Личные", id: 16_101 },
      }),
    ).resolves.toEqual({ code: "PROFILE_ANONYMIZED" });

    const users = await database.orm.select().from(schema.users);
    const [match] = await database.orm
      .select({ state: schema.matches.stateJson })
      .from(schema.matches)
      .where(eq(schema.matches.id, completedId));
    const players = await database.orm
      .select()
      .from(schema.matchPlayers)
      .where(eq(schema.matchPlayers.matchId, completedId));
    const player = players.find(({ userId }) => userId.startsWith("anon:"));
    expect(users).not.toContainEqual(expect.objectContaining({ id: "tg:16101" }));
    expect(users).toContainEqual(
      expect.objectContaining({ anonymizedAt: NOW, telegramUserId: null }),
    );
    expect(player?.userId).toMatch(/^anon:/u);
    expect(player?.playerId).toMatch(/^player:anon:/u);
    expect(JSON.stringify(match?.state)).not.toMatch(/tg:16101|Личные Данные/u);
  });

  it("audits operator controls, terminates without rewriting history, retries once, and expires relay data", async () => {
    const matchId = "00000000-0000-4000-8000-000000016201";
    await createMatch(matchId, 16_201, "ACTIVE");
    const operator = new PostgresOperatorRepository(database.orm);
    await expect(
      new ProductionReadinessProbe({
        bundleHash: content.contentHash,
        bundleVersion: content.bundleVersion,
        database,
      }).check(),
    ).resolves.toBeUndefined();

    await expect(operator.setAdmissions(false, "maintenance", NOW)).resolves.toBe("APPLIED");
    await expect(operator.isAdmissionsOpen()).resolves.toBe(false);
    await expect(operator.emergencyTerminate(matchId, "database maintenance", NOW)).resolves.toBe(
      "APPLIED",
    );
    await expect(operator.emergencyTerminate(matchId, "database maintenance", NOW)).resolves.toBe(
      "NO_OP",
    );
    const [match] = await database.orm
      .select()
      .from(schema.matches)
      .where(eq(schema.matches.id, matchId));
    const events = await database.orm
      .select()
      .from(schema.gameEvents)
      .where(eq(schema.gameEvents.matchId, matchId));
    expect(match).toMatchObject({ revision: 1, status: "ABORTED" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ sequence: 1, type: "MATCH_CANCELLED" });

    const [emergencyDelivery] = await database.orm
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.matchId, matchId));
    if (emergencyDelivery === undefined) throw new Error("Missing emergency outbox delivery");
    await database.orm
      .update(schema.outbox)
      .set({ failedAt: NOW, failureCode: "TELEGRAM_REQUEST_REJECTED" })
      .where(eq(schema.outbox.id, emergencyDelivery.id));
    await expect(operator.retryOutbox(emergencyDelivery.id, NOW)).resolves.toBe("APPLIED");
    await expect(operator.retryOutbox(emergencyDelivery.id, NOW)).resolves.toBe("NO_OP");

    await operator.recordAudit({
      action: "EMERGENCY_TERMINATE",
      authorized: true,
      occurredAt: NOW,
      reason: "database maintenance",
      requestId: "request-t16",
      resultCode: "APPLIED",
      targetId: matchId,
      targetType: "match",
    });
    await expect(operator.listAudit(10)).resolves.toContainEqual(
      expect.objectContaining({ requestId: "request-t16", targetId: matchId }),
    );

    const old = new Date("2026-06-01T00:00:00.000Z");
    await database.orm.insert(schema.gameEvents).values({
      audience: "system",
      eventId: "00000000-0000-4000-8000-000000016299",
      matchId,
      occurredAt: old,
      payload: { text: "private relay text" },
      revision: 1,
      sequence: 2,
      type: "PENALTY_RELAY_MESSAGE_ACCEPTED",
    });
    await database.orm.insert(schema.outbox).values({
      audience: "player:someone",
      createdAt: old,
      dedupeKey: "relay:old-message",
      id: "00000000-0000-4000-8000-000000016298",
      matchId,
      method: "sendMessage",
      payload: { text: "private relay text" },
    });
    await expect(
      new PostgresPrivacyRepository(database.orm).cleanupExpiredRelayData(
        new Date("2026-06-16T10:00:00.000Z"),
        NOW,
      ),
    ).resolves.toBe(2);
    const [expiredEvent] = await database.orm
      .select({ payload: schema.gameEvents.payload })
      .from(schema.gameEvents)
      .where(eq(schema.gameEvents.eventId, "00000000-0000-4000-8000-000000016299"));
    const [expiredDelivery] = await database.orm
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.id, "00000000-0000-4000-8000-000000016298"));
    expect(expiredEvent?.payload).toEqual({ retention: "expired" });
    expect(expiredDelivery).toMatchObject({
      failureCode: "RETENTION_EXPIRED",
      payload: { retention: "expired" },
    });
  });
});
