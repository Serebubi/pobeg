import { fileURLToPath } from "node:url";

import { migrate } from "drizzle-orm/postgres-js/migrator";

import { loadDatabaseUrl } from "../../config/environment.js";
import { createDatabaseRuntime } from "../../infrastructure/database/database-runtime.js";
import { createLogger, safeErrorContext } from "../../infrastructure/logging/logger.js";

async function main(): Promise<void> {
  const logger = createLogger("info");
  const database = createDatabaseRuntime(loadDatabaseUrl());
  const migrationsFolder = fileURLToPath(new URL("../../../drizzle", import.meta.url));

  try {
    await migrate(database.orm, { migrationsFolder });
    logger.info({ service: "migration" }, "migrations applied");
  } catch (error) {
    logger.fatal({ ...safeErrorContext(error), service: "migration" }, "migration failed");
    process.exitCode = 1;
  } finally {
    await database.close();
  }
}

await main();
