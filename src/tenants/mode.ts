/**
 * In-gateway tenant mode gate.
 * OPENCLAWMU ADDITION: tenant tokens and tenant schedulers are off unless the
 * operator opts in explicitly with `gateway.multiTenant: true`.
 *
 * The in-gateway tenant mode is deprecated and is only suitable for tenants the
 * operator trusts. For untrusted tenants, run one gateway per tenant.
 */

import type { OpenClawConfig } from "../config/config.js";

export const TENANT_MODE_WARNING =
  "gateway.multiTenant is enabled: in-gateway tenant mode is deprecated and its isolation is not " +
  "strong enough for untrusted tenants. Only issue tenant tokens to people you trust with this " +
  "gateway and its host, or run one gateway per tenant instead.";

export const TENANT_MODE_DISABLED_NOTICE =
  "tenant registry has entries but gateway.multiTenant is not true: tenant tokens are refused and " +
  "tenant schedulers are not started. Set gateway.multiTenant: true only for trusted tenants.";

/**
 * Returns true only when the operator has explicitly enabled tenant mode.
 */
export function isTenantModeEnabled(cfg: Pick<OpenClawConfig, "gateway"> | undefined): boolean {
  return cfg?.gateway?.multiTenant === true;
}
