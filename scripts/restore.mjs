import { access } from "node:fs/promises";
import { resolve } from "node:path";

import { databaseName, restoreDatabase } from "./lib/pg-tools.mjs";

const targetUrl = process.env["RESTORE_DATABASE_URL"];
const backupFile = process.env["BACKUP_FILE"];
const confirmation = process.env["RESTORE_CONFIRM_DATABASE"];
if (!targetUrl || !backupFile || !confirmation) {
  throw new Error("RESTORE_DATABASE_URL, BACKUP_FILE, and RESTORE_CONFIRM_DATABASE are required");
}
const targetName = databaseName(targetUrl);
if (!/^pobeg_restore_[a-z0-9_]+$/u.test(targetName) || confirmation !== targetName) {
  throw new Error(
    "Restore target must be a separately named pobeg_restore_* database and explicitly confirmed",
  );
}
if (process.env["DATABASE_URL"] && databaseName(process.env["DATABASE_URL"]) === targetName) {
  throw new Error("Restore target must differ from DATABASE_URL");
}
const source = resolve(backupFile);
await access(source);
await restoreDatabase(targetUrl, source);
process.stdout.write(`${JSON.stringify({ database: targetName, restore: "completed" })}\n`);
