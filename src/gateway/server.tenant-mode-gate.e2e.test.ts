import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createTenant } from "../tenants/index.js";
import {
  agentCommand,
  connectReq,
  getFreePort,
  installGatewayTestHooks,
  startGatewayServer,
  testState,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const OPERATOR_TOKEN = "operator-secret";
const TENANT_SCOPES = ["operator.read", "operator.write"];

async function writeGatewayConfig(gateway: Record<string, unknown>) {
  const configPath = process.env.OPENCLAW_CONFIG_PATH;
  if (!configPath) {
    throw new Error("OPENCLAW_CONFIG_PATH is not set by the gateway test hooks");
  }
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, JSON.stringify({ gateway }, null, 2), "utf-8");
}

async function openWs(port: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return ws;
}

async function withGateway(
  gateway: Record<string, unknown>,
  run: (port: number, tenantToken: string) => Promise<void>,
) {
  testState.gatewayAuth = { mode: "token", token: OPERATOR_TOKEN };
  await writeGatewayConfig({ ...gateway, auth: testState.gatewayAuth });
  const tenantId = `gate-${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  const { token: tenantToken } = createTenant(tenantId);
  const port = await getFreePort();
  const server = await startGatewayServer(port, {
    host: "127.0.0.1",
    auth: { mode: "token", token: OPERATOR_TOKEN },
    controlUiEnabled: false,
    openAiChatCompletionsEnabled: true,
    openResponsesEnabled: true,
  });
  try {
    await run(port, tenantToken);
  } finally {
    await server.close({ reason: "tenant mode gate test done" });
  }
}

function post(port: number, pathname: string, token: string, body: unknown) {
  return fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

const CHAT_BODY = { model: "openclaw", messages: [{ role: "user", content: "hi" }] };
const RESPONSES_BODY = { model: "openclaw", input: "hi" };
const TOOLS_BODY = { tool: "sessions_list", args: {} };

describe("tenant mode gate (combined)", () => {
  it(
    "refuses a valid tenant token everywhere when gateway.multiTenant is unset",
    { timeout: 120_000 },
    async () => {
      await withGateway({}, async (port, tenantToken) => {
        const ws = await openWs(port);
        try {
          const res = await connectReq(ws, {
            token: tenantToken,
            skipDefaultAuth: true,
            scopes: TENANT_SCOPES,
          });
          expect(res.ok).toBe(false);
          expect(res.error?.message ?? "").toMatch(/unauthorized|token/i);
          expect(res.error?.message ?? "").not.toMatch(/device signature/i);
        } finally {
          ws.close();
        }

        for (const [pathname, body] of [
          ["/v1/chat/completions", CHAT_BODY],
          ["/v1/responses", RESPONSES_BODY],
          ["/tools/invoke", TOOLS_BODY],
        ] as const) {
          const res = await post(port, pathname, tenantToken, body);
          expect(res.status, pathname).toBe(401);
        }
        expect(agentCommand).not.toHaveBeenCalled();

        // The operator token still works on the same gateway.
        const opWs = await openWs(port);
        try {
          const res = await connectReq(opWs, { token: OPERATOR_TOKEN, skipDefaultAuth: true });
          expect(res.ok).toBe(true);
        } finally {
          opWs.close();
        }
      });
    },
  );

  it(
    "accepts the same kind of token only after opt-in, and agent-run endpoints still refuse it",
    { timeout: 120_000 },
    async () => {
      await withGateway({ multiTenant: true }, async (port, tenantToken) => {
        const ws = await openWs(port);
        try {
          const res = await connectReq(ws, {
            token: tenantToken,
            skipDefaultAuth: true,
            scopes: TENANT_SCOPES,
          });
          expect(res.ok).toBe(true);
        } finally {
          ws.close();
        }

        for (const [pathname, body] of [
          ["/v1/chat/completions", CHAT_BODY],
          ["/v1/responses", RESPONSES_BODY],
          ["/tools/invoke", TOOLS_BODY],
        ] as const) {
          const res = await post(port, pathname, tenantToken, body);
          expect(res.status, pathname).toBe(403);
        }
        expect(agentCommand).not.toHaveBeenCalled();
      });
    },
  );
});
