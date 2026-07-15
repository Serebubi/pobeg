const NODE_ENVIRONMENTS = ["development", "test", "production"] as const;
const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

export type NodeEnvironment = (typeof NODE_ENVIRONMENTS)[number];
export type LogLevel = (typeof LOG_LEVELS)[number];
export type EnvironmentSource = Readonly<Record<string, string | undefined>>;

export interface AppEnvironment {
  readonly botToken: string;
  readonly botUsername: string;
  readonly contentBundlePath: string;
  readonly databaseUrl: string;
  readonly host: string;
  readonly logLevel: LogLevel;
  readonly nodeEnv: NodeEnvironment;
  readonly operatorAuthSecret: string;
  readonly port: number;
  readonly webhookBaseUrl: string;
  readonly webhookSecret: string;
}

function readRequired(source: EnvironmentSource, name: string): string {
  const value = source[name]?.trim();

  if (value === undefined || value.length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

function readStrongSecret(source: EnvironmentSource, name: string): string {
  const value = readRequired(source, name);
  if (Buffer.byteLength(value, "utf8") < 32) {
    throw new Error(`${name} must contain at least 32 bytes`);
  }
  return value;
}

function readEnum<const T extends readonly string[]>(
  source: EnvironmentSource,
  name: string,
  allowed: T,
): T[number] {
  const value = readRequired(source, name);

  if (!allowed.includes(value)) {
    throw new Error(`Invalid ${name}`);
  }

  return value;
}

function readPort(source: EnvironmentSource): number {
  const rawPort = readRequired(source, "PORT");
  const port = Number(rawPort);

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }

  return port;
}

function readUrl(source: EnvironmentSource, name: string, protocols: readonly string[]): URL {
  const rawUrl = readRequired(source, name);
  let parsed: URL;

  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ${name}`);
  }

  if (!protocols.includes(parsed.protocol)) {
    throw new Error(`Invalid protocol for ${name}`);
  }

  return parsed;
}

export function loadDatabaseUrl(source: EnvironmentSource = process.env): string {
  return readUrl(source, "DATABASE_URL", ["postgres:", "postgresql:"]).toString();
}

export function loadEnvironment(source: EnvironmentSource = process.env): AppEnvironment {
  const nodeEnv = readEnum(source, "NODE_ENV", NODE_ENVIRONMENTS);
  const webhookBaseUrl = readUrl(source, "WEBHOOK_BASE_URL", ["http:", "https:"]);

  if (nodeEnv === "production" && webhookBaseUrl.protocol !== "https:") {
    throw new Error("WEBHOOK_BASE_URL must use HTTPS in production");
  }
  if (nodeEnv === "production") {
    for (const name of ["BOT_TOKEN", "WEBHOOK_SECRET", "OPERATOR_AUTH_SECRET"] as const) {
      if (/(?:placeholder|replace-with|local-only)/iu.test(readRequired(source, name))) {
        throw new Error("Production secrets must not use placeholder values");
      }
    }
  }

  return Object.freeze({
    botToken: readRequired(source, "BOT_TOKEN"),
    botUsername: readRequired(source, "BOT_USERNAME"),
    contentBundlePath: readRequired(source, "CONTENT_BUNDLE_PATH"),
    databaseUrl: loadDatabaseUrl(source),
    host: readRequired(source, "HOST"),
    logLevel: readEnum(source, "LOG_LEVEL", LOG_LEVELS),
    nodeEnv,
    operatorAuthSecret: readStrongSecret(source, "OPERATOR_AUTH_SECRET"),
    port: readPort(source),
    webhookBaseUrl: webhookBaseUrl.toString(),
    webhookSecret: readRequired(source, "WEBHOOK_SECRET"),
  });
}
