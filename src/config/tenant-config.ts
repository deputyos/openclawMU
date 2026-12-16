/**
 * Tenant configuration overlay system.
 * OPENCLAWMU ADDITION: per-tenant config overlays.
 *
 * Tenants can have their own config overlays that are merged with the base config.
 * Only an explicit allow-list of keys may be set by tenants (agent names,
 * identity, model choice and skill allow-lists; skill entries' enabled/apiKey/
 * config). Filesystem locations are never taken from a tenant: every tenant
 * agent's workspace and agentDir are derived from the tenant state directory.
 */

import JSON5 from "json5";
import fs from "node:fs";
import path from "node:path";
import type { AgentConfig } from "./types.agents.js";
import type { OpenClawConfig } from "./types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  resolveTenantAgentDir,
  resolveTenantAgentWorkspaceDir,
  resolveTenantConfigPath,
} from "../tenants/paths.js";
import { loadConfig } from "./io.js";
import { validateConfigObjectRaw } from "./validation.js";

/** Default agent id for tenants that have not defined any agents. */
export const TENANT_DEFAULT_AGENT_ID = "main";

/** Top-level keys a tenant overlay may contain. */
const TENANT_TOP_LEVEL_KEYS = new Set(["agents", "skills"]);
/** Keys allowed under `agents`. */
const TENANT_AGENTS_KEYS = new Set(["list"]);
/** Fields allowed on each `agents.list[]` entry. Never workspace/agentDir/tools/sandbox. */
const TENANT_AGENT_ENTRY_KEYS = new Set([
  "id",
  "default",
  "name",
  "model",
  "skills",
  "identity",
  "humanDelay",
]);
/** Keys allowed under `skills`. */
const TENANT_SKILLS_KEYS = new Set(["entries"]);
/** Fields allowed on each `skills.entries.<key>` entry. Never env. */
const TENANT_SKILL_ENTRY_KEYS = new Set(["enabled", "apiKey", "config"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type TenantOverlaySanitizeResult = {
  overlay: Partial<OpenClawConfig>;
  /** Paths of keys that were not allowed and were dropped. */
  refused: string[];
};

/**
 * Reduces a tenant overlay to the allow-listed keys.
 * Anything else is dropped and reported in `refused`.
 */
export function sanitizeTenantOverlay(input: unknown): TenantOverlaySanitizeResult {
  const refused: string[] = [];
  const overlay: Record<string, unknown> = {};
  if (!isPlainObject(input)) {
    return { overlay: {}, refused: input === undefined ? [] : ["<root>"] };
  }
  for (const [key, value] of Object.entries(input)) {
    if (!TENANT_TOP_LEVEL_KEYS.has(key)) {
      refused.push(key);
      continue;
    }
    if (key === "agents") {
      if (!isPlainObject(value)) {
        refused.push("agents");
        continue;
      }
      const agents: Record<string, unknown> = {};
      for (const [agentsKey, agentsValue] of Object.entries(value)) {
        if (!TENANT_AGENTS_KEYS.has(agentsKey)) {
          refused.push(`agents.${agentsKey}`);
          continue;
        }
        if (!Array.isArray(agentsValue)) {
          refused.push("agents.list");
          continue;
        }
        const list: Record<string, unknown>[] = [];
        agentsValue.forEach((entry, index) => {
          if (!isPlainObject(entry) || typeof entry.id !== "string" || !entry.id.trim()) {
            refused.push(`agents.list[${index}]`);
            return;
          }
          const clean: Record<string, unknown> = {};
          for (const [field, fieldValue] of Object.entries(entry)) {
            if (TENANT_AGENT_ENTRY_KEYS.has(field)) {
              clean[field] = fieldValue;
            } else {
              refused.push(`agents.list[${index}].${field}`);
            }
          }
          list.push(clean);
        });
        agents.list = list;
      }
      overlay.agents = agents;
      continue;
    }
    // skills
    if (!isPlainObject(value)) {
      refused.push("skills");
      continue;
    }
    const skills: Record<string, unknown> = {};
    for (const [skillsKey, skillsValue] of Object.entries(value)) {
      if (!TENANT_SKILLS_KEYS.has(skillsKey) || !isPlainObject(skillsValue)) {
        refused.push(`skills.${skillsKey}`);
        continue;
      }
      const entries: Record<string, unknown> = {};
      for (const [skillKey, entry] of Object.entries(skillsValue)) {
        if (!isPlainObject(entry)) {
          refused.push(`skills.entries.${skillKey}`);
          continue;
        }
        const clean: Record<string, unknown> = {};
        for (const [field, fieldValue] of Object.entries(entry)) {
          if (TENANT_SKILL_ENTRY_KEYS.has(field)) {
            clean[field] = fieldValue;
          } else {
            refused.push(`skills.entries.${skillKey}.${field}`);
          }
        }
        entries[skillKey] = clean;
      }
      skills.entries = entries;
    }
    overlay.skills = skills;
  }
  return { overlay: overlay as Partial<OpenClawConfig>, refused };
}

/**
 * Thrown when a tenant tries to set keys outside the allow-list.
 */
export class TenantConfigKeyRefusedError extends Error {
  readonly refused: string[];
  constructor(refused: string[]) {
    super(`config keys not allowed for tenants: ${refused.join(", ")}`);
    this.name = "TenantConfigKeyRefusedError";
    this.refused = refused;
  }
}

/**
 * Applies tenant-owned agents to a merged config: the tenant's agent list (or a
 * single default agent), with workspace and agentDir always derived from the
 * tenant state directory.
 */
function applyTenantAgents(
  tenantId: string,
  merged: OpenClawConfig,
  overlay: Partial<OpenClawConfig>,
  env: NodeJS.ProcessEnv,
): OpenClawConfig {
  const overlayList: AgentConfig[] = overlay.agents?.list ?? [];
  const sourceList: AgentConfig[] =
    overlayList.length > 0 ? overlayList : [{ id: TENANT_DEFAULT_AGENT_ID, default: true }];
  const list = sourceList.map((entry) => {
    const id = normalizeAgentId(entry.id);
    return {
      ...entry,
      id,
      workspace: resolveTenantAgentWorkspaceDir(tenantId, id, env),
      agentDir: resolveTenantAgentDir(tenantId, id, env),
    };
  });
  const defaultEntry = list.find((entry) => entry.default) ?? list[0];
  return {
    ...merged,
    agents: {
      ...merged.agents,
      defaults: {
        ...merged.agents?.defaults,
        workspace: defaultEntry?.workspace,
      },
      list,
    },
  };
}

/**
 * Keys tenants may never set (kept for API compatibility; the allow-list above
 * is what is enforced).
 */
const ADMIN_ONLY_KEYS: (keyof OpenClawConfig)[] = ["gateway", "models", "meta"];

/**
 * Deep merges two objects, with overlay taking precedence.
 * Arrays are replaced, not merged.
 */
function deepMerge<T extends Record<string, unknown>>(base: T, overlay: Partial<T>): T {
  const result = { ...base };

  for (const key of Object.keys(overlay) as (keyof T)[]) {
    const baseValue = base[key];
    const overlayValue = overlay[key];

    if (overlayValue === undefined) {
      continue;
    }

    if (
      typeof baseValue === "object" &&
      baseValue !== null &&
      !Array.isArray(baseValue) &&
      typeof overlayValue === "object" &&
      overlayValue !== null &&
      !Array.isArray(overlayValue)
    ) {
      result[key] = deepMerge(
        baseValue as Record<string, unknown>,
        overlayValue as Record<string, unknown>,
      ) as T[keyof T];
    } else {
      result[key] = overlayValue as T[keyof T];
    }
  }

  return result;
}

/**
 * Loads a tenant's config overlay from their state directory.
 * Returns empty object if the overlay doesn't exist.
 */
export function loadTenantConfigOverlay(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env,
): Partial<OpenClawConfig> {
  const configPath = resolveTenantConfigPath(tenantId, env);

  try {
    if (!fs.existsSync(configPath)) {
      return {};
    }

    const raw = fs.readFileSync(configPath, "utf-8");
    const parsed = JSON5.parse(raw);

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }

    // Keep only allow-listed keys from the overlay on disk
    return sanitizeTenantOverlay(parsed).overlay;
  } catch {
    return {};
  }
}

/**
 * Merges base config with tenant overlay.
 * Overlay takes precedence over base config.
 */
export function mergeConfigs(
  base: OpenClawConfig,
  overlay: Partial<OpenClawConfig>,
): OpenClawConfig {
  return deepMerge(base, overlay);
}

/**
 * Loads config for a specific tenant, merging base config with tenant overlay.
 */
export function loadConfigForTenant(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env,
): OpenClawConfig {
  const baseConfig = loadConfig();
  const tenantOverlay = loadTenantConfigOverlay(tenantId, env);
  return applyTenantAgents(tenantId, mergeConfigs(baseConfig, tenantOverlay), tenantOverlay, env);
}

/**
 * Writes a tenant's config overlay.
 * Keys outside the tenant allow-list are dropped before writing.
 */
export async function writeTenantConfig(
  tenantId: string,
  config: Partial<OpenClawConfig>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const configPath = resolveTenantConfigPath(tenantId, env);

  // Keep only allow-listed keys
  const filtered = sanitizeTenantOverlay(config).overlay;

  // Ensure directory exists
  const dir = path.dirname(configPath);
  await fs.promises.mkdir(dir, { recursive: true });

  // Write the config
  const json = JSON.stringify(filtered, null, 2).trimEnd().concat("\n");
  await fs.promises.writeFile(configPath, json, {
    encoding: "utf-8",
    mode: 0o600,
  });
}

/**
 * Updates a tenant's config overlay by merging with existing config.
 * Keys outside the allow-list are dropped; with `strict: true` (used for
 * tenant-supplied config.set/config.patch input) they are refused instead,
 * and nothing is written.
 */
export async function updateTenantConfig(
  tenantId: string,
  updates: Partial<OpenClawConfig>,
  env: NodeJS.ProcessEnv = process.env,
  options?: { strict?: boolean },
): Promise<void> {
  const { overlay, refused } = sanitizeTenantOverlay(updates);
  if (options?.strict && refused.length > 0) {
    throw new TenantConfigKeyRefusedError(refused);
  }
  const existing = loadTenantConfigOverlay(tenantId, env);
  const merged = deepMerge(existing, overlay);
  if (options?.strict) {
    const validation = validateConfigObjectRaw(merged);
    if (!validation.ok) {
      const detail = validation.issues
        .slice(0, 5)
        .map((issue) => `${issue.path || "<root>"}: ${issue.message}`)
        .join("; ");
      throw new Error(`invalid tenant config: ${detail}`);
    }
  }
  await writeTenantConfig(tenantId, merged, env);
}

/**
 * Deletes a specific key from a tenant's config overlay.
 */
export async function deleteTenantConfigKey(
  tenantId: string,
  key: keyof OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  // Don't allow deleting admin-only keys (they shouldn't be there anyway)
  if (ADMIN_ONLY_KEYS.includes(key)) {
    return;
  }

  const existing = loadTenantConfigOverlay(tenantId, env);
  delete existing[key];
  await writeTenantConfig(tenantId, existing, env);
}

/**
 * Gets a list of admin-only config keys that tenants cannot modify.
 */
export function getAdminOnlyKeys(): readonly string[] {
  return ADMIN_ONLY_KEYS;
}
