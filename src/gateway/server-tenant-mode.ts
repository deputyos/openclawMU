import type { OpenClawConfig } from "../config/config.js";
import {
  isTenantModeEnabled,
  listTenants,
  TENANT_MODE_DISABLED_NOTICE,
  TENANT_MODE_WARNING,
} from "../tenants/index.js";

type TenantModeLogger = {
  warn: (message: string) => void;
  info: (message: string) => void;
};

/**
 * OPENCLAWMU: report the in-gateway tenant mode once at startup.
 * Enabled: loud warning that it is for trusted tenants only.
 * Disabled with tenants on disk: notice that their tokens are refused.
 */
export function logTenantModeAtStartup(
  cfg: Pick<OpenClawConfig, "gateway">,
  log: TenantModeLogger,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (isTenantModeEnabled(cfg)) {
    log.warn(`gateway: ${TENANT_MODE_WARNING}`);
    return;
  }
  let tenantCount = 0;
  try {
    tenantCount = listTenants(env).length;
  } catch {
    log.warn("gateway: tenant registry is unreadable; tenant tokens are refused");
    return;
  }
  if (tenantCount > 0) {
    log.info(`gateway: ${TENANT_MODE_DISABLED_NOTICE}`);
  }
}
