import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ArticleDraft, ArticleReceipt, ArticleState } from "./remnote-zhihu.js";
import { deferScheduledAudit, publicReviews } from "./remnote-zhihu-public-reviews.js";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(digestAutoPublishFrom?: string, automaticRevisions = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "public-review-"));
  directories.push(home);
  const source = {
    remId: "source",
    parentRemId: "queue",
    fingerprint: "snapshot",
    nodes: [{ remId: "source", remType: "document", title: "%article", depth: 0, text: "article" }],
  };
  const draft: ArticleDraft = {
    draftId: "11",
    status: "ready",
    reviewMode: "automatic",
    source,
    title: "Article",
    html: "<p>Body</p>",
    text: "Body",
    format: "{}",
  };
  const state: ArticleState = {
    receipts: [],
    drafts: [draft, { ...draft, draftId: "22", status: "review", title: "Deferred manual draft" }],
    reviews: [
      {
        sourceRemId: "source",
        title: "Article",
        draftId: "11",
        fingerprint: "snapshot",
        status: "approved",
        checkedAt: "2026-12-21T01:30:00Z",
        slot: "slot",
        issues: [],
      },
    ],
  };
  const execute = vi.fn(async (_command: string, _target: string, _version: string) => {});
  const write = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value));
  const refresh = vi.fn(async () => ({ reviewed: 1, approved: 1, blocked: 0 }));
  const queue = publicReviews({
    home,
    accountId: "author",
    articles: true,
    revisions: true,
    automaticRevisions,
    digests: true,
    digestAutoPublishFrom,
    readState: () => state,
    save: write,
    execute,
    refresh,
  });
  const version = () => queue.list().batches[0]?.revision ?? "";
  const receipt = (stage: ArticleReceipt["stage"]) =>
    ({
      stage,
      articleId: "11",
      source,
      slot: "manual",
      title: draft.title,
      html: draft.html,
      text: draft.text,
      format: draft.format,
      columnId: "",
    }) satisfies ArticleReceipt;
  return { home, queue, execute, refresh, version, write, draft, state, receipt };
}

it("automatically submits only a verified original revision and keeps first publication awaiting approval", async () => {
  const f = fixture(undefined, true);
  const source = { ...f.draft.source, remId: "published-source" };
  const version = "b".repeat(64);
  const record = {
    articleId: "33",
    previewId: "44",
    prepared: { title: "Revision" },
    source,
    expectedPublic: { id: "33", state: "published", author: { id: "author" } },
    stage: "approved",
    version,
  };
  f.state.receipts.push({ ...f.receipt("archived"), articleId: "33", source });
  f.state.syncFeedback = {
    updatedAt: "now",
    phase: "sync",
    issues: 0,
    articles: [
      {
        articleId: "33",
        sourceRemId: source.remId,
        title: "Revision",
        status: "revision-approved",
        issues: [],
        version,
      },
    ],
  };
  const write = () =>
    f.write(path.join(f.home, "sync-state.json"), { revisions: { "33": record } });
  write();
  expect(f.queue.list().batches).toHaveLength(1);
  f.execute.mockImplementationOnce(async () => {
    record.stage = "completed";
    write();
  });
  await f.queue.processApproved();
  await f.queue.processApproved();
  expect(f.execute.mock.calls).toEqual([["publish-auto-revision", "33", version]]);
  expect(f.queue.list().batches).toHaveLength(1);
  expect(f.queue.list().history[0]?.status).toBe("public");
});

it("never automatically replays a conflicted or uncertain revision", async () => {
  const f = fixture(undefined, true);
  const source = { ...f.draft.source, remId: "published-source" };
  const version = "b".repeat(64);
  f.state.receipts.push({ ...f.receipt("archived"), articleId: "33", source });
  const feedback = {
    articleId: "33",
    sourceRemId: source.remId,
    title: "Revision",
    status: "revision-approved",
    issues: ["conflict"],
    version,
  };
  f.state.syncFeedback = { updatedAt: "now", phase: "sync", issues: 1, articles: [feedback] };
  const record = {
    articleId: "33",
    previewId: "44",
    prepared: { title: "Revision" },
    source,
    expectedPublic: { id: "33", state: "published", author: { id: "author" } },
    stage: "approved",
    version,
  };
  f.write(path.join(f.home, "sync-state.json"), { revisions: { "33": record } });
  await f.queue.tick();
  expect(f.execute).not.toHaveBeenCalled();
  feedback.issues = [];
  f.state.syncFeedback.issues = 0;
  // A previously blocked version requires fault reconciliation. A new verified
  // version can proceed independently under the standing edit authorization.
  await f.queue.tick();
  expect(f.execute).not.toHaveBeenCalled();
  record.version = "c".repeat(64);
  feedback.version = record.version;
  f.write(path.join(f.home, "sync-state.json"), { revisions: { "33": record } });
  await f.queue.tick();
  await f.queue.tick();
  expect(f.execute).toHaveBeenCalledTimes(1);
  expect(f.queue.list().history[0]?.status).toBe("uncertain");
});

it("shows a safe publication blocker, permits a reviewed retry and hides the superseded failure", async () => {
  const f = fixture();
  const first = f.version();
  f.queue.approve(first);
  f.execute.mockRejectedValueOnce(new Error("invalid_format: ai-todo private_payload"));
  await expect(f.queue.processApproved()).rejects.toThrow("invalid_format");
  const blocked = f.queue.list();
  expect(blocked.history[0]).toMatchObject({
    status: "blocked",
    reason: "标签配置与发布器不兼容，未提交",
  });
  expect(blocked.history[0]?.series).toContain("标签配置");
  expect(JSON.stringify(blocked)).not.toContain("private_payload");
  expect(
    fs.readFileSync(path.join(f.home, "public-reviews", `${first}.json`), "utf8"),
  ).not.toContain("private_payload");
  f.draft.html = "<p>Reviewed again</p>";
  f.execute.mockImplementationOnce(async () => {
    f.state.receipts.push(f.receipt("verified"));
  });
  expect(f.queue.approve(f.version())?.history).toHaveLength(1);
  await f.queue.processApproved();
  expect(f.queue.list().history[0]?.status).toBe("public");
  expect(f.execute).toHaveBeenCalledTimes(2);
});

it("settles an interrupted publication from a matching readback only under the worker lock", async () => {
  const f = fixture();
  const revision = f.version();
  f.queue.approve(revision);
  await f.queue.processApproved();
  const filename = path.join(f.home, "public-reviews", `${revision}.json`);
  const job = () => JSON.parse(fs.readFileSync(filename, "utf8"));
  expect(job().status).toBe("uncertain");
  f.state.receipts.push(f.receipt("published"));
  await f.queue.processApproved();
  expect(job().status).toBe("uncertain");
  f.state.receipts[0] = f.receipt("archived");
  const html = f.draft.html;
  f.draft.html = "<p>Other version</p>";
  await f.queue.processApproved();
  expect(job().status).toBe("uncertain");
  f.draft.html = html;
  expect(f.queue.list().history[0]?.status).toBe("public");
  expect(job().status).toBe("uncertain");
  await f.queue.processApproved();
  expect(job().status).toBe("public");
  expect(f.execute).toHaveBeenCalledTimes(1);
});

it("requires the same revision preview and a completed edit before settling a lost response", async () => {
  const f = fixture();
  const sync = path.join(f.home, "sync-state.json");
  const record = {
    articleId: "33",
    previewId: "44",
    prepared: { title: "Revision" },
    stage: "approved",
    version: "b".repeat(64),
  };
  const write = () => f.write(sync, { revisions: { "33": record } });
  write();
  f.state.receipts.push({ ...f.receipt("archived"), articleId: "33" });
  const revision = f.version();
  f.queue.approve(revision);
  await f.queue.tick();
  const filename = path.join(f.home, "public-reviews", `${revision}.json`);
  const status = () => JSON.parse(fs.readFileSync(filename, "utf8")).status;
  record.stage = "published";
  write();
  await f.queue.tick();
  expect(status()).toBe("uncertain");
  record.stage = "completed";
  record.previewId = "45";
  write();
  await f.queue.tick();
  expect(status()).toBe("uncertain");
  record.previewId = "44";
  write();
  await f.queue.tick();
  expect(status()).toBe("public");
  expect(f.execute).toHaveBeenCalledTimes(1);
});

it("only advances a batch after a confirmed publication and never replays an uncertain attempt", async () => {
  const f = fixture();
  const review = f.state.reviews?.[0];
  if (!review) throw Error("missing fixture review");
  for (const id of ["12", "13"]) {
    const source = {
      ...f.draft.source,
      remId: `source${id}`,
      nodes: f.draft.source.nodes.map((n) => ({ ...n, remId: `source${id}` })),
    };
    f.state.drafts?.push({ ...f.draft, source, draftId: id });
    f.state.reviews?.push({ ...review, sourceRemId: source.remId, draftId: id });
  }
  expect(f.queue.approveMany(f.queue.list().batches.map((b) => b.revision))?.history).toHaveLength(
    3,
  );
  f.execute.mockImplementationOnce(async () => {
    f.state.receipts.push(f.receipt("verified"));
  });
  await f.queue.processApproved();
  expect(f.execute).toHaveBeenCalledTimes(2);
  expect(
    f.queue
      .list()
      .history.map((r) => r.status)
      .sort(),
  ).toEqual(["approved", "public", "uncertain"]);
  await f.queue.processApproved();
  expect(f.execute.mock.calls.map((c) => c[1])).toEqual(["source", "source12", "source13"]);
});

it("lists only the eligible version, records one approval and reads back the original article id", async () => {
  const f = fixture();
  expect(f.queue.list().batches).toHaveLength(1);
  expect(f.queue.list().batches[0]?.items[0]?.url).toBe("https://zhuanlan.zhihu.com/p/11/edit");
  const revision = f.version();
  await f.queue.tick();
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.queue.approve(revision)?.history[0]?.status).toBe("approved");
  expect(f.queue.approve(revision)?.history).toHaveLength(1);
  f.execute.mockImplementationOnce(async () => {
    f.state.receipts.push(f.receipt("verified"));
  });
  await f.queue.tick();
  await f.queue.tick();
  expect(f.execute).toHaveBeenCalledExactlyOnceWith("publish-now", "source", revision);
  expect(f.queue.list().history[0]).toMatchObject({
    status: "public",
    url: "https://zhuanlan.zhihu.com/p/11",
  });
});

it("refuses a changed version both at approval and immediately before execution", async () => {
  const f = fixture();
  const first = f.version();
  f.draft.columnIds = ["new-column"];
  expect(f.queue.approve(first)).toBeNull();
  f.queue.approve(f.version());
  f.draft.html = "<p>Changed</p>";
  await f.queue.tick();
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.queue.list().history[0]?.status).toBe("blocked");
  expect(f.queue.list().batches).toHaveLength(1);
});

it("never replays an ambiguous publication and follows its independently verified receipt", async () => {
  const f = fixture();
  const revision = f.version();
  f.queue.approve(revision);
  f.execute.mockImplementationOnce(async () => {
    f.state.receipts.push(f.receipt("submitting"));
    throw Error("response lost");
  });
  await expect(f.queue.tick()).rejects.toThrow("response lost");
  await f.queue.tick();
  expect(f.queue.approve(revision)?.history[0]?.status).toBe("uncertain");
  expect(f.execute).toHaveBeenCalledTimes(1);
  f.state.receipts.splice(0, 1, f.receipt("archived"));
  expect(f.queue.list().history[0]?.status).toBe("public");
});

it("passes the original article and day bindings through the existing revision and digest executors", async () => {
  const f = fixture();
  const revisionVersion = "b".repeat(64),
    digestVersion = "c".repeat(64);
  const dir = path.join(f.home, "digests");
  fs.mkdirSync(dir);
  f.write(path.join(f.home, "sync-state.json"), {
    revisions: {
      "33": {
        articleId: "33",
        previewId: "44",
        prepared: { title: "Revision" },
        stage: "approved",
        version: revisionVersion,
      },
    },
  });
  f.write(path.join(dir, "2026-12-21.json"), {
    account: "author",
    day: "2026-12-21",
    title: "Daily",
    draftId: "55",
    stage: "review",
    version: digestVersion,
  });
  for (const title of ["Revision", "Daily"]) {
    const item = f.queue.list().batches.find((batch) => batch.items[0]?.title === title);
    expect(item).toBeDefined();
    f.queue.approve(item?.revision ?? "");
    await f.queue.tick();
  }
  expect(f.execute.mock.calls).toEqual([
    ["publish-revision", "33", revisionVersion],
    ["publish-digest", "2026-12-21", digestVersion],
  ]);
});

it("shows a scheduled digest without manual approval and reads back its automatic public receipt", () => {
  const f = fixture("2026-12-21");
  const dir = path.join(f.home, "digests");
  fs.mkdirSync(dir);
  const file = path.join(dir, "2026-12-21.json");
  const record = {
    account: "author",
    day: "2026-12-21",
    title: "Daily",
    draftId: "55",
    stage: "review",
    version: "c".repeat(64),
  };
  f.write(file, record);
  const batch = f.queue.list().batches.find((item) => item.items[0]?.title === "Daily");
  expect(batch?.waitingReason).toContain("自动公开");
  expect(f.queue.approve(batch?.revision ?? "")).toBeNull();
  f.write(file, {
    ...record,
    stage: "published",
    approvedVersion: record.version,
    pinId: "91",
    publicationMode: "automatic",
    publishedAt: "2026-12-22T00:06:00+08:00",
  });
  expect(f.queue.list().batches.some((item) => item.items[0]?.title === "Daily")).toBe(false);
  expect(f.queue.list().history[0]).toEqual({
    series: "知乎想法日报",
    title: "Daily",
    url: "https://www.zhihu.com/pin/91",
    status: "public",
  });
});

it("approves all exact article versions at once, including a public draft, without approving digests or stale versions", async () => {
  const f = fixture();
  const executorVersion = "b".repeat(64);
  f.write(path.join(f.home, "sync-state.json"), {
    revisions: {
      "33": {
        articleId: "33",
        previewId: "44",
        prepared: { title: "Public draft (draft)" },
        stage: "approved",
        version: executorVersion,
      },
    },
  });
  const dir = path.join(f.home, "digests");
  fs.mkdirSync(dir);
  f.write(path.join(dir, "2026-12-21.json"), {
    account: "author",
    day: "2026-12-21",
    title: "Daily",
    draftId: "55",
    stage: "review",
    version: "c".repeat(64),
  });
  const batches = f.queue.list().batches;
  const article = batches.find((batch) => batch.items[0]?.title === "Article")?.revision;
  const draft = batches.find((batch) => batch.items[0]?.title === "Public draft (draft)")?.revision;
  const digest = batches.find((batch) => batch.items[0]?.title === "Daily")?.revision;
  if (!article || !draft || !digest) throw Error("missing batch");
  for (const invalid of [
    [article, "f".repeat(64)],
    [article, article],
    [article, digest],
  ]) {
    expect(f.queue.approveMany(invalid)).toBeNull();
    expect(f.queue.list().history).toHaveLength(0);
  }
  const approved = f.queue.approveMany([article, draft]);
  expect(approved?.history.map((row) => row.status)).toEqual(["approved", "approved"]);
  expect(f.queue.approveMany([article, draft])?.history).toHaveLength(2);
  expect(f.queue.list().batches.map((batch) => batch.items[0]?.title)).toEqual(["Daily"]);
  await f.queue.tick();
  await f.queue.tick();
  expect(f.execute.mock.calls).toEqual([
    ["publish-now", "source", article],
    ["publish-revision", "33", executorVersion],
  ]);
});

it("queues a draft-only refresh, replaces the version, and rejects old approval", async () => {
  const f = fixture();
  const old = f.version();
  expect(f.queue.requestRefresh()).toMatchObject({ refresh: { status: "queued" }, batches: [] });
  expect(f.queue.requestRefresh()?.refresh?.status).toBe("queued");
  expect(f.queue.approve(old)).toBeNull();
  f.refresh.mockImplementationOnce(async () => {
    expect(f.queue.list().refresh?.status).toBe("running");
    f.draft.title = "Updated";
    f.draft.html = "<p>Updated</p>";
    return { reviewed: 1, approved: 1, blocked: 0 };
  });
  await f.queue.tick();
  expect(f.queue.list()).toMatchObject({
    refresh: { status: "completed" },
    batches: [{ items: [{ title: "Updated", url: "https://zhuanlan.zhihu.com/p/11/edit" }] }],
  });
  expect(f.version()).not.toBe(old);
  expect(f.queue.approve(old)).toBeNull();
  expect(f.execute).not.toHaveBeenCalled();
  await f.queue.tick();
  expect(f.refresh).toHaveBeenCalledTimes(1);
});

it("coalesces scheduled audits after a workbench batch without modifying the approved draft", async () => {
  const f = fixture();
  expect(deferScheduledAudit(f.home, f.write)).toBe(false);
  f.queue.approve(f.version());
  expect(f.queue.requestRefresh()).toBeNull();
  expect(deferScheduledAudit(f.home, f.write)).toBe(true);
  const request = f.queue.list().refresh;
  expect(request?.status).toBe("queued");
  expect(deferScheduledAudit(f.home, f.write)).toBe(true);
  expect(f.queue.list().refresh).toEqual(request);
  expect(f.execute).not.toHaveBeenCalled();
  f.execute.mockImplementationOnce(async () => {
    f.state.receipts.push(f.receipt("verified"));
  });
  await f.queue.tick();
  expect(f.execute).toHaveBeenCalledTimes(1);
  expect(f.refresh).not.toHaveBeenCalled();
  await f.queue.tick();
  expect(f.refresh).toHaveBeenCalledTimes(1);
  expect(f.queue.list().refresh?.status).toBe("completed");
  expect(deferScheduledAudit(f.home, f.write)).toBe(false);
});

it("resumes an interrupted audit once only after the worker is gone and all writes are settled", async () => {
  const f = fixture();
  const request = { status: "running", requestedAt: "2026-12-27T12:01:02Z" };
  const file = path.join(f.home, "public-review-refresh.json");
  const checkpoint = path.join(f.home, "sync-state.json");
  f.write(file, request);
  f.write(checkpoint, { auditCursor: "42", auditWorkerPid: process.pid });
  await f.queue.tick();
  expect(f.queue.list().refresh?.status).toBe("running");
  expect(f.refresh).not.toHaveBeenCalled();
  for (const [resumed, operations, succeeds] of [
    [true, {}, false],
    [false, { a: { stage: "draft-writing" } }, false],
    [false, {}, true],
  ] as const) {
    f.write(file, { ...request, resumed });
    f.write(checkpoint, { auditCursor: "42", auditWorkerPid: 1234, operations });
    const probe = vi.spyOn(process, "kill").mockImplementationOnce(() => {
      throw Object.assign(Error("stopped"), { code: "ESRCH" });
    });
    try {
      await f.queue.tick();
      expect(probe).toHaveBeenCalledWith(1234, 0);
    } finally {
      probe.mockRestore();
    }
    expect(f.queue.list().refresh).toMatchObject({
      requestedAt: request.requestedAt,
      status: succeeds ? "completed" : "failed",
    });
  }
  expect(f.refresh).toHaveBeenCalledTimes(1);
  expect(f.execute).not.toHaveBeenCalled();
});

it("keeps failed refreshes out of approval until a new refresh succeeds", async () => {
  const f = fixture();
  const old = f.version();
  f.queue.requestRefresh();
  f.refresh.mockRejectedValueOnce(Error("source unavailable"));
  await expect(f.queue.tick()).rejects.toThrow("source unavailable");
  expect(f.queue.list()).toMatchObject({ refresh: { status: "failed" }, batches: [] });
  expect(f.queue.approve(old)).toBeNull();
  f.queue.requestRefresh();
  await f.queue.tick();
  expect(f.queue.list().refresh?.status).toBe("completed");
  expect(f.queue.approve(old)).not.toBeNull();
});

it("shows a parent draft while preventing approval until its nested links are verified", async () => {
  const f = fixture();
  f.draft.source.nodes.push({
    remId: "child",
    remType: "document",
    title: "child",
    text: "child",
    depth: 1,
    nestedDocumentRef: true,
  });
  f.draft.nestedLinksReady = false;
  const pending = f.version();
  expect(f.queue.list().batches[0]?.waitingReason).toContain("子 Document");
  expect(f.queue.approve(pending)).toBeNull();
  f.draft.nestedLinksReady = true;
  expect(f.version()).not.toBe(pending);
  expect(f.queue.approve(f.version())?.history[0]?.status).toBe("approved");
  f.draft.nestedLinksReady = false;
  await f.queue.tick();
  expect(f.execute).not.toHaveBeenCalled();
});
