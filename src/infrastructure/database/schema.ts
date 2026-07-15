import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  char,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import type { ActionReceipt } from "../../application/actions/action-transaction-repository.js";
import type { DebriefProjection, ProfileCounters } from "../../domain/game/index.js";
import type {
  StoredMatchPlayerPublicState,
  StoredMatchPlayerSecretState,
  StoredMatchSnapshot,
} from "./match-snapshot-codec.js";

const createdAt = timestamp("created_at", { mode: "date", withTimezone: true })
  .defaultNow()
  .notNull();

export const users = pgTable(
  "users",
  {
    id: text("id").primaryKey(),
    telegramUserId: bigint("telegram_user_id", { mode: "bigint" }).unique(),
    dmChatId: bigint("dm_chat_id", { mode: "bigint" }).unique(),
    displayName: text("display_name"),
    locale: text("locale").default("ru").notNull(),
    createdAt,
    anonymizedAt: timestamp("anonymized_at", { mode: "date", withTimezone: true }),
  },
  (table) => [check("users_locale_not_empty", sql`length(${table.locale}) > 0`)],
);

export const chatInstallations = pgTable("chat_installations", {
  chatId: bigint("chat_id", { mode: "bigint" }).primaryKey(),
  botUserId: bigint("bot_user_id", { mode: "bigint" }),
  botStatus: text("bot_status").notNull().default("left"),
  title: text("title").notNull(),
  permissionSnapshot: jsonb("permission_snapshot")
    .$type<Readonly<Record<string, unknown>>>()
    .notNull(),
  createdAt,
  updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
});

export const contentBundles = pgTable(
  "content_bundles",
  {
    version: text("version").primaryKey(),
    hash: char("hash", { length: 64 }).notNull(),
    manifestJson: jsonb("manifest_json").$type<Readonly<Record<string, unknown>>>().notNull(),
    active: boolean("active").default(false).notNull(),
    createdAt,
  },
  (table) => [
    check("content_bundles_hash_format", sql`${table.hash} ~ '^[0-9a-f]{64}$'`),
    uniqueIndex("content_bundles_one_active_idx")
      .on(table.active)
      .where(sql`${table.active}`),
  ],
);

export const matches = pgTable(
  "matches",
  {
    id: uuid("id").primaryKey(),
    chatId: bigint("chat_id", { mode: "bigint" })
      .notNull()
      .references(() => chatInstallations.chatId),
    hostUserId: text("host_user_id").references(() => users.id),
    status: text("status").notNull(),
    phase: text("phase"),
    revision: integer("revision").notNull(),
    deadlineAt: timestamp("deadline_at", { mode: "date", withTimezone: true }),
    stateJson: jsonb("state_json").$type<StoredMatchSnapshot>().notNull(),
    bundleVersion: text("bundle_version")
      .notNull()
      .references(() => contentBundles.version),
    contentHash: char("content_hash", { length: 64 }).notNull(),
    createdAt,
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("matches_revision_non_negative", sql`${table.revision} >= 0`),
    check("matches_content_hash_format", sql`${table.contentHash} ~ '^[0-9a-f]{64}$'`),
    index("matches_chat_id_idx").on(table.chatId),
    uniqueIndex("matches_one_open_per_chat_idx")
      .on(table.chatId)
      .where(sql`${table.status} in ('LOBBY', 'ACTIVE')`),
    index("matches_phase_deadline_idx").on(table.phase, table.deadlineAt),
  ],
);

export const matchPlayers = pgTable(
  "match_players",
  {
    matchId: uuid("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    playerId: text("player_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    slot: integer("slot").notNull(),
    publicState: jsonb("public_state").$type<StoredMatchPlayerPublicState>().notNull(),
    secretJson: jsonb("secret_json").$type<StoredMatchPlayerSecretState>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.matchId, table.playerId] }),
    uniqueIndex("match_players_match_user_idx").on(table.matchId, table.userId),
    uniqueIndex("match_players_match_slot_idx").on(table.matchId, table.slot),
    index("match_players_user_id_idx").on(table.userId),
    check("match_players_slot_positive", sql`${table.slot} > 0`),
  ],
);

export const gameEvents = pgTable(
  "game_events",
  {
    eventId: uuid("event_id").notNull(),
    matchId: uuid("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    revision: integer("revision").notNull(),
    type: text("type").notNull(),
    actorPlayerId: text("actor_player_id"),
    targetPlayerId: text("target_player_id"),
    audience: text("audience").notNull(),
    payload: jsonb("payload").$type<Readonly<Record<string, unknown>>>().notNull(),
    causalParentId: uuid("causal_parent_id"),
    occurredAt: timestamp("occurred_at", { mode: "date", withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.matchId, table.sequence] }),
    uniqueIndex("game_events_event_id_idx").on(table.eventId),
    index("game_events_match_revision_idx").on(table.matchId, table.revision),
    check("game_events_sequence_positive", sql`${table.sequence} > 0`),
    check("game_events_revision_positive", sql`${table.revision} > 0`),
  ],
);

export const processedUpdates = pgTable("processed_updates", {
  telegramUpdateId: bigint("telegram_update_id", { mode: "bigint" }).primaryKey(),
  actionId: uuid("action_id").notNull(),
  resultCode: text("result_code"),
  receiptJson: jsonb("receipt_json").$type<Readonly<Record<string, unknown>>>(),
  processedAt: timestamp("processed_at", { mode: "date", withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const actionReceipts = pgTable(
  "action_receipts",
  {
    actionId: uuid("action_id").primaryKey(),
    matchId: uuid("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    resultCode: text("result_code").notNull(),
    receiptJson: jsonb("receipt_json").$type<ActionReceipt>().notNull(),
    createdAt,
  },
  (table) => [index("action_receipts_match_id_idx").on(table.matchId)],
);

export const callbackTokens = pgTable(
  "callback_tokens",
  {
    token: text("token").primaryKey(),
    matchId: uuid("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    actorId: text("actor_id")
      .notNull()
      .references(() => users.id),
    expectedRevision: integer("expected_revision").notNull(),
    actionTemplate: jsonb("action_template").$type<Readonly<Record<string, unknown>>>().notNull(),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { mode: "date", withTimezone: true }),
    resultJson: jsonb("result_json").$type<Readonly<Record<string, unknown>>>(),
    createdAt,
  },
  (table) => [
    index("callback_tokens_match_actor_idx").on(table.matchId, table.actorId),
    check("callback_tokens_revision_non_negative", sql`${table.expectedRevision} >= 0`),
    check("callback_tokens_length", sql`octet_length(${table.token}) between 1 and 64`),
  ],
);

export const lobbyTokens = pgTable(
  "lobby_tokens",
  {
    matchId: uuid("match_id")
      .primaryKey()
      .references(() => matches.id, { onDelete: "cascade" }),
    tokenHash: char("token_hash", { length: 64 }).notNull().unique(),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }).notNull(),
    createdAt,
  },
  (table) => [
    index("lobby_tokens_expires_at_idx").on(table.expiresAt),
    check("lobby_tokens_hash_format", sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const activePlayerClaims = pgTable("active_player_claims", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  matchId: uuid("match_id")
    .notNull()
    .references(() => matches.id, { onDelete: "cascade" }),
  createdAt,
});

export const scheduledJobs = pgTable(
  "scheduled_jobs",
  {
    id: uuid("id").primaryKey(),
    type: text("type").notNull(),
    matchId: uuid("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    expectedRevision: integer("expected_revision").notNull(),
    phase: text("phase").notNull(),
    runAt: timestamp("run_at", { mode: "date", withTimezone: true }).notNull(),
    attempts: integer("attempts").default(0).notNull(),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { mode: "date", withTimezone: true }),
    completedAt: timestamp("completed_at", { mode: "date", withTimezone: true }),
    completionCode: text("completion_code"),
    createdAt,
  },
  (table) => [
    index("scheduled_jobs_due_idx")
      .on(table.runAt, table.id)
      .where(sql`${table.completedAt} is null`),
    index("scheduled_jobs_match_revision_idx").on(table.matchId, table.expectedRevision),
    check("scheduled_jobs_attempts_non_negative", sql`${table.attempts} >= 0`),
    check("scheduled_jobs_revision_non_negative", sql`${table.expectedRevision} >= 0`),
    check(
      "scheduled_jobs_lease_pair",
      sql`(${table.leaseToken} is null) = (${table.leaseExpiresAt} is null)`,
    ),
    check(
      "scheduled_jobs_completion_pair",
      sql`(${table.completedAt} is null) = (${table.completionCode} is null)`,
    ),
  ],
);

export const outbox = pgTable(
  "outbox",
  {
    id: uuid("id").primaryKey(),
    matchId: uuid("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    dedupeKey: text("dedupe_key").notNull(),
    audience: text("audience").notNull(),
    method: text("method").notNull(),
    payload: jsonb("payload").$type<Readonly<Record<string, unknown>>>().notNull(),
    resultJson: jsonb("result_json").$type<unknown>(),
    attempts: integer("attempts").default(0).notNull(),
    availableAt: timestamp("available_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { mode: "date", withTimezone: true }),
    sentAt: timestamp("sent_at", { mode: "date", withTimezone: true }),
    failedAt: timestamp("failed_at", { mode: "date", withTimezone: true }),
    failureCode: text("failure_code"),
    failureDetail: text("failure_detail"),
    lastError: text("last_error"),
    lastErrorAt: timestamp("last_error_at", { mode: "date", withTimezone: true }),
    createdAt,
  },
  (table) => [
    uniqueIndex("outbox_dedupe_key_idx").on(table.dedupeKey),
    index("outbox_pending_idx")
      .on(table.availableAt, table.id)
      .where(sql`${table.sentAt} is null and ${table.failedAt} is null`),
    check("outbox_attempts_non_negative", sql`${table.attempts} >= 0`),
    check(
      "outbox_lease_pair",
      sql`(${table.leaseToken} is null) = (${table.leaseExpiresAt} is null)`,
    ),
    check(
      "outbox_terminal_exclusive",
      sql`not (${table.sentAt} is not null and ${table.failedAt} is not null)`,
    ),
    check("outbox_failure_pair", sql`(${table.failedAt} is null) = (${table.failureCode} is null)`),
  ],
);

export const matchDebriefs = pgTable("match_debriefs", {
  matchId: uuid("match_id")
    .primaryKey()
    .references(() => matches.id, { onDelete: "cascade" }),
  projectionJson: jsonb("projection_json").$type<DebriefProjection>().notNull(),
  createdAt,
});

export const profileMatchApplications = pgTable(
  "profile_match_applications",
  {
    matchId: uuid("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    deltaJson: jsonb("delta_json").$type<ProfileCounters>().notNull(),
    appliedAt: timestamp("applied_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.matchId, table.userId] }),
    index("profile_match_applications_user_id_idx").on(table.userId),
  ],
);

export const profiles = pgTable("profiles", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  countersJson: jsonb("counters_json").$type<ProfileCounters>().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
});

export const operatorAuditEvents = pgTable(
  "operator_audit_events",
  {
    id: uuid("id").primaryKey(),
    requestId: text("request_id").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    resultCode: text("result_code").notNull(),
    authorized: boolean("authorized").notNull(),
    reason: text("reason"),
    occurredAt: timestamp("occurred_at", { mode: "date", withTimezone: true }).notNull(),
  },
  (table) => [
    index("operator_audit_occurred_at_idx").on(table.occurredAt),
    index("operator_audit_action_idx").on(table.action, table.occurredAt),
    check("operator_audit_request_id_not_empty", sql`length(${table.requestId}) > 0`),
    check("operator_audit_action_not_empty", sql`length(${table.action}) > 0`),
    check("operator_audit_result_code_not_empty", sql`length(${table.resultCode}) > 0`),
  ],
);

export const runtimeControls = pgTable("runtime_controls", {
  id: text("id").primaryKey(),
  admissionsOpen: boolean("admissions_open").default(true).notNull(),
  reason: text("reason"),
  updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).defaultNow().notNull(),
});
