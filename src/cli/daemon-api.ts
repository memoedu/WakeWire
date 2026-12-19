import { type ApiResponse, apiFetch, readDaemonState } from "../client.js";

// Bound interactive checks only. Workflow operations have their own lifetimes.
const CLI_TIMEOUT_MS = 15_000;

export async function daemonHealth() {
  const { status, body } = await apiFetch<{ status: string }>("/api/health", {
    signal: AbortSignal.timeout(CLI_TIMEOUT_MS),
  });
  if (status !== 200 || body?.status !== "ok") {
    throw new Error(`Invalid daemon health response (HTTP ${status})`);
  }
  return body;
}

/** Credentials are already saved. Never repeat a restart with an unknown outcome. */
export async function notifySourceRestart(sourceId: string): Promise<void> {
  if (!readDaemonState()) {
    console.log("The source will start with the next `wakewire start`.");
    return;
  }

  const hint = "Credentials saved. Check `wakewire status` before restarting the source.";
  let response: ApiResponse<{ ok: boolean }>;
  try {
    response = await apiFetch(`/api/sources/${encodeURIComponent(sourceId)}/restart`, {
      method: "POST",
      signal: AbortSignal.timeout(CLI_TIMEOUT_MS),
    });
  } catch {
    throw new Error(`Source restart could not be confirmed. ${hint}`);
  }
  if (response.status !== 200 || response.body?.ok !== true) {
    throw new Error(`Source restart not confirmed (HTTP ${response.status}). ${hint}`);
  }
  console.log("Daemon acknowledged the source restart.");
}
