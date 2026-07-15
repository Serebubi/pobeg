import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, or } from "drizzle-orm";

import type { GameContentBundle } from "../../application/content/content-bundle.js";
import type {
  ApplyLobbyCallbackInput,
  BindPrivateChatPersistenceInput,
  CreateLobbyPersistenceInput,
  DeleteProfileInput,
  ExtendDeadlineInput,
  HandlePrivateTextInput,
  LeaveLobbyInput,
  LobbyCallbackInspection,
  LobbyCallbackKind,
  PlayerPreflight,
  RecordChatInstallationInput,
  RecordChatMemberInput,
  RestoreGameInput,
  TelegramChatMember,
  TelegramLobbyRepository,
  TelegramMemberStatus,
  TelegramUpdateReceipt,
  TelegramUser,
} from "../../application/telegram/index.js";
import {
  buildDeal,
  buildT13PanelIntents,
  beginStatusReveal,
  createEmptyLobbyState,
  selectScenarioId,
  getPhaseDurationSeconds,
  type AcceptedResolution,
  type ActionCommand,
  type MatchPlayerState,
  type MatchState,
  type OutboxIntent,
  normalizePenaltyRoom,
  resolveAction,
  resolveMembershipChange,
} from "../../domain/game/index.js";
import { encodeMatchState } from "./match-snapshot-codec.js";
import {
  PostgresActionTransaction,
  type Database,
  type DatabaseTransaction,
} from "./postgres-action-repository.js";
import * as schema from "./schema.js";

const CALLBACK_LIFETIME_MS = 15 * 60 * 1_000;
const DEBRIEF_CALLBACK_LIFETIME_MS = 30 * 24 * 60 * 60 * 1_000;

function internalUserId(telegramUserId: bigint | number): string {
  return `tg:${telegramUserId.toString()}`;
}

function playerIdForUser(userId: string): string {
  return `player:${userId}`;
}

function displayName(user: TelegramUser): string {
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
  return fullName.length === 0 ? `Игрок ${String(user.id)}` : fullName.slice(0, 128);
}

interface PersonalReplacements {
  readonly anonymousPlayerId: string;
  readonly anonymousUserId: string;
  readonly displayName: string | null;
  readonly playerId: string;
  readonly telegramUserId: string;
  readonly userId: string;
}

function replacePersonalData(value: unknown, replacements: PersonalReplacements): unknown {
  if (typeof value === "string") {
    let result = value
      .replaceAll(replacements.playerId, replacements.anonymousPlayerId)
      .replaceAll(replacements.userId, replacements.anonymousUserId);
    if (result === replacements.telegramUserId) result = replacements.anonymousUserId;
    if (replacements.displayName !== null) {
      result = result.replaceAll(replacements.displayName, "Удалённый профиль");
    }
    return result;
  }
  if (typeof value === "number" && String(value) === replacements.telegramUserId) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => replacePersonalData(entry, replacements));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        replacePersonalData(key, replacements),
        replacePersonalData(entry, replacements),
      ]),
    );
  }
  return value;
}

function membership(status: TelegramMemberStatus): MatchPlayerState["membership"] {
  if (status === "member") {
    return "MEMBER";
  }
  return status === "restricted" ? "RESTRICTED" : "LEFT";
}

function hasRequiredBotPermissions(member: TelegramChatMember | undefined): boolean {
  return (
    member?.status === "administrator" &&
    member.can_invite_users === true &&
    member.can_restrict_members === true
  );
}

function makePlayer(userId: string, seat: number, name?: string | null): MatchPlayerState {
  return {
    acknowledgedCards: false,
    cards: {
      conditionId: null,
      itemId: null,
      pastId: null,
      skillId: null,
      statusId: null,
      taskId: null,
    },
    consecutiveMisses: 0,
    dealBreaker: false,
    dealStatus: "NONE",
    ...(name === null || name === undefined ? {} : { displayName: name }),
    id: playerIdForUser(userId),
    itemRevealed: false,
    itemShowPhaseKeys: [],
    membership: "MEMBER",
    participation: "ACTIVE",
    pendingAutoExclusion: false,
    publicReveals: {
      condition: false,
      item: false,
      past: false,
      skill: false,
      status: false,
      task: false,
    },
    ready: false,
    returnWindow: null,
    role: null,
    seat,
    userId,
  };
}

function receiptFromJson(
  value: Readonly<Record<string, unknown>> | null,
): TelegramUpdateReceipt | null {
  if (value === null || typeof value["code"] !== "string") {
    return null;
  }
  return value as unknown as TelegramUpdateReceipt;
}

function callbackKind(value: Readonly<Record<string, unknown>>): LobbyCallbackKind | null {
  const kind = value["kind"];
  return kind === "ACK_CARDS" ||
    kind === "BEGIN_READY_CHECK" ||
    kind === "CAST_ESCAPE_APPROACH_VOTE" ||
    kind === "CAST_ESCAPE_ASSIGNMENT_VOTE" ||
    kind === "CAST_EXCLUSION_VOTE" ||
    kind === "CAST_INVESTIGATION_VOTE" ||
    kind === "CAST_RIOT_VOTE" ||
    kind === "CONFIRM_DEAL" ||
    kind === "CONFIRM_RETURN" ||
    kind === "DEFER_INVESTIGATION" ||
    kind === "ENTER_PENALTY_RELAY" ||
    kind === "EXIT_PENALTY_RELAY" ||
    kind === "JOIN_LOBBY" ||
    kind === "LETTER_CHIEF_DECISION" ||
    kind === "LETTER_INTERFERENCE" ||
    kind === "OFFER_DEAL" ||
    kind === "PUBLISH_PENALTY_LETTER" ||
    kind === "PUBLISH_LETTER_COPY" ||
    kind === "READY" ||
    kind === "RESOLVE_PRESSURE" ||
    kind === "RESOLVE_EXCLUSION_TIE" ||
    kind === "START_MATCH" ||
    kind === "START_INVESTIGATION" ||
    kind === "START_PENALTY_PROPOSAL" ||
    kind === "START_PENALTY_REPLY" ||
    kind === "START_PRESSURE" ||
    kind === "START_RIOT" ||
    kind === "SHOW_ITEM" ||
    kind === "VOTE_PENALTY_LETTER" ||
    kind === "VIEW_DEBRIEF" ||
    kind === "VIEW_SYSTEM_LOG"
    ? kind
    : null;
}

function callbackExpiry(now: Date, upperBound?: Date): Date {
  const ordinary = new Date(now.getTime() + CALLBACK_LIFETIME_MS);
  return upperBound === undefined || ordinary <= upperBound ? ordinary : upperBound;
}

async function upsertUser(
  transaction: DatabaseTransaction,
  user: TelegramUser,
  dmChatId?: bigint,
): Promise<string> {
  const id = internalUserId(user.id);
  await transaction
    .insert(schema.users)
    .values({
      ...(dmChatId === undefined ? {} : { dmChatId }),
      displayName: displayName(user),
      id,
      locale: user.language_code?.trim() ?? "ru",
      telegramUserId: BigInt(user.id),
    })
    .onConflictDoUpdate({
      target: schema.users.id,
      set: {
        ...(dmChatId === undefined ? {} : { dmChatId }),
        displayName: displayName(user),
        locale: user.language_code?.trim() ?? "ru",
        telegramUserId: BigInt(user.id),
      },
    });
  return id;
}

async function saveReceipt(
  transaction: DatabaseTransaction,
  updateId: bigint,
  receipt: TelegramUpdateReceipt,
): Promise<void> {
  await transaction
    .update(schema.processedUpdates)
    .set({
      receiptJson: { ...receipt },
      resultCode: receipt.code,
    })
    .where(eq(schema.processedUpdates.telegramUpdateId, updateId));
}

async function claimUpdate(
  transaction: DatabaseTransaction,
  updateId: bigint,
): Promise<TelegramUpdateReceipt | "CLAIMED"> {
  const inserted = await transaction
    .insert(schema.processedUpdates)
    .values({ actionId: randomUUID(), telegramUpdateId: updateId })
    .onConflictDoNothing({ target: schema.processedUpdates.telegramUpdateId })
    .returning({ id: schema.processedUpdates.telegramUpdateId });
  if (inserted.length === 1) {
    return "CLAIMED";
  }

  const [existing] = await transaction
    .select({ receipt: schema.processedUpdates.receiptJson })
    .from(schema.processedUpdates)
    .where(eq(schema.processedUpdates.telegramUpdateId, updateId))
    .limit(1);
  const receipt = receiptFromJson(existing?.receipt ?? null);
  if (receipt === null) {
    throw new Error("A claimed Telegram lobby update must have a committed receipt");
  }
  return receipt;
}

async function updateInstallation(
  transaction: DatabaseTransaction,
  input: {
    readonly botUserId: bigint;
    readonly chatId: bigint;
    readonly chatTitle: string;
    readonly member: TelegramChatMember;
    readonly now: Date;
  },
): Promise<void> {
  const permissionSnapshot = {
    canInviteUsers: input.member.can_invite_users === true,
    canRestrictMembers: input.member.can_restrict_members === true,
    status: input.member.status,
  } as const;
  await transaction
    .insert(schema.chatInstallations)
    .values({
      botStatus: input.member.status,
      botUserId: input.botUserId,
      chatId: input.chatId,
      permissionSnapshot,
      title: input.chatTitle,
      updatedAt: input.now,
    })
    .onConflictDoUpdate({
      target: schema.chatInstallations.chatId,
      set: {
        botStatus: input.member.status,
        botUserId: input.botUserId,
        permissionSnapshot,
        title: input.chatTitle,
        updatedAt: input.now,
      },
    });
}

async function insertCallback(
  transaction: DatabaseTransaction,
  input: {
    readonly actorId: string;
    readonly expectedRevision: number;
    readonly expiresAt: Date;
    readonly kind: LobbyCallbackKind;
    readonly matchId: string;
    readonly token: string;
  },
): Promise<void> {
  await transaction.insert(schema.callbackTokens).values({
    actionTemplate: { kind: input.kind, matchId: input.matchId },
    actorId: input.actorId,
    expectedRevision: input.expectedRevision,
    expiresAt: input.expiresAt,
    matchId: input.matchId,
    token: input.token,
  });
}

async function insertOutbox(
  transaction: DatabaseTransaction,
  input: {
    readonly audience: string;
    readonly dedupeKey: string;
    readonly matchId: string;
    readonly method: string;
    readonly payload: Readonly<Record<string, unknown>>;
  },
): Promise<void> {
  await transaction
    .insert(schema.outbox)
    .values({ id: randomUUID(), ...input })
    .onConflictDoNothing({ target: schema.outbox.dedupeKey });
}

function outboxIntent(
  matchId: string,
  audience: string,
  dedupeKey: string,
  method: string,
  payload: Readonly<Record<string, unknown>>,
): OutboxIntent {
  return {
    audience: audience as OutboxIntent["audience"],
    dedupeKey,
    id: randomUUID(),
    payload,
    type: method,
  };
}

async function answerCallback(
  transaction: DatabaseTransaction,
  matchId: string,
  updateId: bigint,
  callbackQueryId: string,
  text: string,
): Promise<void> {
  await insertOutbox(transaction, {
    audience: "system",
    dedupeKey: `match:${matchId}:update:${updateId.toString()}:answer-callback`,
    matchId,
    method: "answerCallbackQuery",
    payload: { callback_query_id: callbackQueryId, text },
  });
}

function phaseTransition(
  previousState: MatchState,
  nextState: MatchState,
  now: Date,
  outboxIntents: readonly OutboxIntent[],
): AcceptedResolution {
  if (nextState.phase === null) {
    throw new TypeError("A Telegram lobby lifecycle transition must enter a phase");
  }
  return {
    code: "APPLIED",
    events: [
      {
        audience: "public",
        eventId: randomUUID(),
        matchId: nextState.id,
        occurredAt: now.toISOString(),
        payload: {
          fromPhase: previousState.phase,
          toPhase: nextState.phase,
          trigger: "TELEGRAM_LOBBY",
        },
        revision: nextState.revision,
        sequence: nextState.eventSequence,
        type: "PHASE_TRANSITIONED",
      },
    ],
    jobs:
      nextState.deadlineAt === null
        ? []
        : [
            {
              expectedRevision: nextState.revision,
              id: randomUUID(),
              matchId: nextState.id,
              phase: nextState.phase,
              runAt: nextState.deadlineAt,
              type: "PHASE_DEADLINE",
            },
          ],
    ok: true,
    outboxIntents,
    publicReasons: ["TELEGRAM_LOBBY_TRANSITION"],
    state: nextState,
    usedFacts: [],
  };
}

function deadline(
  phase: "PRIVATE_DEAL" | "READY_CHECK" | "STATUS_REVEAL",
  seatCount: number,
  now: Date,
): string {
  const seconds = getPhaseDurationSeconds(phase, seatCount);
  if (seconds === null) {
    throw new TypeError(`${phase} must have a deadline`);
  }
  return new Date(now.getTime() + seconds * 1_000).toISOString();
}

async function reseatLobbyPlayers(
  transaction: DatabaseTransaction,
  matchId: string,
  previousState: MatchState,
): Promise<MatchState> {
  const rows = await transaction
    .select()
    .from(schema.matchPlayers)
    .where(eq(schema.matchPlayers.matchId, matchId))
    .orderBy(asc(schema.matchPlayers.slot));
  const players: MatchPlayerState[] = [];
  for (const [index, row] of rows.entries()) {
    const seat = index + 1;
    const player = {
      ...row.publicState,
      ...row.secretJson,
      id: row.playerId,
      seat,
      userId: row.userId,
    } satisfies MatchPlayerState;
    players.push(player);
    if (row.slot !== seat || row.publicState.seat !== seat) {
      await transaction
        .update(schema.matchPlayers)
        .set({ publicState: { ...row.publicState, seat }, slot: seat })
        .where(
          and(
            eq(schema.matchPlayers.matchId, matchId),
            eq(schema.matchPlayers.playerId, row.playerId),
          ),
        );
    }
  }
  return {
    ...previousState,
    players,
    revealOrder: players.map((player) => player.id),
    seatCount: players.length,
  };
}

function preflightFor(
  preflights: readonly PlayerPreflight[],
  telegramUserId: bigint,
): PlayerPreflight | undefined {
  return preflights.find((preflight) => preflight.telegramUserId === telegramUserId);
}

export class PostgresTelegramLobbyRepository implements TelegramLobbyRepository {
  readonly #content: GameContentBundle;
  readonly #database: Database;
  readonly #lockObserver:
    { recordLockWait(milliseconds: number, conflict: boolean): void } | undefined;

  public constructor(
    database: Database,
    content: GameContentBundle,
    lockObserver?: { recordLockWait(milliseconds: number, conflict: boolean): void },
  ) {
    this.#content = content;
    this.#database = database;
    this.#lockObserver = lockObserver;
  }

  public async findProcessedUpdate(updateId: bigint): Promise<TelegramUpdateReceipt | null> {
    const [row] = await this.#database
      .select({ receipt: schema.processedUpdates.receiptJson })
      .from(schema.processedUpdates)
      .where(eq(schema.processedUpdates.telegramUpdateId, updateId))
      .limit(1);
    return receiptFromJson(row?.receipt ?? null);
  }

  public async deleteProfile(input: DeleteProfileInput): Promise<TelegramUpdateReceipt> {
    return this.#withUpdate(input.updateId, async (transaction) => {
      const userId = internalUserId(input.user.id);
      const [user] = await transaction
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, userId))
        .for("update")
        .limit(1);
      if (user === undefined) return { code: "NOT_FOUND" };

      const [active] = await transaction
        .select({ matchId: schema.matchPlayers.matchId })
        .from(schema.matchPlayers)
        .innerJoin(schema.matches, eq(schema.matches.id, schema.matchPlayers.matchId))
        .where(
          and(
            eq(schema.matchPlayers.userId, userId),
            or(eq(schema.matches.status, "LOBBY"), eq(schema.matches.status, "ACTIVE")),
          ),
        )
        .limit(1);
      if (active !== undefined) return { code: "PROFILE_ACTIVE_MATCH", matchId: active.matchId };

      const anonymousUserId = `anon:${randomUUID()}`;
      const playerId = playerIdForUser(userId);
      const anonymousPlayerId = playerIdForUser(anonymousUserId);
      const replacements: PersonalReplacements = {
        anonymousPlayerId,
        anonymousUserId,
        displayName: user.displayName,
        playerId,
        telegramUserId: input.user.id.toString(),
        userId,
      };
      const playerMatches = await transaction
        .select({ matchId: schema.matchPlayers.matchId })
        .from(schema.matchPlayers)
        .where(eq(schema.matchPlayers.userId, userId));
      const hostedMatches = await transaction
        .select({ matchId: schema.matches.id })
        .from(schema.matches)
        .where(eq(schema.matches.hostUserId, userId));
      const matchIds = [
        ...new Set([...playerMatches, ...hostedMatches].map(({ matchId }) => matchId)),
      ];

      await transaction.insert(schema.users).values({
        anonymizedAt: input.now,
        displayName: "Удалённый профиль",
        id: anonymousUserId,
        locale: "und",
      });

      for (const matchId of matchIds) {
        const [match] = await transaction
          .select({ state: schema.matches.stateJson })
          .from(schema.matches)
          .where(eq(schema.matches.id, matchId))
          .limit(1);
        if (match !== undefined) {
          await transaction
            .update(schema.matches)
            .set({
              stateJson: replacePersonalData(match.state, replacements) as typeof match.state,
            })
            .where(eq(schema.matches.id, matchId));
        }

        const players = await transaction
          .select({
            playerId: schema.matchPlayers.playerId,
            publicState: schema.matchPlayers.publicState,
            secretJson: schema.matchPlayers.secretJson,
          })
          .from(schema.matchPlayers)
          .where(eq(schema.matchPlayers.matchId, matchId));
        for (const player of players) {
          await transaction
            .update(schema.matchPlayers)
            .set({
              publicState: replacePersonalData(
                player.publicState,
                replacements,
              ) as typeof player.publicState,
              secretJson: replacePersonalData(
                player.secretJson,
                replacements,
              ) as typeof player.secretJson,
            })
            .where(
              and(
                eq(schema.matchPlayers.matchId, matchId),
                eq(schema.matchPlayers.playerId, player.playerId),
              ),
            );
        }

        const events = await transaction
          .select({
            actorPlayerId: schema.gameEvents.actorPlayerId,
            payload: schema.gameEvents.payload,
            sequence: schema.gameEvents.sequence,
            targetPlayerId: schema.gameEvents.targetPlayerId,
          })
          .from(schema.gameEvents)
          .where(eq(schema.gameEvents.matchId, matchId));
        for (const event of events) {
          await transaction
            .update(schema.gameEvents)
            .set({
              actorPlayerId:
                event.actorPlayerId === playerId ? anonymousPlayerId : event.actorPlayerId,
              payload: replacePersonalData(event.payload, replacements) as typeof event.payload,
              targetPlayerId:
                event.targetPlayerId === playerId ? anonymousPlayerId : event.targetPlayerId,
            })
            .where(
              and(
                eq(schema.gameEvents.matchId, matchId),
                eq(schema.gameEvents.sequence, event.sequence),
              ),
            );
        }

        const deliveries = await transaction
          .select({
            dedupeKey: schema.outbox.dedupeKey,
            id: schema.outbox.id,
            payload: schema.outbox.payload,
            resultJson: schema.outbox.resultJson,
          })
          .from(schema.outbox)
          .where(eq(schema.outbox.matchId, matchId));
        for (const delivery of deliveries) {
          await transaction
            .update(schema.outbox)
            .set({
              dedupeKey: replacePersonalData(delivery.dedupeKey, replacements) as string,
              payload: replacePersonalData(
                delivery.payload,
                replacements,
              ) as typeof delivery.payload,
              resultJson: replacePersonalData(delivery.resultJson, replacements),
            })
            .where(eq(schema.outbox.id, delivery.id));
        }

        const callbacks = await transaction
          .select({
            actionTemplate: schema.callbackTokens.actionTemplate,
            resultJson: schema.callbackTokens.resultJson,
            token: schema.callbackTokens.token,
          })
          .from(schema.callbackTokens)
          .where(eq(schema.callbackTokens.matchId, matchId));
        for (const callback of callbacks) {
          await transaction
            .update(schema.callbackTokens)
            .set({
              actionTemplate: replacePersonalData(
                callback.actionTemplate,
                replacements,
              ) as typeof callback.actionTemplate,
              resultJson: replacePersonalData(
                callback.resultJson,
                replacements,
              ) as typeof callback.resultJson,
            })
            .where(eq(schema.callbackTokens.token, callback.token));
        }

        const receipts = await transaction
          .select({
            actionId: schema.actionReceipts.actionId,
            receipt: schema.actionReceipts.receiptJson,
          })
          .from(schema.actionReceipts)
          .where(eq(schema.actionReceipts.matchId, matchId));
        for (const receipt of receipts) {
          await transaction
            .update(schema.actionReceipts)
            .set({
              receiptJson: replacePersonalData(
                receipt.receipt,
                replacements,
              ) as typeof receipt.receipt,
            })
            .where(eq(schema.actionReceipts.actionId, receipt.actionId));
        }

        const [debrief] = await transaction
          .select({ projection: schema.matchDebriefs.projectionJson })
          .from(schema.matchDebriefs)
          .where(eq(schema.matchDebriefs.matchId, matchId))
          .limit(1);
        if (debrief !== undefined) {
          await transaction
            .update(schema.matchDebriefs)
            .set({
              projectionJson: replacePersonalData(
                debrief.projection,
                replacements,
              ) as typeof debrief.projection,
            })
            .where(eq(schema.matchDebriefs.matchId, matchId));
        }
      }

      await transaction
        .update(schema.matches)
        .set({ hostUserId: anonymousUserId })
        .where(eq(schema.matches.hostUserId, userId));
      await transaction
        .update(schema.matchPlayers)
        .set({ playerId: anonymousPlayerId, userId: anonymousUserId })
        .where(eq(schema.matchPlayers.userId, userId));
      await transaction
        .update(schema.activePlayerClaims)
        .set({ userId: anonymousUserId })
        .where(eq(schema.activePlayerClaims.userId, userId));
      await transaction
        .update(schema.callbackTokens)
        .set({ actorId: anonymousUserId })
        .where(eq(schema.callbackTokens.actorId, userId));
      await transaction
        .update(schema.profileMatchApplications)
        .set({ userId: anonymousUserId })
        .where(eq(schema.profileMatchApplications.userId, userId));
      await transaction
        .update(schema.profiles)
        .set({ userId: anonymousUserId })
        .where(eq(schema.profiles.userId, userId));
      await transaction.delete(schema.users).where(eq(schema.users.id, userId));
      return { code: "PROFILE_ANONYMIZED" };
    });
  }

  public recordInformationalCommand(updateId: bigint): Promise<TelegramUpdateReceipt> {
    return this.#withUpdate(updateId, () => Promise.resolve({ code: "APPLIED" }));
  }

  public async recordChatInstallation(
    input: RecordChatInstallationInput,
  ): Promise<TelegramUpdateReceipt> {
    return this.#withUpdate(input.updateId, async (transaction) => {
      await updateInstallation(transaction, {
        botUserId: input.botUserId,
        chatId: input.chatId,
        chatTitle: input.chatTitle,
        member: input.member,
        now: input.now,
      });
      return { code: "APPLIED" };
    });
  }

  public async recordChatMember(input: RecordChatMemberInput): Promise<TelegramUpdateReceipt> {
    return this.#withUpdate(input.updateId, async (transaction) => {
      const [user] = await transaction
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.telegramUserId, BigInt(input.member.user.id)))
        .limit(1);
      if (user === undefined) {
        return { code: "APPLIED" };
      }

      const rows = await transaction
        .select({
          matchId: schema.matchPlayers.matchId,
          status: schema.matches.status,
        })
        .from(schema.matchPlayers)
        .innerJoin(schema.matches, eq(schema.matches.id, schema.matchPlayers.matchId))
        .where(
          and(
            eq(schema.matchPlayers.userId, user.id),
            eq(schema.matches.chatId, input.chatId),
            or(eq(schema.matches.status, "LOBBY"), eq(schema.matches.status, "ACTIVE")),
          ),
        );
      for (const row of rows) {
        if (row.status === "ACTIVE") {
          const matchTransaction = new PostgresActionTransaction(transaction);
          const state = await matchTransaction.loadMatchForUpdate(row.matchId);
          if (state === null) continue;
          const player = state.players.find(({ userId }) => userId === user.id);
          if (player === undefined) continue;
          const observerInvite = normalizePenaltyRoom(state.penaltyRoom).observerInvites.find(
            ({ playerId }) => playerId === player.id,
          );
          if (
            input.member.status === "member" &&
            state.escape.teamPlayerIds.length > 0 &&
            observerInvite?.status === "ACTIVE"
          ) {
            await transaction
              .update(schema.outbox)
              .set({ availableAt: input.now })
              .where(
                and(
                  eq(schema.outbox.dedupeKey, `match:${state.id}:t12:observer:${player.id}:revoke`),
                  eq(schema.outbox.matchId, state.id),
                ),
              );
            continue;
          }
          const result = resolveMembershipChange(
            state,
            player.id,
            membership(input.member.status),
            { createId: () => randomUUID(), now: input.now.toISOString() },
          );
          if (result?.ok === true) {
            await matchTransaction.persistAcceptedResolution(state, result);
          }
          continue;
        }
        const [stored] = await transaction
          .select({ publicState: schema.matchPlayers.publicState })
          .from(schema.matchPlayers)
          .where(
            and(
              eq(schema.matchPlayers.matchId, row.matchId),
              eq(schema.matchPlayers.userId, user.id),
            ),
          )
          .limit(1);
        if (stored === undefined) continue;
        await transaction
          .update(schema.matchPlayers)
          .set({
            publicState: {
              ...stored.publicState,
              membership: membership(input.member.status),
              ready: input.member.status === "member" ? stored.publicState.ready : false,
            },
          })
          .where(
            and(
              eq(schema.matchPlayers.matchId, row.matchId),
              eq(schema.matchPlayers.userId, user.id),
            ),
          );
      }
      return { code: "APPLIED" };
    });
  }

  public async extendDeadline(input: ExtendDeadlineInput): Promise<TelegramUpdateReceipt> {
    return this.#withUpdate(input.updateId, async (transaction) => {
      const actorId = await upsertUser(transaction, input.user);
      const [match] = await transaction
        .select({ id: schema.matches.id })
        .from(schema.matches)
        .where(and(eq(schema.matches.chatId, input.chatId), eq(schema.matches.status, "ACTIVE")))
        .limit(1);
      if (match === undefined) return { code: "NOT_FOUND" };
      const matchTransaction = new PostgresActionTransaction(transaction);
      const state = await matchTransaction.loadMatchForUpdate(match.id);
      if (state === null) return { code: "NOT_FOUND" };
      const result = resolveAction(
        state,
        {
          actionId: randomUUID(),
          actorId,
          expectedRevision: state.revision,
          issuedAt: input.now.toISOString(),
          matchId: state.id,
          payload: {},
          type: "EXTEND_DEADLINE",
        },
        this.#content,
        { createId: () => randomUUID(), now: input.now.toISOString() },
      );
      if (!result.ok) {
        return {
          code: result.code === "FORBIDDEN_ACTION" ? "CALLBACK_FORBIDDEN" : "STALE_ACTION",
          matchId: state.id,
          revision: state.revision,
        };
      }
      await matchTransaction.persistAcceptedResolution(state, result);
      return { code: "APPLIED", matchId: state.id, revision: result.state.revision };
    });
  }

  public async restoreGame(input: RestoreGameInput): Promise<TelegramUpdateReceipt> {
    return this.#withUpdate(input.updateId, async (transaction) => {
      const actorId = await upsertUser(transaction, input.user, input.chatId);
      const [match] = await transaction
        .select({ id: schema.matches.id })
        .from(schema.matchPlayers)
        .innerJoin(schema.matches, eq(schema.matches.id, schema.matchPlayers.matchId))
        .where(
          and(
            eq(schema.matchPlayers.userId, actorId),
            inArray(schema.matches.status, ["ACTIVE", "COMPLETED"]),
          ),
        )
        .orderBy(desc(schema.matches.updatedAt))
        .limit(1);
      if (match === undefined) return { code: "NOT_FOUND" };
      const matchTransaction = new PostgresActionTransaction(transaction);
      const state = await matchTransaction.loadMatchForUpdate(match.id);
      if (state === null) return { code: "NOT_FOUND" };
      const actor = state.players.find(({ userId }) => userId === actorId);
      if (actor === undefined) return { code: "NOT_FOUND" };
      if (state.phase === "DEBRIEF") {
        const [stored] = await transaction
          .select({ projection: schema.matchDebriefs.projectionJson })
          .from(schema.matchDebriefs)
          .where(eq(schema.matchDebriefs.matchId, state.id))
          .limit(1);
        const view = stored?.projection.playerViews[actor.id];
        if (stored !== undefined && view !== undefined) {
          const expiresAt = new Date(input.now.getTime() + DEBRIEF_CALLBACK_LIFETIME_MS);
          const detailToken = randomUUID();
          const logToken = randomUUID();
          await transaction.insert(schema.callbackTokens).values([
            {
              actionTemplate: {
                kind: "VIEW_DEBRIEF",
                matchId: state.id,
                payload: { playerId: actor.id },
              },
              actorId,
              expectedRevision: state.revision,
              expiresAt,
              matchId: state.id,
              token: detailToken,
            },
            {
              actionTemplate: {
                kind: "VIEW_SYSTEM_LOG",
                matchId: state.id,
                payload: { playerId: actor.id },
              },
              actorId,
              expectedRevision: state.revision,
              expiresAt,
              matchId: state.id,
              token: logToken,
            },
          ]);
          await insertOutbox(transaction, {
            audience: `player:${actor.id}`,
            dedupeKey: `match:${state.id}:update:${input.updateId.toString()}:restore:debrief`,
            matchId: state.id,
            method: "sendMessage",
            payload: {
              chat_id: input.chatId.toString(),
              parse_mode: "HTML",
              reply_markup: {
                inline_keyboard: [
                  [{ callback_data: `t:${detailToken}`, text: "Подробный разбор" }],
                  [{ callback_data: `t:${logToken}`, text: "Полный журнал" }],
                ],
              },
              text: view.summaryHtml,
            },
          });
          return { code: "APPLIED", matchId: state.id, revision: state.revision };
        }
      }
      const panels = buildT13PanelIntents(state, this.#content, {
        createId: () => randomUUID(),
        now: input.now.toISOString(),
      });
      const callbacks = panels.callbacks.filter(
        ({ actorId: callbackActorId }) => callbackActorId === actorId,
      );
      if (callbacks.length > 0) {
        await transaction.insert(schema.callbackTokens).values(
          callbacks.map((callback) => ({
            actionTemplate: {
              kind: callback.actionType,
              matchId: callback.matchId,
              payload: callback.payload,
            },
            actorId: callback.actorId,
            expectedRevision: callback.expectedRevision,
            expiresAt: new Date(callback.expiresAt),
            matchId: callback.matchId,
            token: callback.token,
          })),
        );
      }
      const privatePanels = panels.outbox.filter(
        ({ audience }) => audience === `player:${actor.id}`,
      );
      for (const [index, panel] of privatePanels.entries()) {
        await insertOutbox(transaction, {
          audience: panel.audience,
          dedupeKey: `match:${state.id}:update:${input.updateId.toString()}:restore:${String(index)}`,
          matchId: state.id,
          method: panel.type,
          payload: { ...panel.payload, chat_id: input.chatId.toString() },
        });
      }
      return { code: "APPLIED", matchId: state.id, revision: state.revision };
    });
  }

  public async handlePrivateText(input: HandlePrivateTextInput): Promise<TelegramUpdateReceipt> {
    return this.#withUpdate(input.updateId, async (transaction) => {
      const actorId = await upsertUser(transaction, input.user, input.chatId);
      const [match] = await transaction
        .select({ id: schema.matches.id })
        .from(schema.matchPlayers)
        .innerJoin(schema.matches, eq(schema.matches.id, schema.matchPlayers.matchId))
        .where(and(eq(schema.matchPlayers.userId, actorId), eq(schema.matches.status, "ACTIVE")))
        .limit(1);
      if (match === undefined) return { code: "IGNORED" };

      const matchTransaction = new PostgresActionTransaction(transaction);
      const state = await matchTransaction.loadMatchForUpdate(match.id);
      if (state === null) return { code: "NOT_FOUND" };
      const actor = state.players.find(({ userId }) => userId === actorId);
      if (actor === undefined) return { code: "IGNORED" };
      const mode = normalizePenaltyRoom(state.penaltyRoom).inputModes[actor.id];
      const type =
        mode === "RELAY"
          ? "SEND_PENALTY_RELAY"
          : mode === "PROPOSAL"
            ? "PROPOSE_PENALTY_LETTER"
            : mode === "REPLY"
              ? "SEND_PENALTY_REPLY"
              : null;
      if (type === null) return { code: "IGNORED", matchId: state.id, revision: state.revision };

      const result = resolveAction(
        state,
        {
          actionId: randomUUID(),
          actorId,
          expectedRevision: state.revision,
          issuedAt: input.now.toISOString(),
          matchId: state.id,
          payload: { text: input.text },
          type,
        },
        this.#content,
        { createId: () => randomUUID(), now: input.now.toISOString() },
      );
      if (!result.ok) {
        return {
          code: result.code === "FORBIDDEN_ACTION" ? "CALLBACK_FORBIDDEN" : "STALE_ACTION",
          matchId: state.id,
          revision: state.revision,
        };
      }
      await matchTransaction.persistAcceptedResolution(state, result);
      return { code: "APPLIED", matchId: state.id, revision: result.state.revision };
    });
  }

  public async createLobby(input: CreateLobbyPersistenceInput): Promise<TelegramUpdateReceipt> {
    return this.#withUpdate(input.updateId, async (transaction) => {
      const hostUserId = await upsertUser(transaction, input.host);
      await updateInstallation(transaction, {
        botUserId: input.botUserId,
        chatId: input.chatId,
        chatTitle: input.chatTitle,
        member: input.botMember,
        now: input.now,
      });
      if (!hasRequiredBotPermissions(input.botMember)) {
        return { code: "BOT_PERMISSIONS_MISSING" };
      }
      if (input.actorMember.status !== "member") {
        return { code: "MEMBERSHIP_FORBIDDEN" };
      }

      const [controls] = await transaction
        .select({ admissionsOpen: schema.runtimeControls.admissionsOpen })
        .from(schema.runtimeControls)
        .where(eq(schema.runtimeControls.id, "global"))
        .limit(1);
      if (controls?.admissionsOpen === false) {
        return { code: "ADMISSIONS_CLOSED" };
      }
      const [activeBundle] = await transaction
        .select({ hash: schema.contentBundles.hash, version: schema.contentBundles.version })
        .from(schema.contentBundles)
        .where(eq(schema.contentBundles.active, true))
        .limit(1);
      if (
        activeBundle !== undefined &&
        (activeBundle.version !== this.#content.bundleVersion ||
          activeBundle.hash !== this.#content.contentHash)
      ) {
        return { code: "ADMISSIONS_CLOSED" };
      }

      const [host] = await transaction
        .select({ dmChatId: schema.users.dmChatId })
        .from(schema.users)
        .where(eq(schema.users.id, hostUserId))
        .limit(1);
      if (host?.dmChatId === null || host === undefined) {
        return { code: "DM_UNAVAILABLE" };
      }

      const [activePlayerClaim] = await transaction
        .select({ matchId: schema.activePlayerClaims.matchId })
        .from(schema.activePlayerClaims)
        .where(eq(schema.activePlayerClaims.userId, hostUserId))
        .limit(1);
      if (activePlayerClaim !== undefined) {
        return { code: "STALE_ACTION", matchId: activePlayerClaim.matchId };
      }

      const [existing] = await transaction
        .select({ id: schema.matches.id, revision: schema.matches.revision })
        .from(schema.matches)
        .where(
          and(
            eq(schema.matches.chatId, input.chatId),
            or(eq(schema.matches.status, "LOBBY"), eq(schema.matches.status, "ACTIVE")),
          ),
        )
        .limit(1);
      if (existing !== undefined) {
        return { code: "STALE_ACTION", matchId: existing.id, revision: existing.revision };
      }

      const state = createEmptyLobbyState(
        {
          groupChatId: input.chatId.toString(),
          hostPlayerId: playerIdForUser(hostUserId),
          id: input.matchId,
          scenarioId: selectScenarioId(input.seed, this.#content),
          seed: input.seed,
        },
        this.#content,
      );
      const encoded = encodeMatchState(state);
      await transaction
        .insert(schema.contentBundles)
        .values({
          active: true,
          hash: this.#content.contentHash,
          manifestJson: { ...this.#content.manifest },
          version: this.#content.bundleVersion,
        })
        .onConflictDoNothing({ target: schema.contentBundles.version });
      await transaction.insert(schema.matches).values({
        bundleVersion: state.bundleVersion,
        chatId: input.chatId,
        contentHash: state.contentHash,
        deadlineAt: null,
        hostUserId,
        id: state.id,
        phase: null,
        revision: 0,
        stateJson: encoded.snapshot,
        status: state.status,
      });
      await transaction.insert(schema.lobbyTokens).values({
        expiresAt: input.lobbyTokenExpiresAt,
        matchId: state.id,
        tokenHash: input.lobbyTokenHash,
      });
      await insertCallback(transaction, {
        actorId: hostUserId,
        expectedRevision: 0,
        expiresAt: input.lobbyTokenExpiresAt,
        kind: "BEGIN_READY_CHECK",
        matchId: state.id,
        token: input.callbackToken,
      });
      await insertOutbox(transaction, {
        audience: "public",
        dedupeKey: `match:${state.id}:lobby-created`,
        matchId: state.id,
        method: "sendMessage",
        payload: {
          chat_id: input.chatId.toString(),
          reply_markup: {
            inline_keyboard: [
              [{ text: "Войти в игру", url: input.deepLink }],
              [
                {
                  callback_data: `t:${input.callbackToken}`,
                  text: "Проверка готовности",
                },
              ],
            ],
          },
          text: "Побег: набор команды\nИгроков: 0/8 · минимум: 6\nОткройте личный чат и подтвердите вход.",
        },
      });
      return { code: "APPLIED", matchId: state.id, revision: 0 };
    });
  }

  public async bindPrivateChat(
    input: BindPrivateChatPersistenceInput,
  ): Promise<TelegramUpdateReceipt> {
    return this.#withUpdate(input.updateId, async (transaction) => {
      const userId = await upsertUser(transaction, input.user, input.chatId);
      if (input.lobbyTokenHash === null) {
        return { code: "APPLIED" };
      }

      const [lobby] = await transaction
        .select({
          expiresAt: schema.lobbyTokens.expiresAt,
          matchId: schema.lobbyTokens.matchId,
          revision: schema.matches.revision,
          status: schema.matches.status,
          title: schema.chatInstallations.title,
        })
        .from(schema.lobbyTokens)
        .innerJoin(schema.matches, eq(schema.matches.id, schema.lobbyTokens.matchId))
        .innerJoin(
          schema.chatInstallations,
          eq(schema.chatInstallations.chatId, schema.matches.chatId),
        )
        .where(eq(schema.lobbyTokens.tokenHash, input.lobbyTokenHash))
        .limit(1);
      if (lobby === undefined || lobby.expiresAt <= input.now || lobby.status !== "LOBBY") {
        return { code: "INVALID_TOKEN" };
      }

      await insertCallback(transaction, {
        actorId: userId,
        expectedRevision: lobby.revision,
        expiresAt: callbackExpiry(input.now, lobby.expiresAt),
        kind: "JOIN_LOBBY",
        matchId: lobby.matchId,
        token: input.callbackToken,
      });
      await insertOutbox(transaction, {
        audience: `player:${playerIdForUser(userId)}`,
        dedupeKey: `match:${lobby.matchId}:update:${input.updateId.toString()}:join-panel`,
        matchId: lobby.matchId,
        method: "sendMessage",
        payload: {
          chat_id: input.chatId.toString(),
          reply_markup: {
            inline_keyboard: [
              [{ callback_data: `t:${input.callbackToken}`, text: "Присоединиться" }],
            ],
          },
          text: `Лобби группы «${lobby.title}». Секретные карты остаются в этом личном чате.`,
        },
      });
      return { code: "APPLIED", matchId: lobby.matchId, revision: lobby.revision };
    });
  }

  public async inspectCallback(token: string): Promise<LobbyCallbackInspection | null> {
    const [row] = await this.#database
      .select({
        actionTemplate: schema.callbackTokens.actionTemplate,
        actorTelegramUserId: schema.users.telegramUserId,
        consumedAt: schema.callbackTokens.consumedAt,
        groupChatId: schema.matches.chatId,
        matchId: schema.callbackTokens.matchId,
      })
      .from(schema.callbackTokens)
      .innerJoin(schema.users, eq(schema.users.id, schema.callbackTokens.actorId))
      .innerJoin(schema.matches, eq(schema.matches.id, schema.callbackTokens.matchId))
      .where(eq(schema.callbackTokens.token, token))
      .limit(1);
    const kind = row === undefined ? null : callbackKind(row.actionTemplate);
    if (row?.actorTelegramUserId === null || row === undefined || kind === null) {
      return null;
    }
    const participants = await this.#database
      .select({ dmChatId: schema.users.dmChatId, telegramUserId: schema.users.telegramUserId })
      .from(schema.matchPlayers)
      .innerJoin(schema.users, eq(schema.users.id, schema.matchPlayers.userId))
      .where(eq(schema.matchPlayers.matchId, row.matchId))
      .orderBy(asc(schema.matchPlayers.slot));
    return {
      actorTelegramUserId: row.actorTelegramUserId,
      consumed: row.consumedAt !== null,
      groupChatId: row.groupChatId,
      kind,
      matchId: row.matchId,
      participants: participants.flatMap((participant) =>
        participant.telegramUserId === null
          ? []
          : [
              {
                dmChatId: participant.dmChatId,
                telegramUserId: participant.telegramUserId,
              },
            ],
      ),
    };
  }

  public async applyCallback(input: ApplyLobbyCallbackInput): Promise<TelegramUpdateReceipt> {
    return this.#withUpdate(input.updateId, async (transaction) => {
      const [callback] = await transaction
        .select()
        .from(schema.callbackTokens)
        .where(eq(schema.callbackTokens.token, input.token))
        .for("update")
        .limit(1);
      if (callback === undefined) {
        return { code: "INVALID_TOKEN" };
      }
      const kind = callbackKind(callback.actionTemplate);
      const matchInTemplate = callback.actionTemplate["matchId"];
      if (kind === null || matchInTemplate !== callback.matchId) {
        return { code: "INVALID_TOKEN", matchId: callback.matchId };
      }

      const actorId = internalUserId(input.actor.id);
      const actorTelegramId = BigInt(input.actor.id);
      if (actorId !== callback.actorId) {
        await answerCallback(
          transaction,
          callback.matchId,
          input.updateId,
          input.callbackQueryId,
          "Эта кнопка предназначена другому игроку.",
        );
        return { code: "CALLBACK_FORBIDDEN", matchId: callback.matchId };
      }
      if (callback.consumedAt !== null) {
        const previous = receiptFromJson(callback.resultJson);
        const result = previous ?? { code: "STALE_ACTION", matchId: callback.matchId };
        await answerCallback(
          transaction,
          callback.matchId,
          input.updateId,
          input.callbackQueryId,
          "Действие уже принято.",
        );
        return result;
      }
      if (callback.expiresAt <= input.now) {
        const result = { code: "CALLBACK_EXPIRED", matchId: callback.matchId } as const;
        await this.#consumeCallback(transaction, callback.token, input.now, result);
        await answerCallback(
          transaction,
          callback.matchId,
          input.updateId,
          input.callbackQueryId,
          "Эта кнопка просрочена.",
        );
        return result;
      }

      const matchTransaction = new PostgresActionTransaction(transaction);
      const state = await matchTransaction.loadMatchForUpdate(callback.matchId);
      if (state?.revision !== callback.expectedRevision) {
        const result = {
          code: "STALE_ACTION",
          matchId: callback.matchId,
          ...(state === null ? {} : { revision: state.revision }),
        } as const;
        await this.#consumeCallback(transaction, callback.token, input.now, result);
        await answerCallback(
          transaction,
          callback.matchId,
          input.updateId,
          input.callbackQueryId,
          "Эта фаза завершена.",
        );
        return result;
      }

      const [actor] = await transaction
        .select({ dmChatId: schema.users.dmChatId })
        .from(schema.users)
        .where(eq(schema.users.id, actorId))
        .limit(1);
      const privateAction = kind !== "BEGIN_READY_CHECK";
      if (
        privateAction &&
        (input.callbackChatType !== "private" ||
          actor?.dmChatId === null ||
          actor?.dmChatId === undefined ||
          input.callbackChatId !== actor.dmChatId)
      ) {
        await answerCallback(
          transaction,
          callback.matchId,
          input.updateId,
          input.callbackQueryId,
          "Откройте эту кнопку в личном чате с ботом.",
        );
        return { code: "CALLBACK_FORBIDDEN", matchId: callback.matchId, revision: state.revision };
      }
      if (
        kind === "BEGIN_READY_CHECK" &&
        (input.callbackChatType !== "supergroup" ||
          input.callbackChatId?.toString() !== state.groupChatId)
      ) {
        await answerCallback(
          transaction,
          callback.matchId,
          input.updateId,
          input.callbackQueryId,
          "Откройте эту кнопку в группе матча.",
        );
        return {
          code: "CALLBACK_FORBIDDEN",
          matchId: callback.matchId,
          revision: state.revision,
        };
      }

      const result = await this.#applyCallbackKind(
        transaction,
        matchTransaction,
        state,
        kind,
        actorId,
        actorTelegramId,
        input,
        callback.actionTemplate,
      );
      if (
        result.code === "APPLIED" ||
        !["ACK_CARDS", "BEGIN_READY_CHECK", "JOIN_LOBBY", "READY", "START_MATCH"].includes(kind)
      ) {
        await this.#consumeCallback(transaction, callback.token, input.now, result);
      }
      await answerCallback(
        transaction,
        callback.matchId,
        input.updateId,
        input.callbackQueryId,
        this.#callbackText(result.code),
      );
      return result;
    });
  }

  public async leaveLobby(input: LeaveLobbyInput): Promise<TelegramUpdateReceipt> {
    return this.#withUpdate(input.updateId, async (transaction) => {
      const userId = await upsertUser(transaction, input.user);
      const [claim] = await transaction
        .select({ matchId: schema.activePlayerClaims.matchId })
        .from(schema.activePlayerClaims)
        .innerJoin(schema.matches, eq(schema.matches.id, schema.activePlayerClaims.matchId))
        .where(
          and(eq(schema.activePlayerClaims.userId, userId), eq(schema.matches.status, "LOBBY")),
        )
        .limit(1);
      if (claim === undefined) {
        return { code: "NOT_FOUND" };
      }

      const matchTransaction = new PostgresActionTransaction(transaction);
      const state = await matchTransaction.loadMatchForUpdate(claim.matchId);
      if (state?.status !== "LOBBY") {
        return { code: "STALE_ACTION", matchId: claim.matchId };
      }
      if (state.hostPlayerId === playerIdForUser(userId)) {
        const abortedState: MatchState = {
          ...state,
          deadlineAt: null,
          phase: null,
          phaseIteration: 0,
          players: state.players.map((player) => ({ ...player, ready: false })),
          revision: state.revision + 1,
          status: "ABORTED",
        };
        await transaction
          .delete(schema.activePlayerClaims)
          .where(eq(schema.activePlayerClaims.matchId, claim.matchId));
        await transaction
          .delete(schema.lobbyTokens)
          .where(eq(schema.lobbyTokens.matchId, claim.matchId));
        await transaction
          .update(schema.matches)
          .set({
            deadlineAt: null,
            phase: null,
            revision: abortedState.revision,
            stateJson: encodeMatchState(abortedState).snapshot,
            status: "ABORTED",
            updatedAt: input.now,
          })
          .where(eq(schema.matches.id, claim.matchId));
        await insertOutbox(transaction, {
          audience: "public",
          dedupeKey: `match:${claim.matchId}:host-left`,
          matchId: claim.matchId,
          method: "sendMessage",
          payload: { chat_id: state.groupChatId, text: "Ведущий вышел. Лобби отменено." },
        });
        return {
          code: "APPLIED",
          matchId: claim.matchId,
          revision: abortedState.revision,
        };
      }
      await transaction
        .delete(schema.matchPlayers)
        .where(
          and(
            eq(schema.matchPlayers.matchId, claim.matchId),
            eq(schema.matchPlayers.userId, userId),
          ),
        );
      await transaction
        .delete(schema.activePlayerClaims)
        .where(eq(schema.activePlayerClaims.userId, userId));
      let nextState = await reseatLobbyPlayers(transaction, claim.matchId, state);
      if (state.phase === "READY_CHECK") {
        nextState = {
          ...nextState,
          deadlineAt: null,
          phase: null,
          phaseIteration: 0,
          players: nextState.players.map((player) => ({ ...player, ready: false })),
          revision: state.revision + 1,
        };
        for (const player of nextState.players) {
          await transaction
            .update(schema.matchPlayers)
            .set({
              publicState: encodeMatchState(nextState).players.find(
                (stored) => stored.playerId === player.id,
              )?.publicState,
            })
            .where(
              and(
                eq(schema.matchPlayers.matchId, claim.matchId),
                eq(schema.matchPlayers.playerId, player.id),
              ),
            );
        }
      }
      await transaction
        .update(schema.matches)
        .set({
          deadlineAt: nextState.deadlineAt === null ? null : new Date(nextState.deadlineAt),
          phase: nextState.phase,
          revision: nextState.revision,
          stateJson: encodeMatchState(nextState).snapshot,
          updatedAt: input.now,
        })
        .where(eq(schema.matches.id, claim.matchId));
      await insertOutbox(transaction, {
        audience: "public",
        dedupeKey: `match:${claim.matchId}:update:${input.updateId.toString()}:left`,
        matchId: claim.matchId,
        method: "sendMessage",
        payload: { chat_id: state.groupChatId, text: `${displayName(input.user)} вышел из лобби.` },
      });
      return { code: "APPLIED", matchId: claim.matchId, revision: nextState.revision };
    });
  }

  async #applyCallbackKind(
    transaction: DatabaseTransaction,
    matchTransaction: PostgresActionTransaction,
    state: MatchState,
    kind: LobbyCallbackKind,
    actorId: string,
    actorTelegramId: bigint,
    input: ApplyLobbyCallbackInput,
    actionTemplate: Readonly<Record<string, unknown>>,
  ): Promise<TelegramUpdateReceipt> {
    switch (kind) {
      case "JOIN_LOBBY":
        return this.#joinLobby(transaction, state, actorId, actorTelegramId, input);
      case "BEGIN_READY_CHECK":
        return this.#beginReadyCheck(transaction, matchTransaction, state, actorId, input);
      case "READY":
        return this.#markReady(transaction, state, actorId, actorTelegramId, input);
      case "START_MATCH":
        return this.#startMatch(transaction, matchTransaction, state, actorId, input);
      case "ACK_CARDS":
        return this.#acknowledgeCards(transaction, matchTransaction, state, actorId, input);
      case "VIEW_DEBRIEF":
      case "VIEW_SYSTEM_LOG":
        return this.#showDebrief(transaction, state, kind, actorId, actionTemplate, input);
      default:
        return this.#applyGameCallback(
          matchTransaction,
          state,
          kind,
          actorId,
          actionTemplate,
          input,
        );
    }
  }

  async #showDebrief(
    transaction: DatabaseTransaction,
    state: MatchState,
    kind: "VIEW_DEBRIEF" | "VIEW_SYSTEM_LOG",
    actorId: string,
    actionTemplate: Readonly<Record<string, unknown>>,
    input: ApplyLobbyCallbackInput,
  ): Promise<TelegramUpdateReceipt> {
    const payload = actionTemplate["payload"];
    const playerId =
      typeof payload === "object" && payload !== null && !Array.isArray(payload)
        ? (payload as Readonly<Record<string, unknown>>)["playerId"]
        : null;
    const actor = state.players.find(({ userId }) => userId === actorId);
    if (
      state.phase !== "DEBRIEF" ||
      state.status !== "COMPLETED" ||
      actor === undefined ||
      playerId !== actor.id ||
      input.callbackChatId === null
    ) {
      return { code: "CALLBACK_FORBIDDEN", matchId: state.id, revision: state.revision };
    }
    const [stored] = await transaction
      .select({ projection: schema.matchDebriefs.projectionJson })
      .from(schema.matchDebriefs)
      .where(eq(schema.matchDebriefs.matchId, state.id))
      .limit(1);
    if (stored === undefined) {
      return { code: "NOT_FOUND", matchId: state.id, revision: state.revision };
    }
    const chunks =
      kind === "VIEW_DEBRIEF"
        ? stored.projection.playerViews[actor.id]?.detailedHtmlChunks
        : stored.projection.systemLogHtmlChunks;
    if (chunks === undefined) {
      return { code: "NOT_FOUND", matchId: state.id, revision: state.revision };
    }
    for (const [index, text] of chunks.entries()) {
      await insertOutbox(transaction, {
        audience: `player:${actor.id}`,
        dedupeKey: `match:${state.id}:update:${input.updateId.toString()}:t14:${kind}:${String(index)}`,
        matchId: state.id,
        method: "sendMessage",
        payload: {
          chat_id: input.callbackChatId.toString(),
          parse_mode: "HTML",
          text,
        },
      });
    }
    return { code: "APPLIED", matchId: state.id, revision: state.revision };
  }

  async #applyGameCallback(
    matchTransaction: PostgresActionTransaction,
    state: MatchState,
    kind: Exclude<
      LobbyCallbackKind,
      "ACK_CARDS" | "BEGIN_READY_CHECK" | "JOIN_LOBBY" | "READY" | "START_MATCH"
    >,
    actorId: string,
    actionTemplate: Readonly<Record<string, unknown>>,
    input: ApplyLobbyCallbackInput,
  ): Promise<TelegramUpdateReceipt> {
    const payload = actionTemplate["payload"];
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      return { code: "INVALID_TOKEN", matchId: state.id, revision: state.revision };
    }
    const command = {
      actionId: randomUUID(),
      actorId,
      expectedRevision: state.revision,
      issuedAt: input.now.toISOString(),
      matchId: state.id,
      payload,
      type: kind,
    } as unknown as ActionCommand;
    const result = resolveAction(state, command, this.#content, {
      createId: () => randomUUID(),
      now: input.now.toISOString(),
    });
    if (result.ok) {
      await matchTransaction.persistAcceptedResolution(state, result);
      return { code: "APPLIED", matchId: state.id, revision: result.state.revision };
    }
    return {
      code: result.code === "FORBIDDEN_ACTION" ? "CALLBACK_FORBIDDEN" : "STALE_ACTION",
      matchId: state.id,
      revision: state.revision,
    };
  }

  async #joinLobby(
    transaction: DatabaseTransaction,
    state: MatchState,
    actorId: string,
    actorTelegramId: bigint,
    input: ApplyLobbyCallbackInput,
  ): Promise<TelegramUpdateReceipt> {
    if (state.status !== "LOBBY" || state.phase !== null) {
      return { code: "STALE_ACTION", matchId: state.id, revision: state.revision };
    }
    const preflight = preflightFor(input.playerPreflights, actorTelegramId);
    if (preflight?.status !== "member") {
      return { code: "MEMBERSHIP_FORBIDDEN", matchId: state.id, revision: state.revision };
    }
    const existingPlayer = state.players.find((player) => player.userId === actorId);
    if (existingPlayer !== undefined) {
      return { code: "APPLIED", matchId: state.id, revision: state.revision };
    }
    if (state.players.length >= 8) {
      return { code: "LOBBY_FULL", matchId: state.id, revision: state.revision };
    }
    const [otherClaim] = await transaction
      .select({ matchId: schema.activePlayerClaims.matchId })
      .from(schema.activePlayerClaims)
      .where(eq(schema.activePlayerClaims.userId, actorId))
      .limit(1);
    if (otherClaim !== undefined && otherClaim.matchId !== state.id) {
      return { code: "STALE_ACTION", matchId: otherClaim.matchId };
    }

    const [actor] = await transaction
      .select({ displayName: schema.users.displayName, dmChatId: schema.users.dmChatId })
      .from(schema.users)
      .where(eq(schema.users.id, actorId))
      .limit(1);
    if (actor?.dmChatId === null || actor === undefined) {
      return { code: "DM_UNAVAILABLE", matchId: state.id, revision: state.revision };
    }
    const player = makePlayer(actorId, state.players.length + 1, actor.displayName);
    const encoded = encodeMatchState({
      ...state,
      players: [...state.players, player],
      revealOrder: [...state.revealOrder, player.id],
      seatCount: state.seatCount + 1,
    });
    const storedPlayer = encoded.players.at(-1);
    if (storedPlayer === undefined) {
      throw new Error("Joined player was not encoded");
    }
    await transaction
      .insert(schema.activePlayerClaims)
      .values({ matchId: state.id, userId: actorId });
    await transaction.insert(schema.matchPlayers).values({
      matchId: state.id,
      playerId: player.id,
      publicState: storedPlayer.publicState,
      secretJson: storedPlayer.secretState,
      slot: player.seat,
      userId: actorId,
    });
    await transaction
      .update(schema.matches)
      .set({ stateJson: encoded.snapshot, updatedAt: input.now })
      .where(eq(schema.matches.id, state.id));
    await insertOutbox(transaction, {
      audience: "public",
      dedupeKey: `match:${state.id}:player:${player.id}:joined`,
      matchId: state.id,
      method: "sendMessage",
      payload: {
        chat_id: state.groupChatId,
        text: `${actor.displayName ?? "Игрок"} присоединился. Игроков: ${String(state.players.length + 1)}/8.`,
      },
    });
    return { code: "APPLIED", matchId: state.id, revision: state.revision };
  }

  async #beginReadyCheck(
    transaction: DatabaseTransaction,
    matchTransaction: PostgresActionTransaction,
    state: MatchState,
    actorId: string,
    input: ApplyLobbyCallbackInput,
  ): Promise<TelegramUpdateReceipt> {
    const [match] = await transaction
      .select({ hostUserId: schema.matches.hostUserId })
      .from(schema.matches)
      .where(eq(schema.matches.id, state.id))
      .limit(1);
    if (state.status !== "LOBBY" || state.phase !== null || match?.hostUserId !== actorId) {
      return { code: "STALE_ACTION", matchId: state.id, revision: state.revision };
    }
    if (!hasRequiredBotPermissions(input.botMember)) {
      return { code: "BOT_PERMISSIONS_MISSING", matchId: state.id, revision: state.revision };
    }

    const users = await transaction
      .select({ id: schema.users.id, telegramUserId: schema.users.telegramUserId })
      .from(schema.matchPlayers)
      .innerJoin(schema.users, eq(schema.users.id, schema.matchPlayers.userId))
      .where(eq(schema.matchPlayers.matchId, state.id));
    const invalidUserIds = users.flatMap((user) => {
      if (user.telegramUserId === null) {
        return [user.id];
      }
      return preflightFor(input.playerPreflights, user.telegramUserId)?.status === "member"
        ? []
        : [user.id];
    });
    if (invalidUserIds.includes(actorId)) {
      return { code: "MEMBERSHIP_FORBIDDEN", matchId: state.id, revision: state.revision };
    }
    if (invalidUserIds.length > 0) {
      await transaction
        .delete(schema.matchPlayers)
        .where(
          and(
            eq(schema.matchPlayers.matchId, state.id),
            inArray(schema.matchPlayers.userId, invalidUserIds),
          ),
        );
      await transaction
        .delete(schema.activePlayerClaims)
        .where(inArray(schema.activePlayerClaims.userId, invalidUserIds));
    }
    const filteredState = await reseatLobbyPlayers(transaction, state.id, state);
    if (
      filteredState.players.length < 6 ||
      !filteredState.players.some((player) => player.id === state.hostPlayerId)
    ) {
      await transaction
        .update(schema.matches)
        .set({ stateJson: encodeMatchState(filteredState).snapshot, updatedAt: input.now })
        .where(eq(schema.matches.id, state.id));
      return { code: "NOT_ENOUGH_PLAYERS", matchId: state.id, revision: state.revision };
    }

    const readyPlayers = filteredState.players.map((player) => ({
      ...player,
      membership: "MEMBER" as const,
      ready: false,
    }));
    const nextState: MatchState = {
      ...filteredState,
      deadlineAt: deadline("READY_CHECK", readyPlayers.length, input.now),
      eventSequence: state.eventSequence + 1,
      phase: "READY_CHECK",
      phaseIteration: 1,
      players: readyPlayers,
      revision: state.revision + 1,
    };
    const playerRows = await transaction
      .select({
        dmChatId: schema.users.dmChatId,
        playerId: schema.matchPlayers.playerId,
        userId: schema.users.id,
      })
      .from(schema.matchPlayers)
      .innerJoin(schema.users, eq(schema.users.id, schema.matchPlayers.userId))
      .where(eq(schema.matchPlayers.matchId, state.id));
    const intents: OutboxIntent[] = [
      outboxIntent(
        state.id,
        "public",
        `match:${state.id}:revision:${String(nextState.revision)}:ready-public`,
        "sendMessage",
        {
          chat_id: state.groupChatId,
          text: `Проверка готовности началась. Игроков: ${String(readyPlayers.length)}.`,
        },
      ),
    ];
    for (const player of playerRows) {
      if (player.dmChatId === null) {
        continue;
      }
      const readyToken = randomUUID().replaceAll("-", "");
      await insertCallback(transaction, {
        actorId: player.userId,
        expectedRevision: nextState.revision,
        expiresAt: new Date(nextState.deadlineAt ?? input.now),
        kind: "READY",
        matchId: state.id,
        token: readyToken,
      });
      intents.push(
        outboxIntent(
          state.id,
          `player:${player.playerId}`,
          `match:${state.id}:revision:${String(nextState.revision)}:ready:${player.playerId}`,
          "sendMessage",
          {
            chat_id: player.dmChatId.toString(),
            reply_markup: {
              inline_keyboard: [[{ callback_data: `t:${readyToken}`, text: "Готов" }]],
            },
            text: "Подтвердите готовность. Перед ответом бот повторно проверит членство и доступность личного чата.",
          },
        ),
      );
    }
    await matchTransaction.persistAcceptedResolution(
      state,
      phaseTransition(state, nextState, input.now, intents),
    );
    return { code: "APPLIED", matchId: state.id, revision: nextState.revision };
  }

  async #markReady(
    transaction: DatabaseTransaction,
    state: MatchState,
    actorId: string,
    actorTelegramId: bigint,
    input: ApplyLobbyCallbackInput,
  ): Promise<TelegramUpdateReceipt> {
    if (state.status !== "LOBBY" || state.phase !== "READY_CHECK") {
      return { code: "STALE_ACTION", matchId: state.id, revision: state.revision };
    }
    const preflight = preflightFor(input.playerPreflights, actorTelegramId);
    if (preflight?.status !== "member") {
      await this.#updatePlayerReadiness(transaction, state.id, actorId, false, preflight?.status);
      return { code: "MEMBERSHIP_FORBIDDEN", matchId: state.id, revision: state.revision };
    }
    if (!preflight.canDirectMessage) {
      await this.#updatePlayerReadiness(transaction, state.id, actorId, false, "member");
      return { code: "DM_UNAVAILABLE", matchId: state.id, revision: state.revision };
    }
    const player = state.players.find((candidate) => candidate.userId === actorId);
    if (player === undefined) {
      return { code: "CALLBACK_FORBIDDEN", matchId: state.id, revision: state.revision };
    }
    await this.#updatePlayerReadiness(transaction, state.id, actorId, true, "member");
    const allReady = state.players.every(
      (candidate) => candidate.userId === actorId || candidate.ready,
    );
    if (allReady) {
      const [host] = await transaction
        .select({ dmChatId: schema.users.dmChatId, id: schema.users.id })
        .from(schema.matches)
        .innerJoin(schema.users, eq(schema.users.id, schema.matches.hostUserId))
        .where(eq(schema.matches.id, state.id))
        .limit(1);
      if (host?.dmChatId !== null && host !== undefined) {
        const startToken = randomUUID().replaceAll("-", "");
        await insertCallback(transaction, {
          actorId: host.id,
          expectedRevision: state.revision,
          expiresAt: callbackExpiry(input.now),
          kind: "START_MATCH",
          matchId: state.id,
          token: startToken,
        });
        await insertOutbox(transaction, {
          audience: `player:${state.hostPlayerId}`,
          dedupeKey: `match:${state.id}:revision:${String(state.revision)}:start-confirm`,
          matchId: state.id,
          method: "sendMessage",
          payload: {
            chat_id: host.dmChatId.toString(),
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    callback_data: `t:${startToken}`,
                    text: `Начать с ${String(state.players.length)}`,
                  },
                ],
              ],
            },
            text: `Все ${String(state.players.length)} игроков готовы. Проверьте состав и подтвердите запуск.`,
          },
        });
      }
    }
    return { code: "APPLIED", matchId: state.id, revision: state.revision };
  }

  async #startMatch(
    transaction: DatabaseTransaction,
    matchTransaction: PostgresActionTransaction,
    state: MatchState,
    actorId: string,
    input: ApplyLobbyCallbackInput,
  ): Promise<TelegramUpdateReceipt> {
    const [match] = await transaction
      .select({ hostUserId: schema.matches.hostUserId })
      .from(schema.matches)
      .where(eq(schema.matches.id, state.id))
      .limit(1);
    if (
      state.status !== "LOBBY" ||
      state.phase !== "READY_CHECK" ||
      match?.hostUserId !== actorId ||
      state.players.length < 6 ||
      state.players.length > 8 ||
      !state.players.every((player) => player.ready) ||
      !state.players.some((player) => player.id === state.hostPlayerId)
    ) {
      return { code: "STALE_ACTION", matchId: state.id, revision: state.revision };
    }
    if (!hasRequiredBotPermissions(input.botMember)) {
      return { code: "BOT_PERMISSIONS_MISSING", matchId: state.id, revision: state.revision };
    }
    const users = await transaction
      .select({ id: schema.users.id, telegramUserId: schema.users.telegramUserId })
      .from(schema.matchPlayers)
      .innerJoin(schema.users, eq(schema.users.id, schema.matchPlayers.userId))
      .where(eq(schema.matchPlayers.matchId, state.id));
    let membershipFailure = false;
    let dmFailure = false;
    for (const user of users) {
      if (user.telegramUserId === null) {
        membershipFailure = true;
        continue;
      }
      const preflight = preflightFor(input.playerPreflights, user.telegramUserId);
      if (preflight?.status !== "member") {
        membershipFailure = true;
        await this.#updatePlayerReadiness(transaction, state.id, user.id, false, preflight?.status);
      } else if (!preflight.canDirectMessage) {
        dmFailure = true;
        await this.#updatePlayerReadiness(transaction, state.id, user.id, false, "member");
      }
    }
    if (membershipFailure) {
      return { code: "MEMBERSHIP_FORBIDDEN", matchId: state.id, revision: state.revision };
    }
    if (dmFailure) {
      return { code: "DM_UNAVAILABLE", matchId: state.id, revision: state.revision };
    }

    const deal = buildDeal(
      {
        playerIds: state.players.map((player) => player.id),
        scenarioId: state.scenarioId,
        seed: state.seed,
      },
      this.#content,
    );
    if (!deal.ok) {
      throw new Error("The validated content bundle failed to build a lobby deal");
    }
    const slotByPlayer = new Map(deal.slots.map((slot) => [slot.playerId, slot]));
    const dealtPlayers = state.players.map((player) => {
      const slot = slotByPlayer.get(player.id);
      if (slot === undefined) {
        throw new Error(`Deal omitted player ${player.id}`);
      }
      return { ...player, acknowledgedCards: false, cards: slot.cards, role: slot.role };
    });
    const ranks = new Map(this.#content.cards.statuses.map((status) => [status.id, status.rank]));
    const leader = [...dealtPlayers].sort(
      (left, right) =>
        (ranks.get(right.cards.statusId) ?? -1) - (ranks.get(left.cards.statusId) ?? -1),
    )[0];
    if (leader === undefined) {
      throw new Error("A deal must assign a leader");
    }
    const nextState: MatchState = {
      ...state,
      deadlineAt: deadline("PRIVATE_DEAL", dealtPlayers.length, input.now),
      eventSequence: state.eventSequence + 1,
      leaderPlayerId: leader.id,
      phase: "PRIVATE_DEAL",
      phaseIteration: 1,
      players: dealtPlayers,
      revealOrder: deal.revealOrder,
      revision: state.revision + 1,
      status: "ACTIVE",
    };
    const playerRows = await transaction
      .select({
        dmChatId: schema.users.dmChatId,
        playerId: schema.matchPlayers.playerId,
        userId: schema.users.id,
      })
      .from(schema.matchPlayers)
      .innerJoin(schema.users, eq(schema.users.id, schema.matchPlayers.userId))
      .where(eq(schema.matchPlayers.matchId, state.id));
    const intents: OutboxIntent[] = [
      outboxIntent(
        state.id,
        "public",
        `match:${state.id}:revision:${String(nextState.revision)}:deal-public`,
        "sendMessage",
        {
          chat_id: state.groupChatId,
          text: "Раздача отправлена в личные чаты. Публичное раскрытие начнётся после подтверждения всех игроков.",
        },
      ),
    ];
    for (const row of playerRows) {
      const player = dealtPlayers.find((candidate) => candidate.id === row.playerId);
      if (player === undefined || row.dmChatId === null) {
        throw new Error("A ready player must have a private chat and a dealt slot");
      }
      const ackToken = randomUUID().replaceAll("-", "");
      await insertCallback(transaction, {
        actorId: row.userId,
        expectedRevision: nextState.revision,
        expiresAt: new Date(nextState.deadlineAt ?? input.now),
        kind: "ACK_CARDS",
        matchId: state.id,
        token: ackToken,
      });
      intents.push(
        outboxIntent(
          state.id,
          `player:${player.id}`,
          `match:${state.id}:revision:${String(nextState.revision)}:cards:${player.id}`,
          "sendMessage",
          {
            chat_id: row.dmChatId.toString(),
            reply_markup: {
              inline_keyboard: [
                [{ callback_data: `t:${ackToken}`, text: "Получил, готов играть" }],
              ],
            },
            text: [
              "Ваш личный набор:",
              `Статус: ${player.cards.statusId}`,
              `Умение: ${player.cards.skillId}`,
              `Прошлое: ${player.cards.pastId}`,
              `Состояние: ${player.cards.conditionId}`,
              `Предмет: ${player.cards.itemId}`,
              `Роль: ${player.role}`,
              `Задание: ${player.cards.taskId}`,
            ].join("\n"),
          },
        ),
      );
    }
    await matchTransaction.persistAcceptedResolution(
      state,
      phaseTransition(state, nextState, input.now, intents),
    );
    return { code: "APPLIED", matchId: state.id, revision: nextState.revision };
  }

  async #acknowledgeCards(
    transaction: DatabaseTransaction,
    matchTransaction: PostgresActionTransaction,
    state: MatchState,
    actorId: string,
    input: ApplyLobbyCallbackInput,
  ): Promise<TelegramUpdateReceipt> {
    if (state.status !== "ACTIVE" || state.phase !== "PRIVATE_DEAL") {
      return { code: "STALE_ACTION", matchId: state.id, revision: state.revision };
    }
    const player = state.players.find((candidate) => candidate.userId === actorId);
    if (player === undefined) {
      return { code: "CALLBACK_FORBIDDEN", matchId: state.id, revision: state.revision };
    }
    const players = state.players.map((candidate) =>
      candidate.userId === actorId ? { ...candidate, acknowledgedCards: true } : candidate,
    );
    const allAcknowledged = players.every((candidate) => candidate.acknowledgedCards);
    if (!allAcknowledged) {
      const updated = players.find((candidate) => candidate.userId === actorId);
      if (updated === undefined) {
        throw new Error("Acknowledged player disappeared");
      }
      const stored = encodeMatchState({ ...state, players }).players.find(
        (candidate) => candidate.userId === actorId,
      );
      if (stored === undefined) {
        throw new Error("Acknowledged player was not encoded");
      }
      await transaction
        .update(schema.matchPlayers)
        .set({ publicState: stored.publicState })
        .where(
          and(eq(schema.matchPlayers.matchId, state.id), eq(schema.matchPlayers.userId, actorId)),
        );
      return { code: "APPLIED", matchId: state.id, revision: state.revision };
    }

    const result = beginStatusReveal({ ...state, players }, this.#content, {
      createId: () => randomUUID(),
      now: input.now.toISOString(),
    });
    if (!result.ok) {
      return { code: "STALE_ACTION", matchId: state.id, revision: state.revision };
    }
    await matchTransaction.persistAcceptedResolution(state, result);
    return { code: "APPLIED", matchId: state.id, revision: result.state.revision };
  }

  async #updatePlayerReadiness(
    transaction: DatabaseTransaction,
    matchId: string,
    userId: string,
    ready: boolean,
    status: TelegramMemberStatus | undefined,
  ): Promise<void> {
    const [row] = await transaction
      .select({ publicState: schema.matchPlayers.publicState })
      .from(schema.matchPlayers)
      .where(and(eq(schema.matchPlayers.matchId, matchId), eq(schema.matchPlayers.userId, userId)))
      .limit(1);
    if (row === undefined) {
      return;
    }
    await transaction
      .update(schema.matchPlayers)
      .set({
        publicState: {
          ...row.publicState,
          membership: membership(status ?? "left"),
          ready,
        },
      })
      .where(and(eq(schema.matchPlayers.matchId, matchId), eq(schema.matchPlayers.userId, userId)));
  }

  async #consumeCallback(
    transaction: DatabaseTransaction,
    tokenValue: string,
    now: Date,
    result: TelegramUpdateReceipt,
  ): Promise<void> {
    await transaction
      .update(schema.callbackTokens)
      .set({ consumedAt: now, resultJson: { ...result } })
      .where(eq(schema.callbackTokens.token, tokenValue));
  }

  #callbackText(code: TelegramUpdateReceipt["code"]): string {
    switch (code) {
      case "APPLIED":
        return "Принято.";
      case "BOT_PERMISSIONS_MISSING":
        return "Боту не хватает обязательных прав.";
      case "DM_UNAVAILABLE":
        return "Личный чат с ботом недоступен.";
      case "MEMBERSHIP_FORBIDDEN":
        return "Играть может только обычный участник группы.";
      case "NOT_ENOUGH_PLAYERS":
        return "Для старта нужно от 6 до 8 игроков.";
      case "LOBBY_FULL":
        return "В лобби уже 8 игроков.";
      case "CALLBACK_EXPIRED":
        return "Эта кнопка просрочена.";
      case "CALLBACK_FORBIDDEN":
        return "Эта кнопка предназначена другому игроку.";
      default:
        return "Эта фаза завершена.";
    }
  }

  async #withUpdate(
    updateId: bigint,
    operation: (transaction: DatabaseTransaction) => Promise<TelegramUpdateReceipt>,
  ): Promise<TelegramUpdateReceipt> {
    const startedAt = performance.now();
    const receipt = await this.#database.transaction(async (transaction) => {
      const claimed = await claimUpdate(transaction, updateId);
      if (claimed !== "CLAIMED") {
        return claimed;
      }
      const receipt = await operation(transaction);
      await saveReceipt(transaction, updateId, receipt);
      return receipt;
    });
    this.#lockObserver?.recordLockWait(
      performance.now() - startedAt,
      receipt.code === "STALE_ACTION",
    );
    return receipt;
  }
}
