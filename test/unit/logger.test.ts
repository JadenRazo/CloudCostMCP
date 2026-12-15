import { afterEach, describe, expect, it, vi } from "vitest";
import { redact } from "../../src/logger.js";

// The key below is invented. Redaction is a second line of defence: no message
// in the source prints the key.

describe("redact", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("replaces the key as supplied and as sent, with surrounding space removed", () => {
    vi.stubEnv("GCP_PRICING_API_KEY", "  synthetic-key-value \n");
    expect(redact("sent synthetic-key-value to the provider")).toBe(
      "sent [redacted] to the provider",
    );
    expect(redact("raw [  synthetic-key-value \n]")).toBe("raw [[redacted]]");
    expect(redact("nothing to hide")).toBe("nothing to hide");
  });

  it("leaves output alone when no key is set or the value is too short to be one", () => {
    const output = '{"count":1,"id":"1234567"}';
    for (const key of ["", "   ", "1", '"', " 1234567 "]) {
      vi.stubEnv("GCP_PRICING_API_KEY", key);
      expect(redact(output), JSON.stringify(key)).toBe(output);
    }
    vi.stubEnv("GCP_PRICING_API_KEY", "12345678");
    expect(redact("id 12345678")).toBe("id [redacted]");
  });
});
