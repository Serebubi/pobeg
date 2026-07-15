import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { redactSensitive } from "../../../src/infrastructure/logging/logger.js";

describe("structured log redaction", () => {
  it("redacts credentials and game-secret field names recursively", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), (secret) => {
        const redacted = JSON.stringify(
          redactSensitive({
            nested: { authorization: `Bearer ${secret}`, role: secret },
            operatorAuthSecret: secret,
            safe: "APPLIED",
            url: `postgresql://user:${secret}@database/pobeg`,
          }),
        );
        expect(redacted).not.toContain(`Bearer ${secret}`);
        expect(redacted).not.toContain(`postgresql://user:${secret}`);
        expect(redacted).toContain("[REDACTED]");
        expect(redacted).toContain("APPLIED");
      }),
    );
  });
});
