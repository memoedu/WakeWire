import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stateFilePath } from "../paths.js";
import { daemonHealth, notifySourceRestart } from "./daemon-api.js";

describe("interactive daemon requests", () => {
  beforeEach(({ onTestFinished }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "wakewire-cli-"));
    onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
    vi.stubEnv("WAKEWIRE_HOME", home);
    fs.writeFileSync(stateFilePath(), JSON.stringify({ port: 4321, token: "fixture" }));
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("defers a restart when there is no daemon state", async () => {
    fs.unlinkSync(stateFilePath());
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await notifySourceRestart("mail");
    expect(fetch).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("wakewire start"));
  });

  it("reports a confirmed restart only after a successful acknowledgement", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    await notifySourceRestart("mail source");
    expect(fetch).toHaveBeenCalledWith(
      "http://127.0.0.1:4321/api/sources/mail%20source/restart",
      expect.objectContaining({ method: "POST", signal: expect.any(AbortSignal) }),
    );
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("acknowledged"));
  });

  it.each([
    [404, '{"error":"not found"}'],
    [500, '{"ok":true}'],
    [200, '{"ok":false}'],
    [200, "null"],
    [200, "incomplete"],
  ] as const)("does not claim success for HTTP %s and %s", async (status, text) => {
    const fetch = vi.fn().mockResolvedValue(new Response(text, { status }));
    vi.stubGlobal("fetch", fetch);
    await expect(notifySourceRestart("mail")).rejects.toThrow(`HTTP ${status}`);
    expect(console.log).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("leaves an interrupted restart unconfirmed instead of repeating it", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("network unavailable"));
    vi.stubGlobal("fetch", fetch);
    await expect(notifySourceRestart("mail")).rejects.toThrow("Check `wakewire status`");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("applies the deadline while reading a stalled response body", async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    vi.stubGlobal("fetch", async () => ({
      status: 200,
      json: async () => {
        controller.abort(new Error("deadline reached"));
        controller.signal.throwIfAborted();
      },
    }));
    await expect(daemonHealth()).rejects.toThrow("deadline reached");
    expect(timeout).toHaveBeenCalledWith(15_000);
  });

  it("rejects an HTTP failure or malformed health reply and preserves valid details", async () => {
    const health = { status: "ok", queueDepth: 2 };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json(health, { status: 500 }))
        .mockResolvedValueOnce(new Response("not json"))
        .mockResolvedValueOnce(Response.json(health)),
    );
    await expect(daemonHealth()).rejects.toThrow("HTTP 500");
    await expect(daemonHealth()).rejects.toThrow("Invalid daemon health");
    await expect(daemonHealth()).resolves.toEqual(health);
  });
});
