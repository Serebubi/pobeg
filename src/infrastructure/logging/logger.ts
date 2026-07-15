import pino, { type Logger } from "pino";

import type { LogLevel } from "../../config/environment.js";

const REDACTED_PATHS = [
  "req.headers.authorization",
  "req.headers.x-telegram-bot-api-secret-token",
  "botToken",
  "databaseUrl",
  "operatorAuthSecret",
  "webhookSecret",
] as const;

const SENSITIVE_KEY =
  /(?:authorization|bot.?token|card|database.?url|password|role|secret|task|vote)/iu;
const SENSITIVE_VALUE = /(?:bearer\s+\S+|postgres(?:ql)?:\/\/\S+)/giu;

export function redactSensitive(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return value.replace(SENSITIVE_VALUE, "[REDACTED]");
  if (typeof value !== "object" || value === null) return value;
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((entry) => redactSensitive(entry, seen));
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      SENSITIVE_KEY.test(key) ? "[REDACTED]" : redactSensitive(entry, seen),
    ]),
  );
}

export function createLogger(level: LogLevel): Logger {
  return pino({
    formatters: {
      log(object) {
        return redactSensitive(object) as Record<string, unknown>;
      },
    },
    level,
    redact: {
      censor: "[REDACTED]",
      paths: [...REDACTED_PATHS],
    },
  });
}

export function safeErrorContext(error: unknown): Readonly<Record<string, string>> {
  if (typeof error !== "object" || error === null) {
    return { errorType: typeof error };
  }

  const context: Record<string, string> = {
    errorType: error.constructor.name,
  };
  if ("code" in error && typeof error.code === "string") {
    context["errorCode"] = error.code;
  }

  return context;
}
