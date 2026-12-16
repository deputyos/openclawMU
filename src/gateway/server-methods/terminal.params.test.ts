import { describe, expect, it } from "vitest";
import { validateTerminalSpawnParams } from "./terminal.js";

describe("terminal.spawn parameter validation", () => {
  it("defaults to /bin/bash with no extra env", () => {
    expect(validateTerminalSpawnParams({})).toEqual({ ok: true, shell: "/bin/bash", env: {} });
  });

  it("accepts allow-listed shells and env keys", () => {
    const res = validateTerminalSpawnParams({
      shell: "/bin/sh",
      env: { TERM: "xterm", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", COLORTERM: "truecolor" },
    });
    expect(res.ok).toBe(true);
  });

  it("rejects shells outside the allow-list", () => {
    for (const shell of ["/tmp/x", "/bin/bash -c id", "python3", 42]) {
      expect(validateTerminalSpawnParams({ shell }).ok).toBe(false);
    }
  });

  it("rejects env keys outside the allow-list", () => {
    for (const key of ["LD_PRELOAD", "LD_LIBRARY_PATH", "PATH", "HOME", "BASH_ENV", "lc_all"]) {
      const res = validateTerminalSpawnParams({ env: { [key]: "x" } });
      expect(res.ok, key).toBe(false);
    }
  });

  it("rejects non-string, oversized or control-character values", () => {
    expect(validateTerminalSpawnParams({ env: { LANG: 1 } }).ok).toBe(false);
    expect(validateTerminalSpawnParams({ env: { LANG: "x".repeat(300) } }).ok).toBe(false);
    expect(validateTerminalSpawnParams({ env: { LANG: "a\nb" } }).ok).toBe(false);
    expect(validateTerminalSpawnParams({ env: ["LANG"] }).ok).toBe(false);
  });
});
