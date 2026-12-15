import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildBwrapArgs, buildBwrapHostEnv, execBwrap } from "./bwrap.js";
import { resolveBwrapConfig } from "./types.bwrap.js";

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

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("buildBwrapArgs environment", () => {
  it("emits --clearenv before every --setenv", () => {
    const args = buildBwrapArgs({
      config: resolveBwrapConfig({ env: { FROM_CONFIG: "1" } }),
      workspaceDir: os.tmpdir(),
      env: { LANG: "C.UTF-8" },
    });
    const clear = args.indexOf("--clearenv");
    expect(clear).toBeGreaterThanOrEqual(0);
    const setenvIdx = args.flatMap((a, i) => (a === "--setenv" ? [i] : []));
    expect(setenvIdx.length).toBeGreaterThan(0);
    expect(setenvIdx.every((i) => i > clear)).toBe(true);
  });

  it("sets defaults, config.env and per-call env inside the sandbox", () => {
    const env = setenvPairs(
      buildBwrapArgs({
        config: resolveBwrapConfig({ env: { FROM_CONFIG: "1" } }),
        workspaceDir: os.tmpdir(),
        env: { LANG: "C.UTF-8" },
      }),
    );
    expect(env).toMatchObject({
      HOME: "/workspace",
      USER: "user",
      TERM: "xterm-256color",
      FROM_CONFIG: "1",
      LANG: "C.UTF-8",
    });
  });

  it("never copies the host environment into the sandbox", () => {
    vi.stubEnv("FAKE_PROVIDER_API_KEY", "should-not-leak");
    const env = setenvPairs(
      buildBwrapArgs({ config: resolveBwrapConfig(), workspaceDir: os.tmpdir() }),
    );
    expect(env.FAKE_PROVIDER_API_KEY).toBeUndefined();
  });

  it("rejects invalid variable names", () => {
    expect(() =>
      buildBwrapArgs({
        config: resolveBwrapConfig(),
        workspaceDir: os.tmpdir(),
        env: { "BAD=NAME": "x" },
      }),
    ).toThrow(/Invalid sandbox environment variable name/);
  });
});

describe("buildBwrapHostEnv", () => {
  it("contains only PATH and the systemd user-session variables", () => {
    const env = buildBwrapHostEnv({
      PATH: "/evil",
      LD_PRELOAD: "/tmp/x.so",
      FAKE_PROVIDER_API_KEY: "k",
      OPENCLAW_GATEWAY_TOKEN: "t",
      XDG_RUNTIME_DIR: "/run/user/1000",
    });
    expect(Object.keys(env).toSorted()).toEqual(["PATH", "XDG_RUNTIME_DIR"]);
    expect(env.PATH).not.toBe("/evil");
  });
});

const bwrapUsable =
  process.platform === "linux" &&
  spawnSync("bwrap", [
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/lib",
    "/lib",
    "--ro-bind-try",
    "/lib64",
    "/lib64",
    "--clearenv",
    "/usr/bin/true",
  ]).status === 0;

describe.skipIf(!bwrapUsable)("execBwrap (live)", () => {
  it("does not expose gateway environment variables to the sandbox", async () => {
    vi.stubEnv("FAKE_PROVIDER_API_KEY", "should-not-leak");
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "bwrap-env-"));
    try {
      const result = await execBwrap({
        workspaceDir,
        command: ["/usr/bin/env"],
        env: { LANG: "C.UTF-8" },
        config: { unshareNet: false, networkIsolation: false },
        allowFailure: true,
      });
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).not.toContain("FAKE_PROVIDER_API_KEY");
      expect(result.stdout).toContain("LANG=C.UTF-8");
      expect(result.stdout).toContain("HOME=/workspace");
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
