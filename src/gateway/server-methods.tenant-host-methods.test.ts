import { describe, expect, it, vi } from "vitest";
import type { GatewayClient, GatewayRequestHandlerOptions } from "./server-methods/types.js";
import { authorizeGatewayMethod } from "./method-auth.js";

vi.mock("../infra/device-pairing.js", async () => {
  const actual = await vi.importActual<typeof import("../infra/device-pairing.js")>(
    "../infra/device-pairing.js",
  );
  return {
    ...actual,
    listDevicePairing: vi.fn(async () => ({
      pending: [],
      paired: [{ deviceId: "tenant-node", displayName: "Tenant node", role: "node" }],
    })),
  };
});

const fakeChannelPlugin = {
  id: "fakechat",
  meta: { label: "Fake chat" },
  config: {
    listAccountIds: () => ["operator-account"],
    resolveAccount: () => ({ enabled: true }),
    defaultAccountId: () => "operator-account",
  },
};
vi.mock("../channels/plugins/index.js", async () => {
  const actual = await vi.importActual<typeof import("../channels/plugins/index.js")>(
    "../channels/plugins/index.js",
  );
  return { ...actual, listChannelPlugins: () => [fakeChannelPlugin] };
});
vi.mock("../config/config.js", async () => {
  const actual = await vi.importActual<typeof import("../config/config.js")>("../config/config.js");
  return { ...actual, loadConfig: () => ({}), loadConfigForTenant: () => ({}) };
});

const { nodeHandlers } = await import("./server-methods/nodes.js");
const { channelsHandlers } = await import("./server-methods/channels.js");

const tenantClient = {
  connect: { role: "operator", scopes: ["operator.read", "operator.write"] },
  tenantId: "tenant-a",
} as unknown as GatewayClient;
const adminClient = {
  connect: { role: "operator", scopes: ["operator.admin"] },
} as unknown as GatewayClient;

const operatorNode = {
  nodeId: "operator-phone",
  displayName: "Operator phone",
  caps: ["camera"],
  commands: ["camera.snap"],
};

async function call(
  handlers: Record<string, (opts: GatewayRequestHandlerOptions) => unknown>,
  method: string,
  client: GatewayClient,
  params: Record<string, unknown>,
  context: Record<string, unknown>,
) {
  const respond = vi.fn();
  await handlers[method]({
    req: { type: "req", id: "1", method },
    params,
    client,
    isWebchatConnect: () => false,
    respond,
    context,
  } as unknown as GatewayRequestHandlerOptions);
  const [ok, payload, error] = respond.mock.calls[0] ?? [];
  return { ok, payload, error } as { ok: boolean; payload?: unknown; error?: unknown };
}

describe("gateway-wide host methods are not available to tenants", () => {
  const denied = [
    "channels.start",
    "channels.stop",
    "channels.logout",
    "node.invoke",
    "skills.install",
  ];
  for (const method of denied) {
    it(`denies ${method} for tenant tokens and keeps it for admins`, () => {
      const err = authorizeGatewayMethod(method, tenantClient);
      expect(err?.message).toContain("method not available for tenant token");
      expect(authorizeGatewayMethod(method, adminClient)).toBeNull();
    });
  }

  it("still allows channels.status, node.list and node.describe for tenants", () => {
    for (const method of ["channels.status", "node.list", "node.describe"]) {
      expect(authorizeGatewayMethod(method, tenantClient), method).toBeNull();
    }
  });
});

describe("tenant node views", () => {
  const context = { nodeRegistry: { listConnected: () => [operatorNode] } };

  it("node.list for a tenant only returns nodes from the tenant pairing store", async () => {
    const res = await call(nodeHandlers, "node.list", tenantClient, {}, context);
    expect(res.ok).toBe(true);
    const ids = (res.payload as { nodes: Array<{ nodeId: string }> }).nodes.map((n) => n.nodeId);
    expect(ids).toEqual(["tenant-node"]);
  });

  it("node.describe for a tenant does not reveal connected gateway nodes", async () => {
    const res = await call(
      nodeHandlers,
      "node.describe",
      tenantClient,
      { nodeId: "operator-phone" },
      context,
    );
    expect(res.ok).toBe(false);
  });

  it("node.list for an admin still includes connected nodes", async () => {
    const res = await call(nodeHandlers, "node.list", adminClient, {}, context);
    const ids = (res.payload as { nodes: Array<{ nodeId: string }> }).nodes.map((n) => n.nodeId);
    expect(ids).toContain("operator-phone");
  });
});

describe("tenant channel status", () => {
  it("returns no operator channel accounts to tenants", async () => {
    const context = {
      getRuntimeSnapshot: () => ({ channels: {}, channelAccounts: {} }),
    };
    const res = await call(channelsHandlers, "channels.status", tenantClient, {}, context);
    expect(res.ok).toBe(true);
    const payload = res.payload as {
      channels: Record<string, unknown>;
      channelAccounts: Record<string, unknown>;
      channelDefaultAccountId: Record<string, unknown>;
    };
    expect(payload.channels).toEqual({});
    expect(payload.channelAccounts).toEqual({});
    expect(payload.channelDefaultAccountId).toEqual({});
    expect(JSON.stringify(res.payload)).not.toContain("operator-account");
  });

  it("still returns channel accounts to admins", async () => {
    const context = {
      getRuntimeSnapshot: () => ({ channels: {}, channelAccounts: {} }),
    };
    const res = await call(channelsHandlers, "channels.status", adminClient, {}, context);
    expect(res.ok).toBe(true);
    expect(JSON.stringify(res.payload)).toContain("operator-account");
  });
});
