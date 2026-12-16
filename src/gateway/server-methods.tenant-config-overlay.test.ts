import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliDeps } from "../cli/deps.js";
import type { CronService } from "../cron/service.js";
import type { CronJob } from "../cron/types.js";
import type { GatewayClient, GatewayRequestHandlerOptions } from "./server-methods/types.js";
import { resolveCronDeliveryPlan } from "../cron/delivery.js";
import {
  createMultiTenantCronManager,
  withoutTenantDelivery,
} from "../cron/multi-tenant-manager.js";
import { loadCronStore } from "../cron/store.js";
import { resolveTenantCronStorePath } from "../tenants/paths.js";
import { configHandlers } from "./server-methods/config.js";
import { cronHandlers } from "./server-methods/cron.js";

let stateDir: string;

const tenantClient = {
  connect: { role: "operator", scopes: ["operator.read", "operator.write"] },
  tenantId: "acme",
} as unknown as GatewayClient;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclawmu-overlay-"));
  const configPath = path.join(stateDir, "openclaw.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      agents: { list: [{ id: "main", workspace: "/operator/secret-workspace" }] },
      channels: { telegram: { allowFrom: ["operator-only-peer"] } },
    }),
  );
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  vi.stubEnv("OPENCLAW_DISABLE_CONFIG_CACHE", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

async function call(
  handlers: Record<string, (opts: GatewayRequestHandlerOptions) => unknown>,
  method: string,
  params: Record<string, unknown>,
  context: Record<string, unknown> = {},
) {
  const respond = vi.fn();
  await handlers[method]({
    req: { type: "req", id: "1", method },
    params,
    client: tenantClient,
    isWebchatConnect: () => false,
    respond,
    context,
  } as unknown as GatewayRequestHandlerOptions);
  const [ok, payload, error] = respond.mock.calls[0] ?? [];
  return { ok, payload, error } as {
    ok: boolean;
    payload?: unknown;
    error?: { message?: string };
  };
}

describe("tenant config overlays", () => {
  it("config.get for a tenant does not return the operator's config", async () => {
    const res = await call(configHandlers, "config.get", {});
    expect(res.ok).toBe(true);
    const text = JSON.stringify(res.payload);
    expect(text).not.toContain("secret-workspace");
    expect(text).not.toContain("operator-only-peer");
  });

  it("config.patch refuses keys outside the allow-list and names them", async () => {
    for (const raw of [
      "{ tools: { elevated: { enabled: true } } }",
      '{ agents: { list: [{ id: "main", workspace: "/operator/secret-workspace" }] } }',
      '{ agents: { defaults: { workspace: "/" } } }',
      '{ env: { vars: { X: "1" } } }',
      "{ plugins: {} }",
    ]) {
      const res = await call(configHandlers, "config.patch", { raw });
      expect(res.ok, raw).toBe(false);
      expect(res.error?.message, raw).toMatch(/not allowed for tenants/);
    }
  });

  it("config.patch accepts allow-listed keys", async () => {
    const res = await call(configHandlers, "config.patch", {
      raw: '{ agents: { list: [{ id: "helper", name: "Helper" }] } }',
    });
    expect(res.ok).toBe(true);
  });
});

describe("tenant cron jobs", () => {
  it("cron.add for a tenant stores the job with delivery disabled", async () => {
    const res = await call(cronHandlers, "cron.add", {
      name: "report",
      schedule: { kind: "every", everyMs: 3_600_000 },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "hi" },
      delivery: { mode: "announce", channel: "telegram", to: "someone" },
    });
    expect(res.ok, JSON.stringify(res.error)).toBe(true);
    const store = await loadCronStore(resolveTenantCronStorePath("acme"));
    expect(store.jobs).toHaveLength(1);
    expect(resolveCronDeliveryPlan(store.jobs[0]).requested).toBe(false);
  });

  it("withoutTenantDelivery overrides legacy payload delivery too", () => {
    const job = {
      id: "j",
      name: "j",
      enabled: true,
      schedule: { kind: "every", everyMs: 1000 },
      sessionTarget: "isolated",
      wakeMode: "next-heartbeat",
      payload: { kind: "agentTurn", message: "m", deliver: true, channel: "telegram", to: "x" },
      createdAtMs: 0,
      updatedAtMs: 0,
      state: {},
    } as unknown as CronJob;
    expect(resolveCronDeliveryPlan(job).requested).toBe(true);
    expect(resolveCronDeliveryPlan(withoutTenantDelivery(job)).requested).toBe(false);
  });

  it("tenant schedulers never run the gateway heartbeat", async () => {
    const manager = createMultiTenantCronManager({
      globalService: { start: async () => {}, stop: () => {} } as unknown as CronService,
      globalStorePath: path.join(stateDir, "cron.json"),
      cronEnabled: false,
      // Tenant schedulers only exist in opt-in tenant mode.
      tenantsEnabled: true,
      deps: {} as CliDeps,
      broadcast: () => {},
    });
    const service = await manager.ensureTenantService("acme");
    const deps = (
      service as unknown as {
        state: { deps: { runHeartbeatOnce?: () => Promise<{ status: string }> } };
      }
    ).state.deps;
    await expect(deps.runHeartbeatOnce?.()).resolves.toMatchObject({ status: "skipped" });
    manager.stopAll();
  });
});
