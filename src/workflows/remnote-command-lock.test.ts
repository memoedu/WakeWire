import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { commandLock, waitForCommandLock } from "./remnote-command-lock.js";

describe("command writer lock", () => {
  it("serializes independent writers, lets a scheduled scan wait and preserves the owner on timeout", async () => {
    const base =
      process.platform === "win32"
        ? "D:/Artifacts/UnifiedCommandInbox/lock-tests"
        : path.join(os.tmpdir(), "wakewire-command-lock-tests");
    fs.mkdirSync(base, { recursive: true });
    const folder = fs.mkdtempSync(path.join(base, "case-"));
    const config = path.join(folder, "config.json");
    const release = commandLock(config);
    try {
      expect(() => commandLock(config)).toThrow("command-run-busy");
      await expect(waitForCommandLock(config, 10)).rejects.toThrow("command-run-busy");
      expect(() => commandLock(config)).toThrow("command-run-busy");
    } finally {
      release();
    }
    const owner = commandLock(config);
    const pending = waitForCommandLock(config);
    owner();
    const next = await pending;
    next();
    expect(fs.existsSync(path.join(folder, "command-run.lock"))).toBe(false);
  });
});
