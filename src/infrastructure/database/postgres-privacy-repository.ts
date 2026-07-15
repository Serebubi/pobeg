import { and, eq, isNull, lt, sql } from "drizzle-orm";

import type { RetentionCleanupRepository } from "../../application/privacy/index.js";
import type { Database } from "./postgres-action-repository.js";
import * as schema from "./schema.js";

export class PostgresPrivacyRepository implements RetentionCleanupRepository {
  public constructor(private readonly database: Database) {}

  public cleanupExpiredRelayData(cutoff: Date, now: Date): Promise<number> {
    return this.database.transaction(async (transaction) => {
      const events = await transaction
        .update(schema.gameEvents)
        .set({ payload: { retention: "expired" } })
        .where(
          and(
            eq(schema.gameEvents.type, "PENALTY_RELAY_MESSAGE_ACCEPTED"),
            lt(schema.gameEvents.occurredAt, cutoff),
            sql`${schema.gameEvents.payload}->>'retention' is distinct from 'expired'`,
          ),
        )
        .returning({ id: schema.gameEvents.eventId });
      const deliveries = await transaction
        .update(schema.outbox)
        .set({
          failedAt: now,
          failureCode: "RETENTION_EXPIRED",
          failureDetail: null,
          lastError: null,
          leaseExpiresAt: null,
          leaseToken: null,
          payload: { retention: "expired" },
          resultJson: null,
        })
        .where(
          and(
            lt(schema.outbox.createdAt, cutoff),
            sql`${schema.outbox.dedupeKey} like 'relay:%'`,
            isNull(schema.outbox.sentAt),
            isNull(schema.outbox.failedAt),
          ),
        )
        .returning({ id: schema.outbox.id });
      const sentDeliveries = await transaction
        .update(schema.outbox)
        .set({ payload: { retention: "expired" }, resultJson: null })
        .where(
          and(
            lt(schema.outbox.createdAt, cutoff),
            sql`${schema.outbox.dedupeKey} like 'relay:%'`,
            sql`${schema.outbox.payload}->>'retention' is distinct from 'expired'`,
          ),
        )
        .returning({ id: schema.outbox.id });
      return events.length + new Set([...deliveries, ...sentDeliveries].map(({ id }) => id)).size;
    });
  }
}
