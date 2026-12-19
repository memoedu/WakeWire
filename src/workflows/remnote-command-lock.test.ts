import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { commandLock, waitForCommandLock } from "./remnote-command-lock.js";

describe("command writer lock", () => {
  it("serializes independent writers, lets a scheduled scan wait and preserves the owner on timeout", async ({
    onTestFinished,
  }) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "wakewire-lock-"));
    onTestFinished(() => fs.rmSync(folder, { recursive: true, force: true }));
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
