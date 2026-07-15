export const TELEGRAM_ALLOWED_UPDATES = [
  "message",
  "callback_query",
  "my_chat_member",
  "chat_member",
] as const;

export type TelegramAllowedUpdate = (typeof TELEGRAM_ALLOWED_UPDATES)[number];
export type TelegramChatType = "private" | "group" | "supergroup" | "channel";
export type TelegramMemberStatus =
  "creator" | "administrator" | "member" | "restricted" | "left" | "kicked";

export interface TelegramUser {
  readonly first_name: string;
  readonly id: number;
  readonly language_code?: string;
  readonly last_name?: string;
  readonly username?: string;
}

export interface TelegramChat {
  readonly id: number;
  readonly title?: string;
  readonly type: TelegramChatType;
}

export interface TelegramChatMember {
  readonly can_invite_users?: boolean;
  readonly can_restrict_members?: boolean;
  readonly status: TelegramMemberStatus;
  readonly user: TelegramUser;
}

export interface TelegramMessage {
  readonly chat: TelegramChat;
  readonly date: number;
  readonly from?: TelegramUser;
  readonly message_id: number;
  readonly text?: string;
}

export interface TelegramCallbackQuery {
  readonly data?: string;
  readonly from: TelegramUser;
  readonly id: string;
  readonly message?: TelegramMessage;
}

export interface TelegramChatMemberUpdated {
  readonly chat: TelegramChat;
  readonly date: number;
  readonly from: TelegramUser;
  readonly new_chat_member: TelegramChatMember;
  readonly old_chat_member: TelegramChatMember;
}

export interface TelegramUpdate {
  readonly callback_query?: TelegramCallbackQuery;
  readonly chat_member?: TelegramChatMemberUpdated;
  readonly message?: TelegramMessage;
  readonly my_chat_member?: TelegramChatMemberUpdated;
  readonly update_id: number;
}

export interface TelegramBotIdentity {
  readonly id: number;
  readonly username: string;
}

export interface TelegramApiGateway {
  answerCallbackQuery(callbackQueryId: string, text: string): Promise<void>;
  canSendDirectMessage(chatId: bigint): Promise<boolean>;
  configureWebhook(url: string, secretToken: string): Promise<void>;
  getChatMember(chatId: bigint, userId: bigint): Promise<TelegramChatMember>;
  getMe(): Promise<TelegramBotIdentity>;
  sendDirectMessage?(chatId: bigint, text: string): Promise<void>;
}

export type LobbyCallbackKind =
  | "ACK_CARDS"
  | "BEGIN_READY_CHECK"
  | "CAST_ESCAPE_APPROACH_VOTE"
  | "CAST_ESCAPE_ASSIGNMENT_VOTE"
  | "CAST_EXCLUSION_VOTE"
  | "CAST_INVESTIGATION_VOTE"
  | "CAST_RIOT_VOTE"
  | "CONFIRM_DEAL"
  | "CONFIRM_RETURN"
  | "DEFER_INVESTIGATION"
  | "ENTER_PENALTY_RELAY"
  | "EXIT_PENALTY_RELAY"
  | "JOIN_LOBBY"
  | "LETTER_CHIEF_DECISION"
  | "LETTER_INTERFERENCE"
  | "OFFER_DEAL"
  | "PUBLISH_PENALTY_LETTER"
  | "PUBLISH_LETTER_COPY"
  | "READY"
  | "RESOLVE_PRESSURE"
  | "RESOLVE_EXCLUSION_TIE"
  | "START_MATCH"
  | "START_INVESTIGATION"
  | "START_PENALTY_PROPOSAL"
  | "START_PENALTY_REPLY"
  | "START_PRESSURE"
  | "START_RIOT"
  | "SHOW_ITEM"
  | "VOTE_PENALTY_LETTER"
  | "VIEW_DEBRIEF"
  | "VIEW_SYSTEM_LOG";

export interface CallbackParticipantInspection {
  readonly dmChatId: bigint | null;
  readonly telegramUserId: bigint;
}

export interface LobbyCallbackInspection {
  readonly actorTelegramUserId: bigint;
  readonly consumed: boolean;
  readonly groupChatId: bigint;
  readonly kind: LobbyCallbackKind;
  readonly matchId: string;
  readonly participants: readonly CallbackParticipantInspection[];
}

export interface PlayerPreflight {
  readonly canDirectMessage: boolean;
  readonly status: TelegramMemberStatus;
  readonly telegramUserId: bigint;
}

export interface TelegramUpdateReceipt {
  readonly code:
    | "ADMISSIONS_CLOSED"
    | "APPLIED"
    | "BOT_PERMISSIONS_MISSING"
    | "CALLBACK_EXPIRED"
    | "CALLBACK_FORBIDDEN"
    | "DM_UNAVAILABLE"
    | "IGNORED"
    | "INVALID_CHAT"
    | "INVALID_TOKEN"
    | "LOBBY_FULL"
    | "MEMBERSHIP_FORBIDDEN"
    | "NOT_ENOUGH_PLAYERS"
    | "NOT_FOUND"
    | "PROFILE_ACTIVE_MATCH"
    | "PROFILE_ANONYMIZED"
    | "STALE_ACTION";
  readonly matchId?: string;
  readonly revision?: number;
}

export interface CreateLobbyPersistenceInput {
  readonly actorMember: TelegramChatMember;
  readonly botMember: TelegramChatMember;
  readonly botUserId: bigint;
  readonly callbackToken: string;
  readonly chatId: bigint;
  readonly chatTitle: string;
  readonly deepLink: string;
  readonly host: TelegramUser;
  readonly lobbyTokenHash: string;
  readonly lobbyTokenExpiresAt: Date;
  readonly matchId: string;
  readonly now: Date;
  readonly seed: number;
  readonly updateId: bigint;
}

export interface BindPrivateChatPersistenceInput {
  readonly callbackToken: string;
  readonly chatId: bigint;
  readonly lobbyTokenHash: string | null;
  readonly now: Date;
  readonly updateId: bigint;
  readonly user: TelegramUser;
}

export interface ApplyLobbyCallbackInput {
  readonly actor: TelegramUser;
  readonly botMember?: TelegramChatMember;
  readonly callbackChatId: bigint | null;
  readonly callbackChatType: TelegramChatType | null;
  readonly callbackQueryId: string;
  readonly now: Date;
  readonly playerPreflights: readonly PlayerPreflight[];
  readonly token: string;
  readonly updateId: bigint;
}

export interface RecordChatInstallationInput {
  readonly botUserId: bigint;
  readonly chatId: bigint;
  readonly chatTitle: string;
  readonly member: TelegramChatMember;
  readonly now: Date;
  readonly updateId: bigint;
}

export interface RecordChatMemberInput {
  readonly chatId: bigint;
  readonly member: TelegramChatMember;
  readonly now: Date;
  readonly updateId: bigint;
}

export interface LeaveLobbyInput {
  readonly now: Date;
  readonly updateId: bigint;
  readonly user: TelegramUser;
}

export interface ExtendDeadlineInput {
  readonly chatId: bigint;
  readonly now: Date;
  readonly updateId: bigint;
  readonly user: TelegramUser;
}

export interface RestoreGameInput {
  readonly chatId: bigint;
  readonly now: Date;
  readonly updateId: bigint;
  readonly user: TelegramUser;
}

export interface HandlePrivateTextInput {
  readonly chatId: bigint;
  readonly now: Date;
  readonly text: string;
  readonly updateId: bigint;
  readonly user: TelegramUser;
}

export interface DeleteProfileInput {
  readonly now: Date;
  readonly updateId: bigint;
  readonly user: TelegramUser;
}

export interface TelegramLobbyRepository {
  applyCallback(input: ApplyLobbyCallbackInput): Promise<TelegramUpdateReceipt>;
  bindPrivateChat(input: BindPrivateChatPersistenceInput): Promise<TelegramUpdateReceipt>;
  createLobby(input: CreateLobbyPersistenceInput): Promise<TelegramUpdateReceipt>;
  deleteProfile(input: DeleteProfileInput): Promise<TelegramUpdateReceipt>;
  extendDeadline(input: ExtendDeadlineInput): Promise<TelegramUpdateReceipt>;
  findProcessedUpdate(updateId: bigint): Promise<TelegramUpdateReceipt | null>;
  handlePrivateText(input: HandlePrivateTextInput): Promise<TelegramUpdateReceipt>;
  inspectCallback(token: string): Promise<LobbyCallbackInspection | null>;
  leaveLobby(input: LeaveLobbyInput): Promise<TelegramUpdateReceipt>;
  recordChatInstallation(input: RecordChatInstallationInput): Promise<TelegramUpdateReceipt>;
  recordChatMember(input: RecordChatMemberInput): Promise<TelegramUpdateReceipt>;
  recordInformationalCommand(updateId: bigint): Promise<TelegramUpdateReceipt>;
  restoreGame(input: RestoreGameInput): Promise<TelegramUpdateReceipt>;
}
