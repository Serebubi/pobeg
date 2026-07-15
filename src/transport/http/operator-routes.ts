import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { ObservabilityService } from "../../application/observability/index.js";
import {
  OperatorInputError,
  type OperatorAction,
  type OperatorMutationCode,
  type OperatorService,
} from "../../application/operator/index.js";

export interface OperatorRoutesOptions {
  readonly observability: ObservabilityService;
  readonly service: OperatorService;
}

function requestId(request: FastifyRequest): string {
  return request.id;
}

function auditResultCode(value: unknown): string {
  return typeof value === "string" && ["APPLIED", "NO_OP", "NOT_FOUND", "REJECTED"].includes(value)
    ? value
    : value === null
      ? "NOT_FOUND"
      : "APPLIED";
}

function authorization(request: FastifyRequest): string | undefined {
  const value = request.headers.authorization;
  return typeof value === "string" ? value : undefined;
}

function target(request: FastifyRequest): { readonly id?: string; readonly type?: string } {
  const parameters = request.params;
  if (typeof parameters !== "object" || parameters === null) return {};
  const id = (parameters as Record<string, unknown>)["id"];
  const version = (parameters as Record<string, unknown>)["version"];
  if (typeof id === "string")
    return { id, type: request.url.includes("outbox") ? "outbox" : "match" };
  return typeof version === "string" ? { id: version, type: "bundle" } : {};
}

async function authorize(
  request: FastifyRequest,
  reply: FastifyReply,
  options: OperatorRoutesOptions,
): Promise<boolean> {
  if (options.service.authenticate(authorization(request))) return true;
  try {
    await options.service.recordAudit({
      action: "AUTHENTICATE",
      authorized: false,
      occurredAt: new Date(),
      requestId: requestId(request),
      resultCode: "UNAUTHORIZED",
      ...(() => {
        const value = target(request);
        return {
          ...(value.id === undefined ? {} : { targetId: value.id }),
          ...(value.type === undefined ? {} : { targetType: value.type }),
        };
      })(),
    });
  } catch {
    // Authentication still fails closed when the audit sink is unavailable.
  }
  await reply.code(401).send({ error: { code: "UNAUTHORIZED" } });
  return false;
}

async function audited<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  options: OperatorRoutesOptions,
  action: OperatorAction,
  operation: () => Promise<T>,
  reason?: string,
): Promise<T | undefined> {
  if (!(await authorize(request, reply, options))) return undefined;
  const selectedTarget = target(request);
  try {
    const result = await operation();
    const resultCode = auditResultCode(result);
    await options.service.recordAudit({
      action,
      authorized: true,
      occurredAt: new Date(),
      ...(reason === undefined ? {} : { reason }),
      requestId: requestId(request),
      resultCode,
      ...(selectedTarget.id === undefined ? {} : { targetId: selectedTarget.id }),
      ...(selectedTarget.type === undefined ? {} : { targetType: selectedTarget.type }),
    });
    return result;
  } catch (error) {
    const code = error instanceof OperatorInputError ? error.code : "INTERNAL_ERROR";
    try {
      await options.service.recordAudit({
        action,
        authorized: true,
        occurredAt: new Date(),
        requestId: requestId(request),
        resultCode: code,
        ...(selectedTarget.id === undefined ? {} : { targetId: selectedTarget.id }),
        ...(selectedTarget.type === undefined ? {} : { targetType: selectedTarget.type }),
      });
    } catch {
      // The response below remains deliberately generic.
    }
    await reply.code(error instanceof OperatorInputError ? 400 : 503).send({ error: { code } });
    return undefined;
  }
}

function mutationStatus(code: OperatorMutationCode): number {
  if (code === "NOT_FOUND") return 404;
  if (code === "REJECTED") return 409;
  return 200;
}

function bodyRecord(request: FastifyRequest): Readonly<Record<string, unknown>> {
  return typeof request.body === "object" && request.body !== null && !Array.isArray(request.body)
    ? (request.body as Readonly<Record<string, unknown>>)
    : {};
}

export function registerOperatorRoutes(
  server: FastifyInstance,
  options: OperatorRoutesOptions,
): void {
  server.get("/operator/v1/matches", async (request, reply) => {
    const matches = await audited(request, reply, options, "LIST_ACTIVE_MATCHES", () =>
      options.service.listActiveMatches(),
    );
    if (matches !== undefined) await reply.send({ matches });
  });

  server.get("/operator/v1/queues", async (request, reply) => {
    const queues = await audited(request, reply, options, "READ_QUEUE_STATUS", () =>
      options.service.queueStatus(),
    );
    if (queues !== undefined) await reply.send(queues);
  });

  server.post("/operator/v1/outbox/:id/retry", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const code = await audited(request, reply, options, "RETRY_OUTBOX", () =>
      options.service.retryOutbox(id),
    );
    if (code !== undefined) await reply.code(mutationStatus(code)).send({ code });
  });

  server.post("/operator/v1/matches/:id/emergency-terminate", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const reason = bodyRecord(request)["reason"];
    const code = await audited(
      request,
      reply,
      options,
      "EMERGENCY_TERMINATE",
      () => options.service.emergencyTerminate(id, reason),
      typeof reason === "string" ? reason.trim() : undefined,
    );
    if (code !== undefined) await reply.code(mutationStatus(code)).send({ code });
  });

  server.put("/operator/v1/admissions", async (request, reply) => {
    const body = bodyRecord(request);
    const code = await audited(request, reply, options, "SET_ADMISSIONS", () => {
      if (typeof body["open"] !== "boolean") {
        throw new OperatorInputError("Open must be a boolean");
      }
      return options.service.setAdmissions(body["open"], body["reason"]);
    });
    if (code !== undefined) await reply.code(mutationStatus(code)).send({ code });
  });

  server.post("/operator/v1/bundles/:version/activate", async (request, reply) => {
    const version = (request.params as { version: string }).version;
    const code = await audited(request, reply, options, "ACTIVATE_BUNDLE", () =>
      options.service.activateBundle(version),
    );
    if (code !== undefined) await reply.code(mutationStatus(code)).send({ code });
  });

  server.get("/operator/v1/matches/:id/debrief", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const debrief = await audited(request, reply, options, "EXPORT_DEBRIEF", () =>
      options.service.exportDebrief(id),
    );
    if (debrief === undefined) return;
    if (debrief === null) {
      await reply.code(404).send({ error: { code: "NOT_FOUND" } });
      return;
    }
    await reply.send({ debrief });
  });

  server.get("/operator/v1/audit", async (request, reply) => {
    const rawLimit = Number((request.query as { limit?: string }).limit ?? "50");
    const limit = Number.isSafeInteger(rawLimit) ? rawLimit : 50;
    const events = await audited(request, reply, options, "READ_AUDIT", () =>
      options.service.listAudit(limit),
    );
    if (events !== undefined) await reply.send({ events });
  });

  server.get("/operator/v1/alerts", async (request, reply) => {
    const alerts = await audited(request, reply, options, "READ_ALERTS", () =>
      options.observability.alerts(),
    );
    if (alerts !== undefined) await reply.send({ alerts });
  });

  const metricsHandler = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const metrics = await audited(request, reply, options, "READ_METRICS", () =>
      options.observability.metrics(),
    );
    if (metrics !== undefined) await reply.type("text/plain; version=0.0.4").send(metrics);
  };
  server.get("/metrics", metricsHandler);
  server.get("/operator/v1/metrics", metricsHandler);
}
