import { describe, expect, it, vi } from "vitest";
import type { RemNode } from "./remnote-todo.js";
import { RemNoteMcp } from "./remnote-todo-cli.js";
import {
  type ArticlePublisher,
  type ArticleReader,
  type ArticleRem,
  type ArticleState,
  adoptPublishedArticle,
  applyDraftDate,
  expandColumnPublicationMarkers,
  nextPublicationSlot,
  parseDraftDate,
  publicationSlot,
  refreshSourceTagContent,
  resolveArticleColumns,
  reviewSlot,
  runArticles,
  saveReviewDraft,
  scanArticles,
  seriesTitle,
  snapshotArticle,
  validateArticle,
} from "./remnote-zhihu.js";
import { ArticleRemNoteMcp } from "./remnote-zhihu-cli.js";
import { articleFeedback, auditArticles } from "./remnote-zhihu-review.js";

function fixture() {
  const nodes = new Map<string, ArticleRem>([
    ["doc", { remId: "doc", title: "Article Source", remType: "document" }],
    ["published", { remId: "published", title: "已发布", parentRemId: "doc" }],
    ["old", { remId: "old", title: "%archived", parentRemId: "published" }],
    ["group", { remId: "group", title: "PRIVATE PARENT", parentRemId: "doc" }],
    ["one", { remId: "one", title: "%first", remType: "document", parentRemId: "doc" }],
    ["child", { remId: "child", title: "detail text", parentRemId: "one" }],
    ["sibling", { remId: "sibling", title: "PRIVATE SIBLING", parentRemId: "group" }],
    ["two", { remId: "two", title: "%second", remType: "document", parentRemId: "doc" }],
    ["child2", { remId: "child2", title: "second detail", parentRemId: "two" }],
  ]);
  const remnote: ArticleReader = {
    async read(id) {
      const node = nodes.get(id);
      if (!node) throw new Error("not found");
      return structuredClone(node);
    },
    async children(id) {
      return {
        children: [...nodes.values()]
          .filter((n) => n.parentRemId === id)
          .map((n) => structuredClone(n)),
        hasMore: false,
      };
    },
    async create(parentRemId, title) {
      const remId = `new-${nodes.size}`;
      nodes.set(remId, { remId, parentRemId, title });
      return remId;
    },
    async updateTitle(id, title) {
      (nodes.get(id) as RemNode).title = title;
    },
    async updateTags(id, add, remove) {
      const node = nodes.get(id) as ArticleRem;
      node.tags = (node.tags ?? []).filter((tag) => !remove.includes(tag.tagRemId));
      for (const tagRemId of add)
        if (!node.tags.some((tag) => tag.tagRemId === tagRemId))
          node.tags.push({ tagRemId, name: nodes.get(tagRemId)?.title ?? tagRemId });
    },
    async move(id, parent, expected) {
      const node = nodes.get(id) as RemNode;
      if (node.parentRemId !== expected) throw new Error("parent mismatch");
      node.parentRemId = parent;
    },
  };
  const state: ArticleState = { receipts: [] };
  let posts = 0;
  let persisted = "";
  const publisher: ArticlePublisher = {
    async prepare(rows) {
      const text = rows
        .slice(1)
        .map((n) => n.text)
        .join("");
      const title = (rows[0]?.text ?? "") + (rows[0]?.publicationDraft ? " (draft)" : "");
      return { title, html: `<p>${text}</p>`, text, format: "[]" };
    },
    async check() {
      return { id: "account", name: "author", urlToken: "author", columnId: "col" };
    },
    async publish() {
      posts++;
      return { id: String(100 + posts) };
    },
    async verify(id) {
      return {
        id,
        authorId: "account",
        title: state.receipts.at(-1)?.title ?? "",
        text: state.receipts.at(-1)?.text ?? "",
        format: "[]",
        columnIds: ["col"],
        url: `https://zhuanlan.zhihu.com/p/${id}`,
      };
    },
  };
  const options = {
    remnote,
    publisher,
    documentRemId: "doc",
    accountId: "account",
    columnId: "col",
    state,
    save: () => {
      persisted = JSON.stringify(state);
    },
    now: new Date("2026-11-14T03:30:00Z"),
  };
  return {
    nodes,
    remnote,
    state,
    publisher,
    options,
    posts: () => posts,
    persisted: () => persisted,
  };
}

describe("publication declaration tags", () => {
  it("reads the current writing label payload when refreshing an already frozen article", async () => {
    const f = fixture();
    f.remnote.editableTagContent = true;
    f.remnote.writingPalette = new Map([["aside", String.raw`\color{#24669b}{\text{题外话}}`]]);
    f.nodes.set("aside", { remId: "aside", title: "题外话", remType: "concept" });
    f.nodes.set("label", {
      remId: "label",
      title: "#24669b 题外话",
      remType: "text",
      parentRemId: "aside",
    });
    const body = f.nodes.get("child") as ArticleRem;
    body.remType = "text";
    body.tags = [{ tagRemId: "aside", name: "题外话" }];
    const source = await snapshotArticle(f.remnote, "one");
    const prior = source.fingerprint;
    expect(source.nodes[1]?.writingLabel).toBe(String.raw`\color{#24669b}{\text{题外话}}`);
    await f.remnote.updateTitle("label", "#123456 补充");
    await f.remnote.updateTitle("child", "New unfinished article text");
    await refreshSourceTagContent(f.remnote, source);
    expect(source.nodes[1]?.writingLabel).toBe(String.raw`\color{#123456}{\text{补充}}`);
    expect(source.nodes[1]?.text).toBe("detail text");
    expect(source.fingerprint).not.toBe(prior);
  });

  it("resolves an editable child of the exact root tag and refreshes the fingerprint", async () => {
    const f = fixture();
    f.remnote.declarationTagRemIds = ["generated", "calculation"];
    f.nodes.set("generated", { remId: "generated", title: "AI Generated", remType: "concept" });
    f.nodes.set("query", {
      remId: "query",
      title: "query:#[[AI Generated]]",
      remType: "portal",
      parentRemId: "generated",
      inlineRefs: [{ targetRemId: "generated", text: "AI Generated" }],
    });
    f.nodes.set("statement", {
      remId: "statement",
      title: "本文由 AI 与人类共同撰写。",
      remType: "text",
      parentRemId: "generated",
    });
    const source = f.nodes.get("one") as ArticleRem;
    const body = f.nodes.get("child") as ArticleRem;
    body.tags = [{ tagRemId: "generated", name: "AI Generated" }];
    expect((await snapshotArticle(f.remnote, "one")).nodes[0]?.declaration).toBeUndefined();
    source.tags = body.tags;
    const first = await snapshotArticle(f.remnote, "one");
    expect(first.nodes[0]?.declaration).toEqual({
      tagRemId: "generated",
      text: "本文由 AI 与人类共同撰写。",
    });
    await f.remnote.updateTitle("statement", "修改后的声明。");
    const second = await snapshotArticle(f.remnote, "one");
    expect(second.nodes[0]?.declaration?.text).toBe("修改后的声明。");
    expect(second.fingerprint).not.toBe(first.fingerprint);
    source.tags = [...source.tags, { tagRemId: "calculation", name: "AI 演算" }];
    await expect(snapshotArticle(f.remnote, "one")).rejects.toThrow(
      "sync_declaration_tags_conflict",
    );
    source.tags = [{ tagRemId: "calculation", name: "AI 演算" }];
    f.nodes.set("calculation", { remId: "calculation", title: "AI 演算", remType: "text" });
    await expect(snapshotArticle(f.remnote, "one")).rejects.toThrow("sync_tag_content_invalid");
    f.nodes.set("calculation-text", {
      remId: "calculation-text",
      title: "推导、计算、复核由 LLM 完成，其余部分由人类撰写。",
      remType: "text",
      parentRemId: "calculation",
    });
    expect((await snapshotArticle(f.remnote, "one")).nodes[0]?.declaration?.text).toBe(
      f.nodes.get("calculation-text")?.title,
    );
  });
});

function taggedFixture() {
  const f = fixture();
  const nodes = f.nodes as Map<string, ArticleRem>;
  const remnote: ArticleReader = f.remnote;
  (nodes.get("one") as ArticleRem).title = "first";
  (nodes.get("two") as ArticleRem).title = "second";
  nodes.set("elsewhere", { remId: "elsewhere", title: "Other Document", remType: "document" });
  nodes.set("external", {
    remId: "external",
    title: "%External title",
    remType: "document",
    parentRemId: "elsewhere",
    tags: [
      { tagRemId: "doc", name: "Article Source" },
      { tagRemId: "private-tag", name: "Keep" },
    ],
  });
  nodes.set("external-body", {
    remId: "external-body",
    title: "Complete external article body",
    parentRemId: "external",
  });
  const tagCalls: Array<{ id: string; add: string[]; remove: string[] }> = [];
  remnote.tagged = async (tagRemId) => ({
    results: [...nodes.values()]
      .filter((node) => node.tags?.some((tag) => tag.tagRemId === tagRemId))
      .map((node) => structuredClone(node)),
    hasMore: false,
  });
  remnote.updateTags = async (id, add, remove) => {
    tagCalls.push({ id, add, remove });
    const node = nodes.get(id) as ArticleRem;
    node.tags = (node.tags ?? []).filter((tag) => !remove.includes(tag.tagRemId));
    for (const tagRemId of add)
      if (!node.tags.some((tag) => tag.tagRemId === tagRemId))
        node.tags.push({ tagRemId, name: nodes.get(tagRemId)?.title ?? tagRemId });
  };
  return {
    ...f,
    nodes,
    remnote,
    tagCalls,
    options: { ...f.options, remnote, publishedTagRemId: "published" },
  };
}

describe("RemNote to Zhihu publishing", () => {
  it("retains pending command source while binding the checked display label to the article fingerprint", async () => {
    const f = fixture();
    const child = f.nodes.get("child") as ArticleRem;
    child.remType = "text";
    child.title = "% 补充例子";
    const label = String.raw`\color{#7040a0}{\text{AI 待办}}`;
    const before = await snapshotArticle(f.remnote, "one");
    f.remnote.pendingWritingLabels = async () => ({ ids: ["child"], label });
    const after = await snapshotArticle(f.remnote, "one");
    expect(after.nodes[1]?.writingTodo).toBe(true);
    expect(after.nodes[1]?.writingLabel).toBe(label);
    expect(after.nodes[1]?.title).toBe(child.title);
    expect(after.fingerprint).not.toBe(before.fingerprint);
    f.remnote.pendingWritingLabels = async () => ({ ids: [], label });
    expect((await snapshotArticle(f.remnote, "one")).fingerprint).toBe(before.fingerprint);
  });

  it("binds only native body tags and invalidates stale reviews without selecting another article", async () => {
    const f = fixture();
    const label = String.raw`\color{#24669b}{\text{题外话}}`;
    f.remnote.writingPalette = new Map([["bound", label]]);
    const child = f.nodes.get("child") as ArticleRem;
    child.remType = "text";
    child.tags = [{ tagRemId: "other", name: "题外话" }];
    const before = await snapshotArticle(f.remnote, "one");
    expect(before.nodes[1]?.writingLabel).toBeUndefined();
    child.tags = [{ tagRemId: "bound", name: "renamed" }];
    const after = await snapshotArticle(f.remnote, "one");
    expect(after.nodes[1]?.writingLabel).toBe(label);
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(after.nodes[1]?.text).toBe(before.nodes[1]?.text);
    child.tags = [];
    expect((await snapshotArticle(f.remnote, "one")).fingerprint).toBe(before.fingerprint);
  });

  it("checks the configured knowledge base before accessing any source notes", async () => {
    const connect = vi.spyOn(RemNoteMcp.prototype, "connect").mockResolvedValue();
    const calls: string[] = [];
    class Probe extends ArticleRemNoteMcp {
      protected override async call(name: string): Promise<unknown> {
        calls.push(name);
        return { knowledgeBaseId: "expected-library" };
      }
    }
    try {
      await expect(
        new Probe().connect("http://127.0.0.1:1/mcp", "foreign-library"),
      ).rejects.toThrow("knowledge base changed");
      await expect(
        new Probe().connect("http://127.0.0.1:1/mcp", "expected-library"),
      ).resolves.toBeUndefined();
      expect(calls).toEqual(["remnote_status", "remnote_status"]);
    } finally {
      connect.mockRestore();
    }
  });
  it.each([
    ["26.11.21", "2026.11.21"],
    [" 2.9 ", "2028.02.09"],
    ["2.29", "2028.02.29"],
    ["2024.02.29", "2024.02.29"],
    ["2025.02.29", undefined],
    ["26.4.31", undefined],
    ["13.1", undefined],
    ["0.1", undefined],
    ["完成 11.21", undefined],
    ["11.21 日", undefined],
  ])("validates the entire date marker %s in Shanghai", (label, expected) => {
    expect(parseDraftDate(label, new Date("2027-12-31T16:01:00Z"))).toBe(expected);
  });
  function dateFixture() {
    const f = fixture();
    f.remnote.secondary = { documentRemId: "short", publishedTagRemId: "archive" };
    f.remnote.dateTrash = async () => "trash";
    f.nodes.set("date", { remId: "date", parentRemId: "one", title: "11.21" });
    const project = async (save?: () => void) => {
      const source = await snapshotArticle(f.remnote, "one");
      await applyDraftDate(f.remnote, source, f.state, f.options.now, save);
      return source;
    };
    return { ...f, project };
  }
  it("projects a read-only preview and recovers a lost move reply without consuming a second date", async () => {
    const f = dateFixture();
    Object.assign(f.nodes.get("child") as RemNode, { title: "11.20" });
    const preview = await f.project();
    expect(preview.draftCompletedOn).toBe("2026.11.21");
    expect(f.state.dateRemovals).toBeUndefined();
    expect(f.nodes.get("date")?.parentRemId).toBe("one");
    const move = f.remnote.move;
    const attempt = vi.fn(async (...args: Parameters<typeof move>) => {
      expect(JSON.parse(f.persisted()).dateRemovals[0].verified).toBe(false);
      await move(...args);
      throw Error("lost response");
    });
    f.remnote.move = attempt;
    await expect(f.project(f.options.save)).rejects.toThrow("lost response");
    f.options.now = new Date("2027-01-01");
    for (let i = 0; i < 2; i++) {
      const saved = await f.project(f.options.save);
      expect(saved.draftCompletedOn).toBe("2026.11.21");
      expect(saved.fingerprint).toBe(preview.fingerprint);
    }
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(f.nodes.get("child")?.parentRemId).toBe("one");
    expect(f.state.dateRemovals?.[0]?.verified).toBe(true);
  });
  it("ignores earlier, nested and hidden-tail lookalikes and unmarked sources", async () => {
    const f = dateFixture();
    f.nodes.set("tail", { remId: "tail", title: "ordinary", parentRemId: "one" });
    f.nodes.set("nested", { remId: "nested", title: "26.11.22", parentRemId: "tail" });
    expect((await f.project(f.options.save)).draftCompletedOn).toBeUndefined();
    f.remnote.richText = async (id) => (id === "tail" ? null : [{ text: f.nodes.get(id)?.title }]);
    expect((await f.project(f.options.save)).draftCompletedOn).toBeUndefined();
    f.nodes.delete("tail");
    Object.assign(f.nodes.get("one") as RemNode, { title: "unmarked" });
    expect((await f.project(f.options.save)).draftCompletedOn).toBeUndefined();
    expect(f.state.dateRemovals).toBeUndefined();
  });
  it("never moves descendants or a marker which ceased to be last", async () => {
    const f = dateFixture();
    f.nodes.set("extra", { remId: "extra", parentRemId: "date", title: "body" });
    await expect(f.project(f.options.save)).rejects.toThrow("has_children");
    f.nodes.delete("extra");
    f.remnote.dateTrash = async () => {
      f.nodes.set("extra", { remId: "extra", parentRemId: "one", title: "body" });
      return "trash";
    };
    await expect(f.project(f.options.save)).rejects.toThrow("source changed");
    expect(f.state.dateRemovals).toBeUndefined();
    expect(f.nodes.get("date")?.parentRemId).toBe("one");
  });
  it("requires independent readback before allowing the draft", async () => {
    const f = dateFixture();
    f.remnote.move = vi.fn(async () => {});
    for (let i = 0; i < 2; i++)
      await expect(f.project(f.options.save)).rejects.toThrow("unconfirmed");
    expect(f.remnote.move).toHaveBeenCalledTimes(1);
  });
  function reviewFixture() {
    const f = fixture();
    const cloud = new Map<
      string,
      {
        id: string;
        title: string;
        text: string;
        format: string;
        authorId: string;
        state: string;
        editorUrl: string;
      }
    >();
    let creations = 0;
    f.publisher.seriesStats = async () => ({ publishedCount: 0, maxOrdinal: 0 });
    f.publisher.createDraft = async () => {
      const id = String(700 + ++creations);
      cloud.set(id, {
        id,
        title: "",
        text: "",
        format: "[]",
        authorId: "account",
        state: "draft",
        editorUrl: `https://zhuanlan.zhihu.com/p/${id}/edit`,
      });
      return { id };
    };
    f.publisher.readDraft = async (id) =>
      structuredClone(cloud.get(id) as NonNullable<ReturnType<typeof cloud.get>>);
    f.publisher.writeDraft = async (id, title, html) => {
      const saved = {
        ...(cloud.get(id) as NonNullable<ReturnType<typeof cloud.get>>),
        title,
        text: html.replace(/<[^>]*>/gu, ""),
      };
      cloud.set(id, saved);
      return structuredClone(saved);
    };
    const publish = f.publisher.publish;
    f.publisher.publish = async (title, html, draft) => {
      const result = await publish(title, html, draft);
      return { id: draft?.draftId ?? result.id };
    };
    const audit = {
      ...f.options,
      now: new Date("2026-11-14T01:30:00Z"),
      slot: "2026-11-14T11:30+08:00",
      seriesStartDate: "2026-11-14",
    };
    return { ...f, cloud, audit, creations: () => creations };
  }
  it.each(["%", "%%"])(
    "audits a direct short text root with %s without publication",
    async (marker) => {
      const f = reviewFixture();
      f.remnote.secondary = { documentRemId: "short", publishedTagRemId: "archived" };
      f.remnote.columnDocuments = [{ documentRemId: "short", id: "col", title: "Renamed" }];
      f.publisher.columnsForTags = async (tags) => tags.map((title) => ({ title, id: "col" }));
      f.remnote.tagged = async () => ({ results: [] });
      f.remnote.updateTags = async () => {};
      f.nodes.set("short", { remId: "short", title: "Renamed", remType: "document" });
      f.nodes.set("archived", { remId: "archived", parentRemId: "short", title: "已发布" });
      Object.assign(f.nodes.get("one") as RemNode, {
        parentRemId: "short",
        title: `${marker}first`,
        remType: "text",
      });
      f.nodes.delete("two");
      f.remnote.dateTrash = async () => "trash";
      f.nodes.set("date", { remId: "date", parentRemId: "one", title: "26.11.21" });
      const prepare = f.publisher.prepare;
      f.publisher.prepare = async (rows, stamp, _series, date) => {
        expect(f.nodes.get("date")?.parentRemId).toBe("trash");
        expect(f.state.dateRemovals?.[0]?.verified).toBe(true);
        const result = await prepare(rows);
        if (stamp) {
          expect(date).toBe("2026.11.21");
          result.text += `初稿完成于 ${date}`;
          result.html = `<p>${result.text}</p>`;
        }
        return result;
      };
      const { seriesStartDate: _, ...audit } = f.audit;
      const opts = { ...audit, publishedTagRemId: "published" };
      expect(await auditArticles(opts)).toMatchObject({ approved: 1, blocked: 0, published: 0 });
      expect(await auditArticles(opts)).toMatchObject({ approved: 1, blocked: 0, published: 0 });
      expect(f.creations()).toBe(1);
      expect(f.state.drafts?.[0]?.text).toBe("detail text初稿完成于 2026.11.21");
      expect(f.state.drafts?.[0]?.source.archiveBinding).toEqual(f.remnote.secondary);
      expect(f.posts()).toBe(0);
    },
  );
  it("maps all review slots two hours before publication and rolls tomorrow in Shanghai", () => {
    for (const hour of [1, 7, 12])
      expect(reviewSlot(new Date(`2026-11-14T${String(hour).padStart(2, "0")}:30:00Z`))).toBe(
        publicationSlot(new Date(`2026-11-14T${String(hour + 2).padStart(2, "0")}:30:00Z`)),
      );
    expect(reviewSlot(new Date("2026-11-14T01:45:00Z"))).toBeUndefined();
    expect(nextPublicationSlot(new Date("2026-11-14T15:00:00Z"))).toBe("2026-11-15T11:30+08:00");
  });
  it("keeps unverified publication recovery visible even when later review runs are empty", () => {
    const f = fixture();
    f.state.receipts.push({
      source: { remId: "old", parentRemId: "doc", fingerprint: "fixture", nodes: [] },
      slot: "old",
      title: "Earlier article",
      html: "<p>body</p>",
      text: "body",
      format: "[]",
      columnId: "col",
      stage: "submitting",
    });
    const feedback = articleFeedback(f.state, f.options.now, "audit");
    expect(feedback.issues).toBe(1);
    expect(feedback.generalIssues[0]).toContain("不会重复发布");
    for (const receipt of f.state.receipts) receipt.stage = "archived";
    expect(articleFeedback(f.state, f.options.now, "audit").issues).toBe(0);
  });
  it("audits every eligible article into a verified draft without publishing or moving", async () => {
    const f = reviewFixture();
    expect(await auditArticles(f.audit)).toMatchObject({
      approved: 2,
      blocked: 0,
      published: 0,
      archived: 0,
    });
    expect(f.posts()).toBe(0);
    expect(f.nodes.get("one")?.title).toBe("%first");
    expect(f.state.drafts?.every((d) => d.status === "ready" && d.reviewMode === "automatic")).toBe(
      true,
    );
    await auditArticles(f.audit);
    expect(f.creations()).toBe(2);
    expect(
      await runArticles({ ...f.options, requirePreflight: true, seriesStartDate: "2026-11-14" }),
    ).toMatchObject({ published: 1 });
    expect(f.posts()).toBe(1);
  });
  it("keeps transferred group sources in the ordinary draft review queue across later audits", async () => {
    const f = reviewFixture();
    const doc = f.nodes.get("doc") as ArticleRem;
    f.nodes.delete("sibling");
    f.nodes.delete("group");
    doc.title = "%Article Source";
    (f.nodes.get("one") as ArticleRem).title = "first";
    (f.nodes.get("two") as ArticleRem).title = "second";
    f.remnote.columnDocuments = [{ documentRemId: "doc", id: "col", title: "Article Source" }];
    f.remnote.tagged = async () => ({ results: [] });
    f.publisher.columnsForTags = async () => [{ id: "col", title: "Article Source" }];
    expect(await expandColumnPublicationMarkers(f.remnote, f.state, "doc")).toBe(2);
    expect(doc.title).toBe("Article Source");
    expect(await auditArticles(f.audit)).toMatchObject({ approved: 2, blocked: 0, published: 0 });
    expect(await auditArticles(f.audit)).toMatchObject({ approved: 2, blocked: 0, published: 0 });
    expect(f.creations()).toBe(2);
    expect(f.posts()).toBe(0);
  });
  it("retries a single source while preserving unrelated review records", async () => {
    const f = reviewFixture();
    await auditArticles(f.audit);
    const unrelated = structuredClone(f.state.reviews?.find((r) => r.sourceRemId === "two"));
    (f.nodes.get("child") as RemNode).title = "Changed source body";
    expect(await auditArticles({ ...f.audit, sourceRemId: "one" })).toMatchObject({
      reviewed: 1,
      approved: 1,
      published: 0,
    });
    expect(f.creations()).toBe(2);
    expect(f.state.reviews?.find((r) => r.sourceRemId === "two")).toEqual(unrelated);
    expect(f.posts()).toBe(0);
  });
  it("recovers a known incomplete script draft only after exact legacy readback", async () => {
    const f = reviewFixture();
    await auditArticles({ ...f.audit, sourceRemId: "one" });
    const draft = f.state.drafts?.find((d) => d.source.remId === "one");
    if (!draft?.draftId) throw Error("missing test draft");
    const cloud = await f.publisher.readDraft?.(draft.draftId);
    if (!cloud) throw Error("missing test cloud");
    draft.status = "creating";
    draft.cloudBefore = { ...cloud, text: "", title: "" };
    draft.html = "<p>Text<sup>2</sup></p>";
    draft.text = "Text2";
    f.publisher.matchesLegacyScriptDraft = async () => false;
    await expect(saveReviewDraft({ ...f.audit, sourceRemId: "one" })).rejects.toThrow(
      "author edits",
    );
    f.publisher.matchesLegacyScriptDraft = async (html, actual) =>
      html === draft.html && actual.text === cloud.text;
    const result = await saveReviewDraft({ ...f.audit, sourceRemId: "one" });
    expect(result.id).toBe(cloud.id);
    expect(f.creations()).toBe(1);
    expect(f.posts()).toBe(0);
  });
  it("rereads the changed source and overwrites its existing verified cloud draft", async () => {
    const f = reviewFixture();
    await auditArticles(f.audit);
    const before = structuredClone(f.state.drafts?.find((d) => d.source.remId === "one"));
    expect(before?.draftId).toBeDefined();
    (f.nodes.get("child") as RemNode).title = "Updated body";
    expect(
      await auditArticles({ ...f.audit, now: new Date("2026-11-14T02:00:00Z") }),
    ).toMatchObject({ approved: 2, blocked: 0, published: 0 });
    const updated = f.state.drafts?.find((d) => d.source.remId === "one");
    expect(updated?.draftId).toBe(before?.draftId);
    expect(updated?.source.fingerprint).not.toBe(before?.source.fingerprint);
    expect(updated?.text).toContain("Updated body");
    expect(f.cloud.get(updated?.draftId ?? "")?.text).toBe(updated?.text);
    expect(f.creations()).toBe(2);
    expect(f.posts()).toBe(0);
  });
  it("does not publish unreviewed or edited sources, while an independent approved article can proceed", async () => {
    const f = reviewFixture();
    expect(await runArticles({ ...f.options, requirePreflight: true })).toMatchObject({
      published: 0,
      status: "blocked",
    });
    await auditArticles(f.audit);
    (f.nodes.get("child") as RemNode).title = "Changed after review";
    expect(await runArticles({ ...f.options, requirePreflight: true })).toMatchObject({
      published: 1,
    });
    expect(f.nodes.get("one")?.title).toBe("%first");
    expect(f.nodes.get("two")?.title).toBe("second");
    expect(articleFeedback(f.state, f.options.now, "publish").issues).toBe(1);
  });
  it("keeps article failures through empty runs and resolves them only after a successful review", async () => {
    const f = reviewFixture(),
      prepare = f.publisher.prepare;
    f.publisher.prepare = async (rows) => {
      if (rows[0]?.remId === "one") throw Error("mention_unresolved");
      return prepare(rows);
    };
    expect(await auditArticles(f.audit)).toMatchObject({ approved: 1, blocked: 1 });
    expect(articleFeedback(f.state, new Date("2026-11-14T05:00:00Z"), "publish").issues).toBe(1);
    f.publisher.prepare = prepare;
    expect(await auditArticles(f.audit)).toMatchObject({ approved: 2, blocked: 0 });
    expect(articleFeedback(f.state, f.options.now, "audit").issues).toBe(0);
  });
  it("reports a card readback failure in the existing review feedback and keeps it unapproved", async () => {
    const f = reviewFixture(),
      prepare = f.publisher.prepare;
    f.publisher.prepare = async (rows) => {
      if (rows[0]?.remId === "one") throw Error("article_link_card_readback_mismatch");
      return prepare(rows);
    };
    expect(await auditArticles(f.audit)).toMatchObject({ approved: 1, blocked: 1, published: 0 });
    const feedback = articleFeedback(f.state, f.options.now, "audit");
    expect(feedback.articles.find((a) => a.title === "first")?.issues[0]).toContain("知乎卡片");
    expect(f.state.reviews?.find((r) => r.sourceRemId === "one")?.status).toBe("blocked");
    expect(f.posts()).toBe(0);
  });
  it("preserves human-held review drafts and author edits", async () => {
    const f = reviewFixture();
    await saveReviewDraft({ ...f.audit, sourceRemId: "one" });
    expect(await auditArticles(f.audit)).toMatchObject({ blocked: 1, approved: 1 });
    const one = f.state.drafts?.find((d) => d.source.remId === "one");
    expect(one?.status).toBe("review");
    const two = f.state.drafts?.find((d) => d.source.remId === "two");
    (f.cloud.get(two?.draftId as string) as { text: string }).text = "Author changed this";
    expect(await auditArticles(f.audit)).toMatchObject({ blocked: 2 });
    expect(f.cloud.get(two?.draftId as string)?.text).toBe("Author changed this");
  });
  it("does not recreate a draft after an unknown creation outcome", async () => {
    const f = reviewFixture();
    (f.nodes.get("two") as RemNode).title = "second";
    let tries = 0;
    f.publisher.createDraft = async () => {
      tries++;
      throw Error("timeout");
    };
    await auditArticles(f.audit);
    await auditArticles(f.audit);
    expect(tries).toBe(1);
    expect(f.posts()).toBe(0);
  });
  it("binds approval to the publication slot and refuses changed cloud content", async () => {
    const f = reviewFixture();
    await auditArticles(f.audit);
    expect(
      await runArticles({
        ...f.options,
        requirePreflight: true,
        now: new Date("2026-11-14T09:30:00Z"),
      }),
    ).toMatchObject({ published: 0 });
    const draft = f.state.drafts?.[0];
    (f.cloud.get(draft?.draftId as string) as { text: string }).text = "Edited in Zhihu";
    await expect(runArticles({ ...f.options, requirePreflight: true })).rejects.toThrow(
      "cloud draft changed",
    );
    expect(f.posts()).toBe(0);
  });
  it("publishes external tagged content in place, switches only workflow tags and clears the marker", async () => {
    const f = taggedFixture();
    const source = await snapshotArticle(f.remnote, "external");
    const result = await runArticles(f.options);
    expect(result).toMatchObject({ published: 1, archived: 1 });
    expect(f.posts()).toBe(1);
    expect(f.nodes.get("external")).toMatchObject({
      title: "External title",
      parentRemId: "elsewhere",
    });
    expect(
      f.nodes
        .get("external")
        ?.tags?.map((tag) => tag.tagRemId)
        .sort(),
    ).toEqual(["private-tag", "published"]);
    expect((await snapshotArticle(f.remnote, "external")).fingerprint).toBe(source.fingerprint);
    expect(f.state.receipts[0]?.source.tagTrigger).toEqual({
      triggerTagRemId: "doc",
      publishedTagRemId: "published",
    });
    expect(f.tagCalls).toEqual([
      { id: "external", add: ["published"], remove: [] },
      { id: "external", add: [], remove: ["doc"] },
    ]);
  });
  it("recovers reposting permission before archiving without publishing a second copy", async () => {
    const f = fixture();
    let checks = 0;
    f.publisher.ensurePublicationPermission = async (id, expected) => {
      expect(id).toBe("101");
      expect(expected.title).toBe(f.state.receipts[0]?.title);
      expect(f.state.receipts[0]?.stage).toBe("published");
      if (++checks === 1) throw new Error("permission update unavailable");
    };
    await expect(runArticles(f.options)).rejects.toThrow("permission update unavailable");
    expect(f.posts()).toBe(1);
    expect(f.state.receipts[0]?.stage).toBe("published");
    await runArticles(f.options);
    expect(checks).toBe(2);
    expect(f.posts()).toBe(1);
    expect(f.state.receipts[0]?.stage).toBe("archived");
  });
  it("requires both the exact source tag and a publication marker", async () => {
    const f = taggedFixture();
    const root = f.nodes.get("external") as ArticleRem;
    root.title = "External title";
    expect((await scanArticles(f.remnote, "doc", "published")).sources).toHaveLength(0);
    root.title = "%External title";
    root.tags = [{ tagRemId: "same-name-but-other-id", name: "Article Source" }];
    expect((await scanArticles(f.remnote, "doc", "published")).sources).toHaveLength(0);
    root.tags = [
      { tagRemId: "doc", name: "Article Source" },
      { tagRemId: "published", name: "已发布" },
    ];
    expect((await scanArticles(f.remnote, "doc", "published")).sources).toHaveLength(0);
    root.tags = [{ tagRemId: "doc", name: "Article Source" }];
    root.title = "%%External title";
    expect((await scanArticles(f.remnote, "doc", "published")).sources).toHaveLength(1);
    const result = await runArticles(f.options);
    expect(result).toMatchObject({ published: 1, archived: 1 });
    expect(f.state.receipts[0]?.title).toBe("External title (draft)");
    expect(root.parentRemId).toBe("elsewhere");
    expect(root.tags?.some((tag) => tag.tagRemId === "published")).toBe(true);
    expect(root.title).toBe("External title");
  });
  it.each(["text", "concept", "dailyDocument", undefined])(
    "ignores non-Document roots (%s) in primary and external sources, including working drafts and promotions",
    async (remType) => {
      const f = taggedFixture();
      f.nodes.set("writing", { remId: "writing", title: "撰写中", parentRemId: "doc" });
      for (const [id, title, parentRemId] of [
        ["one", "%ordinary", "doc"],
        ["two", "%%public draft", "doc"],
        ["promote", "%promote", "writing"],
      ] as const)
        f.nodes.set(id, { remId: id, title, parentRemId, remType });
      const external = f.nodes.get("external") as ArticleRem;
      external.remType = remType;
      for (const title of ["%tagged", "%%tagged"]) {
        external.title = title;
        expect(await scanArticles(f.remnote, "doc", "published")).toMatchObject({
          sources: [],
          promotions: [],
          blocked: [],
        });
      }
      expect(await runArticles(f.options)).toMatchObject({ published: 0, archived: 0 });
      expect(f.tagCalls).toEqual([]);
      expect(f.posts()).toBe(0);
    },
  );
  it("stops when a selected Document is demoted before submission", async () => {
    const f = fixture();
    const check = f.publisher.check;
    f.publisher.check = async () => {
      (f.nodes.get("one") as RemNode).remType = "text";
      return check();
    };
    await expect(runArticles(f.options)).rejects.toThrow("source changed");
    expect(f.posts()).toBe(0);
  });
  it.each(["document", "text", "concept", "descriptor", "dailyDocument"])(
    "omits only a verified direct self-backlink view in a %s article while retaining its physical text",
    async (remType) => {
      const f = fixture();
      (f.nodes.get("one") as ArticleRem).remType = remType;
      f.nodes.set("query", {
        remId: "query",
        title: "query:[[first]]",
        remType: "portal",
        parentRemId: "one",
      });
      f.nodes.set("result", {
        remId: "result",
        title: "virtual result",
        remType: "portal",
        parentRemId: "query",
      });
      f.remnote.isDerivedBacklinkPortal = async (portal, article) =>
        portal === "query" && article === "one";
      const source = await snapshotArticle(f.remnote, "one");
      expect(source.omittedBacklinkPortalRemIds).toEqual(["query"]);
      expect(source.nodes.map((node) => node.remId)).toEqual(["one", "child"]);
      f.remnote.isDerivedBacklinkPortal = async () => false;
      await expect(snapshotArticle(f.remnote, "one")).rejects.toThrow("portal");
    },
  );

  it("ignores query portals even when marked", async () => {
    const f = taggedFixture();
    f.nodes.set("query", {
      remId: "query",
      title: "query:Tagged content",
      remType: "portal",
      parentRemId: "doc",
    });
    expect((await scanArticles(f.remnote, "doc", "published")).blocked).toEqual([]);
    (f.nodes.get("query") as ArticleRem).title = "%query:Tagged content";
    expect((await scanArticles(f.remnote, "doc", "published")).blocked).toEqual([]);
  });
  it("deduplicates document descendants and tag hits, retaining the original document archive mode", async () => {
    const f = taggedFixture();
    const local = f.nodes.get("one") as ArticleRem;
    local.title = "%first";
    local.tags = [{ tagRemId: "doc", name: "Article Source" }];
    const scan = await scanArticles(f.remnote, "doc", "published");
    expect(scan.sources.map((source) => source.remId)).toEqual(["one", "external"]);
    expect(scan.sources[0]?.tagTrigger).toBeUndefined();
    await runArticles(f.options);
    expect(f.nodes.get("one")?.parentRemId).toBe("doc");
    expect(f.nodes.get("one")?.tags?.some((tag) => tag.tagRemId === "published")).toBe(true);
    expect(f.tagCalls).toEqual([{ id: "one", add: ["published"], remove: [] }]);
  });
  it("supports a tagged source at the knowledge-base root without moving it", async () => {
    const f = taggedFixture();
    delete (f.nodes.get("external") as ArticleRem).parentRemId;
    await runArticles(f.options);
    expect(f.nodes.get("external")?.parentRemId).toBeUndefined();
    expect(f.state.receipts[0]?.source.parentRemId).toBe("");
    expect(f.state.receipts[0]?.stage).toBe("archived");
  });
  it("splits nested marked tag sources into independent articles without duplicate body content", async () => {
    const f = taggedFixture();
    const child = f.nodes.get("external-body") as ArticleRem;
    child.title = "%Nested title";
    child.remType = "document";
    child.tags = [{ tagRemId: "doc", name: "Article Source" }];
    const scan = await scanArticles(f.remnote, "doc", "published");
    expect(scan.blocked).toEqual([]);
    expect(scan.sources.map((source) => source.remId)).toEqual(["external", "external-body"]);
    expect(scan.sources[0]?.nodes.at(-1)).toMatchObject({
      remId: "external-body",
      nestedDocumentRef: true,
    });
    expect(scan.sources[1]).toMatchObject({ nestedParentRemId: "external" });
  });
  it("splits recursive Documents at their actual depth and inherits the parent column", async () => {
    const f = taggedFixture();
    f.remnote.columnDocuments = [{ documentRemId: "doc", id: "column", title: "Article Source" }];
    (f.nodes.get("one") as ArticleRem).title = "%first";
    f.nodes.set("nested", {
      remId: "nested",
      title: "Child",
      remType: "document",
      parentRemId: "child",
    });
    f.nodes.set("grandchild", {
      remId: "grandchild",
      title: "Grandchild",
      remType: "document",
      parentRemId: "nested",
    });
    f.nodes.set("private-body", {
      remId: "private-body",
      title: "Child-only body",
      parentRemId: "grandchild",
    });
    const scan = await scanArticles(f.remnote, "doc", "published");
    const parent = scan.sources.find((source) => source.remId === "one") as NonNullable<
      (typeof scan.sources)[number]
    >;
    const child = scan.sources.find((source) => source.remId === "nested") as NonNullable<
      (typeof scan.sources)[number]
    >;
    const grandchild = scan.sources.find((source) => source.remId === "grandchild") as NonNullable<
      (typeof scan.sources)[number]
    >;
    expect(parent.nodes.map((node) => node.remId)).toEqual(["one", "child", "nested"]);
    expect(parent.nodes.at(-1)).toMatchObject({ nestedDocumentRef: true, depth: 2 });
    expect(child.nodes.map((node) => node.remId)).toEqual(["nested", "grandchild"]);
    expect(grandchild.nodes.map((node) => node.remId)).toEqual(["grandchild", "private-body"]);
    expect(child.columnTargets).toEqual(parent.columnTargets);
    expect(grandchild.columnTargets).toEqual(parent.columnTargets);
    (f.nodes.get("nested") as ArticleRem).title = "%Child";
    (f.nodes.get("private-body") as ArticleRem).title = "Changed child-only body";
    expect((await snapshotArticle(f.remnote, "one")).fingerprint).toBe(parent.fingerprint);
  });
  it("inherits draft status for unmarked nested Documents while respecting explicit child markers", async () => {
    const f = fixture();
    (f.nodes.get("one") as ArticleRem).title = "%%first";
    f.nodes.set("nested", {
      remId: "nested",
      title: "Child",
      remType: "document",
      parentRemId: "child",
    });
    f.nodes.set("formal", {
      remId: "formal",
      title: "%Formal child",
      remType: "document",
      parentRemId: "nested",
    });
    const scan = await scanArticles(f.remnote, "doc");
    expect(scan.sources.find((s) => s.remId === "nested")?.nodes[0]?.publicationDraft).toBe(true);
    expect(
      scan.sources.find((s) => s.remId === "formal")?.nodes[0]?.publicationDraft,
    ).toBeUndefined();
  });
  it("discovers new child Documents under an already verified, unmarked parent", async () => {
    const f = fixture();
    const source = await snapshotArticle(f.remnote, "one");
    f.state.receipts.push({
      source,
      slot: "old",
      title: "first",
      html: "<p>detail</p>",
      text: "detail",
      format: "[]",
      stage: "archived",
      articleId: "123",
      columnId: "col",
    });
    (f.nodes.get("one") as ArticleRem).title = "first";
    f.nodes.set("nested", {
      remId: "nested",
      title: "Child",
      remType: "document",
      parentRemId: "child",
    });
    f.nodes.set("body", { remId: "body", title: "Separate child body", parentRemId: "nested" });
    const scan = await scanArticles(f.remnote, "doc", undefined, undefined, f.state);
    expect(scan.sources.find((s) => s.remId === "nested")).toMatchObject({
      nestedParentRemId: "one",
    });
    expect(scan.sources.some((s) => s.remId === "one")).toBe(false);
  });
  it("rejects truncated tag search and repeated pagination cursors", async () => {
    const f = taggedFixture();
    f.remnote.tagged = async () => ({ results: [], truncated: true });
    await expect(scanArticles(f.remnote, "doc", "published")).rejects.toThrow("truncated");
    f.remnote.tagged = async () => ({ results: [], hasMore: true, nextCursor: "again" });
    await expect(scanArticles(f.remnote, "doc", "published")).rejects.toThrow("cursor");
    expect(f.posts()).toBe(0);
  });
  it("rechecks the trigger tag immediately before publication", async () => {
    const f = taggedFixture();
    f.publisher.check = async () => {
      (f.nodes.get("external") as ArticleRem).tags = [];
      return { id: "account", name: "author", urlToken: "author", columnId: "col" };
    };
    await expect(runArticles(f.options)).rejects.toThrow("trigger changed");
    expect(f.posts()).toBe(0);
    expect(f.state.receipts).toHaveLength(0);
  });
  it("keeps trigger tags and the marker when public verification fails", async () => {
    const f = taggedFixture();
    const verify = f.publisher.verify;
    f.publisher.verify = async (id) => ({ ...(await verify(id)), columnIds: [] });
    await expect(runArticles(f.options)).rejects.toThrow("readback mismatch");
    expect(f.tagCalls).toHaveLength(0);
    expect(f.nodes.get("external")?.title).toBe("%External title");
    expect(f.nodes.get("external")?.tags?.some((tag) => tag.tagRemId === "doc")).toBe(true);
  });
  it("detects an adapter that replaces unrelated tags instead of adding the completion tag", async () => {
    const f = taggedFixture();
    f.remnote.updateTags = async (id, add) => {
      (f.nodes.get(id) as ArticleRem).tags = add.map((tagRemId) => ({ tagRemId, name: tagRemId }));
    };
    await expect(runArticles(f.options)).rejects.toThrow("tag readback mismatch");
    expect(f.state.receipts[0]?.stage).toBe("verified");
    expect(f.nodes.get("external")?.title).toBe("%External title");
  });
  it("recovers an interrupted tag switch without publishing or moving the original again", async () => {
    const f = taggedFixture();
    const update = f.remnote.updateTags;
    if (!update) throw new Error("fixture tag adapter missing");
    let fail = true;
    f.remnote.updateTags = async (id, add, remove) => {
      await update(id, add, remove);
      if (fail && remove.includes("doc")) {
        fail = false;
        throw new Error("lost reply after tag removal");
      }
    };
    await expect(runArticles(f.options)).rejects.toThrow("lost reply");
    expect(f.state.receipts[0]?.stage).toBe("verified");
    expect(f.nodes.get("external")?.title).toBe("%External title");
    await runArticles(f.options);
    expect(f.posts()).toBe(1);
    expect(f.nodes.get("external")).toMatchObject({
      title: "External title",
      parentRemId: "elsewhere",
    });
    expect(f.state.receipts[0]?.stage).toBe("archived");
  });
  it("uses Shanghai windows and never catches up missed windows", () => {
    expect(publicationSlot(new Date("2026-11-14T03:29:59Z"))).toBeUndefined();
    expect(publicationSlot(new Date("2026-11-14T03:30:00Z"))).toBe("2026-11-14T11:30+08:00");
    expect(publicationSlot(new Date("2026-11-14T09:44:59Z"))).toBe("2026-11-14T17:30+08:00");
    expect(publicationSlot(new Date("2026-11-14T14:30:00Z"))).toBe("2026-11-14T22:30+08:00");
    expect(publicationSlot(new Date("2026-11-14T14:45:00Z"))).toBeUndefined();
    expect(publicationSlot(new Date("2026-11-14T15:30:00Z"))).toBeUndefined();
  });
  it("scans only marked direct article roots and ignores percent markers in unmarked bodies", async () => {
    const f = fixture();
    f.nodes.set("body-marker", {
      remId: "body-marker",
      title: "%Not an article",
      parentRemId: "group",
    });
    const read = f.remnote.read;
    f.remnote.read = async (id) => {
      if (id === "body-marker") throw new Error("must not scan this body");
      return read(id);
    };
    const scan = await scanArticles(f.remnote, "doc");
    expect(scan.sources.map((s) => s.remId)).toEqual(["one", "two"]);
    expect(scan.sources[0]?.nodes.map((n) => n.text)).toEqual(["first", "detail text"]);
  });
  it("keeps the bound Document identity when its display title is renamed", async () => {
    const f = fixture();
    (f.nodes.get("doc") as RemNode).title = "Renamed Article Source";
    expect((await scanArticles(f.remnote, "doc")).sources.map((source) => source.remId)).toEqual([
      "one",
      "two",
    ]);
  });
  it("preserves percent-prefixed body nodes inside one complete article", async () => {
    const f = fixture();
    (f.nodes.get("child") as RemNode).title = "%nested";
    const scan = await scanArticles(f.remnote, "doc");
    expect(scan.blocked).toEqual([]);
    expect(scan.sources.map((s) => s.remId)).toEqual(["one", "two"]);
    expect(scan.sources[0]?.nodes[1]?.text).toBe("%nested");
  });
  it("blocks publication when the native editor would flatten a sixth list level", async () => {
    const f = fixture();
    let parentRemId = "child";
    for (let depth = 2; depth <= 6; depth++) {
      const remId = `deep-${depth}`;
      f.nodes.set(remId, { remId, title: `Independent level ${depth}`, parentRemId });
      parentRemId = remId;
    }
    await expect(runArticles(f.options)).rejects.toThrow("five list levels");
    expect(f.posts()).toBe(0);
    expect(f.state.receipts).toHaveLength(0);
  });
  it("accepts deep sources only when the agreed overflow representation was prepared", async () => {
    const f = fixture();
    let parentRemId = "child";
    for (let depth = 2; depth <= 8; depth++) {
      const remId = `overflow-${depth}`;
      f.nodes.set(remId, { remId, title: `Another source level ${depth}`, parentRemId });
      parentRemId = remId;
    }
    const source = await snapshotArticle(f.remnote, "one");
    const content = {
      title: "Independent deep article",
      text: "Complete independent article body",
    };
    expect(() => validateArticle(source, content, f.state)).toThrow("five list levels");
    expect(() =>
      validateArticle(source, { ...content, hierarchyMode: "section-headings" }, f.state),
    ).toThrow("five list levels");
    expect(() =>
      validateArticle(source, { ...content, hierarchyMode: "overflow-spaces" }, f.state),
    ).not.toThrow();
  });
  it("binds the AI tag into freshness checks without hashing unrelated completion tags", async () => {
    const f = fixture();
    const child = f.nodes.get("child") as ArticleRem;
    child.tags = [{ tagRemId: "ai-tag", name: "AI Generated" }];
    const before = await snapshotArticle(f.remnote, "one", false, "ai-tag");
    child.tags.push({ tagRemId: "other", name: "Other" });
    expect((await snapshotArticle(f.remnote, "one", false, "ai-tag")).fingerprint).toBe(
      before.fingerprint,
    );
    child.tags = [];
    expect((await snapshotArticle(f.remnote, "one", false, "ai-tag")).fingerprint).not.toBe(
      before.fingerprint,
    );
    child.tags = [{ tagRemId: "ai-tag", name: "AI Generated" }];
    f.publisher.check = async () => {
      child.tags = [];
      return { id: "account", name: "Author", urlToken: "author", columnId: "col" };
    };
    await expect(runArticles({ ...f.options, aiGeneratedTagRemId: "ai-tag" })).rejects.toThrow(
      "source changed",
    );
    expect(f.posts()).toBe(0);
  });
  it("keeps AI tag freshness valid through both document and external completion", async () => {
    for (const external of [false, true]) {
      const f = external ? taggedFixture() : fixture();
      const rootId = external ? "external" : "one";
      const root = f.nodes.get(rootId) as ArticleRem;
      root.tags = [...(root.tags ?? []), { tagRemId: "ai-tag", name: "AI Generated" }];
      const result = await runArticles({ ...f.options, aiGeneratedTagRemId: "ai-tag" });
      expect(result).toMatchObject({ published: 1, archived: 1 });
      expect(f.state.receipts[0]?.source.aiGeneratedTagRemId).toBe("ai-tag");
      expect(root.tags.some((tag) => tag.tagRemId === "ai-tag")).toBe(true);
    }
  });
  it("publishes a double percent draft and exposes its marked original only for promotion", async () => {
    const f = fixture();
    const root = f.nodes.get("one") as RemNode;
    root.title = "%%first";
    (f.nodes.get("two") as RemNode).title = "%%%ignored";
    expect((await scanArticles(f.remnote, "doc")).sources.map((s) => s.remId)).toEqual(["one"]);
    expect(await runArticles(f.options)).toMatchObject({ published: 1, archived: 1 });
    expect(f.state.receipts[0]?.title).toBe("first (draft)");
    expect(root.title).toBe("first");
    expect(root.parentRemId).toBe("doc");
    expect(f.nodes.get("one")?.tags).toContainEqual({ tagRemId: "published", name: "已发布" });
    expect(f.nodes.get("child")?.parentRemId).toBe("one");
    root.title = "%first";
    const scan = await scanArticles(f.remnote, "doc");
    expect(scan.sources).toEqual([]);
    expect(scan.promotions.map((s) => s.remId)).toEqual(["one"]);
  });
  it("skips a red node and its unread descendants while preserving the parent and sibling", async () => {
    const f = fixture();
    f.nodes.set("red", { remId: "red", title: "black and red", parentRemId: "child", media: [{}] });
    f.nodes.set("hidden", { remId: "hidden", title: "must not be read", parentRemId: "red" });
    f.nodes.set("normal", { remId: "normal", title: " more text", parentRemId: "child" });
    f.remnote.richText = async (id) => {
      if (id === "hidden") throw new Error("red descendants must not be read");
      if (id === "red") return null;
      return [{ text: f.nodes.get(id)?.title }];
    };
    const source = await snapshotArticle(f.remnote, "one");
    expect(source.omittedRedRemIds).toEqual(["red"]);
    expect(source.nodes.map(({ remId, depth }) => [remId, depth])).toEqual([
      ["one", 0],
      ["child", 1],
      ["normal", 2],
    ]);
    expect(await runArticles(f.options)).toMatchObject({ published: 1, archived: 1 });
    expect(f.state.receipts[0]?.text).toBe("detail text more text");
    expect(f.nodes.get("hidden")?.parentRemId).toBe("red");
  });
  it("blocks media and unresolved references instead of silently omitting them", async () => {
    const f = fixture();
    (f.nodes.get("child") as RemNode).media = [{}];
    await expect(snapshotArticle(f.remnote, "one")).rejects.toThrow("media");
    delete (f.nodes.get("child") as RemNode).media;
    (f.nodes.get("child") as RemNode).title = "[[unknown]]";
    await expect(snapshotArticle(f.remnote, "one")).rejects.toThrow("unresolved");
  });
  it("resolves explicit references as visible text without reading referenced subtrees", async () => {
    const f = fixture();
    Object.assign(f.nodes.get("child") as RemNode, {
      title: "[[id:elsewhere]]",
      inlineRefs: [{ targetRemId: "elsewhere", text: "label" }],
    });
    expect((await snapshotArticle(f.remnote, "one")).nodes[1]?.text).toBe("label");
  });
  it("publishes one article, verifies it, and tags the same original tree in place", async () => {
    const f = fixture();
    expect(await runArticles(f.options)).toMatchObject({ published: 1, archived: 1 });
    expect(f.nodes.get("one")).toMatchObject({
      parentRemId: "doc",
      title: "first",
      tags: [{ tagRemId: "published", name: "已发布" }],
    });
    expect(f.nodes.get("child")?.parentRemId).toBe("one");
    expect(f.nodes.get("two")?.title).toBe("%second");
    expect(f.state.receipts[0]?.stage).toBe("archived");
    expect(f.state.receipts[0]?.url).toBe("https://zhuanlan.zhihu.com/p/101");
    expect(f.persisted()).not.toContain("PRIVATE");
  });
  it("does not publish twice in one slot even if another node is pending", async () => {
    const f = fixture();
    await runArticles(f.options);
    await runArticles(f.options);
    expect(f.posts()).toBe(1);
    f.options.now = new Date("2026-11-14T09:30:00Z");
    await runArticles(f.options);
    expect(f.posts()).toBe(2);
  });
  it("does not mutate anything outside publication windows", async () => {
    const f = fixture();
    f.options.now = new Date("2026-11-14T02:00:00Z");
    expect((await runArticles(f.options)).status).toBe("outside-window");
    expect(f.posts()).toBe(0);
    expect(f.state.receipts).toEqual([]);
  });
  it("does not post if scanning outlasts the original publication window", async () => {
    const f = fixture();
    const result = await runArticles({
      ...f.options,
      currentTime: () => new Date("2026-11-14T03:46:00Z"),
    });
    expect(result.status).toBe("window-ended");
    expect(f.posts()).toBe(0);
    expect(f.state.receipts).toEqual([]);
  });
  it("fails closed when account identity changes", async () => {
    const f = fixture();
    f.publisher.check = async () => ({
      id: "other",
      name: "other",
      urlToken: "other",
      columnId: "col",
    });
    await expect(runArticles(f.options)).rejects.toThrow("account changed");
    expect(f.posts()).toBe(0);
  });
  it("rechecks source edits before the POST", async () => {
    const f = fixture();
    const check = f.publisher.check;
    f.publisher.check = async () => {
      (f.nodes.get("child") as RemNode).title = "edited";
      return check();
    };
    await expect(runArticles(f.options)).rejects.toThrow("source changed");
    expect(f.posts()).toBe(0);
  });
  it("persists the submission fence before posting and never replays an unknown result", async () => {
    const f = fixture();
    f.publisher.publish = async () => {
      expect(JSON.parse(f.persisted()).receipts[0].stage).toBe("submitting");
      throw new Error("connection lost");
    };
    await expect(runArticles(f.options)).rejects.toThrow("connection lost");
    await expect(runArticles(f.options)).rejects.toThrow("unknown publication");
    expect(f.nodes.get("one")?.parentRemId).toBe("doc");
  });
  it("never posts if saving the fence fails", async () => {
    const f = fixture();
    f.options.save = () => {
      throw new Error("disk full");
    };
    await expect(runArticles(f.options)).rejects.toThrow("disk full");
    expect(f.posts()).toBe(0);
  });
  it("retains the source if public content or author does not match", async () => {
    const f = fixture();
    f.publisher.verify = async (id) => ({
      id,
      authorId: "other",
      title: "wrong",
      text: "wrong",
      format: "[]",
      columnIds: ["col"],
      url: `https://zhuanlan.zhihu.com/p/${id}`,
    });
    await expect(runArticles(f.options)).rejects.toThrow("readback mismatch");
    expect(f.state.receipts[0]?.stage).toBe("published");
    expect(f.nodes.get("one")?.parentRemId).toBe("doc");
  });
  it("recovers a verified publication after tag failure without posting again", async () => {
    const f = fixture();
    const updateTags = f.remnote.updateTags;
    if (!updateTags) throw Error("fixture tag operation missing");
    f.remnote.updateTags = async () => {
      throw new Error("bridge unavailable");
    };
    await expect(runArticles(f.options)).rejects.toThrow("bridge unavailable");
    expect(f.posts()).toBe(1);
    f.remnote.updateTags = updateTags;
    f.options.now = new Date("2026-11-14T05:00:00Z");
    expect((await runArticles(f.options)).archived).toBe(1);
    expect(f.posts()).toBe(1);
  });
  it("recovers after the tag was added but the marker update failed", async () => {
    const f = fixture();
    const update = f.remnote.updateTitle;
    f.remnote.updateTitle = async () => {
      throw new Error("write failed");
    };
    await expect(runArticles(f.options)).rejects.toThrow("write failed");
    expect(f.nodes.get("one")?.parentRemId).toBe("doc");
    expect(f.nodes.get("one")?.tags?.some((tag) => tag.tagRemId === "published")).toBe(true);
    expect(f.nodes.get("one")?.title).toBe("%first");
    f.remnote.updateTitle = update;
    await runArticles(f.options);
    expect(f.posts()).toBe(1);
    expect(f.nodes.get("one")?.title).toBe("first");
  });
  it("preserves edits made after posting and does not archive changed content", async () => {
    const f = fixture();
    const verify = f.publisher.verify;
    f.publisher.verify = async (id) => {
      (f.nodes.get("child") as RemNode).title = "new draft";
      return verify(id);
    };
    await expect(runArticles(f.options)).rejects.toThrow("source changed after");
    expect(f.nodes.get("child")?.title).toBe("new draft");
    expect(f.nodes.get("one")?.parentRemId).toBe("doc");
  });
  it("blocks same content in another source node", async () => {
    const f = fixture();
    await runArticles(f.options);
    Object.assign(f.nodes.get("two") as RemNode, { title: "%first" });
    Object.assign(f.nodes.get("child2") as RemNode, { title: "detail text" });
    f.options.now = new Date("2026-11-14T09:30:00Z");
    await expect(runArticles(f.options)).rejects.toThrow("duplicate article");
    expect(f.posts()).toBe(1);
  });
  it("rejects changed list structure even when all visible words match", async () => {
    const f = fixture();
    const verify = f.publisher.verify;
    f.publisher.verify = async (id) => ({ ...(await verify(id)), format: "[flattened]" });
    await expect(runArticles(f.options)).rejects.toThrow("readback mismatch");
    expect(f.nodes.get("one")?.parentRemId).toBe("doc");
  });
  it("requires an exact Document and complete pagination", async () => {
    const f = fixture();
    (f.nodes.get("doc") as RemNode).remType = "text";
    await expect(scanArticles(f.remnote, "doc")).rejects.toThrow("Document");
    (f.nodes.get("doc") as RemNode).remType = "document";
    f.remnote.children = async () => ({ children: [], hasMore: true });
    await expect(scanArticles(f.remnote, "doc")).rejects.toThrow("pagination");
  });
  it("retains a published source until its configured column has accepted it", async () => {
    const f = fixture();
    const verify = f.publisher.verify;
    f.publisher.verify = async (id) => ({ ...(await verify(id)), columnIds: [] });
    await expect(runArticles(f.options)).rejects.toThrow("readback mismatch");
    expect(f.state.receipts[0]?.stage).toBe("published");
    expect(f.nodes.get("one")?.parentRemId).toBe("doc");
    f.publisher.verify = verify;
    await runArticles(f.options);
    expect(f.posts()).toBe(1);
    expect(f.nodes.get("one")?.parentRemId).toBe("doc");
    expect(f.nodes.get("one")?.tags?.some((tag) => tag.tagRemId === "published")).toBe(true);
  });
  it("adopts an explicitly identified matching manual publication without another POST", async () => {
    const f = fixture();
    const prepared = await f.publisher.prepare((await snapshotArticle(f.remnote, "one")).nodes);
    f.publisher.verify = async (id) => ({
      ...prepared,
      id,
      authorId: "account",
      title: "Author's manual title",
      columnIds: ["col"],
      url: `https://zhuanlan.zhihu.com/p/${id}`,
    });
    const options = { ...f.options, sourceRemId: "one", articleId: "123" };
    expect(await adoptPublishedArticle(options)).toMatchObject({
      status: "adopted",
      published: 0,
      archived: 1,
    });
    expect(f.posts()).toBe(0);
    expect(f.nodes.get("one")).toMatchObject({
      title: "first",
      parentRemId: "doc",
      tags: [{ tagRemId: "published", name: "已发布" }],
    });
    expect(f.state.receipts[0]?.title).toBe("Author's manual title");
    expect((await adoptPublishedArticle(options)).status).toBe("already-adopted");
    expect(f.state.receipts).toHaveLength(1);
  });
  it("refuses to adopt a manual article with different layout or column", async () => {
    const f = fixture();
    const prepared = await f.publisher.prepare((await snapshotArticle(f.remnote, "one")).nodes);
    f.publisher.verify = async (id) => ({
      ...prepared,
      format: "wrong-layout",
      id,
      authorId: "account",
      columnIds: ["col"],
      url: `https://zhuanlan.zhihu.com/p/${id}`,
    });
    await expect(
      adoptPublishedArticle({ ...f.options, sourceRemId: "one", articleId: "123" }),
    ).rejects.toThrow("does not match");
    expect(f.posts()).toBe(0);
    expect(f.state.receipts).toHaveLength(0);
    expect(f.nodes.get("one")?.parentRemId).toBe("doc");
  });
  it("numbers published articles and calendar days separately in Shanghai", () => {
    const state: ArticleState = { receipts: [] };
    expect(
      seriesTitle(
        "Title",
        new Date("2026-11-13T16:01:00Z"),
        "2026-11-13",
        { publishedCount: 1, maxOrdinal: 1 },
        state,
      ),
    ).toBe("Title（第2 篇 | day 2）");
    expect(
      seriesTitle(
        "Title（第7 篇 | day 5）",
        new Date("2026-11-14T12:00:00Z"),
        "2026-11-13",
        { publishedCount: 4, maxOrdinal: 7 },
        state,
      ),
    ).toBe("Title（第8 篇 | day 2）");
    expect(() =>
      seriesTitle(
        "Title",
        new Date("2026-11-14T12:00:00Z"),
        "2026-02-30",
        { publishedCount: 1, maxOrdinal: 1 },
        state,
      ),
    ).toThrow("start date");
    expect(() =>
      seriesTitle(
        "T".repeat(101),
        new Date("2026-11-14T12:00:00Z"),
        "2026-11-13",
        { publishedCount: 1, maxOrdinal: 1 },
        state,
      ),
    ).toThrow("exceeds");
  });
  it("uses the highest recorded ordinal even if an older article was removed from the column", async () => {
    const f = fixture();
    await runArticles(f.options);
    (f.state.receipts[0] as NonNullable<(typeof f.state.receipts)[0]>).title =
      "first（第9 篇 | day 1）";
    expect(
      seriesTitle(
        "Next",
        new Date("2026-11-14T10:00:00Z"),
        "2026-11-13",
        { publishedCount: 1, maxOrdinal: 1 },
        f.state,
      ),
    ).toBe("Next（第10 篇 | day 2）");
  });
  it("recovers the same creating draft when the editor only trims boundary title whitespace", async () => {
    const f = fixture();
    const source = await snapshotArticle(f.remnote, "one");
    const prepared = await f.publisher.prepare(source.nodes);
    f.state.drafts = [
      { source, ...prepared, title: `${prepared.title} `, status: "creating", draftId: "777" },
    ];
    const cloud = {
      ...prepared,
      id: "777",
      authorId: "account",
      state: "draft",
      editorUrl: "https://zhuanlan.zhihu.com/p/777/edit",
    };
    f.publisher.createDraft = async () => {
      throw Error("must reuse existing draft");
    };
    f.publisher.readDraft = async () => ({ ...cloud });
    f.publisher.writeDraft = async (_id, title) => ({ ...cloud, title });
    const saved = await saveReviewDraft({ ...f.options, sourceRemId: "one" });
    expect(saved.id).toBe("777");
    expect(f.state.drafts[0]?.title).toBe(prepared.title);
    expect(f.state.drafts[0]?.status).toBe("review");
    const prior = f.state.drafts[0];
    if (!prior) throw Error("missing draft");
    prior.title += " ";
    prior.status = "creating";
    f.publisher.readDraft = async () => ({ ...cloud, text: "author edit" });
    await expect(saveReviewDraft({ ...f.options, sourceRemId: "one" })).rejects.toThrow(
      "author edits",
    );
  });
  it("stores a real draft for review without consuming a publication or moving its source", async () => {
    const f = fixture();
    const prepare = f.publisher.prepare;
    const stamps: Array<string | undefined> = [];
    f.publisher.prepare = async (rows, stamp) => {
      stamps.push(stamp);
      return prepare(rows);
    };
    let creates = 0;
    let cloud = {
      id: "777",
      authorId: "account",
      title: "",
      text: "",
      format: "[]",
      state: "draft",
      editorUrl: "https://zhuanlan.zhihu.com/p/777/edit",
    };
    f.publisher.seriesStats = async () => ({ publishedCount: 1, maxOrdinal: 1 });
    f.publisher.createDraft = async () => {
      creates++;
      expect(JSON.parse(f.persisted()).drafts[0].status).toBe("creating");
      return { id: "777" };
    };
    f.publisher.readDraft = async () => ({ ...cloud });
    f.publisher.writeDraft = async (id, title, html) => {
      expect(JSON.parse(f.persisted()).drafts[0].draftId).toBe("777");
      cloud = { ...cloud, id, title, text: html.replace(/<[^>]+>/gu, "") };
      return { ...cloud };
    };
    const result = await saveReviewDraft({
      ...f.options,
      seriesStartDate: "2026-11-13",
      sourceRemId: "one",
    });
    expect(result).toMatchObject({
      status: "draft-review",
      title: "first",
      published: 0,
      moved: 0,
    });
    expect(f.state.receipts).toHaveLength(0);
    expect(stamps).toEqual(["待发布", "待发布"]);
    expect(f.state.drafts?.[0]?.seriesLabel).toBe("第2 篇 | day 2");
    expect(f.nodes.get("one")?.title).toBe("%first");
    await saveReviewDraft({ ...f.options, seriesStartDate: "2026-11-13", sourceRemId: "one" });
    expect(creates).toBe(1);
    // A held preview is skipped, so another eligible article can still be published.
    const draftCreator = f.publisher.createDraft;
    delete f.publisher.createDraft; // This fixture's creator is scoped to the review draft.
    await runArticles(f.options);
    f.publisher.createDraft = draftCreator;
    expect(f.state.receipts[0]?.source.remId).toBe("two");
    expect(f.posts()).toBe(1);
    cloud.title = "Author edit";
    await expect(
      saveReviewDraft({ ...f.options, seriesStartDate: "2026-11-13", sourceRemId: "one" }),
    ).rejects.toThrow("author edits");
    expect(cloud.title).toBe("Author edit");
  });
  it("persists the first submission time and compares duplicates without a changing footer", async () => {
    const f = fixture();
    const prepare = f.publisher.prepare;
    f.publisher.prepare = async (rows, stamp) => {
      const body = await prepare(rows);
      return stamp
        ? {
            ...body,
            html: `${body.html}<p>首次发布时间：${stamp}</p>`,
            text: `${body.text}${stamp}`,
          }
        : body;
    };
    await runArticles(f.options);
    expect(f.state.receipts[0]).toMatchObject({
      bodyText: "detail text",
      firstPublishedAt: "2026.11.14 11:30",
      text: "detail text2026.11.14 11:30",
    });
    (f.nodes.get("two") as RemNode).title = "%first";
    (f.nodes.get("child2") as RemNode).title = "detail text";
    await expect(
      runArticles({ ...f.options, now: new Date("2026-11-14T09:30:00Z") }),
    ).rejects.toThrow("duplicate article");
    expect(f.posts()).toBe(1);
    expect(f.state.receipts[0]?.firstPublishedAt).toBe("2026.11.14 11:30");
  });
  it("does not recreate a draft after an unknown creation result", async () => {
    const f = fixture();
    let attempts = 0;
    f.publisher.seriesStats = async () => ({ publishedCount: 1, maxOrdinal: 1 });
    f.publisher.createDraft = async () => {
      attempts++;
      throw new Error("connection lost");
    };
    f.publisher.readDraft = async () => {
      throw new Error("must not read an unknown ID");
    };
    f.publisher.writeDraft = async () => {
      throw new Error("must not write");
    };
    await expect(
      saveReviewDraft({ ...f.options, seriesStartDate: "2026-11-13", sourceRemId: "one" }),
    ).rejects.toThrow("connection lost");
    await expect(
      saveReviewDraft({ ...f.options, seriesStartDate: "2026-11-13", sourceRemId: "one" }),
    ).rejects.toThrow("unknown draft");
    expect(attempts).toBe(1);
    expect(f.posts()).toBe(0);
  });
  it("preserves an edited draft only when a new version is explicitly requested", async () => {
    const f = fixture();
    const source = await snapshotArticle(f.remnote, "one");
    const prepared = await f.publisher.prepare(source.nodes);
    f.state.drafts = [{ source, ...prepared, status: "review", draftId: "777" }];
    f.publisher.seriesStats = async () => ({ publishedCount: 1, maxOrdinal: 1 });
    const old = {
      ...prepared,
      id: "777",
      title: "Author edit",
      authorId: "account",
      state: "draft",
      editorUrl: "https://zhuanlan.zhihu.com/p/777/edit",
    };
    let fresh = {
      ...old,
      id: "888",
      title: "",
      html: "",
      text: "",
      editorUrl: "https://zhuanlan.zhihu.com/p/888/edit",
    };
    f.publisher.readDraft = async (id) => (id === "777" ? old : fresh);
    f.publisher.createDraft = async () => ({ id: "888" });
    f.publisher.writeDraft = async (_id, title, html) => {
      fresh = { ...fresh, title, html, text: prepared.text };
      return fresh;
    };
    await expect(
      saveReviewDraft({ ...f.options, sourceRemId: "one", seriesStartDate: "2026-11-13" }),
    ).rejects.toThrow("author edits");
    const result = await saveReviewDraft({
      ...f.options,
      sourceRemId: "one",
      seriesStartDate: "2026-11-13",
      newVersion: true,
    });
    expect(result.id).toBe("888");
    expect(old.title).toBe("Author edit");
    expect(f.state.previousDrafts?.[0]?.draftId).toBe("777");
    expect(f.state.drafts?.map((d) => d.draftId)).toEqual(["888"]);
    expect(f.posts()).toBe(0);
  });
  it("publishes an approved draft using its saved identity and a separate final series footer", async () => {
    const f = fixture();
    const source = await snapshotArticle(f.remnote, "one");
    const prepared = await f.publisher.prepare(source.nodes);
    const title = "first（第2 篇 | day 2）";
    f.state.drafts = [{ source, ...prepared, title, status: "ready", draftId: "777" }];
    f.publisher.seriesStats = async () => ({ publishedCount: 1, maxOrdinal: 1 });
    f.publisher.readDraft = async () => ({
      ...prepared,
      title,
      id: "777",
      authorId: "account",
      state: "draft",
      editorUrl: "https://zhuanlan.zhihu.com/p/777/edit",
    });
    let calls = 0;
    f.publisher.publish = async (actualTitle, _html, draft) => {
      calls++;
      expect(draft?.draftId).toBe("777");
      expect(actualTitle).toBe("first");
      return { id: "777" };
    };
    await runArticles({ ...f.options, seriesStartDate: "2026-11-13" });
    expect(calls).toBe(1);
    expect(f.state.receipts[0]?.articleId).toBe("777");
    expect(f.state.receipts[0]?.seriesLabel).toBe("第2 篇 | day 2");
    expect(f.state.drafts[0]?.status).toBe("published");
    expect(f.nodes.get("one")?.parentRemId).toBe("doc");
    expect(f.nodes.get("one")?.tags?.some((tag) => tag.tagRemId === "published")).toBe(true);
  });
  it("publishes only the exact approved draft on an explicit manual run outside the schedule", async () => {
    const f = fixture();
    const source = await snapshotArticle(f.remnote, "two");
    const prepared = await f.publisher.prepare(source.nodes);
    f.state.drafts = [{ source, ...prepared, status: "review", draftId: "777" }];
    f.publisher.readDraft = async () => ({
      ...prepared,
      id: "777",
      authorId: "account",
      state: "draft",
      editorUrl: "https://zhuanlan.zhihu.com/p/777/edit",
    });
    let posts = 0;
    f.publisher.publish = async (_title, _html, draft) => {
      posts++;
      expect(draft?.draftId).toBe("777");
      return { id: "777" };
    };
    const options = {
      ...f.options,
      now: new Date("2026-11-14T10:05:00Z"),
      manualSourceRemId: "two",
    };
    await expect(runArticles(options)).rejects.toThrow("exact approved");
    expect(posts).toBe(0);
    const reviewed = f.state.drafts[0];
    if (!reviewed) throw new Error("missing fixture draft");
    reviewed.status = "ready";
    expect(await runArticles(options)).toMatchObject({ published: 1, archived: 1 });
    expect(posts).toBe(1);
    expect(f.state.receipts[0]?.slot).toMatch(/^manual:two:/u);
    expect(f.nodes.get("one")?.title).toBe("%first");
    expect(f.nodes.get("two")?.parentRemId).toBe("doc");
    expect(f.nodes.get("two")?.tags?.some((tag) => tag.tagRemId === "published")).toBe(true);
  });
  it("stops if a mention target changes while preparing the final timestamp", async () => {
    const f = fixture();
    const prepare = f.publisher.prepare;
    let preparations = 0;
    f.publisher.prepare = async (rows) => ({
      ...(await prepare(rows)),
      mentionBindings: [{ name: "Example", id: (++preparations === 1 ? "a" : "b").repeat(32) }],
    });
    await expect(runArticles(f.options)).rejects.toThrow(
      "mention identity changed before submission",
    );
    expect(f.posts()).toBe(0);
    expect(f.state.receipts).toHaveLength(0);
  });
  it("preserves the reviewed mention identity even if a new resolution chooses another account", async () => {
    const f = fixture();
    const source = await snapshotArticle(f.remnote, "one");
    const prepared = await f.publisher.prepare(source.nodes);
    f.state.drafts = [
      {
        source,
        ...prepared,
        status: "ready",
        draftId: "777",
        mentionBindings: [{ name: "Example", id: "a".repeat(32) }],
      },
    ];
    f.publisher.prepare = async () => ({
      ...prepared,
      mentionBindings: [{ name: "Example", id: "b".repeat(32) }],
    });
    await expect(runArticles(f.options)).rejects.toThrow("mention identity changed after review");
    expect(f.posts()).toBe(0);
  });
  it("preserves cloud edits made after draft approval", async () => {
    const f = fixture();
    const source = await snapshotArticle(f.remnote, "one");
    const prepared = await f.publisher.prepare(source.nodes);
    f.state.drafts = [{ source, ...prepared, status: "ready", draftId: "777" }];
    f.publisher.readDraft = async () => ({
      ...prepared,
      text: "Author changed body",
      id: "777",
      authorId: "account",
      state: "draft",
      editorUrl: "https://zhuanlan.zhihu.com/p/777/edit",
    });
    await expect(runArticles(f.options)).rejects.toThrow("cloud draft changed");
    expect(f.posts()).toBe(0);
  });
  it("persists a newly provisioned cloud ID and recovers publication by readback without replay", async () => {
    const f = fixture();
    let creates = 0;
    let attempts = 0;
    f.publisher.createDraft = async () => {
      creates++;
      return { id: "777" };
    };
    f.publisher.readDraft = async () => ({
      id: "777",
      authorId: "account",
      title: "",
      text: "",
      format: "[]",
      state: "draft",
      editorUrl: "https://zhuanlan.zhihu.com/p/777/edit",
    });
    f.publisher.publish = async (_title, _html, draft) => {
      attempts++;
      expect(draft?.draftId).toBe("777");
      expect(draft?.cloudBefore?.title).toBe("");
      expect(JSON.parse(f.persisted()).receipts[0].articleId).toBe("777");
      throw new Error("response lost after publish");
    };
    await expect(runArticles(f.options)).rejects.toThrow("response lost");
    expect(f.state.receipts[0]?.stage).toBe("submitting");
    const recovered = await runArticles(f.options);
    expect(recovered.archived).toBe(1);
    expect(f.state.receipts[0]?.stage).toBe("archived");
    expect(attempts).toBe(1);
    expect(creates).toBe(1);
  });
  it("does not replay a known draft when public readback still says unpublished", async () => {
    const f = fixture();
    const source = await snapshotArticle(f.remnote, "one");
    const prepared = await f.publisher.prepare(source.nodes);
    f.state.receipts.push({
      source,
      ...prepared,
      stage: "submitting",
      articleId: "777",
      columnId: "col",
      slot: "earlier",
    });
    f.publisher.verify = async () => {
      throw new Error("article_not_published");
    };
    await expect(runArticles(f.options)).rejects.toThrow("article_not_published");
    expect(f.posts()).toBe(0);
    expect(f.state.receipts[0]?.stage).toBe("submitting");
  });
  it("detects repeated content despite the publication series suffix", async () => {
    const f = fixture();
    await runArticles(f.options);
    const receipt = f.state.receipts[0];
    if (!receipt) throw new Error("missing fixture receipt");
    receipt.title = "first（第1 篇 | day 1）";
    const second = f.nodes.get("two");
    const body = f.nodes.get("child2");
    if (!second || !body) throw new Error("missing fixture nodes");
    second.title = "%first";
    body.title = "detail text";
    await expect(
      runArticles({ ...f.options, now: new Date("2026-11-14T09:30:00Z") }),
    ).rejects.toThrow("duplicate article");
    expect(f.posts()).toBe(1);
  });
});

describe("unified article queue", () => {
  function unified() {
    const f = taggedFixture();
    f.remnote.secondary = { documentRemId: "short", publishedTagRemId: "archived" };
    f.remnote.columnDocuments = [{ documentRemId: "short", id: "col", title: "Short" }];
    f.nodes.set("short", { remId: "short", title: "Short", remType: "document" });
    f.nodes.set("archived", { remId: "archived", title: "已发布", parentRemId: "short" });
    f.nodes.set("old-note", {
      remId: "old-note",
      title: "%%plain",
      parentRemId: "short",
      remType: "text",
    });
    f.nodes.set("short-doc", {
      remId: "short-doc",
      title: "%Short",
      parentRemId: "short",
      remType: "document",
    });
    f.nodes.set("short-body", {
      remId: "short-body",
      title: "Independently complete body",
      parentRemId: "short-doc",
    });
    return f;
  }
  it("expands the marked column into its direct content parents, then clears the container marker", async () => {
    const f = unified();
    f.remnote.columnDocuments?.push({ documentRemId: "third", id: "other", title: "Third" });
    f.nodes.set("third", { remId: "third", title: "%Third", remType: "document" });
    f.nodes.set("root-a", { remId: "root-a", title: "A", remType: "text", parentRemId: "third" });
    f.nodes.set("body-a", { remId: "body-a", title: "Independent body A", parentRemId: "root-a" });
    f.nodes.set("root-b", {
      remId: "root-b",
      title: "B",
      remType: "document",
      parentRemId: "third",
    });
    f.nodes.set("body-b", { remId: "body-b", title: "Independent body B", parentRemId: "root-b" });
    f.nodes.set("done-third", { remId: "done-third", title: "已发布", parentRemId: "third" });
    f.nodes.set("already", {
      remId: "already",
      title: "Previously published",
      remType: "document",
      parentRemId: "third",
      tags: [{ tagRemId: "done-third", name: "已发布" }],
    });
    f.nodes.set("already-body", {
      remId: "already-body",
      title: "Old body",
      parentRemId: "already",
    });
    f.nodes.set("leaf", {
      remId: "leaf",
      title: "Plain leaf",
      remType: "text",
      parentRemId: "third",
    });
    f.nodes.set("ignored", {
      remId: "ignored",
      title: "%%%Excluded",
      remType: "document",
      parentRemId: "third",
    });
    f.nodes.set("ignored-body", {
      remId: "ignored-body",
      title: "Excluded body",
      parentRemId: "ignored",
    });
    expect(await expandColumnPublicationMarkers(f.remnote, f.state)).toBe(2);
    expect(f.nodes.get("third")?.title).toBe("Third");
    expect(f.nodes.get("root-a")?.title).toBe("%A");
    expect(f.nodes.get("root-b")?.title).toBe("%B");
    expect(f.nodes.get("already")?.title).toBe("Previously published");
    expect(f.nodes.get("leaf")?.title).toBe("Plain leaf");
    expect(f.nodes.get("ignored")?.title).toBe("%%%Excluded");
    const scan = await scanArticles(f.remnote, "doc", "published");
    expect(
      scan.sources
        .filter((source) => source.columnParent?.documentRemId === "third")
        .map((source) => source.remId),
    ).toEqual(["root-a", "root-b"]);
    expect(await expandColumnPublicationMarkers(f.remnote, f.state)).toBe(0);
  });
  it("leaves the container marker recoverable when a child's title write fails", async () => {
    const f = unified();
    f.remnote.columnDocuments?.push({ documentRemId: "third", id: "other", title: "Third" });
    f.nodes.set("third", { remId: "third", title: "%Third", remType: "document" });
    for (const id of ["a", "b"]) {
      f.nodes.set(id, { remId: id, title: id, remType: "document", parentRemId: "third" });
      f.nodes.set(`${id}-body`, {
        remId: `${id}-body`,
        title: "Independent body",
        parentRemId: id,
      });
    }
    const update = f.remnote.updateTitle;
    f.remnote.updateTitle = async (id, title) => {
      if (id === "b") throw Error("write interrupted");
      await update(id, title);
    };
    await expect(expandColumnPublicationMarkers(f.remnote, f.state)).rejects.toThrow(
      "write interrupted",
    );
    expect(f.nodes.get("third")?.title).toBe("%Third");
    expect(f.nodes.get("a")?.title).toBe("%a");
    f.remnote.updateTitle = update;
    expect(await expandColumnPublicationMarkers(f.remnote, f.state)).toBe(1);
    expect(f.nodes.get("third")?.title).toBe("Third");
    expect(f.nodes.get("b")?.title).toBe("%b");
  });
  it("discovers a third physical source, derives its column without a tag and merges exact tag IDs", async () => {
    const f = unified();
    const column = { documentRemId: "third", id: "other", title: "Third" };
    f.remnote.columnDocuments?.push(column);
    f.nodes.set("third", { remId: "third", title: "Third", remType: "document" });
    f.nodes.set("note", { remId: "note", title: "%New", remType: "text", parentRemId: "third" });
    f.nodes.set("detail", {
      remId: "detail",
      title: "%Not a separate post",
      parentRemId: "note",
      remType: "text",
    });
    f.publisher.columnsForTags = async (names) =>
      names.map((title) => ({ id: title === "Third" ? "other" : "col", title }));
    const read = async () =>
      (await scanArticles(f.remnote, "doc", "published")).sources.find((n) => n.remId === "note");
    const source = await read();
    if (!source) throw Error("missing source");
    expect(await resolveArticleColumns(f.publisher, source)).toEqual([
      { id: "other", title: "Third" },
    ]);
    const note = f.nodes.get("note") as ArticleRem;
    note.tags = [
      { tagRemId: "wrong", name: "Short" },
      { tagRemId: "third", name: "Third" },
    ];
    expect((await read())?.columnTargets).toEqual([column]);
    note.tags.push({ tagRemId: "short", name: "Short" });
    expect((await read())?.columnTargets).toEqual(f.remnote.columnDocuments);
    f.publisher.columnsForTags = async () => [];
    await expect(resolveArticleColumns(f.publisher, source)).rejects.toThrow("column");
    const { archiveArticle } = await import("./remnote-zhihu.js");
    await archiveArticle(f.remnote, "doc", {
      source,
      stage: "verified",
      columnId: "other",
      columnIds: ["other"],
      slot: "manual",
      title: "New",
      html: "body",
      text: "body",
      format: "[]",
    });
    expect(note.parentRemId).toBe("third");
    const tag = note.tags?.find((item) => f.nodes.get(item.tagRemId)?.title === "已发布");
    expect(f.nodes.get(tag?.tagRemId ?? "")).toMatchObject({
      title: "已发布",
      parentRemId: "third",
    });
    expect(note.title).toBe("New");
  });
  it("resolves an external column tag by ID and defers its archive bucket until verified", async () => {
    const f = unified();
    const column = { documentRemId: "third", id: "other", title: "Third" };
    f.remnote.columnDocuments?.push(column);
    f.nodes.set("third", { remId: "third", title: "Third", remType: "document" });
    const root = f.nodes.get("external") as ArticleRem;
    root.tags = [{ tagRemId: "third", name: "Third" }];
    const scan = await scanArticles(f.remnote, "doc", "published");
    const source = scan.sources.find((s) => s.remId === "external");
    if (!source) throw Error("external document not scanned");
    expect(source.columnTargets).toEqual([column]);
    expect(source.tagTrigger?.triggerTagRemId).toBe("third");
    expect([...f.nodes.values()].some((n) => n.parentRemId === "third")).toBe(false);
    const { archiveArticle } = await import("./remnote-zhihu.js");
    await archiveArticle(f.remnote, "doc", {
      source,
      stage: "verified",
      columnId: "other",
      columnIds: ["other"],
      slot: "manual",
      title: "External title",
      html: "body",
      text: "body",
      format: "[]",
    });
    expect(root.parentRemId).toBe("elsewhere");
    expect(f.nodes.get(root.tags?.[0]?.tagRemId ?? "")).toMatchObject({
      title: "已发布",
      parentRemId: "third",
    });
  });
  it("does not grant a type exception to a configured queue without a matching column", async () => {
    const f = unified();
    f.remnote.columnDocuments = [];
    expect((await scanArticles(f.remnote, "doc", "published")).sources.map((n) => n.remId)).toEqual(
      ["external", "short-doc"],
    );
  });
  it.each(["text", "concept", "descriptor", "dailyDocument"])(
    "allows %s only directly under the secondary document",
    async (remType) => {
      const f = unified();
      f.nodes.set("primary", { remId: "primary", parentRemId: "doc", title: "%primary", remType });
      f.nodes.set("nested", {
        remId: "nested",
        parentRemId: "archived",
        title: "%nested",
        remType,
      });
      f.nodes.set("writing", { remId: "writing", parentRemId: "short", title: "撰写中" });
      f.nodes.set("promote", {
        remId: "promote",
        parentRemId: "writing",
        title: "%promote",
        remType,
      });
      f.nodes.set("unmarked", { remId: "unmarked", parentRemId: "short", title: "%%%no", remType });
      f.nodes.set("outside", {
        remId: "outside",
        parentRemId: "elsewhere",
        title: "%outside",
        remType,
        tags: [{ tagRemId: "short", name: "Short" }],
      });
      f.nodes.set("short-text", {
        remId: "short-text",
        parentRemId: "short",
        title: "%yes",
        remType,
        tags: [{ tagRemId: "short", name: "Short" }],
      });
      f.nodes.set("body", { remId: "body", parentRemId: "short-text", title: "%detail", remType });
      const scan = await scanArticles(f.remnote, "doc", "published");
      expect(scan.sources.map((s) => s.remId)).toEqual([
        "external",
        "old-note",
        "short-doc",
        "short-text",
      ]);
      expect(scan.promotions).toEqual([]);
      expect(scan.sources.at(-1)?.nodes[1]?.text).toBe("%detail");
    },
  );
  it("isolates an unreadable marked root and rejects a changed physical parent", async () => {
    const f = unified();
    f.nodes.set("bad", {
      remId: "bad",
      title: "",
      parentRemId: "short",
      unreadableMarkedRoot: true,
    });
    const read = f.remnote.read;
    f.remnote.read = async (id) =>
      id === "old-note" ? { ...(await read(id)), parentRemId: "elsewhere" } : read(id);
    const scan = await scanArticles(f.remnote, "doc", "published");
    expect(scan.blocked.sort()).toEqual(["bad", "old-note"]);
    expect(scan.sources.map((s) => s.remId)).toEqual(["external", "short-doc"]);
  });
  it("combines both inputs without losing archive routing", async () => {
    const f = unified();
    const scan = await scanArticles(f.remnote, "doc", "published");
    expect(scan.sources.map((s) => s.remId)).toEqual(["external", "old-note", "short-doc"]);
    expect(scan.sources[1]?.archiveBinding).toEqual(f.remnote.secondary);
    const source = scan.sources[2];
    if (!source) throw Error("missing article");
    const { archiveArticle } = await import("./remnote-zhihu.js");
    await archiveArticle(f.remnote, "doc", {
      source,
      stage: "verified",
      columnId: "",
      columnIds: [],
      slot: "manual",
      title: "Short",
      html: "body",
      text: "body",
      format: "[]",
    });
    expect(f.nodes.get("short-doc")?.parentRemId).toBe("short");
    expect(f.nodes.get("short-doc")?.tags?.some((tag) => tag.tagRemId === "archived")).toBe(true);
    expect(f.nodes.get("old-note")?.title).toBe("%%plain");
  });
  it("uses one shared published tag for direct and external column articles without creating a local tag", async () => {
    const f = unified();
    f.remnote.sharedPublishedTagRemId = "published";
    f.remnote.columnDocuments?.push({ documentRemId: "third", id: "other", title: "Third" });
    f.nodes.set("third", { remId: "third", title: "Third", remType: "document" });
    const external = f.nodes.get("external") as ArticleRem;
    external.tags = [
      { tagRemId: "third", name: "Third" },
      { tagRemId: "private-tag", name: "Keep" },
    ];
    const scan = await scanArticles(f.remnote, "doc", "published");
    const { archiveArticle } = await import("./remnote-zhihu.js");
    for (const id of ["external", "short-doc"]) {
      const source = scan.sources.find((item) => item.remId === id);
      if (!source) throw Error("missing article");
      await archiveArticle(
        f.remnote,
        "doc",
        {
          source,
          stage: "verified",
          columnId: "col",
          slot: "manual",
          title: source.nodes[0]?.text ?? "",
          html: "body",
          text: "body",
          format: "[]",
        },
        "published",
      );
    }
    expect(f.nodes.get("short-doc")?.tags).toEqual([{ tagRemId: "published", name: "已发布" }]);
    expect(external.tags).toEqual([
      { tagRemId: "private-tag", name: "Keep" },
      { tagRemId: "published", name: "已发布" },
    ]);
    expect([...f.nodes.values()].some((item) => item.parentRemId === "third")).toBe(false);
    (f.nodes.get("short-doc") as ArticleRem).title = "%Short";
    expect(
      (await scanArticles(f.remnote, "doc", "published")).promotions.map((item) => item.remId),
    ).toContain("short-doc");
  });
  it("blocks duplicate external bindings instead of sending the same draft twice", async () => {
    const f = unified();
    f.nodes.get("external")?.tags?.push({ tagRemId: "short", name: "Short" });
    const scan = await scanArticles(f.remnote, "doc", "published");
    expect(scan.sources.map((s) => s.remId)).toEqual(["old-note", "short-doc"]);
    expect(scan.blocked).toEqual(["external"]);
  });
});
