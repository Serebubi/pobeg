import type { AppEnvironment, EnvironmentSource } from "../../src/config/environment.js";

export const validEnvironmentSource = {
  BOT_TOKEN: "test-bot-token",
  BOT_USERNAME: "test_bot",
  CONTENT_BUNDLE_PATH: "./content",
  DATABASE_URL: "postgresql://test:test@127.0.0.1:5432/test",
  HOST: "127.0.0.1",
  LOG_LEVEL: "silent",
  NODE_ENV: "test",
  OPERATOR_AUTH_SECRET: "test-operator-secret-at-least-32-bytes",
  PORT: "3000",
  WEBHOOK_BASE_URL: "http://127.0.0.1:3000",
  WEBHOOK_SECRET: "test-webhook-secret",
} as const satisfies EnvironmentSource;

export const testEnvironment = {
  botToken: "test-bot-token",
  botUsername: "test_bot",
  contentBundlePath: "./content",
  databaseUrl: "postgresql://test:test@127.0.0.1:5432/test",
  host: "127.0.0.1",
  logLevel: "silent",
  nodeEnv: "test",
  operatorAuthSecret: "test-operator-secret-at-least-32-bytes",
  port: 3000,
  webhookBaseUrl: "http://127.0.0.1:3000/",
  webhookSecret: "test-webhook-secret",
} as const satisfies AppEnvironment;
