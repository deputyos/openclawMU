import { describe, expect, it, vi } from "vitest";
import type { GatewayWsClient } from "./server/ws-types.js";
import { createGatewayBroadcaster, isEventVisibleToTenant } from "./server-broadcast.js";

function makeClient(connId: string, tenantId?: string) {
  const send = vi.fn();
  const client = {
    socket: { bufferedAmount: 0, send, close: vi.fn() } as unknown as GatewayWsClient["socket"],
    connect: {
      role: "operator",
      scopes: tenantId ? ["operator.read", "operator.write"] : ["operator.admin"],
    } as GatewayWsClient["connect"],
    connId,
    tenantId,
  } as GatewayWsClient;
  const received = () =>
    send.mock.calls.map(
      (call) => JSON.parse(String(call[0])) as { event: string; seq?: number; payload: unknown },
    );
  return { client, received };
}

describe("tenant event filtering", () => {
  it("delivers only the tenant's own chat, agent and cron events", () => {
    const a = makeClient("a", "tenant-a");
    const b = makeClient("b", "tenant-b");
    const op = makeClient("op");
    const { broadcast } = createGatewayBroadcaster({
      clients: new Set([a.client, b.client, op.client]),
    });

    broadcast("chat", { sessionKey: "tenant:tenant-a:agent:main:main", text: "a-secret" });
    broadcast("chat", { sessionKey: "tenant:tenant-b:agent:main:main", text: "b-secret" });
    broadcast("chat", { sessionKey: "agent:main:main", text: "operator-secret" });
    broadcast("agent", { sessionKey: "tenant:tenant-a:agent:main:main", stream: "assistant" });
    broadcast("agent", { sessionKey: "agent:main:main", stream: "assistant" });
    broadcast("agent", { runId: "r1", stream: "assistant" });
    broadcast("tenant:tenant-a:cron", { action: "finished" });
    broadcast("tenant:tenant-b:cron", { action: "finished" });
    broadcast("cron", { action: "finished" });
    broadcast("presence", { presence: [{ host: "operator-laptop" }] });
    broadcast("health", { channels: {} });
    broadcast("heartbeat", { ts: 1 });
    broadcast("voicewake.changed", { triggers: ["x"] });
    broadcast("tick", { ts: 1 });

    const aEvents = a.received();
    expect(aEvents.map((e) => e.event)).toEqual(["chat", "agent", "tenant:tenant-a:cron", "tick"]);
    expect(JSON.stringify(aEvents)).not.toContain("b-secret");
    expect(JSON.stringify(aEvents)).not.toContain("operator-secret");
    expect(JSON.stringify(aEvents)).not.toContain("operator-laptop");
    // Tenant sequence numbers stay contiguous despite filtering.
    expect(aEvents.map((e) => e.seq)).toEqual([1, 2, 3, 4]);

    expect(b.received().map((e) => e.event)).toEqual(["chat", "tenant:tenant-b:cron", "tick"]);
    expect(op.received()).toHaveLength(14);
  });

  it("does not filter events targeted at a tenant connection", () => {
    const a = makeClient("a", "tenant-a");
    const { broadcastToConnIds } = createGatewayBroadcaster({ clients: new Set([a.client]) });
    broadcastToConnIds("terminal.output", { terminalId: "t", data: "x" }, new Set(["a"]));
    expect(a.received().map((e) => e.event)).toEqual(["terminal.output"]);
  });

  it("isEventVisibleToTenant denies by default", () => {
    expect(isEventVisibleToTenant("tenant-a", "some.new.event", {})).toBe(false);
    expect(isEventVisibleToTenant("tenant-a", "chat", {})).toBe(false);
    expect(isEventVisibleToTenant("tenant-a", "chat", { sessionKey: 42 })).toBe(false);
    expect(isEventVisibleToTenant("tenant-a", "tenant:tenant-ab:cron", {})).toBe(false);
    expect(isEventVisibleToTenant("", "tick", {})).toBe(false);
  });
});

describe("tenant health method", () => {
  it("returns liveness only to tenants", async () => {
    const { healthHandlers } = await import("./server-methods/health.js");
    const respond = vi.fn();
    const getHealthCache = vi.fn(() => ({ ts: Date.now(), channels: { secret: {} } }));
    await healthHandlers.health({
      req: { type: "req", id: "1", method: "health" },
      params: {},
      client: { connect: { role: "operator", scopes: [] }, tenantId: "tenant-a" },
      isWebchatConnect: () => false,
      respond,
      context: { getHealthCache, refreshHealthSnapshot: vi.fn(), logHealth: { error: vi.fn() } },
    } as never);
    expect(respond).toHaveBeenCalledTimes(1);
    const [ok, payload] = respond.mock.calls[0] ?? [];
    expect(ok).toBe(true);
    expect(Object.keys(payload as object).toSorted()).toEqual(["ok", "ts"]);
    expect(getHealthCache).not.toHaveBeenCalled();
  });
});
