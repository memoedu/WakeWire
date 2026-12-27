import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { expect, it, vi } from "vitest";
import { RemNoteMcp } from "./remnote-todo-cli.js";
import { type ArticleRem, type ArticleState, runArticles } from "./remnote-zhihu.js";
import { ArticleRemNoteMcp } from "./remnote-zhihu-cli.js";

it("checks both live library identities, idle status and any pinned guards before date removal", async () => {
  const connect = vi.spyOn(RemNoteMcp.prototype, "connect").mockResolvedValue();
  const root = { remId: "bin", title: "trash", remType: "document" };
  const general = { connected: true, knowledgeBaseId: "kb", acceptWriteOperations: true };
  const bulk = { connected: true, kbId: "kb", busy: false };
  const replies: Record<string, unknown> = {
    remnote_status: general,
    bulk_import_status: bulk,
    remnote_search: { results: [root] },
    remnote_read_note: root,
  };
  class Probe extends ArticleRemNoteMcp {
    protected override async call(name: string) {
      return replies[name];
    }
  }
  try {
    const reader = new Probe();
    await reader.connect("http://localhost/mcp", "kb");
    expect(await reader.dateTrash()).toBe("bin");
    for (const invalid of [
      { kbId: "other" },
      { busy: true },
      { connected: false },
      { kbWriteGuard: { expectedKbId: "kb", writesAllowed: false } },
    ]) {
      replies.bulk_import_status = { ...bulk, ...invalid };
      await expect(reader.dateTrash()).rejects.toThrow();
    }
    const kbWriteGuard = { expectedKbId: "kb", writesAllowed: true };
    replies.bulk_import_status = { ...bulk, kbWriteGuard };
    await expect(reader.dateTrash()).rejects.toThrow("guard_mismatch");
    replies.remnote_status = { ...general, kbWriteGuard };
    expect(await reader.dateTrash()).toBe("bin");
    replies.remnote_status = { ...general, kbWriteGuard, knowledgeBaseId: "other" };
    await expect(reader.dateTrash()).rejects.toThrow();
    replies.remnote_search = { results: [root, root] };
    await expect(reader.dateTrash()).rejects.toThrow("ambiguous");
  } finally {
    connect.mockRestore();
  }
});

it("isolates only a confirmed non-Document link error in queue metadata", async () => {
  const reader = new ArticleRemNoteMcp();
  const connect = vi.spyOn(RemNoteMcp.prototype, "connect").mockResolvedValue();
  let document = false,
    wrongKb = false,
    error = "Unsafe link";
  const call = vi
    .spyOn(Client.prototype, "callTool")
    .mockImplementation(async ({ name, arguments: args }) => {
      const id = String(args?.remId);
      if (name === "remnote_list_children" || id === "bad")
        return { isError: true, content: [{ type: "text", text: `Error: ${error}` }] };
      const ok = (structuredContent: Record<string, unknown>) => ({
        content: [],
        structuredContent,
      });
      if (name === "remnote_status") return ok({ knowledgeBaseId: "kb" });
      if (name === "selective_native_read") {
        const key = (args?.remIds as string[] | undefined)?.[0];
        expect(args?.shallow).toBe(true);
        return ok({
          kbId: wrongKb ? "other" : "kb",
          nodes: [
            {
              id: key,
              parentId: key === "queue" ? null : "queue",
              children: key === "queue" ? ["before", "bad", "after"] : [],
              meta: { document },
              text: [{ i: "m", text: "%%blocked" }],
            },
          ],
        });
      }
      if (name === "remnote_read_note")
        return ok({ remId: id, title: `%${id}`, parentRemId: "queue", remType: "document" });
      throw Error("Unexpected operation");
    });
  try {
    await reader.connect("http://localhost/mcp", "kb");
    const children = await reader.queueChildren("queue");
    expect(children.map((n) => n.remId)).toEqual(["before", "bad", "after"]);
    expect(children[1]).toMatchObject({ title: "", remType: "text" });
    await expect(reader.children("body")).rejects.toThrow("unsafe link");
    reader.columnDocuments = [{ documentRemId: "queue", id: "col", title: "Column" }];
    expect((await reader.queueChildren("queue"))[1]).toMatchObject({
      title: "",
      unreadableMarkedRoot: true,
    });
    document = true;
    await expect(reader.queueChildren("queue")).rejects.toThrow("unsafe link");
    wrongKb = true;
    await expect(reader.queueChildren("queue")).rejects.toThrow();
    error = "Connection refused";
    await expect(reader.queueChildren("queue")).rejects.toThrow("MCP request failed");
  } finally {
    call.mockRestore();
    connect.mockRestore();
  }
});

it("selects exact unique Document titles across MCP pages and rejects duplicates", async () => {
  const reader = new ArticleRemNoteMcp();
  const connect = vi.spyOn(RemNoteMcp.prototype, "connect").mockResolvedValue();
  let duplicate = false;
  const call = vi
    .spyOn(Client.prototype, "callTool")
    .mockImplementation(async ({ name, arguments: args }) => {
      const structuredContent =
        name === "remnote_status"
          ? { knowledgeBaseId: "kb" }
          : args?.cursor
            ? { results: [{ remId: "valid", remType: "document", title: "%Title" }] }
            : {
                results: [
                  { remId: "other", remType: "document", title: "Title extra" },
                  { remId: "wrong", remType: duplicate ? "document" : "concept", title: "Title" },
                ],
                hasMore: true,
                nextCursor: "next",
              };
      return { content: [], structuredContent };
    });
  const publisher = { managedColumns: async () => [{ title: "Title", id: "one" }] };
  try {
    await reader.connect("http://localhost/mcp", "kb");
    await reader.discoverColumns(publisher);
    expect(reader.columnDocuments).toEqual([{ documentRemId: "valid", id: "one", title: "Title" }]);
    duplicate = true;
    await expect(reader.discoverColumns(publisher)).rejects.toThrow("ambiguous");
  } finally {
    call.mockRestore();
    connect.mockRestore();
  }
});
it("retries a transient column search only after checking the same source library", async () => {
  const reader = new ArticleRemNoteMcp();
  const connect = vi.spyOn(RemNoteMcp.prototype, "connect").mockResolvedValue();
  let searches = 0;
  let statusReads = 0;
  const call = vi.spyOn(Client.prototype, "callTool").mockImplementation(async ({ name }) => {
    if (name === "remnote_status") {
      statusReads++;
      return { content: [], structuredContent: { connected: true, knowledgeBaseId: "kb" } };
    }
    if (++searches === 1)
      return { isError: true, content: [{ type: "text", text: "Error: Connection lost" }] };
    return {
      content: [],
      structuredContent: {
        results: [{ remId: "valid", remType: "document", title: "%Title" }],
      },
    };
  });
  try {
    await reader.connect("http://localhost/mcp", "kb");
    await reader.discoverColumns({ managedColumns: async () => [{ title: "Title", id: "one" }] });
    expect(searches).toBe(3);
    expect(statusReads).toBe(2);
    expect(reader.columnDocuments).toEqual([{ documentRemId: "valid", title: "Title", id: "one" }]);
  } finally {
    call.mockRestore();
    connect.mockRestore();
  }
});
it("discovers every tagged column Document, creates missing names once, and resolves unknown creation by readback", async () => {
  const reader = new ArticleRemNoteMcp();
  const connect = vi.spyOn(RemNoteMcp.prototype, "connect").mockResolvedValue();
  const call = vi
    .spyOn(Client.prototype, "callTool")
    .mockImplementation(async ({ name, arguments: args }) => ({
      content: [],
      structuredContent:
        name === "remnote_status"
          ? { knowledgeBaseId: "kb" }
          : {
              results:
                args?.query === "知乎专栏"
                  ? [{ remId: "column-tag", title: "知乎专栏", remType: "concept" }]
                  : [],
            },
    }));
  const tag = { tagRemId: "column-tag", name: "知乎专栏" };
  const taggedNodes: ArticleRem[] = [
    { remId: "one", title: "%New", remType: "document", tags: [tag] },
    { remId: "two", title: "Second", remType: "document", tags: [tag] },
    { remId: "concept", title: "Other", remType: "concept", tags: [tag] },
  ];
  vi.spyOn(reader, "tagged").mockImplementation(async (_id, cursor) =>
    cursor
      ? { results: taggedNodes.slice(1) }
      : { results: taggedNodes.slice(0, 1), hasMore: true, nextCursor: "next" },
  );
  vi.spyOn(reader, "read").mockImplementation(async (id) => {
    const node = taggedNodes.find((item) => item.remId === id);
    if (!node) throw Error("missing");
    return node;
  });
  const state: ArticleState = { receipts: [] };
  let managed: Array<{ id: string; title: string }> = [];
  const createManagedColumn = vi.fn(async (title: string) => {
    expect(state.columnCreations?.[title === "New" ? "one" : "two"]?.status).toBe("submitting");
    if (title === "Second") throw Error("lost result");
    managed = [{ id: "new-column", title }];
    return managed;
  });
  const publisher = { managedColumns: async () => managed, createManagedColumn };
  try {
    await reader.connect("http://localhost/mcp", "kb");
    await reader.discoverColumns(publisher, { state, save: vi.fn() });
    expect(reader.columnDocuments).toEqual([
      { id: "new-column", title: "New", documentRemId: "one" },
    ]);
    expect(reader.unmatchedColumnDocuments).toEqual(["two"]);
    expect(state.columnCreations?.two?.status).toBe("submitting");
    await reader.discoverColumns(publisher, { state, save: vi.fn() });
    expect(createManagedColumn).toHaveBeenCalledTimes(2);
    managed = [...managed, { id: "second-column", title: "Second" }];
    await reader.discoverColumns(publisher, { state, save: vi.fn() });
    expect(state.columnCreations?.two).toEqual({
      title: "Second",
      status: "verified",
      columnId: "second-column",
    });
    expect(reader.unmatchedColumnDocuments).toEqual([]);
    expect(reader.columnDocuments).toHaveLength(2);
    expect(createManagedColumn).toHaveBeenCalledTimes(2);
  } finally {
    call.mockRestore();
    connect.mockRestore();
  }
});

it("verifies the exact self-query and empty result wrappers before omitting a derived Portal", async () => {
  const reader = new ArticleRemNoteMcp();
  const connect = vi.spyOn(RemNoteMcp.prototype, "connect").mockResolvedValue();
  const empty = {
    text: [],
    backText: null,
    children: [],
    refs: [],
    tags: [],
    sources: [],
    aliases: [],
    meta: { document: false, folder: false, cardItem: false, todo: false },
  };
  const query = {
    ...empty,
    id: "view",
    parentId: "article",
    type: 6,
    portalType: 4,
    text: ["query:", { i: "q", _id: "article" }],
    refs: ["article"],
    children: ["wrapper"],
    portal: ["wrapper"],
  };
  const wrapper = {
    ...empty,
    id: "wrapper",
    parentId: "view",
    type: 6,
    portal: ["unrelated-target"],
  };
  const call = vi
    .spyOn(Client.prototype, "callTool")
    .mockImplementation(async ({ name, arguments: args }) => ({
      content: [],
      structuredContent:
        name === "remnote_status"
          ? { knowledgeBaseId: "kb" }
          : {
              kbId: "kb",
              nodes:
                args?.remIds && Array.isArray(args.remIds)
                  ? args.remIds.map((id) => (id === "view" ? query : wrapper))
                  : [],
            },
    }));
  try {
    await reader.connect("http://localhost/mcp", "kb");
    expect(await reader.isDerivedBacklinkPortal("view", "article")).toBe(true);
    expect(await reader.isDerivedBacklinkPortal("view", "another")).toBe(false);
    wrapper.portal = [];
    expect(await reader.isDerivedBacklinkPortal("view", "article")).toBe(true);
    wrapper.portal = ["one", "two"];
    expect(await reader.isDerivedBacklinkPortal("view", "article")).toBe(false);
    wrapper.portal = [];
    wrapper.text = ["authored content"] as never[];
    expect(await reader.isDerivedBacklinkPortal("view", "article")).toBe(false);
    wrapper.text = [];
    query.portalType = 0;
    expect(await reader.isDerivedBacklinkPortal("view", "article")).toBe(false);
    query.portalType = 4;
    query.portal = [];
    expect(await reader.isDerivedBacklinkPortal("view", "article")).toBe(false);
  } finally {
    call.mockRestore();
    connect.mockRestore();
  }
});

it("runs the external tag workflow through a real MCP HTTP transport without moving the source", async () => {
  const nodes = new Map<string, ArticleRem>([
    ["doc", { remId: "doc", title: "Publication Document", remType: "document" }],
    ["done", { remId: "done", title: "已发布", parentRemId: "doc" }],
    ["other", { remId: "other", title: "Independent document", remType: "document" }],
    [
      "source",
      {
        remId: "source",
        title: "%Transport canary",
        remType: "document",
        parentRemId: "other",
        tags: [
          { tagRemId: "doc", name: "Publication Document" },
          { tagRemId: "keep", name: "Unrelated" },
        ],
      },
    ],
    ["body", { remId: "body", title: "Independent full article content", parentRemId: "source" }],
  ]);
  const mutations: string[] = [];
  const server = new Server(
    { name: "isolated-tag-fixture", version: "1" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const args = params.arguments ?? {};
    let value: Record<string, unknown>;
    switch (params.name) {
      case "remnote_status":
        value = { connected: true, acceptWriteOperations: true };
        break;
      case "remnote_read_note":
        expect(args.renderNativeMarkdown).toBe(true);
        value = { ...nodes.get(String(args.remId)) };
        break;
      case "personalwebsite_richtext":
        expect(args.preserveReferences).toBe(true);
        value = {
          remId: args.remId,
          content: [{ text: nodes.get(String(args.remId))?.title ?? "" }],
        };
        break;
      case "remnote_list_children":
        value = {
          children: [...nodes.values()].filter((node) => node.parentRemId === args.parentRemId),
          hasMore: false,
        };
        break;
      case "remnote_search_by_tag":
        expect(args.resultMode).toBe("tagged");
        value = {
          results: [...nodes.values()].filter((node) =>
            node.tags?.some((tag) => tag.tagRemId === args.tagRemId),
          ),
          hasMore: false,
        };
        break;
      case "remnote_update_tags": {
        mutations.push(params.name);
        const node = nodes.get(String(args.remId)) as ArticleRem;
        const remove = args.removeTagRemIds as string[];
        node.tags = (node.tags ?? []).filter((tag) => !remove.includes(tag.tagRemId));
        for (const tagRemId of args.addTagRemIds as string[])
          if (!node.tags.some((tag) => tag.tagRemId === tagRemId))
            node.tags.push({ tagRemId, name: tagRemId });
        value = { remIds: [node.remId], titles: [node.title] };
        break;
      }
      case "remnote_update_note": {
        mutations.push(params.name);
        const node = nodes.get(String(args.remId)) as ArticleRem;
        node.title = String(args.title);
        value = { remIds: [node.remId], titles: [node.title] };
        break;
      }
      default:
        throw new Error(`Unexpected mutation or tool: ${params.name}`);
    }
    return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
  await server.connect(transport as Transport);
  const http = createServer((request, response) => {
    void transport.handleRequest(request, response);
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("fixture listener missing");
  const reader = new ArticleRemNoteMcp();
  const state: ArticleState = { receipts: [] };
  let publications = 0;
  try {
    await reader.connect(`http://127.0.0.1:${address.port}/mcp`);
    const result = await runArticles({
      remnote: reader,
      documentRemId: "doc",
      publishedTagRemId: "done",
      accountId: "owner",
      columnId: "column",
      state,
      now: new Date("2026-11-14T03:30:00Z"),
      save: () => {},
      publisher: {
        prepare: async (rows) => ({
          title: rows[0]?.text ?? "",
          html: "<p>Independent full article content</p>",
          text: "Independent full article content",
          format: "fixture-layout",
        }),
        check: async () => ({ id: "owner", columnId: "column", name: "Owner", urlToken: "owner" }),
        publish: async () => {
          publications++;
          return { id: "900" };
        },
        verify: async (id) => ({
          id,
          authorId: "owner",
          title: "Transport canary",
          text: "Independent full article content",
          format: "fixture-layout",
          columnIds: ["column"],
          url: `https://zhuanlan.zhihu.com/p/${id}`,
        }),
      },
    });
    expect(result).toMatchObject({ published: 1, archived: 1 });
    expect(publications).toBe(1);
    expect(nodes.get("source")).toMatchObject({ title: "Transport canary", parentRemId: "other" });
    expect(
      nodes
        .get("source")
        ?.tags?.map((tag) => tag.tagRemId)
        .sort(),
    ).toEqual(["done", "keep"]);
    expect(mutations).toEqual([
      "remnote_update_tags",
      "remnote_update_tags",
      "remnote_update_note",
    ]);
  } finally {
    await reader.close();
    await server.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});
