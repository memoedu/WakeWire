import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ArticleDraft, ArticleReceipt, ArticleState } from "./remnote-zhihu.js";
import { publicReviews } from "./remnote-zhihu-public-reviews.js";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture() {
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
  const queue = publicReviews({
    home,
    accountId: "author",
    articles: true,
    revisions: true,
    digests: true,
    readState: () => state,
    save: write,
    execute,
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
  return { home, queue, execute, version, write, draft, state, receipt };
}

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
