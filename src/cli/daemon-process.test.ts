import { describe, expect, it, vi } from "vitest";
import { daemonProcessAlive } from "./daemon-process.js";

describe("daemon process identity", () => {
  it("recognizes the live process and rejects unsafe signal targets", () => {
    const startedAt = new Date().toISOString();
    expect(daemonProcessAlive({ pid: process.pid, startedAt })).toBe(true);
    for (const pid of [-1, 0, 1.5, Number.NaN]) {
      expect(() => daemonProcessAlive({ pid, startedAt })).toThrow("Invalid daemon PID");
    }
  });

  it.runIf(process.platform === "darwin")(
    "rejects a live PID reused after the state was written",
    () => {
      expect(daemonProcessAlive({ pid: process.pid, startedAt: new Date(0).toISOString() })).toBe(
        false,
      );
    },
  );

  it.runIf(process.platform === "darwin")(
    "checks reused PIDs even if signal access is denied",
    () => {
      const kill = vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error("denied"), { code: "EPERM" });
      });
      try {
        expect(daemonProcessAlive({ pid: process.pid, startedAt: new Date(0).toISOString() })).toBe(
          false,
        );
      } finally {
        kill.mockRestore();
      }
    },
  );

  it.runIf(process.platform === "darwin")("does not act on an unverifiable timestamp", () => {
    expect(() => daemonProcessAlive({ pid: process.pid, startedAt: "invalid" })).toThrow("verify");
  });
});
