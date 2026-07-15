import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { ContentValidationError } from "../../../src/application/content/content-validation-error.js";
import { loadContentBundle } from "../../../src/infrastructure/content/load-content-bundle.js";

interface MutableManifest {
  bundleVersion: string;
  contentHash: string;
  counts: { statuses: number };
}

interface MutableCards {
  conditions: { blockedTags: string[]; reliefItemCategories: string[]; severity: string }[];
  skills: { id: string }[];
  unexpected?: boolean;
}

interface MutableScenarios {
  scenarios: {
    allowedIds: { skillIds: string[] };
    stages: {
      approaches: {
        requirements: { any: { fact: { kind: string; value?: string } }[] };
        successEffects: { type: string }[];
      }[];
    }[];
  }[];
}

interface MutableVerticalSlice {
  requiredRuns: { script: { stageChoices: { executorSlotId: string }[] } }[];
}

interface FixturePaths {
  readonly bundleDirectoryPath: string;
  readonly root: string;
  readonly schemaDirectoryPath: string;
}

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const temporaryRoots: string[] = [];

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function createFixture(): Promise<FixturePaths> {
  const root = await mkdtemp(resolve(tmpdir(), "pobeg-content-"));
  const bundleDirectoryPath = resolve(root, "content");
  const schemaDirectoryPath = resolve(root, "schemas");
  temporaryRoots.push(root);
  await Promise.all([
    cp(resolve(projectRoot, "content"), bundleDirectoryPath, { recursive: true }),
    cp(resolve(projectRoot, "schemas"), schemaDirectoryPath, { recursive: true }),
  ]);
  return { bundleDirectoryPath, root, schemaDirectoryPath };
}

async function refreshContentHash(bundleDirectoryPath: string): Promise<void> {
  const manifestPath = resolve(bundleDirectoryPath, "bundle.json");
  const manifest = await readJson<MutableManifest>(manifestPath);
  const bytes = await Promise.all(
    ["cards.json", "scenarios.json", "vertical_slice_6p.json"].map(async (name) =>
      readFile(resolve(bundleDirectoryPath, name)),
    ),
  );
  manifest.contentHash = bytes
    .reduce((hash, content) => hash.update(content), createHash("sha256"))
    .digest("hex");
  await writeJson(manifestPath, manifest);
}

async function loadFixture(fixture: FixturePaths) {
  return loadContentBundle({
    bundleDirectoryPath: fixture.bundleDirectoryPath,
    schemaDirectoryPath: fixture.schemaDirectoryPath,
  });
}

function elementAt<T>(values: readonly T[], index: number, description: string): T {
  const value = values[index];

  if (value === undefined) {
    throw new Error(`Missing fixture value: ${description}`);
  }

  return value;
}

async function captureContentError(operation: Promise<unknown>): Promise<ContentValidationError> {
  try {
    await operation;
  } catch (error) {
    if (error instanceof ContentValidationError) {
      return error;
    }

    throw error;
  }

  throw new Error("Expected content validation to fail");
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map(async (root) => rm(root, { force: true, recursive: true })),
  );
});

describe("loadContentBundle", () => {
  it("loads, validates, hashes, and freezes the normative bundle", async () => {
    const bundle = await loadContentBundle({
      bundleDirectoryPath: resolve(projectRoot, "content"),
      schemaDirectoryPath: resolve(projectRoot, "schemas"),
    });

    expect(bundle.bundleVersion).toBe("1.0.0");
    expect(bundle.contentHash).toBe(
      "bf4249fbce59923c869466e34145df73aaacb998eb53eb7f7834e58c0abeefc7",
    );
    expect(bundle.scenarios.scenarios).toHaveLength(3);
    expect(Object.isFrozen(bundle)).toBe(true);
    expect(Object.isFrozen(bundle.cards.skills)).toBe(true);
    expect(Object.isFrozen(bundle.scenarios.scenarios[0])).toBe(true);
  });

  it("reports malformed JSON without echoing file contents", async () => {
    const fixture = await createFixture();
    await writeFile(resolve(fixture.bundleDirectoryPath, "cards.json"), "{secret-payload", "utf8");

    await expect(loadFixture(fixture)).rejects.toMatchObject({
      code: "INVALID_CONTENT_JSON",
      message: "Content file is not valid JSON: cards.json",
    });
    await expect(loadFixture(fixture)).rejects.not.toThrow(/secret-payload/u);
  });

  it("rejects JSON Schema violations with a precise location", async () => {
    const fixture = await createFixture();
    const path = resolve(fixture.bundleDirectoryPath, "cards.json");
    const cards = await readJson<MutableCards>(path);
    cards.unexpected = true;
    await writeJson(path, cards);
    await refreshContentHash(fixture.bundleDirectoryPath);

    const error = await captureContentError(loadFixture(fixture));

    expect(error.code).toBe("INVALID_CONTENT_SCHEMA");
    expect(error.issues.some(({ location }) => location.includes("cards.json"))).toBe(true);
  });

  it("rejects a changed byte sequence when the manifest hash is stale", async () => {
    const fixture = await createFixture();
    const path = resolve(fixture.bundleDirectoryPath, "cards.json");
    const original = await readFile(path, "utf8");
    await writeFile(path, `${original}\n`, "utf8");

    await expect(loadFixture(fixture)).rejects.toMatchObject({
      code: "CONTENT_HASH_MISMATCH",
    });
  });

  it("rejects duplicate content IDs", async () => {
    const fixture = await createFixture();
    const path = resolve(fixture.bundleDirectoryPath, "cards.json");
    const cards = await readJson<MutableCards>(path);
    elementAt(cards.skills, 1, "second skill").id = elementAt(cards.skills, 0, "first skill").id;
    await writeJson(path, cards);
    await refreshContentHash(fixture.bundleDirectoryPath);

    await expect(loadFixture(fixture)).rejects.toMatchObject({ code: "DUPLICATE_CONTENT_ID" });
  });

  it("rejects unresolved content references", async () => {
    const fixture = await createFixture();
    const path = resolve(fixture.bundleDirectoryPath, "scenarios.json");
    const scenarios = await readJson<MutableScenarios>(path);
    const scenario = elementAt(scenarios.scenarios, 0, "first scenario");
    scenario.allowedIds.skillIds[0] = "skill_missing_reference";
    await writeJson(path, scenarios);
    await refreshContentHash(fixture.bundleDirectoryPath);

    await expect(loadFixture(fixture)).rejects.toMatchObject({
      code: "MISSING_CONTENT_REFERENCE",
    });
  });

  it("rejects bundle version mismatches", async () => {
    const fixture = await createFixture();
    const path = resolve(fixture.bundleDirectoryPath, "bundle.json");
    const manifest = await readJson<MutableManifest>(path);
    manifest.bundleVersion = "1.0.1";
    await writeJson(path, manifest);

    await expect(loadFixture(fixture)).rejects.toMatchObject({
      code: "CONTENT_VERSION_MISMATCH",
    });
  });

  it("rejects manifest count violations", async () => {
    const fixture = await createFixture();
    const path = resolve(fixture.bundleDirectoryPath, "bundle.json");
    const manifest = await readJson<MutableManifest>(path);
    manifest.counts.statuses = 11;
    await writeJson(path, manifest);

    const error = await captureContentError(loadFixture(fixture));

    expect(error.code).toBe("INVALID_CONTENT_SCHEMA");
    expect(error.issues.some(({ location }) => location.includes("/counts/statuses"))).toBe(true);
  });

  it("rejects an unknown RuleExpression fact", async () => {
    const fixture = await createFixture();
    const path = resolve(fixture.bundleDirectoryPath, "scenarios.json");
    const scenarios = await readJson<MutableScenarios>(path);
    const scenario = elementAt(scenarios.scenarios, 0, "first scenario");
    const stage = elementAt(scenario.stages, 0, "first stage");
    const approach = elementAt(stage.approaches, 0, "first approach");
    elementAt(approach.requirements.any, 0, "first requirement").fact.kind = "unknown_fact";
    await writeJson(path, scenarios);
    await refreshContentHash(fixture.bundleDirectoryPath);

    await expect(loadFixture(fixture)).rejects.toMatchObject({
      code: "INVALID_CONTENT_SCHEMA",
    });
  });

  it("rejects an unknown effect", async () => {
    const fixture = await createFixture();
    const path = resolve(fixture.bundleDirectoryPath, "scenarios.json");
    const scenarios = await readJson<MutableScenarios>(path);
    const scenario = elementAt(scenarios.scenarios, 0, "first scenario");
    const stage = elementAt(scenario.stages, 0, "first stage");
    const approach = elementAt(stage.approaches, 0, "first approach");
    elementAt(approach.successEffects, 0, "first success effect").type = "unknown_effect";
    await writeJson(path, scenarios);
    await refreshContentHash(fixture.bundleDirectoryPath);

    await expect(loadFixture(fixture)).rejects.toMatchObject({
      code: "INVALID_CONTENT_SCHEMA",
    });
  });

  it("rejects semantically invalid fact operands", async () => {
    const fixture = await createFixture();
    const path = resolve(fixture.bundleDirectoryPath, "scenarios.json");
    const scenarios = await readJson<MutableScenarios>(path);
    const scenario = elementAt(scenarios.scenarios, 0, "first scenario");
    const stage = elementAt(scenario.stages, 0, "first stage");
    const approach = elementAt(stage.approaches, 0, "first approach");
    elementAt(approach.requirements.any, 0, "first requirement").fact.value = "unknown_tag";
    await writeJson(path, scenarios);
    await refreshContentHash(fixture.bundleDirectoryPath);

    await expect(loadFixture(fixture)).rejects.toMatchObject({
      code: "CONTENT_SEMANTIC_INVALID",
    });
  });

  it("rejects unknown player states in RuleExpression", async () => {
    const fixture = await createFixture();
    const path = resolve(fixture.bundleDirectoryPath, "scenarios.json");
    const scenarios = await readJson<MutableScenarios>(path);
    const scenario = elementAt(scenarios.scenarios, 0, "first scenario");
    const stage = elementAt(scenario.stages, 0, "first stage");
    const approach = elementAt(stage.approaches, 0, "first approach");
    const fact = elementAt(approach.requirements.any, 0, "first requirement").fact;
    fact.kind = "player_state_is";
    fact.value = "sleeping";
    await writeJson(path, scenarios);
    await refreshContentHash(fixture.bundleDirectoryPath);

    await expect(loadFixture(fixture)).rejects.toMatchObject({
      code: "CONTENT_SEMANTIC_INVALID",
    });
  });

  it("rejects card invariants that JSON Schema cannot express", async () => {
    const fixture = await createFixture();
    const path = resolve(fixture.bundleDirectoryPath, "cards.json");
    const cards = await readJson<MutableCards>(path);
    const manageable = cards.conditions.find(({ severity }) => severity === "manageable");
    if (manageable === undefined) {
      throw new Error("Missing manageable condition fixture");
    }
    manageable.reliefItemCategories = [];
    await writeJson(path, cards);
    await refreshContentHash(fixture.bundleDirectoryPath);

    await expect(loadFixture(fixture)).rejects.toMatchObject({
      code: "CONTENT_SEMANTIC_INVALID",
    });
  });

  it("rejects a vertical-slice executor outside its final team", async () => {
    const fixture = await createFixture();
    const path = resolve(fixture.bundleDirectoryPath, "vertical_slice_6p.json");
    const verticalSlice = await readJson<MutableVerticalSlice>(path);
    const run = elementAt(verticalSlice.requiredRuns, 0, "first vertical-slice run");
    elementAt(run.script.stageChoices, 0, "first stage choice").executorSlotId = "p4";
    await writeJson(path, verticalSlice);
    await refreshContentHash(fixture.bundleDirectoryPath);

    await expect(loadFixture(fixture)).rejects.toMatchObject({
      code: "MISSING_CONTENT_REFERENCE",
    });
  });

  it("uses a dedicated safe error type", async () => {
    const fixture = await createFixture();
    await writeFile(resolve(fixture.bundleDirectoryPath, "bundle.json"), "[]", "utf8");

    await expect(loadFixture(fixture)).rejects.toBeInstanceOf(ContentValidationError);
  });
});
