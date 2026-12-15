import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnBwrapPty } from "./bwrap-pty.js";

const usable =
  process.platform === "linux" &&
  fs.existsSync("/usr/bin/script") &&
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
    "/usr/bin/true",
  ]).status === 0;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.skipIf(!usable)("spawnBwrapPty (live)", () => {
  it("the tenant shell does not see the gateway environment", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "bwrap-pty-live-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("FAKE_PROVIDER_API_KEY", "should-not-leak");
    const workspaceDir = path.join(stateDir, "ws");
    fs.mkdirSync(workspaceDir, { recursive: true });
    try {
      const handle = await spawnBwrapPty({
        tenantId: "acme",
        shell: "/bin/sh",
        workspaceDir,
        env: { LANG: "C.UTF-8" },
        bwrapConfig: { unshareNet: false, networkIsolation: false },
      });
      let output = "";
      handle.onData((d) => {
        output += d;
      });
      const exited = new Promise<void>((resolve) => handle.onExit(() => resolve()));
      handle.write("env; exit\n");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
      handle.kill("SIGKILL");
      expect(output).not.toContain("FAKE_PROVIDER_API_KEY");
      expect(output).toContain("LANG=C.UTF-8");
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
