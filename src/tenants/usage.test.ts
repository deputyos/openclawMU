import { describe, expect, it } from "vitest";
import {
  createEmptyUsageSnapshot,
  getCurrentPeriod,
  getQuotaResetTimestamp,
} from "./usage.js";

describe("tenant usage UTC period and quota reset", () => {
  it("computes period and reset timestamp in UTC at month-end boundaries", () => {
    // 2026-01-31 23:30 UTC-5 == 2026-02-01 04:30:00Z
    const febUtc = new Date("2026-02-01T04:30:00.000Z");
    expect(getCurrentPeriod(febUtc)).toBe("2026-02");
    expect(getQuotaResetTimestamp(febUtc)).toBe(Date.UTC(2026, 2, 1, 0, 0, 0));

    // 2026-02-01 00:30 UTC+5 == 2026-01-31 19:30:00Z
    const janUtc = new Date("2026-01-31T19:30:00.000Z");
    expect(getCurrentPeriod(janUtc)).toBe("2026-01");
    expect(getQuotaResetTimestamp(janUtc)).toBe(Date.UTC(2026, 1, 1, 0, 0, 0));
  });

  it("handles year-end rollover from December to January in UTC", () => {
    const decEnd = new Date("2026-12-31T23:59:59.000Z");
    expect(getCurrentPeriod(decEnd)).toBe("2026-12");
    expect(getQuotaResetTimestamp(decEnd)).toBe(Date.UTC(2027, 0, 1, 0, 0, 0));
  });

  it("createEmptyUsageSnapshot uses consistent UTC period and quotaResetAt", () => {
    const now = new Date("2026-12-31T23:30:00.000Z");
    const snapshot = createEmptyUsageSnapshot("tenant-1", now);

    expect(snapshot.tenantId).toBe("tenant-1");
    expect(snapshot.period).toBe("2026-12");
    expect(snapshot.updatedAt).toBe(now.getTime());
    expect(snapshot.quotaResetAt).toBe(Date.UTC(2027, 0, 1, 0, 0, 0));
    expect(snapshot.quotaResetAt).toBeGreaterThan(snapshot.updatedAt);
    expect(snapshot.totalTokens).toBe(0);
    expect(snapshot.totalRequests).toBe(0);
  });
});
