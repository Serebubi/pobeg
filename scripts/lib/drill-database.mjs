import { randomBytes } from "node:crypto";

import postgres from "postgres";

export function databaseUrlWithName(databaseUrl, name) {
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

export function drillName(kind) {
  return `pobeg_restore_${kind}_${randomBytes(6).toString("hex")}`;
}

export function assertDrillName(name) {
  if (!/^pobeg_restore_(?:drill|rollback)_[a-z_]+[0-9a-f]{12}$/u.test(name)) {
    throw new Error("Refusing to manage a database outside the drill namespace");
  }
}

export async function withAdmin(databaseUrl, operation) {
  const adminUrl = databaseUrlWithName(databaseUrl, "postgres");
  const sql = postgres(adminUrl, { max: 1 });
  try {
    return await operation(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

export async function createDrillDatabase(databaseUrl, name) {
  assertDrillName(name);
  await withAdmin(databaseUrl, async (sql) => {
    await sql.unsafe(`create database "${name}"`);
  });
}

export async function dropDrillDatabase(databaseUrl, name) {
  assertDrillName(name);
  await withAdmin(databaseUrl, async (sql) => {
    await sql`select pg_terminate_backend(pid) from pg_stat_activity where datname = ${name} and pid <> pg_backend_pid()`;
    await sql.unsafe(`drop database if exists "${name}"`);
  });
}
