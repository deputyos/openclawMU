import type { GatewayWsClient } from "./server/ws-types.js";
import { extractTenantIdFromSessionKey } from "../routing/session-key.js";
import { MAX_BUFFERED_BYTES } from "./server-constants.js";
import { logWs, shouldLogWs, summarizeAgentEventForWsLog } from "./ws-log.js";

const ADMIN_SCOPE = "operator.admin";
const APPROVALS_SCOPE = "operator.approvals";
const PAIRING_SCOPE = "operator.pairing";

const EVENT_SCOPE_GUARDS: Record<string, string[]> = {
  "exec.approval.requested": [APPROVALS_SCOPE],
  "exec.approval.resolved": [APPROVALS_SCOPE],
  "device.pair.requested": [PAIRING_SCOPE],
  "device.pair.resolved": [PAIRING_SCOPE],
  "node.pair.requested": [PAIRING_SCOPE],
  "node.pair.resolved": [PAIRING_SCOPE],
};

/**
 * OPENCLAWMU: events a tenant websocket client may receive from untargeted
 * broadcasts. Deny by default: everything not listed here is dropped.
 * - keepalive/lifecycle events with no gateway data
 * - chat/agent events whose sessionKey belongs to the same tenant
 * - tenant-scoped events named `tenant:<own id>:...`
 */
const TENANT_SAFE_GLOBAL_EVENTS = new Set(["tick", "shutdown"]);
const TENANT_SESSION_EVENTS = new Set(["chat", "agent"]);

export function isEventVisibleToTenant(tenantId: string, event: string, payload: unknown): boolean {
  const ownTenant = tenantId.trim().toLowerCase();
  if (!ownTenant) {
    return false;
  }
  if (TENANT_SAFE_GLOBAL_EVENTS.has(event)) {
    return true;
  }
  if (event.startsWith(`tenant:${ownTenant}:`)) {
    return true;
  }
  if (TENANT_SESSION_EVENTS.has(event)) {
    const sessionKey =
      payload && typeof payload === "object"
        ? (payload as { sessionKey?: unknown }).sessionKey
        : undefined;
    return (
      typeof sessionKey === "string" && extractTenantIdFromSessionKey(sessionKey) === ownTenant
    );
  }
  return false;
}

export type GatewayBroadcastStateVersion = {
  presence?: number;
  health?: number;
};

export type GatewayBroadcastOpts = {
  dropIfSlow?: boolean;
  stateVersion?: GatewayBroadcastStateVersion;
};

export type GatewayBroadcastFn = (
  event: string,
  payload: unknown,
  opts?: GatewayBroadcastOpts,
) => void;

export type GatewayBroadcastToConnIdsFn = (
  event: string,
  payload: unknown,
  connIds: ReadonlySet<string>,
  opts?: GatewayBroadcastOpts,
) => void;

function hasEventScope(client: GatewayWsClient, event: string): boolean {
  const required = EVENT_SCOPE_GUARDS[event];
  if (!required) {
    return true;
  }
  const role = client.connect.role ?? "operator";
  if (role !== "operator") {
    return false;
  }
  const scopes = Array.isArray(client.connect.scopes) ? client.connect.scopes : [];
  if (scopes.includes(ADMIN_SCOPE)) {
    return true;
  }
  return required.some((scope) => scopes.includes(scope));
}

export function createGatewayBroadcaster(params: { clients: Set<GatewayWsClient> }) {
  let seq = 0;
  // Tenant clients only see a filtered subset of events, so they get their own
  // contiguous sequence numbers (the global seq would show gaps).
  const tenantSeq = new WeakMap<GatewayWsClient, number>();

  const broadcastInternal = (
    event: string,
    payload: unknown,
    opts?: GatewayBroadcastOpts,
    targetConnIds?: ReadonlySet<string>,
  ) => {
    if (params.clients.size === 0) {
      return;
    }
    const isTargeted = Boolean(targetConnIds);
    const eventSeq = isTargeted ? undefined : ++seq;
    const frame = JSON.stringify({
      type: "event",
      event,
      payload,
      seq: eventSeq,
      stateVersion: opts?.stateVersion,
    });
    if (shouldLogWs()) {
      const logMeta: Record<string, unknown> = {
        event,
        seq: eventSeq ?? "targeted",
        clients: params.clients.size,
        targets: targetConnIds ? targetConnIds.size : undefined,
        dropIfSlow: opts?.dropIfSlow,
        presenceVersion: opts?.stateVersion?.presence,
        healthVersion: opts?.stateVersion?.health,
      };
      if (event === "agent") {
        Object.assign(logMeta, summarizeAgentEventForWsLog(payload));
      }
      logWs("out", "event", logMeta);
    }
    for (const c of params.clients) {
      if (targetConnIds && !targetConnIds.has(c.connId)) {
        continue;
      }
      if (!hasEventScope(c, event)) {
        continue;
      }
      const tenantFiltered = Boolean(c.tenantId) && !isTargeted;
      if (tenantFiltered && !isEventVisibleToTenant(c.tenantId ?? "", event, payload)) {
        continue;
      }
      const slow = c.socket.bufferedAmount > MAX_BUFFERED_BYTES;
      if (slow && opts?.dropIfSlow) {
        continue;
      }
      if (slow) {
        try {
          c.socket.close(1008, "slow consumer");
        } catch {
          /* ignore */
        }
        continue;
      }
      let clientFrame = frame;
      if (tenantFiltered) {
        const nextSeq = (tenantSeq.get(c) ?? 0) + 1;
        tenantSeq.set(c, nextSeq);
        clientFrame = JSON.stringify({
          type: "event",
          event,
          payload,
          seq: nextSeq,
          stateVersion: opts?.stateVersion,
        });
      }
      try {
        c.socket.send(clientFrame);
      } catch {
        /* ignore */
      }
    }
  };

  const broadcast: GatewayBroadcastFn = (event, payload, opts) =>
    broadcastInternal(event, payload, opts);

  const broadcastToConnIds: GatewayBroadcastToConnIdsFn = (event, payload, connIds, opts) => {
    if (connIds.size === 0) {
      return;
    }
    broadcastInternal(event, payload, opts, connIds);
  };

  return { broadcast, broadcastToConnIds };
}
