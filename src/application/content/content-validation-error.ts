export type ContentValidationErrorCode =
  | "CONTENT_COUNT_MISMATCH"
  | "CONTENT_HASH_MISMATCH"
  | "CONTENT_SEMANTIC_INVALID"
  | "CONTENT_VERSION_MISMATCH"
  | "DUPLICATE_CONTENT_ID"
  | "INVALID_CONTENT_JSON"
  | "INVALID_CONTENT_SCHEMA"
  | "MISSING_CONTENT_FILE"
  | "MISSING_CONTENT_REFERENCE";

export interface ContentValidationIssue {
  readonly location: string;
  readonly message: string;
}

export class ContentValidationError extends Error {
  public readonly code: ContentValidationErrorCode;
  public readonly issues: readonly ContentValidationIssue[];

  public constructor(
    code: ContentValidationErrorCode,
    message: string,
    issues: readonly ContentValidationIssue[],
  ) {
    super(message);
    this.name = "ContentValidationError";
    this.code = code;
    this.issues = Object.freeze([...issues]);
  }
}
