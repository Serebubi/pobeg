import { spawn, spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";

const POSTGRES_IMAGE = "postgres:17.10-bookworm";

function commandAvailable(command) {
  const probe = spawnSync(process.platform === "win32" ? "where.exe" : "which", [command], {
    stdio: "ignore",
  });
  return probe.status === 0;
}

function connection(urlValue, docker) {
  const url = new URL(urlValue);
  if (!new Set(["postgres:", "postgresql:"]).has(url.protocol)) {
    throw new Error("Database URL must use PostgreSQL");
  }
  const database = decodeURIComponent(url.pathname.slice(1));
  if (database.length === 0) throw new Error("Database URL must name a database");
  const host =
    docker && new Set(["127.0.0.1", "localhost"]).has(url.hostname)
      ? "host.docker.internal"
      : url.hostname;
  return {
    args: [
      "--host",
      host,
      "--port",
      url.port || "5432",
      "--username",
      decodeURIComponent(url.username),
      "--dbname",
      database,
    ],
    database,
    password: decodeURIComponent(url.password),
  };
}

function run(command, args, environment) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { env: environment, stdio: "inherit", windowsHide: true });
    child.once("error", () => reject(new Error(`Unable to start ${command}`)));
    child.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${command} exited with code ${String(code)}`));
    });
  });
}

function modeFor(tool) {
  const requested = process.env["PG_TOOL_MODE"] ?? "auto";
  if (!new Set(["auto", "docker", "local"]).has(requested)) {
    throw new Error("PG_TOOL_MODE must be auto, docker, or local");
  }
  if (requested === "local") return "local";
  if (requested === "docker") return "docker";
  return commandAvailable(tool) ? "local" : "docker";
}

async function runTool(tool, databaseUrl, filePath, extraArgs) {
  const absoluteFile = resolve(filePath);
  await mkdir(dirname(absoluteFile), { recursive: true });
  const mode = modeFor(tool);
  const database = connection(databaseUrl, mode === "docker");
  const environment = { ...process.env, PGPASSWORD: database.password };
  if (mode === "local") {
    await run(tool, [...database.args, ...extraArgs, absoluteFile], environment);
    return;
  }
  if (!commandAvailable("docker"))
    throw new Error("Docker is required when PostgreSQL tools are unavailable");
  const mount = `${dirname(absoluteFile)}:/backup`;
  await run(
    "docker",
    [
      "run",
      "--rm",
      "--env",
      "PGPASSWORD",
      "--volume",
      mount,
      POSTGRES_IMAGE,
      tool,
      ...database.args,
      ...extraArgs,
      `/backup/${basename(absoluteFile)}`,
    ],
    environment,
  );
}

export async function backupDatabase(databaseUrl, filePath) {
  await runTool("pg_dump", databaseUrl, filePath, [
    "--format=custom",
    "--no-owner",
    "--no-acl",
    "--file",
  ]);
}

export async function restoreDatabase(databaseUrl, filePath) {
  await runTool("pg_restore", databaseUrl, filePath, [
    "--clean",
    "--if-exists",
    "--no-owner",
    "--no-acl",
    "--exit-on-error",
  ]);
}

export function databaseName(databaseUrl) {
  return connection(databaseUrl, false).database;
}
