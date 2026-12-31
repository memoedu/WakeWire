import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { apiFetch } from "../client.js";
import type { Route } from "../core/route.js";
import { VERSION } from "../version.js";
import { NativeProjectRegistry } from "./native-project.js";
import {
  acknowledgeBatch,
  CommandBatchSchema,
  maintenanceBatch,
  verifyFrozenCommand,
} from "./remnote-command-batch.js";
import { commandLock, waitForCommandLock } from "./remnote-command-lock.js";
import {
  type CommandSource,
  CommandSourceSchema,
  discoverSources,
  ensureCommandBuckets,
  ensureStartedBucket,
  findLegacyReceipt,
  type MaintenanceDocuments,
  MaintenanceDocumentsSchema,
  promoteOvernight,
  scanCommandSource,
  verifyCommandSource,
} from "./remnote-command-sources.js";
import {
  acceptedCommand,
  acknowledgeStarted,
  ensureQueued,
  type RemNode,
  type RemNoteReader,
  type RemPage,
  type TodoDispatcher,
  type TodoReceipt,
  type TodoTask,
} from "./remnote-todo.js";

const commandConfigShape = z.object({
  documentRemId: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
  expectedKbId: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
  maintenanceOnly: z.boolean().optional(),
  cwd: z.string().min(1),
  mcpUrl: z.string().url(),
  mcpBearerTokenFile: z.string().optional(),
  wakewireHome: z.string().min(1),
  provider: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/),
  sourceId: z.string().optional(),
  routeId: z.string().optional(),
  appProjectId: z.string().optional(),
  appOwnerThreadId: z.string().optional(),
  waitMinutes: z.number().int().min(1).max(1380).default(1320),
  maintenanceConfigFile: z.string().optional(),
  maintenanceDocumentsFile: z.string().optional(),
  pendingRepairModule: z.string().optional(),
  pendingRepairConfig: z.string().optional(),
  desktopDispatch: z
    .object({
      module: z.string(),
      bridgeConfigFile: z.string(),
      sourceHost: z.enum(["local", "mac"]).optional(),
    })
    .optional(),
  legacyReceipts: CommandSourceSchema.shape.legacyReceipts,
});
export const ConfigSchema = commandConfigShape.refine(
  (config) =>
    config.maintenanceOnly
      ? !config.documentRemId && !!config.maintenanceDocumentsFile && !!config.expectedKbId
      : !!config.documentRemId,
  "Set a one-off document or bind an exact maintenance-only knowledge base",
);
type Config = z.infer<typeof ConfigSchema>;

export async function commandSources(
  config: Config,
  remnote?: RemNoteReader,
): Promise<{
  sources: CommandSource[];
  maintenance?: MaintenanceDocuments;
}> {
  const ordinary = config.maintenanceOnly
    ? []
    : [
        CommandSourceSchema.parse({
          documentRemId: config.documentRemId,
          title: "一次性命令",
          legacyReceipts: config.legacyReceipts,
        }),
      ];
  if (!config.maintenanceDocumentsFile) return { sources: ordinary };
  if (!path.isAbsolute(config.maintenanceDocumentsFile))
    throw new Error("maintenance documents path must be absolute");
  const maintenance = MaintenanceDocumentsSchema.parse(
    JSON.parse(fs.readFileSync(config.maintenanceDocumentsFile, "utf8")),
  );
  if (
    maintenance.rootRemId === config.documentRemId ||
    maintenance.documents.some((s) => s.documentRemId === config.documentRemId)
  )
    throw new Error("ordinary and maintenance command sources overlap");
  return {
    sources: [
      ...ordinary,
      ...(remnote ? await discoverSources(remnote, maintenance) : maintenance.documents),
    ],
    maintenance,
  };
}

const NodeSchema = z.object({
  remId: z.string().min(1),
  title: z.string(),
  headline: z.string().optional(),
  parentRemId: z.string().optional(),
  inlineRefs: z.array(z.object({ targetRemId: z.string(), text: z.string() })).optional(),
  media: z.array(z.unknown()).optional(),
  remType: z.string().optional(),
});

const readBridgeInterruption =
  /^(?:Request timeout: (?:list_children|read_note|get_status)|Connection lost|Plugin connection changed before dispatch|RemNote plugin not connected\. Please ensure the plugin is installed and running\.)$/;

// A fixed category lets queue readers isolate malformed metadata without disclosing the link.
export class UnsafeLinkReadError extends Error {}

function unwrap(result: unknown, read: boolean): unknown {
  const value = result as {
    isError?: boolean;
    structuredContent?: unknown;
    content?: Array<{ type: string; text?: string }>;
  };
  const text = value.content?.find((item) => item.type === "text")?.text;
  if (value.isError) {
    const message = read && text?.startsWith("Error: ") ? text.slice(7).trim() : "";
    if (message === "Unsafe link")
      throw new UnsafeLinkReadError("RemNote MCP rejected an unsafe link");
    throw new Error(readBridgeInterruption.test(message) ? message : "RemNote MCP request failed");
  }
  if (value.structuredContent) return value.structuredContent;
  if (!text) throw new Error("RemNote MCP returned no structured result");
  return JSON.parse(text);
}

export class RemNoteMcp implements RemNoteReader {
  private readonly client = new Client({ name: "wakewire-remnote-todo", version: VERSION });
  async connect(url: string, expectedKbId?: string, tokenFile?: string): Promise<void> {
    const parsed = new URL(url);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
      throw new Error("RemNote workflow requires a local MCP endpoint");
    }
    // SDK 1.x declares sessionId differently in its class and Transport interface.
    if (tokenFile && !path.isAbsolute(tokenFile))
      throw new Error("MCP token path must be absolute");
    const token = tokenFile ? fs.readFileSync(tokenFile, "utf8").trim() : undefined;
    await this.client.connect(
      new StreamableHTTPClientTransport(
        parsed,
        token
          ? {
              requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: "error" },
            }
          : undefined,
      ) as Transport,
    );
    const status = (await this.call("remnote_status", {})) as {
      connected?: boolean;
      acceptWriteOperations?: boolean;
      knowledgeBaseId?: string;
    };
    if (!status.connected || !status.acceptWriteOperations) {
      throw new Error("RemNote bridge is disconnected or write operations are disabled");
    }
    if (expectedKbId && status.knowledgeBaseId !== expectedKbId) {
      throw new Error("RemNote command source knowledge base differs");
    }
  }
  async verifyIdleKnowledgeBase(expectedKbId: string) {
    const status = z
      .object({
        connected: z.boolean(),
        kbId: z.string(),
        busy: z.boolean(),
        kbWriteGuard: z.object({ expectedKbId: z.string(), writesAllowed: z.boolean() }),
      })
      .parse(await this.call("bulk_import_status", {}));
    if (
      !status.connected ||
      status.kbId !== expectedKbId ||
      status.busy ||
      status.kbWriteGuard.expectedKbId !== expectedKbId ||
      !status.kbWriteGuard.writesAllowed
    )
      throw new Error("排队处理等待原知识库的导入与写入状态就绪");
  }
  async close(): Promise<void> {
    await this.client.close();
  }
  protected async call(name: string, args: Record<string, unknown>, raw = false): Promise<unknown> {
    const read = [
      "remnote_list_children",
      "remnote_read_note",
      "remnote_status",
      "bulk_import_status",
      "remnote_get_media",
    ].includes(name);
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.client.callTool({ name, arguments: args }, undefined, {
          timeout: 60_000,
        });
        const metadata = unwrap(result, read);
        return raw ? result : metadata;
      } catch (error) {
        const message = error instanceof Error ? error.message : "MCP request failed";
        if (
          read &&
          attempt < 2 &&
          (readBridgeInterruption.test(message) ||
            /fetch failed|ECONNRESET|socket hang up|request timed out/i.test(message))
        ) {
          await delay(250 * (attempt + 1));
          continue;
        }
        const id = args.remId ?? args.parentRemId;
        const context = typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id) ? ` (${id})` : "";
        throw new Error(`${name}${context}: ${message}`, { cause: error });
      }
    }
  }
  async children(parentRemId: string, cursor?: string): Promise<RemPage> {
    return z
      .object({
        children: z.array(NodeSchema),
        hasMore: z.boolean().optional(),
        nextCursor: z.string().optional(),
      })
      .parse(
        await this.call("remnote_list_children", {
          parentRemId,
          limit: 150,
          view: "full",
          ...(cursor ? { cursor } : {}),
        }),
      );
  }
  async read(remId: string): Promise<RemNode> {
    return NodeSchema.parse(
      await this.call("remnote_read_note", {
        remId,
        depth: 0,
        contentMode: "none",
        view: "full",
        includeMediaMetadata: true,
      }),
    );
  }
  async updateTitle(remId: string, title: string): Promise<void> {
    await this.call("remnote_update_note", { remId, title });
  }
  async create(parentRemId: string, title: string): Promise<string> {
    const result = z
      .object({ remIds: z.array(z.string()).min(1) })
      .parse(
        await this.call("remnote_create_note", { parentId: parentRemId, title: title || " " }),
      );
    if (result.remIds.length !== 1) throw new Error("expected a single empty node");
    const id = result.remIds[0] as string;
    if (title === "") await this.updateTitle(id, "");
    return id;
  }
  async move(
    remId: string,
    parentRemId: string,
    oldParentRemId: string,
    position: "last" | "before" | "after" = "last",
    siblingRemId?: string,
  ): Promise<void> {
    await this.call("remnote_move_note", {
      remId,
      newParentRemId: parentRemId,
      expectedOldParentRemId: oldParentRemId,
      position,
      dryRun: false,
      ...(siblingRemId ? { siblingRemId } : {}),
    });
  }
}

async function api<T>(endpoint: string, body?: unknown, method = "POST"): Promise<T> {
  const result = await apiFetch<T>(endpoint, body === undefined ? {} : { method, body });
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`WakeWire API ${endpoint.split("?")[0]} returned HTTP ${result.status}`);
  }
  return result.body;
}

async function verifyDaemon(requireSink = true): Promise<void> {
  const health = await api<{ version: string; adapter: { name: string; codexReachable: boolean } }>(
    "/api/health",
  );
  if (health.version !== VERSION)
    throw new Error("WakeWire installed client and running daemon versions differ");
  if (
    requireSink &&
    (health.adapter.name !== "codex-app-server" || !health.adapter.codexReachable)
  ) {
    throw new Error("RemNote workflow requires a reachable codex-app-server sink");
  }
}

async function setup(config: Config, configFile: string): Promise<void> {
  if (config.desktopDispatch) throw new Error("已使用桌面原生发送，旧 WakeWire 路由只用于核对历史");
  await verifyDaemon();
  if (config.appProjectId) {
    const registry = new NativeProjectRegistry(undefined, config.appOwnerThreadId);
    try {
      await registry.verifyProject(config.appProjectId, config.cwd);
    } finally {
      await registry.close();
    }
  }
  const routeInput = {
    name: config.provider,
    source: "webhook",
    match: { provider: config.provider, events: ["local.prompt"] },
    target: {
      type: "new-thread",
      cwd: config.cwd,
      worktree: false,
      promptMode: "verbatim",
      maxConcurrent: 4,
      ...(config.appProjectId
        ? {
            appProjectId: config.appProjectId,
            appOwnerThreadId: config.appOwnerThreadId,
            projectPlacement: "after-turn",
          }
        : {}),
    },
    sandbox: "user-config",
    enabled: true,
  };
  const existing = (await api<{ routes: Route[] }>("/api/routes")).routes.filter(
    (route) => route.name === config.provider,
  );
  if (existing.length > 1) throw new Error("duplicate workflow routes need review");
  let route = existing[0];
  if (route) {
    if (
      (config.routeId && config.routeId !== route.id) ||
      route.source !== "webhook" ||
      route.target.type !== "new-thread" ||
      route.target.cwd !== config.cwd ||
      route.target.worktree
    ) {
      throw new Error("existing route identity or workspace differs; no overwrite performed");
    }
    route = (await api<{ route: Route }>(`/api/routes/${route.id}`, routeInput, "PUT")).route;
  } else {
    route = (await api<{ route: Route }>("/api/routes", routeInput)).route;
  }
  if (config.sourceId) await api(`/api/sources/${config.sourceId}/toggle`, { enabled: false });
  fs.writeFileSync(configFile, `${JSON.stringify({ ...config, routeId: route.id }, null, 2)}\n`, {
    mode: 0o600,
  });
  console.log(
    JSON.stringify({
      configured: true,
      routeId: route.id,
      promptMode: "verbatim",
      dispatched: 0,
    }),
  );
}

type DispatchOptions = {
  sendOptions?: { model: string; effort: string; deliveryMode: string };
  resumeOnly?: boolean;
  queueOnly?: boolean;
  openDesktop?: () => CommandDispatcher;
};
type CommandDispatcher = TodoDispatcher & {
  pending?(documentRemId: string): Promise<Array<{ task: TodoTask; receipt: TodoReceipt }>>;
  advance?(id: string): Promise<void>;
  acknowledge?(id: string): Promise<void>;
  queueBlock?(documentRemId: string, sourceDeliveryId: string): Promise<string | undefined>;
  close?(): Promise<void>;
};

async function createDispatcher(
  config: Config,
  options: DispatchOptions = {},
): Promise<CommandDispatcher> {
  const routeId = config.routeId;
  if (!routeId && options.queueOnly && options.openDesktop) return options.openDesktop();
  if (!routeId) throw new Error("run setup before scanning");
  const route = (await api<{ routes: Route[] }>("/api/routes")).routes.find(
    (candidate) => candidate.id === routeId,
  );
  if (
    !route ||
    (!route.enabled && !config.desktopDispatch) ||
    route.target.type !== "new-thread" ||
    route.target.worktree ||
    route.target.cwd !== config.cwd ||
    route.sandbox !== "user-config" ||
    route.target.promptMode !== "verbatim" ||
    route.target.maxConcurrent !== 4 ||
    route.target.appProjectId !== config.appProjectId ||
    route.target.appOwnerThreadId !== config.appOwnerThreadId ||
    (config.appProjectId && route.target.projectPlacement !== "after-turn") ||
    route.promptTemplate !== null
  ) {
    throw new Error("workflow route was disabled or changed; refusing to dispatch");
  }
  const legacy: TodoDispatcher = {
    async receipt(sourceDeliveryId) {
      const query = new URLSearchParams({ routeId, sourceDeliveryId, limit: "1" });
      const result = await api<{ deliveries: TodoReceipt[] }>(`/api/deliveries?${query}`);
      return result.deliveries[0] ?? null;
    },
    async enqueue(task) {
      await api(`/api/routes/${routeId}/prompts`, {
        sourceDeliveryId: task.sourceDeliveryId,
        prompt: task.prompt,
        ...(task.commandBatch ? { commandBatch: task.commandBatch } : {}),
        ...(task.developerInstructions
          ? { developerInstructions: task.developerInstructions }
          : {}),
      });
    },
  };
  if (!config.desktopDispatch) return legacy;
  const { module, bridgeConfigFile } = config.desktopDispatch;
  if (!path.isAbsolute(module) || !path.isAbsolute(bridgeConfigFile))
    throw new Error("desktop command dispatcher requires absolute local bindings");
  const adapter = await import(pathToFileURL(module).href);
  const desktop: CommandDispatcher =
    options.openDesktop?.() ??
    adapter.createDesktopDispatcher({
      bridgeConfigFile,
      workspace: config.cwd,
      projectId: config.appProjectId,
      sendOptions: options.sendOptions,
      sourceHost: config.desktopDispatch.sourceHost,
    });
  return {
    ...desktop,
    async receipt(id) {
      return (await legacy.receipt(id)) ?? desktop.receipt(id);
    },
    async advance(id) {
      if (!(await legacy.receipt(id))) await desktop.advance?.(id);
    },
  };
}

interface RunReport {
  status?: string;
  summary?: string;
  startedAt: string;
  finishedAt?: string;
  scanned: number;
  markedTasks: number;
  prepared: Array<{ remId: string; promptSha256: string; characters: number }>;
  acknowledged: Array<
    { remId: string } & ({ threadId: string; turnId: string } | { piRunId: string })
  >;
  pending: string[];
  queueWait?: string;
  errors: Array<{ remId?: string; message: string }>;
  documents: Array<{ documentRemId: string; title: string; markedTasks: number }>;
  suppressedLegacy: Array<{ remId: string; deliveryId: string }>;
}

export function pendingRepairDisposition(
  ids: string[],
  readiness: {
    ready: boolean;
    readyIds?: string[];
    blocked?: Array<{ remId: string; message: string }>;
    error?: string;
  },
): { waiting: string[]; errors: Array<{ remId: string; message: string }> } {
  const ready = new Set(readiness.readyIds ?? (readiness.ready ? ids : []));
  const waitingIds = new Set(ids.filter((id) => !ready.has(id)));
  // Readiness is reported for individual members, but the command is sent as a batch.
  const message = readiness.error;
  return {
    waiting: waitingIds.size ? ids : [],
    errors:
      readiness.blocked?.filter(({ remId }) => waitingIds.has(remId)) ??
      (message ? [...waitingIds].map((remId) => ({ remId, message })) : []),
  };
}

export async function run(
  config: Config,
  configFile: string,
  dryRun = false,
  documentRemId?: string,
  pendingOnly = false,
  onlyRemIds?: string[],
  options: DispatchOptions = {},
): Promise<RunReport> {
  const release = dryRun
    ? () => {}
    : documentRemId
      ? commandLock(configFile)
      : await waitForCommandLock(configFile);
  try {
    return await runUnlocked(
      config,
      configFile,
      dryRun,
      documentRemId,
      pendingOnly,
      onlyRemIds,
      options,
    );
  } finally {
    release();
  }
}

async function runUnlocked(
  config: Config,
  configFile: string,
  dryRun: boolean,
  documentRemId?: string,
  pendingOnly = false,
  onlyRemIds?: string[],
  options: DispatchOptions = {},
): Promise<RunReport> {
  const selected = onlyRemIds ? new Set(onlyRemIds) : undefined;
  const report: RunReport = {
    startedAt: new Date().toISOString(),
    scanned: 0,
    markedTasks: 0,
    prepared: [],
    acknowledged: [],
    pending: [],
    errors: [],
    documents: [],
    suppressedLegacy: [],
  };
  const reportFile = path.join(
    path.dirname(configFile),
    dryRun
      ? options.queueOnly
        ? `last-queue-scan-${documentRemId}.json`
        : "last-scan.json"
      : options.queueOnly
        ? `last-queue-run-${documentRemId}.json`
        : options.resumeOnly && documentRemId
          ? `last-resumed-${documentRemId}.json`
          : documentRemId
            ? `last-immediate-${documentRemId}.json`
            : "last-run.json",
  );
  const save = () =>
    fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  const remnote = new RemNoteMcp();
  let openedDispatcher: CommandDispatcher | undefined;
  try {
    if (
      options.queueOnly &&
      (!documentRemId ||
        !config.expectedKbId ||
        !config.desktopDispatch ||
        !options.openDesktop ||
        pendingOnly ||
        onlyRemIds ||
        options.resumeOnly)
    )
      throw new Error("排队处理须绑定精确 Document、知识库和本机桌面分发器");
    if (!options.queueOnly || config.routeId) await verifyDaemon(!config.desktopDispatch);
    await remnote.connect(config.mcpUrl, config.expectedKbId, config.mcpBearerTokenFile);
    if (options.queueOnly && config.expectedKbId)
      await remnote.verifyIdleKnowledgeBase(config.expectedKbId);
    const dispatcher = await createDispatcher(config, options);
    openedDispatcher = dispatcher;
    const excluded = new Set<string>();
    const { sources, maintenance } = await commandSources(config, remnote);
    if (options.queueOnly && !sources.some((source) => source.documentRemId === documentRemId))
      throw new Error("排队处理 Document 不在绑定目录内");
    for (const source of sources) excluded.add(source.documentRemId);
    if (maintenance) excluded.add(maintenance.rootRemId);
    if (config.maintenanceConfigFile && !maintenance) {
      const { MaintenanceConfigSchema } = await import("./maintenance-types.js");
      const maintenance = MaintenanceConfigSchema.parse(
        JSON.parse(fs.readFileSync(config.maintenanceConfigFile, "utf8")),
      );
      for (const binding of maintenance.bindings) excluded.add(binding.documentRemId);
    }
    const tasks: TodoTask[] = [];
    for (const source of sources) {
      if (documentRemId && source.documentRemId !== documentRemId) continue;
      try {
        const frozen = new Set<string>();
        await verifyCommandSource(
          remnote,
          source,
          source.documentRemId !== config.documentRemId ? maintenance?.rootRemId : undefined,
        );
        if (
          source.context ||
          source.scope ||
          config.pendingRepairModule ||
          config.desktopDispatch
        ) {
          const query = new URLSearchParams({ documentRemId: source.documentRemId });
          const prior = !config.routeId
            ? []
            : (
                await api<{
                  deliveries: Array<
                    TodoReceipt & {
                      sourceDeliveryId: string;
                      renderedPrompt: string;
                      event: { payload: Record<string, unknown> };
                    }
                  >;
                }>(`/api/routes/${config.routeId}/command-batches?${query}`)
              ).deliveries;
          const desktop = (await dispatcher.pending?.(source.documentRemId)) ?? [];
          const resumed = prior
            .map<TodoTask>((delivery) => {
              const batch = CommandBatchSchema.parse(delivery.event.payload.commandBatch);
              return {
                ...(batch.members[0] as TodoTask),
                sourceDeliveryId: delivery.sourceDeliveryId,
                prompt: delivery.renderedPrompt,
                commandBatch: batch,
              };
            })
            .concat(desktop.map(({ task }) => task))
            .filter((task) => (task.trigger === "queued") === Boolean(options.queueOnly));
          if (resumed.length) {
            for (const task of resumed) {
              for (const member of task.commandBatch?.members ?? [task]) {
                if (frozen.has(member.taskRemId))
                  throw new Error("overlapping pending receipts; review original batches");
                frozen.add(member.taskRemId);
              }
            }
            const matching = resumed.filter(
              (task) =>
                !selected ||
                (task.commandBatch?.members ?? [task]).some((member) =>
                  selected.has(member.taskRemId),
                ),
            );
            tasks.push(...matching);
          }
        }
        if (
          options.resumeOnly ||
          (pendingOnly && selected?.size && [...selected].every((id) => frozen.has(id)))
        )
          continue;
        if (options.queueOnly) {
          if (frozen.size) continue;
          const scan = await scanCommandSource(remnote, source, excluded, undefined, true);
          report.scanned += scan.nodeCount;
          report.markedTasks += scan.tasks.length;
          report.documents.push({
            documentRemId: source.documentRemId,
            title: source.title,
            markedTasks: scan.tasks.length,
          });
          const head = maintenanceBatch(scan.tasks);
          if (!head) continue;
          if (!dispatcher.queueBlock) throw new Error("排队完成状态不可回读");
          const waiting = dryRun
            ? undefined
            : await dispatcher.queueBlock(source.documentRemId, head.sourceDeliveryId);
          if (waiting) {
            report.queueWait = waiting;
            report.pending.push(head.taskRemId);
          } else tasks.push(head);
          continue;
        }
        if (!dryRun) await ensureCommandBuckets(remnote, source.documentRemId);
        const scan = await scanCommandSource(
          remnote,
          source,
          excluded,
          (scanned) =>
            console.log(JSON.stringify({ documentRemId: source.documentRemId, scanned })),
          false,
          pendingOnly,
        );
        const pendingGroups = scan.pendingGroups.filter(
          (group) => !selected || group.some((task) => selected.has(task.taskRemId)),
        );
        const pendingItems = pendingGroups.flat();
        const candidates = [
          ...pendingItems,
          ...scan.tasks.filter(
            (task) => task.trigger !== "pending" && (!selected || selected.has(task.taskRemId)),
          ),
        ];
        let reservedIds: string[] = [];
        if (config.pendingRepairModule && config.pendingRepairConfig) {
          const { reserved } = await import(pathToFileURL(config.pendingRepairModule).href);
          reservedIds = await reserved({
            configFile: config.pendingRepairConfig,
            remIds: pendingItems.map((t) => t.taskRemId),
          });
        }
        report.scanned += scan.nodeCount;
        report.markedTasks += scan.tasks.length;
        report.documents.push({
          documentRemId: source.documentRemId,
          title: source.title,
          markedTasks: scan.tasks.length,
        });
        report.errors.push(
          ...scan.conflicts.map((remId) => ({
            remId,
            message: "overlapping parent/child % markers; left unchanged",
          })),
        );
        const eligible: TodoTask[] = [];
        for (const task of candidates) {
          if (pendingOnly && task.trigger !== "pending") continue;
          if (frozen.has(task.taskRemId) || reservedIds.includes(task.taskRemId)) continue;
          const legacy = await findLegacyReceipt(
            source,
            task.taskRemId,
            async (routeId, sourceDeliveryId) => {
              const query = new URLSearchParams({
                routeId,
                sourceDeliveryId,
                limit: "1",
              });
              return (await api<{ deliveries: TodoReceipt[] }>(`/api/deliveries?${query}`))
                .deliveries[0];
            },
          );
          if (legacy)
            report.suppressedLegacy.push({ remId: task.taskRemId, deliveryId: legacy.id });
          else eligible.push(task);
        }
        if (pendingItems.length) {
          const ids = new Set(eligible.map((task) => task.taskRemId));
          const groups = pendingGroups.filter((group) => {
            if (group.every((task) => ids.has(task.taskRemId))) return true;
            for (const task of group)
              if (ids.has(task.taskRemId)) report.pending.push(task.taskRemId);
            return false;
          });
          const repairIds = groups.flat().map((task) => task.taskRemId);
          let readiness: Parameters<typeof pendingRepairDisposition>[1] | undefined;
          if (!dryRun && repairIds.length) {
            if (!config.pendingRepairModule || !config.pendingRepairConfig)
              throw new Error("pending repair adapter is not configured");
            const { ready } = await import(pathToFileURL(config.pendingRepairModule).href);
            readiness = await ready({ configFile: config.pendingRepairConfig, remIds: repairIds });
          }
          for (const group of groups) {
            if (readiness) {
              const { waiting, errors } = pendingRepairDisposition(
                group.map((task) => task.taskRemId),
                readiness,
              );
              report.pending.push(...waiting);
              report.errors.push(...errors);
              if (waiting.length) continue;
            }
            const batch = maintenanceBatch(group, true);
            if (batch) tasks.push(batch);
          }
        } else if (frozen.size) {
        } else if (source.context || source.scope) {
          const batch = maintenanceBatch(eligible);
          if (batch) tasks.push(batch);
        } else tasks.push(...eligible);
      } catch (error) {
        report.errors.push({
          remId: source.documentRemId,
          message: error instanceof Error ? error.message : "command source failed",
        });
      }
    }
    report.prepared = tasks.map((task) => ({
      remId: task.taskRemId,
      promptSha256: crypto.createHash("sha256").update(task.prompt).digest("hex"),
      characters: task.prompt.length,
    }));
    const awaitingRepair = [...report.pending];
    const pending = new Map((dryRun ? [] : tasks).map((task) => [task.taskRemId, task]));
    for (const task of dryRun ? [] : tasks) {
      try {
        if (
          (task.commandBatch?.contiguous || task.trigger === "queued") &&
          !(await dispatcher.receipt(task.sourceDeliveryId))
        )
          await verifyFrozenCommand(remnote, task);
        await ensureQueued(dispatcher, task);
      } catch (error) {
        report.errors.push({
          remId: task.taskRemId,
          message: error instanceof Error ? error.message : "命令排队失败",
        });
        pending.delete(task.taskRemId);
      }
    }
    const singlePass = Boolean(options.queueOnly || config.desktopDispatch);
    const deadline = singlePass ? Infinity : Date.now() + config.waitMinutes * 60_000;
    let lastProgress = 0;
    while (pending.size && Date.now() < deadline) {
      for (const [remId, task] of pending) {
        let receipt = await dispatcher.receipt(task.sourceDeliveryId);
        if (dispatcher.advance && receipt?.id.startsWith("desktop-command:")) {
          try {
            if (!receipt.dispatchStarted && receipt.status === "queued")
              await verifyFrozenCommand(remnote, task);
            await dispatcher.advance(task.sourceDeliveryId);
            receipt = await dispatcher.receipt(task.sourceDeliveryId);
          } catch (error) {
            report.errors.push({
              remId,
              message: error instanceof Error ? error.message : "桌面命令核验未完成",
            });
            pending.delete(remId);
            continue;
          }
        }
        const accepted = acceptedCommand(receipt);
        if (receipt && accepted) {
          try {
            if (task.commandBatch) {
              await acknowledgeBatch(remnote, task.commandBatch, receipt);
              if (receipt.id.startsWith("desktop-command:"))
                await dispatcher.acknowledge?.(receipt.id);
              else await api(`/api/deliveries/${receipt.id}/command-batch/acknowledge`, {});
              for (const member of task.commandBatch.members)
                report.acknowledged.push({
                  remId: member.taskRemId,
                  ...accepted,
                });
            } else {
              await ensureStartedBucket(remnote, task);
              const status = await acknowledgeStarted(remnote, task, receipt);
              if (status === "changed")
                throw new Error("source title changed after scan; left unchanged");
              if (receipt.id.startsWith("desktop-command:"))
                await dispatcher.acknowledge?.(receipt.id);
              report.acknowledged.push({
                remId,
                ...accepted,
              });
            }
          } catch (error) {
            report.errors.push({
              remId,
              message: error instanceof Error ? error.message : "marker update failed",
            });
          }
          pending.delete(remId);
        } else if (receipt?.status === "failed" || receipt?.status === "coalesced") {
          report.errors.push({
            remId,
            message: receipt.detail ?? `投递状态 ${receipt.status}，请核对原回执 ${receipt.id}`,
          });
          pending.delete(remId);
        } else {
          // File in source order, waiting only for acceptance, never turn completion.
          if (!config.desktopDispatch) break;
        }
      }
      report.pending = [...awaitingRepair, ...pending.keys()];
      save();
      if (!options.queueOnly && Date.now() - lastProgress > 60_000) {
        console.log(
          JSON.stringify({
            acknowledged: report.acknowledged.length,
            pending: pending.size,
            errors: report.errors.length,
          }),
        );
        lastProgress = Date.now();
      }
      if (singlePass) break;
      if (pending.size) await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
    // A desktop receipt may arrive after this process's wait window. Preserve
    // those batches for normal receipt recovery without reporting a send failure.
    report.pending = [...awaitingRepair, ...pending.keys()];
  } catch (error) {
    report.errors.push({ message: error instanceof Error ? error.message : "workflow failed" });
  } finally {
    await openedDispatcher?.close?.().catch(() => {});
    await remnote.close().catch(() => {});
    report.finishedAt = new Date().toISOString();
    report.status = report.errors.length || report.pending.length ? "partial" : "completed";
    report.summary = report.errors.length
      ? `发送未完成：${report.errors[0]?.message}`
      : (report.queueWait ??
        (report.pending.length
          ? "部分事项仍在等待修复或发送"
          : report.acknowledged.length
            ? "发送成功"
            : "暂无待发送事项"));
    save();
  }
  if (!options.queueOnly)
    console.log(
      JSON.stringify({
        scanned: report.scanned,
        markedTasks: report.markedTasks,
        acknowledged: report.acknowledged.length,
        pending: report.pending.length,
        errors: report.errors.length,
        reportFile,
      }),
    );
  return report;
}

async function main(): Promise<void> {
  const [command, configFile] = process.argv.slice(2);
  if (
    !configFile ||
    !["setup", "check", "scan", "run", "catalog", "buckets", "promote"].includes(command ?? "")
  ) {
    throw new Error("usage: node remnote-todo-cli.js setup|check|scan|run <absolute-config.json>");
  }
  const config = ConfigSchema.parse(JSON.parse(fs.readFileSync(configFile, "utf8")));
  if (
    !path.isAbsolute(configFile) ||
    !path.isAbsolute(config.cwd) ||
    !path.isAbsolute(config.wakewireHome)
  ) {
    throw new Error("workflow paths must be absolute");
  }
  process.env.WAKEWIRE_HOME = config.wakewireHome;
  if (["catalog", "buckets", "promote"].includes(command ?? "")) {
    const release =
      command === "catalog"
        ? () => {}
        : command === "promote"
          ? await waitForCommandLock(configFile)
          : commandLock(configFile);
    const remnote = new RemNoteMcp();
    try {
      await remnote.connect(config.mcpUrl, config.expectedKbId, config.mcpBearerTokenFile);
      const { sources } = await commandSources(config, remnote);
      const rows = [];
      for (const source of sources)
        rows.push({
          ...source,
          ...(command === "buckets"
            ? { buckets: await ensureCommandBuckets(remnote, source.documentRemId, true) }
            : {}),
          ...(command === "promote"
            ? { moved: await promoteOvernight(remnote, source.documentRemId) }
            : {}),
        });
      const result = {
        action: command,
        finishedAt: new Date().toISOString(),
        sources: rows,
        status: "completed",
        summary: command === "promote" ? "凌晨事项已移入待发送" : "命令目录已核验",
        errors: [],
        pending: [],
      };
      if (command !== "catalog")
        fs.writeFileSync(
          path.join(path.dirname(configFile), `last-${command}.json`),
          JSON.stringify(result, null, 2),
        );
      if (command === "promote")
        fs.writeFileSync(
          path.join(path.dirname(configFile), "last-run.json"),
          JSON.stringify(result, null, 2),
        );
      console.log(JSON.stringify(result));
    } catch (error) {
      const result = {
        action: command,
        status: "failed",
        finishedAt: new Date().toISOString(),
        summary: "命令节点流转未完成，请核对连接与原节点",
        errors: [{ message: error instanceof Error ? error.message : "command action failed" }],
        pending: [],
      };
      if (command !== "catalog")
        fs.writeFileSync(
          path.join(path.dirname(configFile), "last-run.json"),
          JSON.stringify(result, null, 2),
        );
      throw error;
    } finally {
      await remnote.close();
      release();
    }
    return;
  }
  if (command === "setup") return setup(config, configFile);
  if (command === "run" || command === "scan") {
    const report = await run(config, configFile, command === "scan");
    if (report.errors.length) process.exitCode = 1;
    return;
  }
  await verifyDaemon(!config.desktopDispatch);
  if (config.appProjectId) {
    const registry = new NativeProjectRegistry(undefined, config.appOwnerThreadId);
    try {
      await registry.verifyProject(config.appProjectId, config.cwd);
    } finally {
      await registry.close();
    }
  }
  const remnote = new RemNoteMcp();
  try {
    await remnote.connect(config.mcpUrl, config.expectedKbId, config.mcpBearerTokenFile);
    const dispatcher = await createDispatcher(config);
    await dispatcher.close?.();
    const { sources, maintenance } = await commandSources(config, remnote);
    for (const source of sources)
      await verifyCommandSource(
        remnote,
        source,
        source.documentRemId !== config.documentRemId ? maintenance?.rootRemId : undefined,
      );
    console.log(
      JSON.stringify({
        ready: true,
        version: VERSION,
        documents: sources.length,
        scanned: 0,
        dispatched: 0,
      }),
    );
  } finally {
    await remnote.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "RemNote workflow failed");
    process.exitCode = 1;
  });
