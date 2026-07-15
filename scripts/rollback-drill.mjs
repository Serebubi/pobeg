import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import postgres from "postgres";

import { backupDatabase, restoreDatabase } from "./lib/pg-tools.mjs";
import {
  createDrillDatabase,
  databaseUrlWithName,
  drillName,
  dropDrillDatabase,
} from "./lib/drill-database.mjs";

const databaseUrl = process.env["DATABASE_URL"];
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const name = drillName("rollback_copy_");
const directory = await mkdtemp(join(tmpdir(), "pobeg-rollback-drill-"));
const backup = join(directory, "source.dump");
let created = false;
try {
  await backupDatabase(databaseUrl, backup);
  await createDrillDatabase(databaseUrl, name);
  created = true;
  const targetUrl = databaseUrlWithName(databaseUrl, name);
  await restoreDatabase(targetUrl, backup);
  const target = postgres(targetUrl, { max: 1 });
  try {
    const downSql = await readFile(
      new URL("../drizzle/0006_yummy_iceman.down.sql", import.meta.url),
      "utf8",
    );
    for (const statement of downSql
      .split(";")
      .map((value) => value.trim())
      .filter(Boolean)) {
      await target.unsafe(statement);
    }
    const [rolledBack] = await target`
      select
        to_regclass('public.matches')::text as matches,
        to_regclass('public.outbox')::text as outbox,
        to_regclass('public.scheduled_jobs')::text as jobs,
        to_regclass('public.operator_audit_events')::text as audit,
        to_regclass('public.runtime_controls')::text as controls`;
    if (
      !rolledBack.matches ||
      !rolledBack.outbox ||
      !rolledBack.jobs ||
      rolledBack.audit ||
      rolledBack.controls
    ) {
      throw new Error("Rollback compatibility check failed");
    }

    const upSql = await readFile(
      new URL("../drizzle/0006_yummy_iceman.sql", import.meta.url),
      "utf8",
    );
    for (const statement of upSql
      .split("--> statement-breakpoint")
      .map((value) => value.trim())
      .filter(Boolean)) {
      await target.unsafe(statement);
    }
    const [upgraded] = await target`
      select
        to_regclass('public.operator_audit_events')::text as audit,
        to_regclass('public.runtime_controls')::text as controls,
        (select count(*)::int from drizzle.__drizzle_migrations) as migrations`;
    if (!upgraded.audit || !upgraded.controls || upgraded.migrations < 7) {
      throw new Error("Forward migration check failed");
    }
    process.stdout.write(
      `${JSON.stringify({ backwardCompatibleTables: ["matches", "outbox", "scheduled_jobs"], database: name, forwardMigration: "passed", releaseRollback: "passed" })}\n`,
    );
  } finally {
    await target.end({ timeout: 5 });
  }
} finally {
  if (created) await dropDrillDatabase(databaseUrl, name);
  await rm(directory, { force: true, recursive: true });
}
