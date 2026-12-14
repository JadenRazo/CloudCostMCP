import type { PriceChange, PricePoint } from "./types.js";

// Compatibility adapter. Never create, open, migrate or delete legacy databases.
export class PricingCache {
  constructor(_dbPath: string) {
    /* intentionally ignored */
  }
  close(): void {
    /* no retained state */
  }
  getPriceHistory(..._args: unknown[]): PricePoint[] {
    return [];
  }
  getPriceChange(..._args: unknown[]): PriceChange | null {
    return null;
  }
}
