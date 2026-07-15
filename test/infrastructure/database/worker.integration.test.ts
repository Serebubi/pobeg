import { resolve } from "node:path";

import { asc, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { SubmitAction } from "../../../src/application/actions/index.js";
import type { GameContentBundle } from "../../../src/application/content/content-bundle.js";
import {
  HandleDeadline,
  type DeadlineTransaction,
  type DeadlineTransactionRepository,
} from "../../../src/application/deadlines/index.js";
import {
  DeliverOutbox,
  PermanentTelegramDeliveryError,
  TelegramFloodWaitError,
  TransientTelegramDeliveryError,
} from "../../../src/application/outbox/index.js";
import {
  createLobbyState,
  type MatchState,
  type ResolutionContext,
  type StartReadyCheckCommand,
} from "../../../src/domain/game/index.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";
import {
  createDatabaseRuntime,
  type DatabaseRuntime,
} from "../../../src/infrastructure/database/database-runtime.js";
import { PostgresActionRepository } from "../../../src/infrastructure/database/postgres-action-repository.js";
import { PostgresWorkerRepository } from "../../../src/infrastructure/database/postgres-worker-repository.js";
import * as schema from "../../../src/infrastructure/database/schema.js";
import { ScheduledJobsWorker } from "../../../src/processes/worker/scheduled-jobs-worker.js";

const MATCH_ID = "00000000-0000-4000-8000-000000000071";
const GROUP_CHAT_ID = -1_007_000_000_071n;
const ACTION_AT = "2026-07-15T10:00:00.000Z";
const WORKER_AT = new Date("2026-07-15T10:02:00.000Z");
const LEASE_MS = 30_000;
const databaseUrl = process.env["TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const integrationDescribe = databaseUrl === undefined ? describe.skip : describe;

function uuidFor(ordinal: number): string {
  return `00000000-0000-4000-8000-${String(ordinal).padStart(12, "0")}`;
}

function createContext(now: string, namespace = 10_000): ResolutionContext {
  return {
    createId: (kind, ordinal) => {
      const kindOffset = kind === "EVENT" ? 0 : kind === "JOB" ? 1_000 : 2_000;
      return uuidFor(namespace + kindOffset + ordinal);
    },
    now,
  };
}

function createLobby(content: GameContentBundle): MatchState {
  const players = Array.from({ length: 6 }, (_, index) => ({
    id: `p${String(index + 1)}`,
    seat: index + 1,
    userId: `user-${String(index + 1)}`,
  }));

  return createLobbyState(
    {
      groupChatId: GROUP_CHAT_ID.toString(),
      hostPlayerId: "p1",
      id: MATCH_ID,
      players,
      revealOrder: players.map((player) => player.id),
      scenarioId: content.verticalSlice.scenarioId,
      seed: 2_026_071,
    },
    content,
  );
}

function startCommand(): StartReadyCheckCommand {
  return {
    actionId: uuidFor(70_001),
    actorId: "user-1",
    expectedRevision: 0,
    issuedAt: ACTION_AT,
    matchId: MATCH_ID,
    payload: {},
    type: "START_READY_CHECK",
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

async function seedReadyCheck(
  database: DatabaseRuntime,
  actionRepository: PostgresActionRepository,
  content: GameContentBundle,
): Promise<string> {
  await database.orm.insert(schema.contentBundles).values({
    active: true,
    hash: content.contentHash,
    manifestJson: { ...content.manifest },
    version: content.bundleVersion,
  });
  await database.orm.insert(schema.chatInstallations).values({
    chatId: GROUP_CHAT_ID,
    permissionSnapshot: { canInviteUsers: true, canRestrictMembers: true },
    title: "T07 integration match",
  });
  await database.orm.insert(schema.users).values(
    Array.from({ length: 6 }, (_, index) => ({
      id: `user-${String(index + 1)}`,
      telegramUserId: BigInt(70_000 + index),
    })),
  );
  await actionRepository.createMatch(createLobby(content));

  const receipt = await new SubmitAction({
    content,
    createResolutionContext: () => createContext(ACTION_AT),
    repository: actionRepository,
  }).execute({ command: startCommand(), telegramUpdateId: 70_001n });
  const jobId = receipt.jobIds[0];
  if (jobId === undefined) {
    throw new Error("Ready check did not create a deadline job");
  }

  await database.orm
    .update(schema.scheduledJobs)
    .set({ runAt: new Date(ACTION_AT) })
    .where(eq(schema.scheduledJobs.id, jobId));
  return jobId;
}

async function insertOutbox(
  database: DatabaseRuntime,
  overrides: Partial<typeof schema.outbox.$inferInsert> = {},
): Promise<string> {
  const id = overrides.id ?? uuidFor(80_001);
  await database.orm.insert(schema.outbox).values({
    audience: "public",
    availableAt: WORKER_AT,
    dedupeKey: `match:${MATCH_ID}:event:1:public`,
    id,
    matchId: MATCH_ID,
    method: "sendMessage",
    payload: { chat_id: GROUP_CHAT_ID.toString(), text: "phase changed" },
    ...overrides,
  });
  return id;
}

function deadlineHandler(
  content: GameContentBundle,
  repository: DeadlineTransactionRepository,
  now = WORKER_AT.toISOString(),
): HandleDeadline {
  return new HandleDeadline({
    content,
    createResolutionContext: () => createContext(now, 30_000),
    repository,
  });
}

integrationDescribe("PostgreSQL T07 workers", () => {
  let actionRepository: PostgresActionRepository;
  let content: GameContentBundle;
  let database: DatabaseRuntime;
  let repository: PostgresWorkerRepository;
  let jobId: string;

  beforeAll(async () => {
    if (databaseUrl === undefined) {
      throw new Error("The integration suite requires DATABASE_URL or TEST_DATABASE_URL");
    }

    database = createDatabaseRuntime(databaseUrl);
    await migrate(database.orm, { migrationsFolder: resolve(process.cwd(), "drizzle") });
    content = await loadContentBundle({
      bundleDirectoryPath: resolve(process.cwd(), "content"),
      schemaDirectoryPath: resolve(process.cwd(), "schemas"),
    });
    actionRepository = new PostgresActionRepository(database.orm);
    repository = new PostgresWorkerRepository(database.orm);
  });

  afterAll(async () => {
    await clearDatabase(database);
    await database.close();
  });

  beforeEach(async () => {
    await clearDatabase(database);
    jobId = await seedReadyCheck(database, actionRepository, content);
  });

  it("lets only one of two workers claim and apply the same due job", async () => {
    const workerOptions = {
      clock: () => WORKER_AT,
      handleDeadline: deadlineHandler(content, repository),
      leaseDurationMs: LEASE_MS,
      repository,
    } as const;
    const processed = await Promise.all([
      new ScheduledJobsWorker(workerOptions).runOnce(),
      new ScheduledJobsWorker(workerOptions).runOnce(),
    ]);

    expect(processed.sort()).toEqual([0, 1]);
    const [match] = await database.orm.select().from(schema.matches);
    const [job] = await database.orm.select().from(schema.scheduledJobs);
    expect(match).toMatchObject({ phase: null, revision: 2, status: "LOBBY" });
    expect(job).toMatchObject({ attempts: 1, completionCode: "APPLIED", leaseToken: null });
    expect(await database.orm.select().from(schema.gameEvents)).toHaveLength(2);
  });

  it("makes duplicate claims and repeated execution safe", async () => {
    const claims = await Promise.all([
      repository.claimDueScheduledJobs({
        leaseDurationMs: LEASE_MS,
        limit: 1,
        now: WORKER_AT,
      }),
      repository.claimDueScheduledJobs({
        leaseDurationMs: LEASE_MS,
        limit: 1,
        now: WORKER_AT,
      }),
    ]);
    const claimed = claims.flat();
    expect(claimed).toHaveLength(1);

    const handler = deadlineHandler(content, repository);
    const claim = claimed[0];
    if (claim === undefined) {
      throw new Error("Expected one claim");
    }
    await expect(handler.execute({ jobId, leaseToken: claim.leaseToken })).resolves.toBe("APPLIED");
    await expect(handler.execute({ jobId, leaseToken: claim.leaseToken })).resolves.toBe(
      "LEASE_LOST",
    );

    const [match] = await database.orm.select().from(schema.matches);
    expect(match?.revision).toBe(2);
    expect(await database.orm.select().from(schema.gameEvents)).toHaveLength(2);
  });

  it("recovers an abandoned job after lease expiry and rejects the old lease", async () => {
    const [first] = await repository.claimDueScheduledJobs({
      leaseDurationMs: LEASE_MS,
      limit: 1,
      now: WORKER_AT,
    });
    if (first === undefined) {
      throw new Error("Expected the first lease");
    }

    await expect(
      repository.claimDueScheduledJobs({
        leaseDurationMs: LEASE_MS,
        limit: 1,
        now: new Date(WORKER_AT.getTime() + LEASE_MS - 1),
      }),
    ).resolves.toEqual([]);
    const [recovered] = await repository.claimDueScheduledJobs({
      leaseDurationMs: LEASE_MS,
      limit: 1,
      now: new Date(WORKER_AT.getTime() + LEASE_MS),
    });
    if (recovered === undefined) {
      throw new Error("Expected the expired lease to be recovered");
    }
    expect(recovered.leaseToken).not.toBe(first.leaseToken);

    const handler = deadlineHandler(content, repository);
    await expect(handler.execute({ jobId, leaseToken: first.leaseToken })).resolves.toBe(
      "LEASE_LOST",
    );
    await expect(handler.execute({ jobId, leaseToken: recovered.leaseToken })).resolves.toBe(
      "APPLIED",
    );
    const [job] = await database.orm.select().from(schema.scheduledJobs);
    expect(job).toMatchObject({ attempts: 2, completionCode: "APPLIED" });
  });

  it.each([
    ["revision", { expectedRevision: 0 }],
    ["phase", { phase: "PRIVATE_DEAL" }],
  ] as const)("completes a stale %s deadline as a normal no-op", async (_kind, update) => {
    await database.orm
      .update(schema.scheduledJobs)
      .set(update)
      .where(eq(schema.scheduledJobs.id, jobId));
    const [claim] = await repository.claimDueScheduledJobs({
      leaseDurationMs: LEASE_MS,
      limit: 1,
      now: WORKER_AT,
    });
    if (claim === undefined) {
      throw new Error("Expected a stale job claim");
    }

    await expect(
      deadlineHandler(content, repository).execute({ jobId, leaseToken: claim.leaseToken }),
    ).resolves.toBe("NO_OP");
    const [match] = await database.orm.select().from(schema.matches);
    const [job] = await database.orm.select().from(schema.scheduledJobs);
    expect(match).toMatchObject({ phase: "READY_CHECK", revision: 1 });
    expect(job).toMatchObject({ completionCode: "NO_OP", leaseToken: null });
    expect(await database.orm.select().from(schema.gameEvents)).toHaveLength(1);
  });

  it("rolls back every HandleDeadline mutation when completion fails", async () => {
    const [claim] = await repository.claimDueScheduledJobs({
      leaseDurationMs: LEASE_MS,
      limit: 1,
      now: WORKER_AT,
    });
    if (claim === undefined) {
      throw new Error("Expected a deadline claim");
    }
    const failingRepository: DeadlineTransactionRepository = {
      withDeadlineTransaction: <T>(
        operation: (transaction: DeadlineTransaction) => Promise<T>,
      ): Promise<T> =>
        repository.withDeadlineTransaction((transaction) =>
          operation({
            completeJob: () => {
              throw new Error("injected deadline completion failure");
            },
            loadClaimedJobForUpdate: (id, token) => transaction.loadClaimedJobForUpdate(id, token),
            loadGameEvents: (matchId) => transaction.loadGameEvents(matchId),
            loadMatchForUpdate: (matchId) => transaction.loadMatchForUpdate(matchId),
            persistAcceptedResolution: (state, resolution) =>
              transaction.persistAcceptedResolution(state, resolution),
          }),
        ),
    };

    await expect(
      deadlineHandler(content, failingRepository).execute({
        jobId,
        leaseToken: claim.leaseToken,
      }),
    ).rejects.toThrow("injected deadline completion failure");
    const [match] = await database.orm.select().from(schema.matches);
    const jobs = await database.orm
      .select()
      .from(schema.scheduledJobs)
      .orderBy(asc(schema.scheduledJobs.createdAt));
    expect(match).toMatchObject({ phase: "READY_CHECK", revision: 1 });
    expect(match?.stateJson.eventSequence).toBe(1);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ completedAt: null, leaseToken: claim.leaseToken });
    expect(await database.orm.select().from(schema.gameEvents)).toHaveLength(1);
  });

  it("delivers committed outbox after restart and never repeats a successful send", async () => {
    const outboxId = await insertOutbox(database);
    const send = vi.fn(() => Promise.resolve());
    const firstProcess = new DeliverOutbox({
      clock: () => WORKER_AT,
      repository,
      sender: { send },
    });

    await expect(firstProcess.runOnce()).resolves.toBe(1);
    await expect(
      new DeliverOutbox({ clock: () => WORKER_AT, repository, sender: { send } }).runOnce(),
    ).resolves.toBe(0);
    expect(send).toHaveBeenCalledOnce();
    const [row] = await database.orm
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.id, outboxId));
    expect(row).toMatchObject({ attempts: 1, failedAt: null, leaseToken: null });
    expect(row?.sentAt?.toISOString()).toBe(WORKER_AT.toISOString());
  });

  it("uses SKIP LOCKED so two outbox workers send one row once", async () => {
    await insertOutbox(database);
    const send = vi.fn(() => Promise.resolve());
    const createWorker = () =>
      new DeliverOutbox({ clock: () => WORKER_AT, repository, sender: { send } });

    const processed = await Promise.all([createWorker().runOnce(), createWorker().runOnce()]);
    expect(processed.sort()).toEqual([0, 1]);
    expect(send).toHaveBeenCalledOnce();
  });

  it("keeps one editable T13 public phase panel across revisions", async () => {
    const firstId = await insertOutbox(database, {
      dedupeKey: `match:${MATCH_ID}:revision:20:t13:public-panel`,
      id: uuidFor(80_020),
      payload: {
        _pobeg: { kind: "T13_PUBLIC_PANEL" },
        chat_id: GROUP_CHAT_ID.toString(),
        text: "stage one",
      },
    });
    const [first] = await repository.claimDueOutbox({
      leaseDurationMs: LEASE_MS,
      limit: 10,
      now: WORKER_AT,
    });
    expect(first).toMatchObject({ id: firstId, method: "sendMessage" });
    if (first === undefined) throw new Error("Expected the first T13 phase panel");
    await expect(
      repository.markOutboxSent(first.id, first.leaseToken, WORKER_AT, { message_id: 321 }),
    ).resolves.toBe(true);

    const secondId = await insertOutbox(database, {
      dedupeKey: `match:${MATCH_ID}:revision:21:t13:public-panel`,
      id: uuidFor(80_021),
      payload: {
        _pobeg: { kind: "T13_PUBLIC_PANEL" },
        chat_id: GROUP_CHAT_ID.toString(),
        text: "stage two",
      },
    });
    const [second] = await repository.claimDueOutbox({
      leaseDurationMs: LEASE_MS,
      limit: 10,
      now: WORKER_AT,
    });
    expect(second).toMatchObject({
      id: secondId,
      method: "editMessageText",
      payload: { message_id: 321, text: "stage two" },
    });
  });

  it("retries transient failures with exponential backoff and jitter", async () => {
    const outboxId = await insertOutbox(database);
    const send = vi
      .fn()
      .mockRejectedValueOnce(new TransientTelegramDeliveryError("temporary outage"))
      .mockResolvedValueOnce(undefined);
    const firstAttempt = new DeliverOutbox({
      baseBackoffMs: 1_000,
      clock: () => WORKER_AT,
      random: () => 0.5,
      repository,
      sender: { send },
    });
    await expect(firstAttempt.runOnce()).resolves.toBe(1);

    const [retry] = await database.orm
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.id, outboxId));
    expect(retry).toMatchObject({ attempts: 1, lastError: "temporary outage", leaseToken: null });
    expect(retry?.availableAt.toISOString()).toBe(
      new Date(WORKER_AT.getTime() + 1_000).toISOString(),
    );
    await expect(
      new DeliverOutbox({
        clock: () => new Date(WORKER_AT.getTime() + 999),
        repository,
        sender: { send },
      }).runOnce(),
    ).resolves.toBe(0);
    await expect(
      new DeliverOutbox({
        clock: () => new Date(WORKER_AT.getTime() + 1_000),
        repository,
        sender: { send },
      }).runOnce(),
    ).resolves.toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("gives Telegram flood-wait priority over ordinary backoff", async () => {
    const outboxId = await insertOutbox(database);
    const send = vi.fn().mockRejectedValue(new TelegramFloodWaitError(7_000));
    await new DeliverOutbox({
      baseBackoffMs: 60_000,
      clock: () => WORKER_AT,
      random: () => 0.999,
      repository,
      sender: { send },
    }).runOnce();

    const [row] = await database.orm
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.id, outboxId));
    expect(row?.availableAt.toISOString()).toBe(
      new Date(WORKER_AT.getTime() + 7_000).toISOString(),
    );
  });

  it("records permanent DM 403 without rolling back the accepted action or leaking payload", async () => {
    const secretText = "private-message-must-not-enter-audit";
    const outboxId = await insertOutbox(database, {
      audience: "player:p1",
      dedupeKey: `match:${MATCH_ID}:event:1:player:p1`,
      payload: { chat_id: "70000", text: secretText },
    });
    const send = vi
      .fn()
      .mockRejectedValue(
        new PermanentTelegramDeliveryError(
          "TELEGRAM_DM_FORBIDDEN",
          "Forbidden: bot was blocked by the user",
          403,
        ),
      );
    await new DeliverOutbox({
      clock: () => WORKER_AT,
      createId: () => uuidFor(90_001),
      repository,
      sender: { send },
    }).runOnce();

    const [match] = await database.orm.select().from(schema.matches);
    const [row] = await database.orm
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.id, outboxId));
    const events = await database.orm
      .select()
      .from(schema.gameEvents)
      .orderBy(asc(schema.gameEvents.sequence));
    expect(match).toMatchObject({ phase: "READY_CHECK", revision: 1 });
    expect(match?.stateJson.eventSequence).toBe(2);
    expect(await database.orm.select().from(schema.actionReceipts)).toHaveLength(1);
    expect(row).toMatchObject({
      failureCode: "TELEGRAM_DM_FORBIDDEN",
      leaseToken: null,
      sentAt: null,
    });
    expect(row?.failedAt?.toISOString()).toBe(WORKER_AT.toISOString());
    expect(events.map((event) => event.type)).toEqual(["PHASE_TRANSITIONED", "DELIVERY_FAILED"]);
    expect(JSON.stringify(events[1]?.payload)).not.toContain(secretText);
    expect(events[1]?.audience).toBe("system");
  });

  it("recovers outbox abandoned after claim and preserves dedupe uniqueness", async () => {
    const outboxId = await insertOutbox(database);
    const [abandoned] = await repository.claimDueOutbox({
      leaseDurationMs: LEASE_MS,
      limit: 1,
      now: WORKER_AT,
    });
    if (abandoned === undefined) {
      throw new Error("Expected an outbox lease");
    }

    const send = vi.fn(() => Promise.resolve());
    await expect(
      new DeliverOutbox({
        clock: () => new Date(WORKER_AT.getTime() + LEASE_MS),
        repository,
        sender: { send },
      }).runOnce(),
    ).resolves.toBe(1);
    expect(send).toHaveBeenCalledOnce();
    await expect(insertOutbox(database, { id: uuidFor(80_002) })).rejects.toThrow();
    const rows = await database.orm
      .select()
      .from(schema.outbox)
      .where(eq(schema.outbox.id, outboxId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attempts: 2, leaseToken: null });
  });
});
