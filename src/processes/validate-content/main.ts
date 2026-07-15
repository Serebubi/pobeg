import { loadContentBundle } from "../../infrastructure/content/load-content-bundle.js";
import { createLogger, safeErrorContext } from "../../infrastructure/logging/logger.js";

async function main(): Promise<void> {
  const logger = createLogger("info");
  const configuredBundlePath = process.env["CONTENT_BUNDLE_PATH"]?.trim();
  const bundleDirectoryPath =
    configuredBundlePath === undefined || configuredBundlePath === ""
      ? "./content"
      : configuredBundlePath;

  try {
    const bundle = await loadContentBundle({ bundleDirectoryPath });
    logger.info(
      {
        bundleVersion: bundle.bundleVersion,
        contentHash: bundle.contentHash,
        rulesVersion: bundle.rulesVersion,
        schemaVersion: bundle.schemaVersion,
        service: "content-validation",
      },
      "content bundle valid",
    );
  } catch (error) {
    logger.fatal(
      { ...safeErrorContext(error), service: "content-validation" },
      "content bundle invalid",
    );
    process.exitCode = 1;
  }
}

await main();
