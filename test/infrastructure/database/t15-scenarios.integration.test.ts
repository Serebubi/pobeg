import { resolve } from "node:path";

import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { selectScenarioId } from "../../../src/domain/game/index.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";
import {
  createDatabaseRuntime,
  type DatabaseRuntime,
} from "../../../src/infrastructure/database/database-runtime.js";
import { PostgresTelegramLobbyRepository } from "../../../src/infrastructure/database/postgres-telegram-lobby-repository.js";
import * as schema from "../../../src/infrastructure/database/schema.js";

const databaseUrl = process.env["TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const integrationDescribe = databaseUrl === undefined ? describe.skip : describe;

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

integrationDescribe("T15 PostgreSQL production scenario selection", () => {
  let database: DatabaseRuntime;

  beforeAll(async () => {
    if (databaseUrl === undefined) throw new Error("Integration database is required");
    database = createDatabaseRuntime(databaseUrl);
    await migrate(database.orm, { migrationsFolder: resolve(process.cwd(), "drizzle") });
  });

  afterAll(async () => {
    await clearDatabase(database);
    await database.close();
  });

  it("persists every bundle scenario through the real lobby repository", async () => {
    await clearDatabase(database);
    const content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
    const repository = new PostgresTelegramLobbyRepository(database.orm, content);
    for (const [index, expectedScenario] of content.scenarios.scenarios.entries()) {
      const seed = Array.from({ length: 10_000 }, (_, candidate) => candidate).find(
        (candidate) => selectScenarioId(candidate, content) === expectedScenario.id,
      );
      if (seed === undefined) throw new Error(`No seed reaches ${expectedScenario.id}`);
      const telegramId = 15_000 + index;
      const host = { first_name: `T15 ${String(index)}`, id: telegramId };
      await repository.bindPrivateChat({
        callbackToken: `bind-${String(index)}`,
        chatId: BigInt(telegramId),
        lobbyTokenHash: null,
        now: new Date("2026-07-15T12:00:00.000Z"),
        updateId: BigInt(150_000 + index * 2),
        user: host,
      });
      const matchId = `00000000-0000-4000-8000-${String(151_500 + index).padStart(12, "0")}`;
      await expect(
        repository.createLobby({
          actorMember: { status: "member", user: host },
          botMember: {
            can_invite_users: true,
            can_restrict_members: true,
            status: "administrator",
            user: { first_name: "Pobeg", id: 777_000 },
          },
          botUserId: 777_000n,
          callbackToken: `ready-${String(index)}`,
          chatId: BigInt(-1_001_515_000 - index),
          chatTitle: `T15 ${String(expectedScenario.title)}`,
          deepLink: `https://t.me/pobeg_test_bot?start=t15-${String(index)}`,
          host,
          lobbyTokenExpiresAt: new Date("2026-07-16T12:00:00.000Z"),
          lobbyTokenHash: String(index + 1).repeat(64),
          matchId,
          now: new Date("2026-07-15T12:00:00.000Z"),
          seed,
          updateId: BigInt(150_001 + index * 2),
        }),
      ).resolves.toMatchObject({ code: "APPLIED", matchId });
      const [stored] = await database.orm
        .select({ state: schema.matches.stateJson })
        .from(schema.matches)
        .where(eq(schema.matches.id, matchId));
      expect(stored?.state.scenarioId).toBe(expectedScenario.id);
    }
  });
});
