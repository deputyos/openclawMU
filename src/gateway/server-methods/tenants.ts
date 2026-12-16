/**
 * Tenant management gateway methods.
 * OPENCLAWMU ADDITION: multi-tenant control-plane RPC surface.
 *
 * Methods:
 *   tenants.list     - List all tenants (admin only)
 *   tenants.create   - Create a new tenant (admin only)
 *   tenants.get      - Get tenant info (admin or own tenant)
 *   tenants.delete   - Delete a tenant (admin only)
 *   tenants.rotate   - Rotate tenant token (admin or own tenant)
 */

import type { GatewayRequestHandlers, GatewayRequestHandlerOptions } from "./types.js";
import { loadConfig } from "../../config/config.js";
import {
  createTenant,
  removeTenant,
  rotateTenantToken,
  listTenants,
  getTenant,
  updateTenant,
  isValidTenantId,
  resolveTenantStateDir,
  backupTenantToS3,
  restoreTenantFromS3,
  listTenantBackups,
  deleteTenantBackup,
  isTenantBackupKey,
  type BackupConfig,
} from "../../tenants/index.js";
import { errorShape, ErrorCodes } from "../protocol/index.js";

/**
 * Checks if the client has admin scope.
 */
function hasAdminScope(opts: GatewayRequestHandlerOptions): boolean {
  const scopes = opts.client?.connect?.scopes ?? [];
  return scopes.includes("operator.admin");
}

/**
 * Checks if the client can access a specific tenant.
 * Admin can access any tenant, tenant token can only access own tenant.
 */
function canAccessTenant(opts: GatewayRequestHandlerOptions, tenantId: string): boolean {
  // Admin can access any tenant
  if (hasAdminScope(opts)) {
    return true;
  }

  // Tenant token can access own tenant only.
  return opts.client?.tenantId === tenantId;
}

type BackupTargetParams = {
  bucket?: unknown;
  endpoint?: unknown;
  region?: unknown;
  prefix?: unknown;
};

const STORAGE_PARAM_KEYS = ["bucket", "endpoint", "region", "prefix"] as const;

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Resolves where a backup operation reads or writes.
 * Admins may name the storage in the request (falling back to
 * gateway.tenantBackups). Tenant callers always use gateway.tenantBackups and
 * may not supply storage parameters at all.
 */
export function resolveBackupTarget(
  opts: GatewayRequestHandlerOptions,
  params: BackupTargetParams,
): { ok: true; config: BackupConfig } | { ok: false; error: string } {
  const configured = loadConfig().gateway?.tenantBackups;
  if (hasAdminScope(opts)) {
    const bucket = optionalString(params.bucket) ?? configured?.bucket;
    if (!bucket) {
      return { ok: false, error: "bucket is required" };
    }
    if (optionalString(params.bucket)) {
      return {
        ok: true,
        config: {
          bucket,
          endpoint: optionalString(params.endpoint),
          region: optionalString(params.region),
          prefix: optionalString(params.prefix),
        },
      };
    }
    return {
      ok: true,
      config: {
        bucket,
        endpoint: configured?.endpoint,
        region: configured?.region,
        prefix: configured?.prefix,
      },
    };
  }
  const supplied = STORAGE_PARAM_KEYS.filter((key) => params[key] !== undefined);
  if (supplied.length > 0) {
    return {
      ok: false,
      error: `backup storage is set by the operator; remove: ${supplied.join(", ")}`,
    };
  }
  if (!configured?.bucket) {
    return { ok: false, error: "tenant backups are not configured on this gateway" };
  }
  return {
    ok: true,
    config: {
      bucket: configured.bucket,
      endpoint: configured.endpoint,
      region: configured.region,
      prefix: configured.prefix,
    },
  };
}

/**
 * Tenant management gateway method handlers.
 */
export const tenantMethods: GatewayRequestHandlers = {
  /**
   * Lists all tenants.
   * Requires admin scope.
   */
  "tenants.list": async (opts) => {
    if (!hasAdminScope(opts)) {
      opts.respond(false, undefined, errorShape(ErrorCodes.UNAUTHORIZED, "Admin access required"));
      return;
    }

    const tenantIds = listTenants();
    const tenants = tenantIds.map((id) => {
      const entry = getTenant(id);
      return {
        tenantId: id,
        displayName: entry?.displayName,
        createdAt: entry?.createdAt,
        lastSeenAt: entry?.lastSeenAt,
        disabled: entry?.disabled,
      };
    });

    opts.respond(true, { tenants });
  },

  /**
   * Creates a new tenant.
   * Requires admin scope.
   */
  "tenants.create": async (opts) => {
    if (!hasAdminScope(opts)) {
      opts.respond(false, undefined, errorShape(ErrorCodes.UNAUTHORIZED, "Admin access required"));
      return;
    }

    const params = opts.params as { tenantId?: string; displayName?: string };
    const tenantId = params.tenantId;

    if (!tenantId || typeof tenantId !== "string") {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "tenantId is required"),
      );
      return;
    }

    if (!isValidTenantId(tenantId)) {
      opts.respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Invalid tenant ID format. Must be lowercase alphanumeric with hyphens/underscores, 1-32 chars.",
        ),
      );
      return;
    }

    try {
      const result = createTenant(tenantId, { displayName: params.displayName });
      opts.respond(true, {
        tenantId: result.tenantId,
        token: result.token,
        createdAt: result.createdAt,
        stateDir: resolveTenantStateDir(result.tenantId),
      });
    } catch (err) {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, err instanceof Error ? err.message : String(err)),
      );
    }
  },

  /**
   * Gets tenant information.
   * Admin can access any tenant.
   */
  "tenants.get": async (opts) => {
    const params = opts.params as { tenantId?: string };
    const tenantId = params.tenantId;

    if (!tenantId || typeof tenantId !== "string") {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "tenantId is required"),
      );
      return;
    }

    if (!canAccessTenant(opts, tenantId)) {
      opts.respond(false, undefined, errorShape(ErrorCodes.UNAUTHORIZED, "Access denied"));
      return;
    }

    const tenant = getTenant(tenantId);
    if (!tenant) {
      opts.respond(false, undefined, errorShape(ErrorCodes.NOT_FOUND, "Tenant not found"));
      return;
    }

    opts.respond(true, {
      tenantId,
      displayName: tenant.displayName,
      createdAt: tenant.createdAt,
      lastSeenAt: tenant.lastSeenAt,
      disabled: tenant.disabled,
      stateDir: resolveTenantStateDir(tenantId),
    });
  },

  /**
   * Deletes a tenant.
   * Admin can delete any tenant. Tenant can delete themselves (self-delete).
   * Self-delete always deletes data. Admin can control via deleteData param.
   */
  "tenants.delete": async (opts) => {
    const params = opts.params as { tenantId?: string; deleteData?: boolean; confirm?: boolean };
    const tenantId = params.tenantId;

    if (!tenantId || typeof tenantId !== "string") {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "tenantId is required"),
      );
      return;
    }

    // Check if this is a self-delete by a tenant token
    const isSelfDelete = opts.client?.tenantId === tenantId && !hasAdminScope(opts);

    if (!canAccessTenant(opts, tenantId)) {
      opts.respond(false, undefined, errorShape(ErrorCodes.UNAUTHORIZED, "Access denied"));
      return;
    }

    // For self-delete, require explicit confirmation
    if (isSelfDelete && params.confirm !== true) {
      opts.respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Self-delete requires confirm: true to prevent accidental deletion",
        ),
      );
      return;
    }

    try {
      // Self-delete always deletes data. Admin can control via deleteData param.
      const deleteData = isSelfDelete ? true : params.deleteData;
      removeTenant(tenantId, { deleteData });
      opts.respond(true, { deleted: true, tenantId });
    } catch (err) {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, err instanceof Error ? err.message : String(err)),
      );
    }
  },

  /**
   * Rotates a tenant's authentication token.
   * Admin can rotate any tenant's token.
   */
  "tenants.rotate": async (opts) => {
    const params = opts.params as { tenantId?: string };
    const tenantId = params.tenantId;

    if (!tenantId || typeof tenantId !== "string") {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "tenantId is required"),
      );
      return;
    }

    if (!canAccessTenant(opts, tenantId)) {
      opts.respond(false, undefined, errorShape(ErrorCodes.UNAUTHORIZED, "Access denied"));
      return;
    }

    try {
      const result = rotateTenantToken(tenantId);
      opts.respond(true, {
        tenantId: result.tenantId,
        token: result.token,
      });
    } catch (err) {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, err instanceof Error ? err.message : String(err)),
      );
    }
  },

  /**
   * Updates tenant properties.
   * Requires admin scope.
   */
  "tenants.update": async (opts) => {
    if (!hasAdminScope(opts)) {
      opts.respond(false, undefined, errorShape(ErrorCodes.UNAUTHORIZED, "Admin access required"));
      return;
    }

    const params = opts.params as { tenantId?: string; displayName?: string; disabled?: boolean };
    const tenantId = params.tenantId;

    if (!tenantId || typeof tenantId !== "string") {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "tenantId is required"),
      );
      return;
    }

    try {
      updateTenant(tenantId, {
        displayName: params.displayName,
        disabled: params.disabled,
      });
      opts.respond(true, { updated: true, tenantId });
    } catch (err) {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, err instanceof Error ? err.message : String(err)),
      );
    }
  },

  /**
   * Backs up a tenant to S3.
   * Admin can backup any tenant, tenant can backup own.
   */
  "tenants.backup": async (opts) => {
    const params = opts.params as {
      tenantId?: string;
      bucket?: string;
      endpoint?: string;
      region?: string;
      prefix?: string;
    };
    const tenantId = params.tenantId;

    if (!tenantId || typeof tenantId !== "string") {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "tenantId is required"),
      );
      return;
    }

    if (!canAccessTenant(opts, tenantId)) {
      opts.respond(false, undefined, errorShape(ErrorCodes.UNAUTHORIZED, "Access denied"));
      return;
    }

    const target = resolveBackupTarget(opts, params);
    if (!target.ok) {
      opts.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, target.error));
      return;
    }
    const config = target.config;

    try {
      const result = await backupTenantToS3({ tenantId, config });
      opts.respond(true, {
        key: result.key,
        tenantId: result.tenantId,
        timestamp: result.timestamp,
        size: result.size,
      });
    } catch (err) {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, err instanceof Error ? err.message : String(err)),
      );
    }
  },

  /**
   * Restores a tenant from S3 backup.
   * Admin can restore any tenant, tenant can restore own.
   */
  "tenants.restore": async (opts) => {
    const params = opts.params as {
      tenantId?: string;
      key?: string;
      bucket?: string;
      endpoint?: string;
      region?: string;
      createIfMissing?: boolean;
    };
    const tenantId = params.tenantId;

    if (!tenantId || typeof tenantId !== "string") {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "tenantId is required"),
      );
      return;
    }

    if (!canAccessTenant(opts, tenantId)) {
      opts.respond(false, undefined, errorShape(ErrorCodes.UNAUTHORIZED, "Access denied"));
      return;
    }

    if (!params.key) {
      opts.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "key is required"));
      return;
    }

    const target = resolveBackupTarget(opts, params);
    if (!target.ok) {
      opts.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, target.error));
      return;
    }
    const config = target.config;

    // Tenant callers may only restore archives under their own prefix.
    if (!hasAdminScope(opts) && !isTenantBackupKey(params.key, tenantId, config.prefix)) {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "key is not a backup of this tenant"),
      );
      return;
    }

    // Tenants can only restore their own existing tenant, not create new ones.
    // Only admin can use createIfMissing.
    const createIfMissing = hasAdminScope(opts) ? params.createIfMissing : false;

    try {
      const result = await restoreTenantFromS3({
        tenantId,
        config,
        key: params.key,
        createIfMissing,
      });
      opts.respond(true, {
        tenantId: result.tenantId,
        restoredAt: result.restoredAt,
        sourceKey: result.sourceKey,
      });
    } catch (err) {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, err instanceof Error ? err.message : String(err)),
      );
    }
  },

  /**
   * Lists backups for a tenant.
   * Admin can list any tenant's backups, tenant can list own.
   */
  "tenants.backups.list": async (opts) => {
    const params = opts.params as {
      tenantId?: string;
      bucket?: string;
      endpoint?: string;
      region?: string;
      prefix?: string;
    };
    const tenantId = params.tenantId;

    if (!tenantId || typeof tenantId !== "string") {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "tenantId is required"),
      );
      return;
    }

    if (!canAccessTenant(opts, tenantId)) {
      opts.respond(false, undefined, errorShape(ErrorCodes.UNAUTHORIZED, "Access denied"));
      return;
    }

    const target = resolveBackupTarget(opts, params);
    if (!target.ok) {
      opts.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, target.error));
      return;
    }
    const config = target.config;

    try {
      const backups = await listTenantBackups({ tenantId, config });
      opts.respond(true, { backups });
    } catch (err) {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, err instanceof Error ? err.message : String(err)),
      );
    }
  },

  /**
   * Deletes a backup from S3.
   * Requires admin scope.
   */
  "tenants.backups.delete": async (opts) => {
    if (!hasAdminScope(opts)) {
      opts.respond(false, undefined, errorShape(ErrorCodes.UNAUTHORIZED, "Admin access required"));
      return;
    }

    const params = opts.params as {
      key?: string;
      bucket?: string;
      endpoint?: string;
      region?: string;
    };

    if (!params.key) {
      opts.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "key is required"));
      return;
    }

    if (!params.bucket) {
      opts.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "bucket is required"));
      return;
    }

    const config: BackupConfig = {
      bucket: params.bucket,
      endpoint: params.endpoint,
      region: params.region,
    };

    try {
      await deleteTenantBackup({ key: params.key, config });
      opts.respond(true, { deleted: true, key: params.key });
    } catch (err) {
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, err instanceof Error ? err.message : String(err)),
      );
    }
  },
};

/**
 * List of tenant method names for registration.
 */
export const TENANT_METHODS = Object.keys(tenantMethods);
