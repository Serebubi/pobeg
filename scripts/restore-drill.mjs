import { randomUUID } from "node:crypto";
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
const sourceName = drillName("drill_source_");
const targetName = drillName("drill_target_");
const directory = await mkdtemp(join(tmpdir(), "pobeg-restore-drill-"));
const baseBackup = join(directory, "base.dump");
const drillBackup = join(directory, "drill.dump");
let sourceCreated = false;
let targetCreated = false;
try {
  await backupDatabase(databaseUrl, baseBackup);
  await createDrillDatabase(databaseUrl, sourceName);
  sourceCreated = true;
  const sourceUrl = databaseUrlWithName(databaseUrl, sourceName);
  await restoreDatabase(sourceUrl, baseBackup);
  const manifest = JSON.parse(
    await readFile(new URL("../content/bundle.json", import.meta.url), "utf8"),
  );
  const source = postgres(sourceUrl, { max: 1 });
  const matchId = randomUUID();
  const jobId = randomUUID();
  const outboxId = randomUUID();
  try {
    const active = await source`select version from content_bundles where active = true limit 1`;
    if (active.length === 0) {
      await source`insert into content_bundles(version, hash, manifest_json, active)
        values (${manifest.bundleVersion}, ${manifest.contentHash}, ${source.json(manifest)}, true)
        on conflict (version) do update set active = true`;
    }
    const chatId = BigInt(-9_000_000_000_001);
    await source`insert into chat_installations(chat_id, bot_status, title, permission_snapshot)
      values (${chatId}, 'administrator', 'restore drill', ${source.json({})})
      on conflict (chat_id) do nothing`;
    await source`insert into matches(id, chat_id, status, phase, revision, state_json, bundle_version, content_hash)
      values (${matchId}, ${chatId}, 'ABORTED', 'READY_CHECK', 0, ${source.json({ drill: true })}, ${manifest.bundleVersion}, ${manifest.contentHash})`;
    await source`insert into scheduled_jobs(id, type, match_id, expected_revision, phase, run_at)
      values (${jobId}, 'PHASE_DEADLINE', ${matchId}, 0, 'READY_CHECK', now() - interval '1 minute')`;
    await source`insert into outbox(id, match_id, dedupe_key, audience, method, payload)
      values (${outboxId}, ${matchId}, ${`restore-drill:${outboxId}`}, 'system', 'sendMessage', ${source.json({ drill: true })})`;
  } finally {
    await source.end({ timeout: 5 });
  }
  await backupDatabase(sourceUrl, drillBackup);
  await createDrillDatabase(databaseUrl, targetName);
  targetCreated = true;
  const targetUrl = databaseUrlWithName(databaseUrl, targetName);
  await restoreDatabase(targetUrl, drillBackup);
  const target = postgres(targetUrl, { max: 1 });
  try {
    const [verification] = await target`
      select
        (select count(*)::int from drizzle.__drizzle_migrations) as migrations,
        (select count(*)::int from scheduled_jobs where id = ${jobId} and completed_at is null) as pending_jobs,
        (select count(*)::int from outbox where id = ${outboxId} and sent_at is null and failed_at is null) as pending_outbox,
        (select count(*)::int from scheduled_jobs j left join matches m on m.id = j.match_id where m.id is null) as orphan_jobs,
        (select count(*)::int from outbox o left join matches m on m.id = o.match_id where m.id is null) as orphan_outbox,
        (select count(*)::int from content_bundles where active = true and version = ${manifest.bundleVersion} and hash = ${manifest.contentHash}) as ready_bundle,
        (select count(*)::int from pg_catalog.pg_tables where schemaname = 'public' and tablename in ('operator_audit_events', 'runtime_controls')) as readiness_tables`;
    if (
      verification.migrations < 7 ||
      verification.pending_jobs !== 1 ||
      verification.pending_outbox !== 1 ||
      verification.orphan_jobs !== 0 ||
      verification.orphan_outbox !== 0 ||
      verification.ready_bundle !== 1 ||
      verification.readiness_tables !== 2
    ) {
      throw new Error("Restore verification failed");
    }
    process.stdout.write(
      `${JSON.stringify({ restoreDrill: "passed", source: sourceName, target: targetName, ...verification })}\n`,
    );
  } finally {
    await target.end({ timeout: 5 });
  }
} finally {
  if (targetCreated) await dropDrillDatabase(databaseUrl, targetName);
  if (sourceCreated) await dropDrillDatabase(databaseUrl, sourceName);
  await rm(directory, { force: true, recursive: true });
}
