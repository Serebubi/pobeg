import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

import {
  Ajv2020,
  type AnySchema,
  type ErrorObject,
  type ValidateFunction,
} from "ajv/dist/2020.js";

import type {
  CardsContent,
  ContentManifest,
  GameContentBundle,
  ScenariosContent,
  VerticalSliceContent,
} from "../../application/content/content-bundle.js";
import {
  ContentValidationError,
  type ContentValidationIssue,
} from "../../application/content/content-validation-error.js";
import { validateContentSemantics } from "../../application/content/validate-content-semantics.js";

const SCHEMA_FILES = {
  bundle: "bundle.schema.json",
  cards: "cards.schema.json",
  scenarios: "scenarios.schema.json",
  verticalSlice: "vertical-slice.schema.json",
} as const;

export interface LoadContentBundleOptions {
  readonly bundleDirectoryPath: string;
  readonly schemaDirectoryPath?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const child of value as readonly unknown[]) {
      deepFreeze(child);
    }
    return Object.freeze(value);
  }

  if (isRecord(value)) {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
    return Object.freeze(value);
  }

  return value;
}

async function readRequiredFile(path: string, publicName: string): Promise<Buffer> {
  try {
    return await readFile(path);
  } catch {
    throw new ContentValidationError(
      "MISSING_CONTENT_FILE",
      `Required content file is unavailable: ${publicName}`,
      [{ location: publicName, message: "File cannot be read" }],
    );
  }
}

function parseJson(bytes: Buffer, publicName: string): unknown {
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new ContentValidationError(
      "INVALID_CONTENT_JSON",
      `Content file is not valid JSON: ${publicName}`,
      [{ location: publicName, message: "JSON parsing failed" }],
    );
  }
}

function formatSchemaErrors(
  publicName: string,
  errors: null | readonly ErrorObject[] | undefined,
): ContentValidationIssue[] {
  if (errors === null || errors === undefined) {
    return [{ location: publicName, message: "Schema validation failed" }];
  }

  return errors.map((error) => ({
    location: `${publicName}${error.instancePath || "/"}`,
    message: `${error.keyword}: ${error.message ?? "invalid value"}`,
  }));
}

function assertSchema<T>(
  validator: ValidateFunction<T>,
  value: unknown,
  publicName: string,
): asserts value is T {
  if (!validator(value)) {
    throw new ContentValidationError(
      "INVALID_CONTENT_SCHEMA",
      `Content file does not match its schema: ${publicName}`,
      formatSchemaErrors(publicName, validator.errors),
    );
  }
}

function resolveBundleChild(bundleDirectoryPath: string, relativePath: string): string {
  const childPath = resolve(bundleDirectoryPath, relativePath);
  const pathFromBundle = relative(bundleDirectoryPath, childPath);

  if (pathFromBundle.startsWith("..") || isAbsolute(pathFromBundle)) {
    throw new ContentValidationError(
      "CONTENT_SEMANTIC_INVALID",
      "Content manifest path escapes its bundle directory",
      [{ location: "/manifest", message: `Unsafe content path: ${relativePath}` }],
    );
  }

  return childPath;
}

async function loadSchema(path: string, publicName: string): Promise<AnySchema> {
  const value = parseJson(await readRequiredFile(path, publicName), publicName);

  if (!isRecord(value)) {
    throw new ContentValidationError(
      "INVALID_CONTENT_SCHEMA",
      `Schema is not a JSON object: ${publicName}`,
      [{ location: publicName, message: "Schema root must be an object" }],
    );
  }

  return value;
}

export async function loadContentBundle(
  options: LoadContentBundleOptions,
): Promise<GameContentBundle> {
  const bundleDirectoryPath = resolve(options.bundleDirectoryPath);
  const schemaDirectoryPath = resolve(
    options.schemaDirectoryPath ?? resolve(bundleDirectoryPath, "..", "schemas"),
  );
  const manifestName = "bundle.json";
  const manifestBytes = await readRequiredFile(
    resolveBundleChild(bundleDirectoryPath, manifestName),
    manifestName,
  );
  const manifestValue = parseJson(manifestBytes, manifestName);
  const [bundleSchema, cardsSchema, scenariosSchema, verticalSliceSchema] = await Promise.all([
    loadSchema(resolve(schemaDirectoryPath, SCHEMA_FILES.bundle), SCHEMA_FILES.bundle),
    loadSchema(resolve(schemaDirectoryPath, SCHEMA_FILES.cards), SCHEMA_FILES.cards),
    loadSchema(resolve(schemaDirectoryPath, SCHEMA_FILES.scenarios), SCHEMA_FILES.scenarios),
    loadSchema(
      resolve(schemaDirectoryPath, SCHEMA_FILES.verticalSlice),
      SCHEMA_FILES.verticalSlice,
    ),
  ]);
  const ajv = new Ajv2020({
    allErrors: true,
    allowUnionTypes: true,
    strict: true,
    strictTypes: false,
  });
  let manifestValidator: ValidateFunction<ContentManifest>;
  let cardsValidator: ValidateFunction<CardsContent>;
  let scenariosValidator: ValidateFunction<ScenariosContent>;
  let verticalSliceValidator: ValidateFunction<VerticalSliceContent>;

  try {
    manifestValidator = ajv.compile<ContentManifest>(bundleSchema);
    cardsValidator = ajv.compile<CardsContent>(cardsSchema);
    scenariosValidator = ajv.compile<ScenariosContent>(scenariosSchema);
    verticalSliceValidator = ajv.compile<VerticalSliceContent>(verticalSliceSchema);
  } catch {
    throw new ContentValidationError(
      "INVALID_CONTENT_SCHEMA",
      "A content schema cannot be compiled",
      [{ location: schemaDirectoryPath, message: "Schema compilation failed" }],
    );
  }

  assertSchema(manifestValidator, manifestValue, manifestName);

  const [cardsBytes, scenariosBytes, verticalSliceBytes] = await Promise.all([
    readRequiredFile(
      resolveBundleChild(bundleDirectoryPath, manifestValue.cardsPath),
      manifestValue.cardsPath,
    ),
    readRequiredFile(
      resolveBundleChild(bundleDirectoryPath, manifestValue.scenariosPath),
      manifestValue.scenariosPath,
    ),
    readRequiredFile(
      resolveBundleChild(bundleDirectoryPath, manifestValue.verticalSlicePath),
      manifestValue.verticalSlicePath,
    ),
  ]);
  const cardsValue = parseJson(cardsBytes, manifestValue.cardsPath);
  const scenariosValue = parseJson(scenariosBytes, manifestValue.scenariosPath);
  const verticalSliceValue = parseJson(verticalSliceBytes, manifestValue.verticalSlicePath);

  assertSchema(cardsValidator, cardsValue, manifestValue.cardsPath);
  assertSchema(scenariosValidator, scenariosValue, manifestValue.scenariosPath);
  assertSchema(verticalSliceValidator, verticalSliceValue, manifestValue.verticalSlicePath);

  const actualHash = createHash("sha256")
    .update(cardsBytes)
    .update(scenariosBytes)
    .update(verticalSliceBytes)
    .digest("hex");

  if (actualHash !== manifestValue.contentHash) {
    throw new ContentValidationError(
      "CONTENT_HASH_MISMATCH",
      "Content hash does not match the manifest",
      [{ location: "/manifest/contentHash", message: "Bundle bytes changed" }],
    );
  }

  validateContentSemantics(manifestValue, cardsValue, scenariosValue, verticalSliceValue);

  return deepFreeze({
    bundleVersion: manifestValue.bundleVersion,
    cards: cardsValue,
    cardsPath: manifestValue.cardsPath,
    contentHash: actualHash,
    manifest: manifestValue,
    rulesVersion: manifestValue.rulesVersion,
    scenarios: scenariosValue,
    scenariosPath: manifestValue.scenariosPath,
    schemaVersion: manifestValue.schemaVersion,
    verticalSlice: verticalSliceValue,
    verticalSlicePath: manifestValue.verticalSlicePath,
  });
}
