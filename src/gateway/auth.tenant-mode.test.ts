import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTenant } from "../tenants/registry.js";
import { createAuthRateLimiter } from "./auth-rate-limit.js";
import { authorizeGatewayConnect, resolveGatewayAuth } from "./auth.js";
import { logTenantModeAtStartup } from "./server-tenant-mode.js";

let stateDir: string;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclawmu-auth-tenant-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const req = { socket: { remoteAddress: "203.0.113.5" }, headers: {} } as never;

describe("tenant mode opt-in", () => {
  it("resolves multiTenant only for an explicit true", () => {
    expect(resolveGatewayAuth({ authConfig: { token: "t" } }).multiTenant).toBe(false);
    expect(
      resolveGatewayAuth({ authConfig: { token: "t" }, multiTenant: undefined }).multiTenant,
    ).toBe(false);
    expect(resolveGatewayAuth({ authConfig: { token: "t" }, multiTenant: true }).multiTenant).toBe(
      true,
    );
  });

  it("refuses a valid tenant token when tenant mode is not enabled", async () => {
    const { token } = createTenant("acme", undefined, { OPENCLAW_STATE_DIR: stateDir });
    for (const multiTenant of [undefined, false]) {
      const res = await authorizeGatewayConnect({
        auth: { mode: "token", token: "operator-secret", allowTailscale: false, multiTenant },
        connectAuth: { token },
        req,
      });
      expect(res.ok).toBe(false);
      expect(res.method).toBeUndefined();
      expect(res.tenantId).toBeUndefined();
    }
  });

  it("refuses a tenant token in trusted-proxy mode unless tenant mode is enabled", async () => {
    const { token } = createTenant("acme", undefined, { OPENCLAW_STATE_DIR: stateDir });
    const res = await authorizeGatewayConnect({
      auth: {
        mode: "trusted-proxy",
        allowTailscale: false,
        trustedProxy: { userHeader: "x-forwarded-user" },
      },
      connectAuth: { token },
      trustedProxies: ["10.0.0.1"],
      req,
    });
    expect(res.ok).toBe(false);
    expect(res.tenantId).toBeUndefined();
  });

  it("accepts a valid tenant token when tenant mode is enabled", async () => {
    const { token } = createTenant("acme", undefined, { OPENCLAW_STATE_DIR: stateDir });
    const res = await authorizeGatewayConnect({
      auth: { mode: "token", token: "operator-secret", allowTailscale: false, multiTenant: true },
      connectAuth: { token },
      req,
    });
    expect(res).toMatchObject({ ok: true, method: "tenant-token", tenantId: "acme" });
  });

  it("rate limits repeated bad tenant tokens per IP", async () => {
    createTenant("acme", undefined, { OPENCLAW_STATE_DIR: stateDir });
    const limiter = createAuthRateLimiter({ maxAttempts: 3, windowMs: 60_000, lockoutMs: 60_000 });
    const auth = {
      mode: "token" as const,
      token: "operator-secret",
      allowTailscale: false,
      multiTenant: true,
    };
    const results = [];
    for (let i = 0; i < 4; i += 1) {
      results.push(
        await authorizeGatewayConnect({
          auth,
          connectAuth: { token: `tenant:acme:wrong-${i}` },
          req,
          rateLimiter: limiter,
        }),
      );
    }
    expect(results.slice(0, 3).every((r) => r.reason === "tenant_token_invalid")).toBe(true);
    expect(results[3]).toMatchObject({ ok: false, reason: "rate_limited", rateLimited: true });
    limiter.dispose();
  });
});

describe("tenant mode startup log", () => {
  it("warns loudly when tenant mode is enabled", () => {
    const log = { warn: vi.fn(), info: vi.fn() };
    logTenantModeAtStartup({ gateway: { multiTenant: true } }, log, {
      OPENCLAW_STATE_DIR: stateDir,
    });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(String(log.warn.mock.calls[0]?.[0])).toMatch(/trusted/);
  });

  it("notes refused tenants when tenant mode is off but tenants exist", () => {
    createTenant("acme", undefined, { OPENCLAW_STATE_DIR: stateDir });
    const log = { warn: vi.fn(), info: vi.fn() };
    logTenantModeAtStartup({ gateway: {} }, log, { OPENCLAW_STATE_DIR: stateDir });
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when tenant mode is off and there are no tenants", () => {
    const log = { warn: vi.fn(), info: vi.fn() };
    logTenantModeAtStartup({}, log, { OPENCLAW_STATE_DIR: stateDir });
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });
});
