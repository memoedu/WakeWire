import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Scans, immediate sends and promotion share one writer across processes. */
export function commandLock(configFile: string): () => void {
  const file = path.join(path.dirname(configFile), "command-run.lock");
  const owner = crypto.randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = fs.openSync(file, "wx", 0o600);
      fs.writeFileSync(handle, JSON.stringify({ pid: process.pid, owner }));
      fs.closeSync(handle);
      return () => {
        const current = JSON.parse(fs.readFileSync(file, "utf8")) as { owner?: string };
        if (current.owner === owner) fs.unlinkSync(file);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let prior: { pid: number };
      try {
        prior = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException).code === "ENOENT") continue;
        if (readError instanceof SyntaxError)
          throw new Error("command-run-busy: 正在核对命令分发锁的所有者");
        throw readError;
      }
      try {
        process.kill(prior.pid, 0);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
        fs.unlinkSync(file);
        continue;
      }
      throw new Error("command-run-busy: 命令分发正在运行，请等待原回执");
    }
  }
  throw new Error("command-run-busy: 命令分发锁尚未释放");
}

/** A scheduled scan has no polling loop of its own to retry a busy writer. */
export async function waitForCommandLock(configFile: string, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return commandLock(configFile);
    } catch (error) {
      const remaining = deadline - Date.now();
      if (
        !(error instanceof Error) ||
        !error.message.startsWith("command-run-busy:") ||
        remaining <= 0
      )
        throw error;
      await delay(Math.min(500, remaining));
    }
  }
}
