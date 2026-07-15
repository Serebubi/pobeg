import { loadEnvironment } from "../../config/environment.js";
import { TelegramUpdateHandler } from "../../application/telegram/index.js";
import { ObservabilityService } from "../../application/observability/index.js";
import { OperatorService } from "../../application/operator/index.js";
import { loadContentBundle } from "../../infrastructure/content/load-content-bundle.js";
import { createDatabaseRuntime } from "../../infrastructure/database/database-runtime.js";
import { PostgresTelegramLobbyRepository } from "../../infrastructure/database/postgres-telegram-lobby-repository.js";
import { PostgresOperatorRepository } from "../../infrastructure/database/postgres-operator-repository.js";
import { ProductionReadinessProbe } from "../../infrastructure/database/production-readiness-probe.js";
import { createLogger, safeErrorContext } from "../../infrastructure/logging/logger.js";
import { TelegramBotApiClient } from "../../infrastructure/telegram/telegram-bot-api-client.js";
import { startWebServer } from "./start-web-server.js";

async function main(): Promise<void> {
  const environment = loadEnvironment();
  const logger = createLogger(environment.logLevel);
  const database = createDatabaseRuntime(environment.databaseUrl);

  try {
    const contentBundle = await loadContentBundle({
      bundleDirectoryPath: environment.contentBundlePath,
    });
    logger.info(
      {
        bundleVersion: contentBundle.bundleVersion,
        contentHash: contentBundle.contentHash,
        service: "web",
      },
      "content bundle loaded",
    );
    const operatorRepository = new PostgresOperatorRepository(database.orm);
    const registration = await operatorRepository.registerLoadedBundle(
      contentBundle.bundleVersion,
      contentBundle.contentHash,
      contentBundle.manifest,
    );
    if (registration === "REJECTED") {
      throw new Error("Loaded bundle version conflicts with its registered hash");
    }
    const readiness = new ProductionReadinessProbe({
      bundleHash: contentBundle.contentHash,
      bundleVersion: contentBundle.bundleVersion,
      database,
    });
    const observability = new ObservabilityService(operatorRepository, {
      bundleVersion: contentBundle.bundleVersion,
      contentHash: contentBundle.contentHash,
      valid: true,
    });
    const operator = new OperatorService({
      content: {
        bundleVersion: contentBundle.bundleVersion,
        contentHash: contentBundle.contentHash,
        manifest: contentBundle.manifest,
      },
      repository: operatorRepository,
      secret: environment.operatorAuthSecret,
    });
    const telegramApi = new TelegramBotApiClient(environment.botToken);
    const botIdentity = await telegramApi.getMe();
    const lobbyRepository = new PostgresTelegramLobbyRepository(
      database.orm,
      contentBundle,
      observability,
    );
    const telegramHandler = new TelegramUpdateHandler({
      botIdentity,
      botUsername: environment.botUsername,
      gateway: telegramApi,
      onDuplicate: () => {
        observability.recordDuplicateWebhook();
      },
      repository: lobbyRepository,
    });
    const server = await startWebServer({
      dependency: readiness,
      environment,
      logger,
      operator: { observability, service: operator },
      telegram: { handler: telegramHandler, secret: environment.webhookSecret },
    });
    const webhookUrl = new URL("telegram/webhook", environment.webhookBaseUrl).toString();
    try {
      await telegramApi.configureWebhook(webhookUrl, environment.webhookSecret);
    } catch (error) {
      await server.close();
      throw error;
    }
    let stopping = false;

    const stop = async (signal: NodeJS.Signals): Promise<void> => {
      if (stopping) {
        return;
      }

      stopping = true;
      logger.info({ service: "web", signal }, "web stopping");
      await server.close();
      await database.close();
      logger.info({ service: "web" }, "web stopped");
    };

    process.once("SIGINT", () => void stop("SIGINT"));
    process.once("SIGTERM", () => void stop("SIGTERM"));
    logger.info({ host: environment.host, port: environment.port, service: "web" }, "web started");
  } catch (error) {
    logger.fatal({ ...safeErrorContext(error), service: "web" }, "web failed to start");
    await database.close();
    process.exitCode = 1;
  }
}

await main();
