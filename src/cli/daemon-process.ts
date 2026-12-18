import { execFileSync } from "node:child_process";
import type { DaemonState } from "../daemon/daemon.js";

export function daemonProcessAlive({
  pid,
  startedAt,
}: Pick<DaemonState, "pid" | "startedAt">): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid daemon PID");
  try {
    process.kill(pid, 0);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ESRCH") return false;
    // A recycled PID can also belong to a different user.
    if (code !== "EPERM" || process.platform !== "darwin") throw err;
  }
  if (process.platform !== "darwin") return true;

  // launchd may reuse yesterday's PID. The daemon records startedAt after process
  // creation, so a newer process cannot own that record. ps truncates to seconds.
  const start = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
    env: { LC_ALL: "C", TZ: "UTC" },
    encoding: "utf8",
    timeout: 3000,
  });
  const created = Date.parse(`${start.trim()} UTC`);
  const recorded = Date.parse(startedAt);
  if (!Number.isFinite(created) || !Number.isFinite(recorded)) {
    throw new Error("Could not verify daemon process start time");
  }
  return created <= recorded;
}
