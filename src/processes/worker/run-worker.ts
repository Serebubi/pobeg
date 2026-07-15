import type { Logger } from "pino";

import type { DependencyProbe } from "../../application/ports/dependency-probe.js";

export interface RunWorkerOptions {
  readonly dependency: DependencyProbe;
  readonly logger: Logger;
  readonly pollIntervalMs?: number;
  readonly processors?: readonly WorkerProcessor[];
  readonly signal: AbortSignal;
}

export interface WorkerProcessor {
  runOnce(): Promise<number>;
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const keepAlive = setInterval(() => undefined, 60_000);

    signal.addEventListener(
      "abort",
      () => {
        clearInterval(keepAlive);
        resolve();
      },
      { once: true },
    );
  });
}

function waitForPoll(signal: AbortSignal, delayMs: number): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timeout = setTimeout(finish, delayMs);
    signal.addEventListener("abort", finish, { once: true });
  });
}

export async function runWorker(options: RunWorkerOptions): Promise<void> {
  await options.dependency.check();
  options.logger.info({ service: "worker" }, "worker started");
  const processors = options.processors ?? [];
  if (processors.length === 0) {
    await waitForAbort(options.signal);
  } else {
    const pollIntervalMs = options.pollIntervalMs ?? 250;
    while (!options.signal.aborted) {
      let processed = 0;
      for (const processor of processors) {
        try {
          processed += await processor.runOnce();
        } catch (error) {
          options.logger.error({ error, service: "worker" }, "worker processor failed");
        }
      }

      if (processed === 0) {
        await waitForPoll(options.signal, pollIntervalMs);
      }
    }
  }
  options.logger.info({ service: "worker" }, "worker stopped");
}
