import { and, eq, sql } from "drizzle-orm";

import type { DependencyProbe } from "../../application/ports/dependency-probe.js";
import type { DatabaseRuntime } from "./database-runtime.js";
import * as schema from "./schema.js";

const EXPECTED_MIGRATION_COUNT = 7;

export interface ProductionReadinessProbeOptions {
  readonly bundleHash: string;
  readonly bundleVersion: string;
  readonly database: DatabaseRuntime;
}

export class ProductionReadinessProbe implements DependencyProbe {
  readonly #bundleHash: string;
  readonly #bundleVersion: string;
  readonly #database: DatabaseRuntime;

  public constructor(options: ProductionReadinessProbeOptions) {
    this.#bundleHash = options.bundleHash;
    this.#bundleVersion = options.bundleVersion;
    this.#database = options.database;
  }

  public async check(): Promise<void> {
    await this.#database.check();
    const [[activeBundle], [migrationCount], [auditTable], [controlsTable]] = await Promise.all([
      this.#database.orm
        .select({ hash: schema.contentBundles.hash })
        .from(schema.contentBundles)
        .where(
          and(
            eq(schema.contentBundles.version, this.#bundleVersion),
            eq(schema.contentBundles.active, true),
          ),
        )
        .limit(1),
      this.#database.orm.execute<{ count: number }>(
        sql`select count(*)::int as count from drizzle.__drizzle_migrations`,
      ),
      this.#database.orm.execute<{ table_name: string | null }>(
        sql`select to_regclass('public.operator_audit_events')::text as table_name`,
      ),
      this.#database.orm.execute<{ table_name: string | null }>(
        sql`select to_regclass('public.runtime_controls')::text as table_name`,
      ),
    ]);
    if (activeBundle?.hash !== this.#bundleHash) throw new Error("Loaded bundle is not registered");
    if ((migrationCount?.count ?? 0) < EXPECTED_MIGRATION_COUNT) {
      throw new Error("Database migrations are not compatible");
    }
    if (auditTable?.table_name === null || controlsTable?.table_name === null) {
      throw new Error("Production readiness tables are unavailable");
    }
  }
}
