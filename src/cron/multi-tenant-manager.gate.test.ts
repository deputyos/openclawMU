import { describe, expect, it, vi } from "vitest";
import type { CliDeps } from "../cli/deps.js";
import type { CronService } from "./service.js";

const listTenants = vi.fn(() => ["acme"]);
const getTenant = vi.fn(() => ({ tokenHash: "x", createdAt: "2026-12-01T00:00:00Z" }));
vi.mock("../tenants/registry.js", () => ({ listTenants, getTenant }));

const { createMultiTenantCronManager } = await import("./multi-tenant-manager.js");

function makeManager(tenantsEnabled?: boolean) {
  const globalService = { start: vi.fn(async () => {}), stop: vi.fn() } as unknown as CronService;
  return createMultiTenantCronManager({
    globalService,
    globalStorePath: "/tmp/unused-cron-store.json",
    cronEnabled: true,
    tenantsEnabled,
    deps: {} as CliDeps,
    broadcast: () => {},
  });
}

describe("multi-tenant cron manager gate", () => {
  it("does not scan or start tenant schedulers unless tenant mode is enabled", async () => {
    listTenants.mockClear();
    const manager = makeManager(undefined);
    await manager.startAll();
    expect(listTenants).not.toHaveBeenCalled();
    expect(manager.getTenantService("acme")).toBeUndefined();
    await expect(manager.ensureTenantService("acme")).rejects.toThrow(/multiTenant/);
  });

  it("scans tenants when tenant mode is enabled", async () => {
    listTenants.mockClear();
    const manager = makeManager(true);
    await manager.startAll();
    expect(listTenants).toHaveBeenCalledTimes(1);
    manager.stopAll();
  });
});
