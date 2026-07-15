import { timingSafeEqual } from "node:crypto";

import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";

import type { ReadinessService } from "../../application/health/readiness-service.js";
import type { TelegramUpdate, TelegramUpdateReceipt } from "../../application/telegram/index.js";
import { registerOperatorRoutes, type OperatorRoutesOptions } from "./operator-routes.js";

export interface TelegramWebhookHandler {
  handle(update: TelegramUpdate): Promise<TelegramUpdateReceipt>;
}

export interface TelegramWebhookOptions {
  readonly handler: TelegramWebhookHandler;
  readonly secret: string;
}

export interface BuildHttpServerOptions {
  readonly logger?: FastifyBaseLogger;
  readonly operator?: OperatorRoutesOptions;
  readonly readiness: ReadinessService;
  readonly telegram?: TelegramWebhookOptions;
}

const statusResponseSchema = {
  type: "object",
  additionalProperties: false,
  required: ["service", "status"],
  properties: {
    service: { const: "web", type: "string" },
    status: { type: "string" },
  },
} as const;

export function buildHttpServer(options: BuildHttpServerOptions): FastifyInstance {
  const server =
    options.logger === undefined
      ? Fastify({ logger: false })
      : Fastify({ loggerInstance: options.logger });

  server.get(
    "/health",
    {
      schema: {
        response: { 200: statusResponseSchema },
      },
    },
    () => ({ service: "web", status: "ok" }),
  );

  server.get(
    "/ready",
    {
      schema: {
        response: {
          200: statusResponseSchema,
          503: statusResponseSchema,
        },
      },
    },
    async (_request, reply) => {
      const result = await options.readiness.evaluate();

      if (result.status === "not_ready") {
        return reply.code(503).send({ service: "web", status: "not_ready" });
      }

      return reply.code(200).send({ service: "web", status: "ready" });
    },
  );

  if (options.operator !== undefined) {
    registerOperatorRoutes(server, options.operator);
  }

  if (options.telegram !== undefined) {
    const telegram = options.telegram;
    server.post(
      "/telegram/webhook",
      {
        onRequest: async (request, reply) => {
          const supplied = request.headers["x-telegram-bot-api-secret-token"];
          const candidate = typeof supplied === "string" ? supplied : "";
          const expectedBuffer = Buffer.from(telegram.secret, "utf8");
          const candidateBuffer = Buffer.from(candidate, "utf8");
          const authenticated =
            expectedBuffer.length === candidateBuffer.length &&
            timingSafeEqual(expectedBuffer, candidateBuffer);
          if (!authenticated) {
            options.operator?.observability.recordWebhook({
              duplicate: false,
              error: true,
              latencyMs: 0,
            });
            await reply.code(401).send({ ok: false });
          }
        },
      },
      async (request, reply) => {
        const startedAt = performance.now();
        const body = request.body;
        if (
          typeof body !== "object" ||
          body === null ||
          Array.isArray(body) ||
          typeof (body as Record<string, unknown>)["update_id"] !== "number"
        ) {
          options.operator?.observability.recordWebhook({
            duplicate: false,
            error: true,
            latencyMs: performance.now() - startedAt,
          });
          return reply.code(400).send({ ok: false });
        }
        try {
          const receipt = await telegram.handler.handle(body as TelegramUpdate);
          const latencyMs = performance.now() - startedAt;
          options.operator?.observability.recordWebhook({
            duplicate: false,
            error: false,
            latencyMs,
          });
          request.log.info(
            {
              actionType: "telegram_update",
              latencyMs,
              ...(receipt.matchId === undefined ? {} : { matchId: receipt.matchId }),
              requestId: request.id,
              ...(receipt.revision === undefined ? {} : { revision: receipt.revision }),
              resultCode: receipt.code,
              updateId: (body as TelegramUpdate).update_id,
            },
            "telegram webhook processed",
          );
          return await reply.code(200).send({ ok: true });
        } catch {
          const latencyMs = performance.now() - startedAt;
          options.operator?.observability.recordWebhook({
            duplicate: false,
            error: true,
            latencyMs,
          });
          request.log.error(
            {
              actionType: "telegram_update",
              latencyMs,
              requestId: request.id,
              resultCode: "INTERNAL_ERROR",
              updateId: (body as TelegramUpdate).update_id,
            },
            "telegram webhook failed",
          );
          return await reply.code(500).send({ ok: false });
        }
      },
    );
  }

  return server;
}
