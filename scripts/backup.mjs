import { access } from "node:fs/promises";
import { resolve } from "node:path";

import { backupDatabase } from "./lib/pg-tools.mjs";

const databaseUrl = process.env["DATABASE_URL"];
const backupFile = process.env["BACKUP_FILE"];
if (!databaseUrl || !backupFile) throw new Error("DATABASE_URL and BACKUP_FILE are required");
const target = resolve(backupFile);
try {
  await access(target);
  throw new Error("Backup target already exists; choose a new BACKUP_FILE");
} catch (error) {
  if (error instanceof Error && error.message.startsWith("Backup target")) throw error;
}
await backupDatabase(databaseUrl, target);
process.stdout.write(`${JSON.stringify({ backup: "created", file: target })}\n`);
