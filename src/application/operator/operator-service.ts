import { timingSafeEqual } from "node:crypto";

import type { DebriefProjection } from "../../domain/game/index.js";
import type { ContentManifest } from "../content/content-bundle.js";

export const OPERATOR_ACTIONS = [
  "ACTIVATE_BUNDLE",
  "AUTHENTICATE",
  "EMERGENCY_TERMINATE",
  "EXPORT_DEBRIEF",
  "LIST_ACTIVE_MATCHES",
  "READ_ALERTS",
  "READ_AUDIT",
  "READ_METRICS",
  "READ_QUEUE_STATUS",
  "RETRY_OUTBOX",
  "SET_ADMISSIONS",
] as const;

export type OperatorAction = (typeof OPERATOR_ACTIONS)[number];

export interface OperatorAuditInput {
  readonly action: OperatorAction;
  readonly authorized: boolean;
  readonly occurredAt: Date;
  readonly reason?: string;
  readonly requestId: string;
  readonly resultCode: string;
  readonly targetId?: string;
  readonly targetType?: string;
}

export interface ActiveMatchSummary {
  readonly bundleVersion: string;
  readonly createdAt: string;
  readonly deadlineAt: null | string;
  readonly id: string;
  readonly phase: null | string;
  readonly playerCount: number;
  readonly revision: number;
  readonly status: "ACTIVE" | "LOBBY";
}

export interface QueueItemSummary {
  readonly attempts: number;
  readonly chatType: "private" | "supergroup" | "system";
  readonly failureCode: null | string;
  readonly id: string;
  readonly matchId: string;
  readonly method: string;
}

export interface QueueStatus {
  readonly jobs: Readonly<{
    readonly oldestOverdueSeconds: number;
    readonly overdue: number;
    readonly pending: number;
  }>;
  readonly outbox: Readonly<{
    readonly backlog: number;
    readonly failed: number;
    readonly failedItems: readonly QueueItemSummary[];
    readonly oldestPendingSeconds: number;
  }>;
}

export interface OperatorAuditRecord extends OperatorAuditInput {
  readonly id: string;
}

export type OperatorMutationCode = "APPLIED" | "NO_OP" | "NOT_FOUND" | "REJECTED";

export interface OperatorRepository {
  activateBundle(
    version: string,
    hash: string,
    manifest: ContentManifest,
  ): Promise<OperatorMutationCode>;
  emergencyTerminate(matchId: string, reason: string, now: Date): Promise<OperatorMutationCode>;
  exportDebrief(matchId: string): Promise<DebriefProjection | null>;
  listActiveMatches(): Promise<readonly ActiveMatchSummary[]>;
  listAudit(limit: number): Promise<readonly OperatorAuditRecord[]>;
  queueStatus(now: Date): Promise<QueueStatus>;
  recordAudit(input: OperatorAuditInput): Promise<void>;
  retryOutbox(id: string, now: Date): Promise<OperatorMutationCode>;
  setAdmissions(open: boolean, reason: string | null, now: Date): Promise<OperatorMutationCode>;
}

export interface OperatorContentIdentity {
  readonly bundleVersion: string;
  readonly contentHash: string;
  readonly manifest: ContentManifest;
}

export interface OperatorServiceOptions {
  readonly content: OperatorContentIdentity;
  readonly repository: OperatorRepository;
  readonly secret: string;
}

export class OperatorInputError extends Error {
  public readonly code = "INVALID_INPUT";

  public constructor(message: string) {
    super(message);
    this.name = "OperatorInputError";
  }
}

const CREDENTIAL_PATTERN = /(?:bearer\s+|password|secret|token|postgres(?:ql)?:\/\/)/iu;

export function operatorReason(value: unknown, required: boolean): string | null {
  if (value === undefined || value === null) {
    if (required) throw new OperatorInputError("A non-empty reason is required");
    return null;
  }
  if (typeof value !== "string") throw new OperatorInputError("Reason must be a string");
  const reason = value.trim();
  if (required && reason.length === 0) {
    throw new OperatorInputError("A non-empty reason is required");
  }
  let containsControlCharacter = false;
  for (let index = 0; index < reason.length; index += 1) {
    const code = reason.charCodeAt(index);
    if (code <= 31 || code === 127) containsControlCharacter = true;
  }
  if (reason.length > 500 || containsControlCharacter) {
    throw new OperatorInputError("Reason contains unsupported characters or is too long");
  }
  if (CREDENTIAL_PATTERN.test(reason)) {
    throw new OperatorInputError("Reason must not contain credentials");
  }
  return reason.length === 0 ? null : reason;
}

export class OperatorService {
  readonly #content: OperatorContentIdentity;
  readonly #repository: OperatorRepository;
  readonly #secret: Buffer;

  public constructor(options: OperatorServiceOptions) {
    if (Buffer.byteLength(options.secret, "utf8") < 32) {
      throw new TypeError("OPERATOR_AUTH_SECRET must contain at least 32 bytes");
    }
    this.#content = options.content;
    this.#repository = options.repository;
    this.#secret = Buffer.from(options.secret, "utf8");
  }

  public authenticate(authorization: string | undefined): boolean {
    const prefix = "Bearer ";
    const candidate =
      authorization?.startsWith(prefix) === true ? authorization.slice(prefix.length) : "";
    const candidateBytes = Buffer.from(candidate, "utf8");
    return (
      candidateBytes.length === this.#secret.length && timingSafeEqual(candidateBytes, this.#secret)
    );
  }

  public activateBundle(version: string) {
    if (version !== this.#content.bundleVersion) {
      return Promise.resolve("REJECTED" as const);
    }
    return this.#repository.activateBundle(
      version,
      this.#content.contentHash,
      this.#content.manifest,
    );
  }

  public emergencyTerminate(matchId: string, reason: unknown, now = new Date()) {
    const safeReason = operatorReason(reason, true);
    if (safeReason === null) throw new OperatorInputError("A non-empty reason is required");
    return this.#repository.emergencyTerminate(matchId, safeReason, now);
  }

  public exportDebrief(matchId: string) {
    return this.#repository.exportDebrief(matchId);
  }

  public listActiveMatches() {
    return this.#repository.listActiveMatches();
  }

  public listAudit(limit: number) {
    return this.#repository.listAudit(Math.max(1, Math.min(200, limit)));
  }

  public queueStatus(now = new Date()) {
    return this.#repository.queueStatus(now);
  }

  public recordAudit(input: OperatorAuditInput) {
    return this.#repository.recordAudit(input);
  }

  public retryOutbox(id: string, now = new Date()) {
    return this.#repository.retryOutbox(id, now);
  }

  public setAdmissions(open: boolean, reason: unknown, now = new Date()) {
    return this.#repository.setAdmissions(open, operatorReason(reason, !open), now);
  }
}
