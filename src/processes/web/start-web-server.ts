import type { FastifyBaseLogger, FastifyInstance } from "fastify";

import { ReadinessService } from "../../application/health/readiness-service.js";
import type { DependencyProbe } from "../../application/ports/dependency-probe.js";
import type { AppEnvironment } from "../../config/environment.js";
import { buildHttpServer, type TelegramWebhookOptions } from "../../transport/http/server.js";
import type { OperatorRoutesOptions } from "../../transport/http/operator-routes.js";

export interface StartWebServerOptions {
  readonly dependency: DependencyProbe;
  readonly environment: Pick<AppEnvironment, "host" | "port">;
  readonly logger?: FastifyBaseLogger;
  readonly operator?: OperatorRoutesOptions;
  readonly telegram?: TelegramWebhookOptions;
}

export async function startWebServer(options: StartWebServerOptions): Promise<FastifyInstance> {
  const readiness = new ReadinessService(options.dependency);
  const server = buildHttpServer({
    readiness,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.operator === undefined ? {} : { operator: options.operator }),
    ...(options.telegram === undefined ? {} : { telegram: options.telegram }),
  });

  await server.listen({
    host: options.environment.host,
    port: options.environment.port,
  });

  return server;
}
