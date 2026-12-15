import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../agents/agent-scope.js";
import { resolveTenantConfigPath } from "../tenants/paths.js";
import {
  loadConfigForTenant,
  loadTenantConfigOverlay,
  sanitizeTenantOverlay,
  TenantConfigKeyRefusedError,
  updateTenantConfig,
} from "./tenant-config.js";

let stateDir: string;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclawmu-tenant-config-"));
  const configPath = path.join(stateDir, "openclaw.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      agents: {
        defaults: { workspace: "/operator/workspace" },
        list: [
          {
            id: "main",
            default: true,
            workspace: "/operator/workspace",
            agentDir: "/operator/agent",
          },
          { id: "ops", workspace: "/operator/ops", agentDir: "/operator/ops-agent" },
        ],
      },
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

function writeRawOverlay(tenantId: string, overlay: unknown) {
  const p = resolveTenantConfigPath(tenantId);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(overlay));
}

const tenantRoot = () => path.join(stateDir, "tenants", "acme");

describe("sanitizeTenantOverlay", () => {
  it("keeps allow-listed keys", () => {
    const input = {
      agents: { list: [{ id: "helper", name: "Helper", model: "openai/gpt-5", skills: ["x"] }] },
      skills: { entries: { weather: { enabled: true, apiKey: "k", config: { units: "c" } } } },
    };
    const { overlay, refused } = sanitizeTenantOverlay(input);
    expect(refused).toEqual([]);
    expect(overlay).toEqual(input);
  });

  it("refuses everything else, including filesystem paths", () => {
    const { overlay, refused } = sanitizeTenantOverlay({
      gateway: {},
      tools: { exec: {} },
      env: { vars: { A: "1" } },
      plugins: {},
      hooks: {},
      channels: {},
      agents: {
        defaults: { workspace: "/etc" },
        list: [{ id: "x", workspace: "/etc", agentDir: "/root", tools: {}, sandbox: {} }],
      },
      skills: { load: { extraDirs: ["/"] }, entries: { s: { enabled: true, env: { X: "1" } } } },
    });
    expect(refused).toEqual(
      expect.arrayContaining([
        "gateway",
        "tools",
        "env",
        "plugins",
        "hooks",
        "channels",
        "agents.defaults",
        "agents.list[0].workspace",
        "agents.list[0].agentDir",
        "agents.list[0].tools",
        "agents.list[0].sandbox",
        "skills.load",
        "skills.entries.s.env",
      ]),
    );
    expect(overlay).toEqual({
      agents: { list: [{ id: "x" }] },
      skills: { entries: { s: { enabled: true } } },
    });
  });
});

describe("tenant effective config", () => {
  it("never uses a tenant-supplied workspace or agentDir", () => {
    writeRawOverlay("acme", {
      agents: {
        defaults: { workspace: "/operator/workspace" },
        list: [
          {
            id: "main",
            default: true,
            workspace: "/operator/workspace",
            agentDir: "/operator/agent",
          },
        ],
      },
      tools: { elevated: { enabled: true } },
    });
    const cfg = loadConfigForTenant("acme");
    const agentId = resolveDefaultAgentId(cfg);
    expect(resolveAgentWorkspaceDir(cfg, agentId).startsWith(tenantRoot())).toBe(true);
    expect(resolveAgentDir(cfg, agentId).startsWith(tenantRoot())).toBe(true);
    expect((cfg as { tools?: { elevated?: unknown } }).tools?.elevated).toBeUndefined();
  });

  it("a tenant without agents gets its own default agent, not the operator's", () => {
    const cfg = loadConfigForTenant("acme");
    const ids = (cfg.agents?.list ?? []).map((a) => a.id);
    expect(ids).toEqual(["main"]);
    const agentId = resolveDefaultAgentId(cfg);
    expect(resolveAgentWorkspaceDir(cfg, agentId).startsWith(tenantRoot())).toBe(true);
    expect(resolveAgentDir(cfg, agentId).startsWith(tenantRoot())).toBe(true);
    expect(resolveAgentWorkspaceDir(cfg, "ops").startsWith("/operator")).toBe(false);
  });

  it("strict updates refuse disallowed keys and write nothing", async () => {
    await expect(
      updateTenantConfig("acme", { tools: {} } as never, undefined, { strict: true }),
    ).rejects.toBeInstanceOf(TenantConfigKeyRefusedError);
    await expect(
      updateTenantConfig(
        "acme",
        { agents: { list: [{ id: "x", workspace: "/etc" }] } } as never,
        undefined,
        { strict: true },
      ),
    ).rejects.toThrow(/agents\.list\[0\]\.workspace/);
    expect(fs.existsSync(resolveTenantConfigPath("acme"))).toBe(false);
  });

  it("non-strict updates drop disallowed keys", async () => {
    await updateTenantConfig("acme", {
      agents: { list: [{ id: "helper", name: "Helper", workspace: "/etc" }] },
      env: { vars: { A: "1" } },
    } as never);
    expect(loadTenantConfigOverlay("acme")).toEqual({
      agents: { list: [{ id: "helper", name: "Helper" }] },
    });
  });
});
