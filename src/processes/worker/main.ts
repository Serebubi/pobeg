import { loadEnvironment } from "../../config/environment.js";
import { HandleDeadline } from "../../application/deadlines/index.js";
import { DeliverOutbox } from "../../application/outbox/index.js";
import { RetentionCleanup } from "../../application/privacy/index.js";
import { loadContentBundle } from "../../infrastructure/content/load-content-bundle.js";
import { createDatabaseRuntime } from "../../infrastructure/database/database-runtime.js";
import { PostgresWorkerRepository } from "../../infrastructure/database/postgres-worker-repository.js";
import { PostgresPrivacyRepository } from "../../infrastructure/database/postgres-privacy-repository.js";
import { createLogger, safeErrorContext } from "../../infrastructure/logging/logger.js";
import { TelegramBotApiClient } from "../../infrastructure/telegram/telegram-bot-api-client.js";
import { runWorker } from "./run-worker.js";
import { ScheduledJobsWorker } from "./scheduled-jobs-worker.js";

async function main(): Promise<void> {
  const environment = loadEnvironment();
  const logger = createLogger(environment.logLevel);
  const database = createDatabaseRuntime(environment.databaseUrl);
  const abortController = new AbortController();

  process.once("SIGINT", () => {
    abortController.abort();
  });
  process.once("SIGTERM", () => {
    abortController.abort();
  });

  try {
    const contentBundle = await loadContentBundle({
      bundleDirectoryPath: environment.contentBundlePath,
    });
    logger.info(
      {
        bundleVersion: contentBundle.bundleVersion,
        contentHash: contentBundle.contentHash,
        service: "worker",
      },
      "content bundle loaded",
    );
    const repository = new PostgresWorkerRepository(database.orm);
    const handleDeadline = new HandleDeadline({ content: contentBundle, repository });
    const scheduledJobs = new ScheduledJobsWorker({
      handleDeadline,
      onError: (error, job) => {
        logger.error(
          { ...safeErrorContext(error), jobId: job.id, matchId: job.matchId, service: "worker" },
          "scheduled job failed",
        );
      },
      repository,
    });
    const outbox = new DeliverOutbox({
      repository,
      sender: new TelegramBotApiClient(environment.botToken),
    });
    const retention = new RetentionCleanup({
      repository: new PostgresPrivacyRepository(database.orm),
    });
    await runWorker({
      dependency: database,
      logger,
      processors: [scheduledJobs, retention, outbox],
      signal: abortController.signal,
    });
  } catch (error) {
    logger.fatal({ ...safeErrorContext(error), service: "worker" }, "worker failed");
    process.exitCode = 1;
  } finally {
    await database.close();
  }
}

await main();
