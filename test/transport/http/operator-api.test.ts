import { describe, expect, it, vi } from "vitest";

import { ReadinessService } from "../../../src/application/health/readiness-service.js";
import { ObservabilityService } from "../../../src/application/observability/index.js";
import {
  OperatorService,
  type OperatorAuditInput,
  type OperatorRepository,
} from "../../../src/application/operator/index.js";
import { buildHttpServer } from "../../../src/transport/http/server.js";

const SECRET = "operator-test-secret-with-at-least-32-bytes";

function setup() {
  const audit: OperatorAuditInput[] = [];
  const repository = {
    activateBundle: vi.fn().mockResolvedValue("APPLIED"),
    emergencyTerminate: vi.fn().mockResolvedValue("APPLIED"),
    exportDebrief: vi.fn().mockResolvedValue({ matchId: "match-1", players: [] }),
    listActiveMatches: vi.fn().mockResolvedValue([
      {
        bundleVersion: "1.0.0",
        createdAt: "2026-07-16T00:00:00.000Z",
        deadlineAt: null,
        id: "match-1",
        phase: "READY_CHECK",
        playerCount: 6,
        revision: 2,
        status: "ACTIVE",
      },
    ]),
    listAudit: vi.fn().mockResolvedValue([]),
    queueStatus: vi.fn().mockResolvedValue({
      jobs: { oldestOverdueSeconds: 0, overdue: 0, pending: 0 },
      outbox: { backlog: 0, failed: 0, failedItems: [], oldestPendingSeconds: 0 },
    }),
    recordAudit: vi.fn((input: OperatorAuditInput) => {
      audit.push(input);
      return Promise.resolve();
    }),
    retryOutbox: vi.fn().mockResolvedValue("APPLIED"),
    setAdmissions: vi.fn().mockResolvedValue("APPLIED"),
  } satisfies OperatorRepository;
  const operationalSnapshot = {
    activeMatches: [],
    completedMatchDurationsSeconds: [],
    deliveryFailures: {},
    inactivityCancellations: 0,
    queue: {
      jobs: { oldestOverdueSeconds: 0, overdue: 0, pending: 0 },
      outbox: { backlog: 0, failed: 0, failedItems: [], oldestPendingSeconds: 0 },
    },
  };
  const observability = new ObservabilityService(
    { operationalSnapshot: () => Promise.resolve(operationalSnapshot) },
    { bundleVersion: "1.0.0", contentHash: "a".repeat(64), valid: true },
  );
  const operator = new OperatorService({
    content: {
      bundleVersion: "1.0.0",
      contentHash: "a".repeat(64),
      manifest: {
        bundleVersion: "1.0.0",
        cardsPath: "cards.json",
        contentHash: "a".repeat(64),
        counts: {
          conditions: 0,
          items: 0,
          pasts: 0,
          scenarios: 0,
          skills: 0,
          statuses: 0,
          tasks: 0,
        },
        rulesVersion: "1.0.0",
        scenariosPath: "scenarios.json",
        schemaVersion: "1.0.0",
        verticalSlicePath: "vertical_slice_6p.json",
      },
    },
    repository,
    secret: SECRET,
  });
  const server = buildHttpServer({
    operator: { observability, service: operator },
    readiness: new ReadinessService({ check: () => Promise.resolve() }),
  });
  return { audit, repository, server };
}

describe("operator API", () => {
  it("fails closed on missing or wrong credentials and audits the attempt", async () => {
    const { audit, server } = setup();
    const response = await server.inject({ method: "GET", url: "/operator/v1/matches" });

    expect(response.statusCode).toBe(401);
    expect(response.body).not.toContain(SECRET);
    expect(audit).toContainEqual(
      expect.objectContaining({ action: "AUTHENTICATE", authorized: false }),
    );
    await server.close();
  });

  it("returns only the allowlisted safe active-match projection and audits access", async () => {
    const { audit, server } = setup();
    const response = await server.inject({
      headers: { authorization: `Bearer ${SECRET}` },
      method: "GET",
      url: "/operator/v1/matches",
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).not.toMatch(/role|card|task|vote|secret/iu);
    expect(audit).toContainEqual(
      expect.objectContaining({ action: "LIST_ACTIVE_MATCHES", authorized: true }),
    );
    await server.close();
  });

  it("requires a safe non-empty emergency reason and exposes no mutation endpoint for game decisions", async () => {
    const { repository, server } = setup();
    const headers = { authorization: `Bearer ${SECRET}` };
    const invalid = await server.inject({
      headers,
      method: "POST",
      payload: { reason: "" },
      url: "/operator/v1/matches/match-1/emergency-terminate",
    });
    const forbidden = await server.inject({
      headers,
      method: "PATCH",
      payload: { role: "SNITCH" },
      url: "/operator/v1/matches/match-1/players/player-1",
    });

    expect(invalid.statusCode).toBe(400);
    expect(forbidden.statusCode).toBe(404);
    expect(repository.emergencyTerminate).not.toHaveBeenCalled();
    await server.close();
  });

  it("supports idempotent delivery retry and authenticated Prometheus metrics", async () => {
    const { repository, server } = setup();
    const headers = { authorization: `Bearer ${SECRET}` };
    const retry = await server.inject({
      headers,
      method: "POST",
      url: "/operator/v1/outbox/outbox-1/retry",
    });
    const metrics = await server.inject({ headers, method: "GET", url: "/metrics" });

    expect(retry.statusCode).toBe(200);
    expect(repository.retryOutbox).toHaveBeenCalledWith("outbox-1", expect.any(Date));
    expect(metrics.statusCode).toBe(200);
    expect(metrics.body).toContain("pobeg_content_bundle_valid");
    await server.close();
  });
});
