import { describe, expect, it } from "vitest";
import { isTenantBackupKey, resolveTenantBackupKeyPrefix } from "./backup.js";

describe("tenant backup keys", () => {
  it("builds the per-tenant prefix", () => {
    expect(resolveTenantBackupKeyPrefix("acme")).toBe("backups/acme/");
    expect(resolveTenantBackupKeyPrefix("acme", "org/backups/")).toBe("org/backups/acme/");
  });

  it("accepts an archive directly under the tenant's own prefix", () => {
    expect(isTenantBackupKey("backups/acme/acme-2026-12-15T10-00-00-000Z.tar.gz", "acme")).toBe(
      true,
    );
    expect(isTenantBackupKey("org/acme/acme-1.tar.gz", "acme", "org")).toBe(true);
  });

  it("rejects keys of other tenants, other prefixes and traversal", () => {
    const bad = [
      "backups/globex/globex-1.tar.gz",
      "backups/acme-2/acme-2-1.tar.gz",
      "other/acme/acme-1.tar.gz",
      "backups/acme/../globex/globex-1.tar.gz",
      "backups/acme/nested/acme-1.tar.gz",
      "backups/acme/..tar.gz",
      "backups/acme/",
      "backups/acme/acme-1.zip",
      "/backups/acme/acme-1.tar.gz",
    ];
    for (const key of bad) {
      expect(isTenantBackupKey(key, "acme"), key).toBe(false);
    }
    expect(isTenantBackupKey(undefined, "acme")).toBe(false);
    expect(isTenantBackupKey(42, "acme")).toBe(false);
  });
});
