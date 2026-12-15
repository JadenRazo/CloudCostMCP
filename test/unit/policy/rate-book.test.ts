import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getPricingMetadata } from "../../../src/data/loader.js";
import {
  RateBook,
  Unavailable,
  component,
  reason,
  requireComplete,
} from "../../../src/pricing/policy.js";
import type { CostBreakdown } from "../../../src/types/pricing.js";
import { price, rate, rated, resource } from "../../helpers/rates.js";

// The operator rates file: what is accepted, what is refused, and when rates
// stop being used. Prices are invented.

const INVALID = "Invalid CLOUDCOST_RATES_FILE. Check schema, dates, units and duplicate rows.";
const AGE = "CLOUDCOST_RATES_MAX_AGE_DAYS";
const row = {
  provider: "aws",
  region: "us-east-1",
  service: "compute",
  sku: "t3.micro",
  unit: "Hrs",
  price: 7,
};
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env[AGE];
});
function book(doc: unknown, raw?: string) {
  const dir = mkdtempSync(join(tmpdir(), "cloudcost-book-"));
  dirs.push(dir);
  const file = join(dir, "rates.json");
  writeFileSync(file, raw ?? JSON.stringify(doc));
  return new RateBook(file);
}
const doc = (rates: unknown[], extra: object = {}, ageDays = 0) => ({
  version: 1,
  currency: "USD",
  as_of: new Date(Date.now() - ageDays * 86_400_000).toISOString(),
  rates,
  ...extra,
});
const find = (b: RateBook, variant = "") =>
  b.lookup("aws", "us-east-1", "compute", "t3.micro", variant);

describe("RateBook", () => {
  it("returns a row with its evidence and nothing for an absent row", () => {
    const rates = book(doc([row]));
    const match = find(rates)!;
    expect(match.price).toBe(7);
    expect(match.evidence.source).toBe("local");
    expect(Date.parse(match.evidence.as_of!)).toBeLessThanOrEqual(Date.now());
    expect(rates.lookup("aws", "us-east-1", "compute", "t3.small")).toBeUndefined();
    expect(rates.lookup("aws", "eu-west-1", "compute", "t3.micro")).toBeUndefined();
    expect(rates.lookup("azure", "us-east-1", "compute", "t3.micro")).toBeUndefined();
    expect(find(rates, "windows")).toBeUndefined();
  });

  it("has no rows and no failure when no file is configured", () => {
    expect(new RateBook("").lookup("aws", "us-east-1", "compute", "t3.micro")).toBeUndefined();
  });

  it("keeps a zero price distinct from a missing one", () => {
    const rates = book(doc([{ ...row, price: 0 }]));
    expect(find(rates)!.price).toBe(0);
  });

  it("matches variants without regard to case and keeps them apart", () => {
    const rates = book(
      doc([
        row,
        { ...row, price: 9, variant: "Windows" },
        { ...row, price: 3, variant: "linux:spot" },
        { ...row, service: "database", sku: "db.t3.micro", price: 4, variant: "PostgreSQL" },
      ]),
    );
    expect(find(rates)!.price).toBe(7);
    expect(find(rates, "windows")!.price).toBe(9);
    expect(find(rates, "LINUX:SPOT")!.price).toBe(3);
    expect(rates.lookup("aws", "us-east-1", "database", "db.t3.micro", "postgresql")!.price).toBe(
      4,
    );
  });

  it("refuses the whole file for any malformed part", () => {
    const now = new Date().toISOString();
    const cases: Record<string, unknown> = {
      "not an object": [],
      "wrong version": { ...doc([row]), version: 2 },
      "non-USD": { ...doc([row]), currency: "EUR" },
      "missing as_of": { version: 1, currency: "USD", rates: [row] },
      "date-only as_of": { ...doc([row]), as_of: now.slice(0, 10) },
      "future as_of": { ...doc([row]), as_of: new Date(Date.now() + 86_400_000).toISOString() },
      "rates not a list": { ...doc([row]), rates: {} },
      "no rates": doc([]),
      "unknown top-level key": doc([row], { source: "somewhere" }),
      "unknown row key": doc([{ ...row, note: "x" }]),
      "unknown provider": doc([{ ...row, provider: "oracle" }]),
      "unknown service": doc([{ ...row, service: "quantum" }]),
      "inherited service name": doc([{ ...row, service: "toString" }]),
      "wrong unit for service": doc([{ ...row, unit: "GB-Mo" }]),
      "upper-case region": doc([{ ...row, region: "US-EAST-1" }]),
      "sku with spaces": doc([{ ...row, sku: "t3 micro" }]),
      "empty sku": doc([{ ...row, sku: "" }]),
      "negative price": doc([{ ...row, price: -0.01 }]),
      "string price": doc([{ ...row, price: "7" }]),
      "null price": doc([{ ...row, price: null }]),
      "absurd price": doc([{ ...row, price: 1e13 }]),
      "duplicate row": doc([row, { ...row }]),
      "duplicate row differing by variant case": doc([
        { ...row, variant: "windows" },
        { ...row, variant: "Windows" },
      ]),
      "variant on storage": doc([
        { ...row, service: "storage", sku: "gp3", unit: "GB-Mo", variant: "ssd" },
      ]),
      "unknown compute variant": doc([{ ...row, variant: "solaris" }]),
      "numeric variant": doc([{ ...row, variant: 5 }]),
    };
    for (const [name, value] of Object.entries(cases)) {
      const rates = book(value);
      expect(() => find(rates), name).toThrow(INVALID);
      expect(() => rates.lookup("aws", "us-east-1", "compute", "other"), name).toThrow(Unavailable);
    }
    expect(() => find(book(null, "{not json"))).toThrow(INVALID);
    expect(() => find(book(null, ""))).toThrow(INVALID);
    expect(() => find(new RateBook(join(tmpdir(), "cloudcost-no-such-file.json")))).toThrow(
      INVALID,
    );
    expect(() => find(new RateBook(tmpdir()))).toThrow(INVALID);
  });

  it("caps the number of rows and the file size", () => {
    const many = (count: number) =>
      doc(Array.from({ length: count }, (_, index) => ({ ...row, sku: "sku-" + index })));
    expect(book(many(20_000)).lookup("aws", "us-east-1", "compute", "sku-19999")!.price).toBe(7);
    expect(() => book(many(20_001)).lookup("aws", "us-east-1", "compute", "sku-1")).toThrow(
      INVALID,
    );
    const padded = JSON.stringify(doc([row])) + " ".repeat(4 * 1024 * 1024);
    expect(() => find(book(null, padded))).toThrow(INVALID);
  });

  it("stops using rates 45 days after as_of unless the operator sets another limit", () => {
    expect(find(book(doc([row], {}, 44)))!.price).toBe(7);
    const expired = book(doc([row], {}, 45));
    expect(() => find(expired)).toThrow(
      /^Local rates expired\. Review and refresh CLOUDCOST_RATES_FILE, then restart\./,
    );
    expect(() => find(expired)).toThrow(
      /45 or more days old; CLOUDCOST_RATES_MAX_AGE_DAYS sets that limit/,
    );
    // An absent row is still just absent.
    expect(expired.lookup("aws", "us-east-1", "compute", "t3.small")).toBeUndefined();

    process.env[AGE] = "90";
    expect(find(book(doc([row], {}, 89)))!.price).toBe(7);
    expect(() => find(book(doc([row], {}, 90)))).toThrow(/90 or more days old/);
    process.env[AGE] = "7";
    expect(() => find(book(doc([row], {}, 8)))).toThrow(/7 or more days old/);
  });

  it("fails closed on an unusable age limit", () => {
    for (const value of ["0", "366", "-5", "forever", "30.5", "1e2", " 60", "0060"]) {
      process.env[AGE] = value;
      expect(() => find(book(doc([row]))), value).toThrow(
        "Invalid CLOUDCOST_RATES_MAX_AGE_DAYS. Use a whole number of days from 1 to 365.",
      );
    }
    process.env[AGE] = "";
    expect(find(book(doc([row])))!.price).toBe(7);
    process.env[AGE] = "365";
    expect(find(book(doc([row], {}, 364)))!.price).toBe(7);
  });

  it("still labels extended rates stale in the result", async () => {
    process.env[AGE] = "120";
    const result = await price(
      rated([rate("aws", "compute", "t3.large", 5)], { ageDays: 60 }),
      resource("aws_instance", { instance_type: "t3.large" }),
    );
    expect(result.estimate.monthly_cost).toBe(3650);
    expect(result.breakdown.coverage?.complete).toBe(true);
    expect(getPricingMetadata(result.breakdown)).toMatchObject({
      source: "local",
      age_days: 60,
      staleness: "stale",
    });
  });
});

describe("policy helpers", () => {
  it("only looks components up inside a priced calculation", () => {
    expect(() => component("EGRESS_GB")).toThrow(
      "Add component EGRESS_GB to CLOUDCOST_RATES_FILE.",
    );
    expect(() => component("bad sku")).toThrow(
      "Invalid component SKU. Resolve resource attributes.",
    );
    expect(() => component("")).toThrow(Unavailable);
  });

  it("passes policy reasons through and hides everything else", () => {
    expect(reason(new Unavailable("Supply x."))).toBe("Supply x.");
    expect(reason(new TypeError("cannot read properties of undefined"))).toBe(
      "Calculation failed. Check resource attributes and local rates.",
    );
    expect(reason("boom")).toBe("Calculation failed. Check resource attributes and local rates.");
  });

  it("requires complete coverage and no parser warnings before a decision", () => {
    const complete = { coverage: { complete: true }, warnings: [] } as unknown as CostBreakdown;
    const partial = {
      coverage: { complete: false },
      warnings: ["first warning"],
    } as unknown as CostBreakdown;
    expect(() => requireComplete(complete)).not.toThrow();
    expect(() => requireComplete(null)).not.toThrow();
    expect(() => requireComplete(partial)).toThrow(/^Incomplete coverage\. .* first warning$/);
    expect(() => requireComplete(complete, ["Unresolved variable"])).toThrow(Unavailable);
    expect(() => requireComplete({ warnings: [] } as unknown as CostBreakdown)).toThrow(
      Unavailable,
    );
  });
});
