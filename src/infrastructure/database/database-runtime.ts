import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import type { DependencyProbe } from "../../application/ports/dependency-probe.js";
import * as schema from "./schema.js";

export interface DatabaseRuntime extends DependencyProbe {
  readonly orm: PostgresJsDatabase<typeof schema>;
  close(): Promise<void>;
}

export function createDatabaseRuntime(databaseUrl: string): DatabaseRuntime {
  const client = postgres(databaseUrl, {
    connect_timeout: 10,
    idle_timeout: 20,
    max: 5,
  });
  const orm = drizzle(client, { schema });

  return {
    orm,
    async check(): Promise<void> {
      await client`select 1 as ready`;
    },
    async close(): Promise<void> {
      await client.end({ timeout: 5 });
    },
  };
}
