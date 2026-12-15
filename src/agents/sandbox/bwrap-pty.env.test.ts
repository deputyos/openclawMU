import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.fn();
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return { ...actual, spawn: spawnMock };
});

const ptySpawnMock = vi.fn();
vi.mock("@lydell/node-pty", () => ({ spawn: ptySpawnMock }));

const { spawnBwrapPty, spawnBwrapPtyWithNodePty } = await import("./bwrap-pty.js");

function fakeChild() {
  const handlers = { on: vi.fn() };
  return {
    pid: 1,
    stdout: handlers,
    stderr: handlers,
    stdin: { writable: true, write: vi.fn() },
    on: vi.fn(),
    kill: vi.fn(),
  };
}

function fakePty() {
  return {
    pid: 2,
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    onData: vi.fn(),
    onExit: vi.fn(),
  };
}

function setenvPairs(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--setenv") {
      out[args[i + 1]] = args[i + 2];
      i += 2;
    }
  }
  return out;
}

beforeEach(() => {
  spawnMock.mockReset().mockImplementation(() => fakeChild());
  ptySpawnMock.mockReset().mockImplementation(() => fakePty());
  vi.stubEnv("FAKE_PROVIDER_API_KEY", "should-not-leak");
  vi.stubEnv("OPENCLAW_STATE_DIR", "/tmp/openclawmu-pty-test-state");
});

describe("bwrap PTY environment", () => {
  for (const [name, run, getCall] of [
    [
      "script fallback",
      (env: Record<string, string>) => spawnBwrapPty({ tenantId: "acme", env }),
      () => spawnMock.mock.calls[0] as [string, string[], { env: Record<string, string> }],
    ],
    [
      "node-pty",
      (env: Record<string, string>) => spawnBwrapPtyWithNodePty({ tenantId: "acme", env }),
      () => ptySpawnMock.mock.calls[0] as [string, string[], { env: Record<string, string> }],
    ],
  ] as const) {
    it(`${name}: host process gets neither the gateway env nor caller env`, async () => {
      await run({ LANG: "C.UTF-8", LD_PRELOAD: "/tmp/x.so" });
      const [, args, options] = getCall();
      expect(options.env.FAKE_PROVIDER_API_KEY).toBeUndefined();
      expect(options.env.LD_PRELOAD).toBeUndefined();
      expect(options.env.LANG).toBeUndefined();
      expect(
        Object.keys(options.env).every((k) =>
          ["PATH", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"].includes(k),
        ),
      ).toBe(true);
      expect(args).toContain("--clearenv");
      const sandboxEnv = setenvPairs(args);
      expect(sandboxEnv.LANG).toBe("C.UTF-8");
      expect(sandboxEnv.FAKE_PROVIDER_API_KEY).toBeUndefined();
    });
  }
});
