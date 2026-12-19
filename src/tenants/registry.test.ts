import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveTenantRegistryPath } from "./paths.js";
import {
  createTenant,
  getTenant,
  listTenants,
  loadTenantRegistry,
  rotateTenantToken,
  TENANT_LAST_SEEN_WRITE_INTERVAL_MS,
  TenantRegistryCorruptError,
  tenantExists,
  updateTenant,
  validateTenantToken,
} from "./registry.js";
import { parseTenantToken } from "./types.js";

let stateDir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclawmu-registry-"));
  env = { OPENCLAW_STATE_DIR: stateDir } as NodeJS.ProcessEnv;
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("tenant registry", () => {
  it("creates, validates and rotates tenant tokens", () => {
    const created = createTenant("acme", undefined, env);
    expect(validateTenantToken(created.token, env)?.tenantId).toBe("acme");

    const rotated = rotateTenantToken("acme", env);
    expect(validateTenantToken(created.token, env)).toBeNull();
    expect(validateTenantToken(rotated.token, env)?.tenantId).toBe("acme");
  });

  it("refuses disabled tenants", () => {
    const created = createTenant("acme", undefined, env);
    updateTenant("acme", { disabled: true }, env);
    expect(validateTenantToken(created.token, env)).toBeNull();
  });

  it("rejects malformed tokens and invalid tenant ids", () => {
    createTenant("acme", undefined, env);
    expect(parseTenantToken("tenant:Acme:secret")).toBeNull();
    expect(parseTenantToken("tenant:../x:secret")).toBeNull();
    expect(parseTenantToken("tenant::secret")).toBeNull();
    expect(parseTenantToken("tenant:acme:")).toBeNull();
    expect(validateTenantToken("tenant:acme", env)).toBeNull();
    expect(validateTenantToken("tenant:acme:wrong", env)).toBeNull();
  });

  it("does not resolve Object.prototype members as tenants", () => {
    createTenant("acme", undefined, env);
    for (const name of ["constructor", "tostring", "__proto__", "hasownproperty"]) {
      expect(() => validateTenantToken(`tenant:${name}:secret`, env)).not.toThrow();
      expect(validateTenantToken(`tenant:${name}:secret`, env)).toBeNull();
    }
    expect(getTenant("constructor", env)).toBeNull();
    expect(tenantExists("constructor", env)).toBe(false);
    expect(() => createTenant("constructor", undefined, env)).not.toThrow();
  });

  it("does not rewrite the registry on every successful login", () => {
    const created = createTenant("acme", undefined, env);
    const writes = vi.spyOn(fs, "renameSync");
    const t0 = Date.parse("2026-12-15T10:00:00Z");

    expect(validateTenantToken(created.token, env, t0)).not.toBeNull();
    expect(writes).toHaveBeenCalledTimes(1);

    for (let i = 1; i <= 20; i += 1) {
      expect(validateTenantToken(created.token, env, t0 + i * 1000)).not.toBeNull();
    }
    expect(writes).toHaveBeenCalledTimes(1);

    validateTenantToken(created.token, env, t0 + TENANT_LAST_SEEN_WRITE_INTERVAL_MS);
    expect(writes).toHaveBeenCalledTimes(2);
  });

  it("a login does not undo a rotate that happened after it read the registry", () => {
    const created = createTenant("acme", undefined, env);
    const realRead = fs.readFileSync;
    let rotated: string | undefined;
    let reads = 0;
    vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof realRead>) => {
      const result = realRead(...args);
      reads += 1;
      if (reads === 1) {
        // Rotate between the login's first read and its lastSeenAt write.
        vi.mocked(fs.readFileSync).mockImplementation(realRead);
        rotated = rotateTenantToken("acme", env).token;
      }
      return result;
    }) as typeof realRead);

    expect(validateTenantToken(created.token, env)).not.toBeNull();
    expect(rotated).toBeDefined();
    expect(validateTenantToken(created.token, env)).toBeNull();
    expect(validateTenantToken(rotated!, env)?.tenantId).toBe("acme");
  });

  it("writes atomically and leaves no temp files behind", () => {
    createTenant("acme", undefined, env);
    createTenant("globex", undefined, env);
    const dir = path.dirname(resolveTenantRegistryPath(env));
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    // POSIX permission bits are not meaningful on Windows (stat reports 0o666).
    if (process.platform !== "win32") {
      const mode = fs.statSync(resolveTenantRegistryPath(env)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it("fails closed when the registry file is corrupt", () => {
    const created = createTenant("acme", undefined, env);
    createTenant("globex", undefined, env);
    const registryPath = resolveTenantRegistryPath(env);
    const good = fs.readFileSync(registryPath, "utf8");
    fs.writeFileSync(registryPath, good.slice(0, Math.floor(good.length / 2)));

    expect(() => loadTenantRegistry(env)).toThrow(TenantRegistryCorruptError);
    expect(validateTenantToken(created.token, env)).toBeNull();
    expect(() => listTenants(env)).toThrow(TenantRegistryCorruptError);
    // Creating a tenant must not overwrite the broken file with a near-empty registry.
    expect(() => createTenant("initech", undefined, env)).toThrow(TenantRegistryCorruptError);
    expect(fs.readFileSync(registryPath, "utf8")).toBe(good.slice(0, Math.floor(good.length / 2)));
  });

  it("treats a missing registry as empty", () => {
    expect(listTenants(env)).toEqual([]);
  });

  it("rejects a registry with the wrong shape", () => {
    const registryPath = resolveTenantRegistryPath(env);
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    fs.writeFileSync(registryPath, JSON.stringify({ version: 2, tenants: {} }));
    expect(() => loadTenantRegistry(env)).toThrow(TenantRegistryCorruptError);
    fs.writeFileSync(registryPath, JSON.stringify({ version: 1, tenants: [] }));
    expect(() => loadTenantRegistry(env)).toThrow(TenantRegistryCorruptError);
  });
});
