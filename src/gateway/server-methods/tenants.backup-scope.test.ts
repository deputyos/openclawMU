import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient, GatewayRequestHandlerOptions } from "./types.js";

const gatewayConfig: { tenantBackups?: Record<string, string> } = {};
vi.mock("../../config/config.js", async () => {
  const actual =
    await vi.importActual<typeof import("../../config/config.js")>("../../config/config.js");
  return { ...actual, loadConfig: () => ({ gateway: gatewayConfig }) };
});

const backupTenantToS3 = vi.fn(async () => ({
  key: "k",
  tenantId: "acme",
  timestamp: "t",
  size: 1,
}));
const restoreTenantFromS3 = vi.fn(async () => ({
  tenantId: "acme",
  restoredAt: "t",
  sourceKey: "k",
}));
const listTenantBackups = vi.fn(async () => []);
vi.mock("../../tenants/index.js", async () => {
  const actual =
    await vi.importActual<typeof import("../../tenants/index.js")>("../../tenants/index.js");
  return { ...actual, backupTenantToS3, restoreTenantFromS3, listTenantBackups };
});

const { tenantMethods } = await import("./tenants.js");

const tenantClient = {
  connect: { role: "operator", scopes: ["operator.read", "operator.write"] },
  tenantId: "acme",
} as unknown as GatewayClient;
const adminClient = {
  connect: { role: "operator", scopes: ["operator.admin"] },
} as unknown as GatewayClient;

async function call(method: string, client: GatewayClient, params: Record<string, unknown>) {
  const respond = vi.fn();
  await tenantMethods[method]({
    req: { type: "req", id: "1", method },
    params,
    client,
    isWebchatConnect: () => false,
    respond,
    context: {},
  } as unknown as GatewayRequestHandlerOptions);
  const [ok, payload, error] = respond.mock.calls[0] ?? [];
  return { ok, payload, error } as {
    ok: boolean;
    payload?: unknown;
    error?: { message?: string };
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  gatewayConfig.tenantBackups = {
    bucket: "operator-bucket",
    region: "eu-west-1",
    prefix: "tenant-backups",
  };
});

describe("tenant backup storage scope", () => {
  for (const method of ["tenants.backup", "tenants.backups.list", "tenants.restore"]) {
    it(`${method}: tenant callers cannot choose bucket or endpoint`, async () => {
      for (const extra of [
        { bucket: "attacker-bucket" },
        { endpoint: "https://attacker.example" },
        { region: "us-east-1" },
        { prefix: "backups" },
      ]) {
        const res = await call(method, tenantClient, {
          tenantId: "acme",
          key: "tenant-backups/acme/acme-1.tar.gz",
          ...extra,
        });
        expect(res.ok).toBe(false);
        expect(res.error?.message).toMatch(/set by the operator/);
      }
      expect(backupTenantToS3).not.toHaveBeenCalled();
      expect(restoreTenantFromS3).not.toHaveBeenCalled();
      expect(listTenantBackups).not.toHaveBeenCalled();
    });
  }

  it("tenant backup uses the operator-configured storage", async () => {
    const res = await call("tenants.backup", tenantClient, { tenantId: "acme" });
    expect(res.ok).toBe(true);
    expect(backupTenantToS3).toHaveBeenCalledWith({
      tenantId: "acme",
      config: {
        bucket: "operator-bucket",
        endpoint: undefined,
        region: "eu-west-1",
        prefix: "tenant-backups",
      },
    });
  });

  it("tenant restore rejects keys outside the tenant's own prefix", async () => {
    for (const key of [
      "tenant-backups/globex/globex-1.tar.gz",
      "tenant-backups/acme/../globex/globex-1.tar.gz",
      "backups/acme/acme-1.tar.gz",
    ]) {
      const res = await call("tenants.restore", tenantClient, { tenantId: "acme", key });
      expect(res.ok, key).toBe(false);
    }
    expect(restoreTenantFromS3).not.toHaveBeenCalled();

    const ok = await call("tenants.restore", tenantClient, {
      tenantId: "acme",
      key: "tenant-backups/acme/acme-2026-12-15T10-00-00-000Z.tar.gz",
    });
    expect(ok.ok).toBe(true);
    expect(restoreTenantFromS3).toHaveBeenCalledTimes(1);
  });

  it("tenant backups are unavailable when the operator has not configured storage", async () => {
    gatewayConfig.tenantBackups = undefined;
    const res = await call("tenants.backup", tenantClient, { tenantId: "acme" });
    expect(res.ok).toBe(false);
    expect(res.error?.message).toMatch(/not configured/);
  });

  it("tenants cannot act on another tenant", async () => {
    const res = await call("tenants.backup", tenantClient, { tenantId: "globex" });
    expect(res.ok).toBe(false);
    expect(backupTenantToS3).not.toHaveBeenCalled();
  });

  it("admin callers may still name storage explicitly", async () => {
    const res = await call("tenants.backups.list", adminClient, {
      tenantId: "globex",
      bucket: "other-bucket",
      endpoint: "https://minio.local",
    });
    expect(res.ok).toBe(true);
    expect(listTenantBackups).toHaveBeenCalledWith({
      tenantId: "globex",
      config: {
        bucket: "other-bucket",
        endpoint: "https://minio.local",
        region: undefined,
        prefix: undefined,
      },
    });
  });
});
