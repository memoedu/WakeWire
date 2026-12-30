import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ArticleDraft, ArticleState } from "./remnote-zhihu.js";
import { eligibleArticleSource, nestedPublicationWaiting } from "./remnote-zhihu.js";

type Kind = "article" | "revision" | "digest";
type Status = "approved" | "submitting" | "public" | "uncertain" | "blocked";
type Review = {
  kind: Kind;
  target: string;
  draftId: string;
  title: string;
  revision: string;
  executorVersion?: string;
  waitingReason?: string;
};
const problems = {
  tags: "标签配置与发布器不兼容，未提交",
  version: "审核版本已变化，请刷新后重新核对",
  account: "请核对知乎登录账号与专栏权限",
  verify: "提交结果待核对，请勿重复提交",
  prepare: "发布前核验失败，未提交",
} as const;
type Job = Review & {
  status: Status;
  approvedAt: string;
  mode?: "automatic-revision";
  problem?: keyof typeof problems;
};

// Persist a closed set of diagnostics. SDK failures can contain source content.
function failureKind(error: unknown): keyof typeof problems {
  const message = error instanceof Error ? error.message : "";
  if (/writing tag|writing label|ai-todo|callout|static_tags/iu.test(message)) return "tags";
  if (/LoginError|cookie_snapshot|account|column|permission/iu.test(message)) return "account";
  if (/review_version|reference_changed|snapshot|cloud draft changed|sync_revision/iu.test(message))
    return "version";
  return "prepare";
}
type RevisionRecord = {
  articleId: string;
  previewId: string;
  prepared: { title: string; nestedLinksReady?: boolean };
  source?: ArticleDraft["source"];
  expectedPublic?: { id?: string; state?: string; author?: { id?: string } };
  issue?: string;
  checkedAt?: string;
  stage: string;
  version: string;
};
type DigestRecord = {
  account: string;
  day: string;
  draftId: string;
  title: string;
  stage: string;
  version: string;
  approvedVersion?: string;
  pinId?: string;
  publicationMode?: "automatic" | "manual";
  submittedAt?: string;
  publishedAt?: string;
};
type RefreshResult = {
  reviewed: number;
  approved: number;
  blocked: number;
  synchronization?: { checked: number; pulled?: number | undefined; issues: number } | undefined;
};
type Refresh = {
  status: "queued" | "running" | "completed" | "failed";
  resumed?: true;
  requestedAt: string;
  finishedAt?: string;
  result?: RefreshResult;
};
type Options = {
  home: string;
  accountId: string;
  articles: boolean;
  revisions: boolean;
  automaticRevisions?: boolean;
  digests: boolean;
  digestAutoPublishFrom?: string | undefined;
  readState(): ArticleState;
  save(file: string, value: unknown): void;
  refresh(): Promise<RefreshResult>;
  execute(command: string, target: string, version: string): Promise<void>;
};

const versionPattern = /^[a-f0-9]{64}$/u;
const platformId = /^[1-9]\d*$/u;
const dayPattern = /^\d{4}-\d\d-\d\d$/u;

function digestVersion(account: string, ...parts: unknown[]) {
  return createHash("sha256")
    .update(JSON.stringify([account, ...parts]))
    .digest("hex");
}

export function articleReviewVersion(account: string, draft: ArticleDraft) {
  return digestVersion(
    account,
    "article",
    draft.draftId,
    draft.source,
    draft.title,
    draft.html,
    draft.text,
    draft.format,
    draft.tableOfContents,
    draft.columnIds,
    draft.referenceVersion,
    draft.mentionBindings,
    draft.seriesLabel,
    ...(draft.nestedLinksReady === undefined ? [] : [draft.nestedLinksReady]),
  );
}

function readOptional<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function jsonFiles(directory: string, accepts: RegExp) {
  try {
    return fs
      .readdirSync(directory)
      .filter((file) => file.endsWith(".json") && accepts.test(file.slice(0, -5)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
}

function reviewJobs(home: string) {
  const directory = path.join(home, "public-reviews");
  return jsonFiles(directory, versionPattern)
    .map((file) => readOptional<Job>(path.join(directory, file)))
    .filter((row) => row !== undefined);
}

function hasApprovedArticles(jobs: Job[]) {
  return jobs.some((job) => job.kind !== "digest" && job.status === "approved");
}

// Called by the draft-only scheduler under run.lock. Reuse the existing
// workbench refresh request so a scan cannot rewrite an approved batch.
export function deferScheduledAudit(home: string, save: Options["save"]) {
  const file = path.join(home, "public-review-refresh.json");
  const status = readOptional<Refresh>(file)?.status;
  if (status === "queued" || status === "running") return true;
  if (!hasApprovedArticles(reviewJobs(home))) return false;
  save(file, { status: "queued", requestedAt: new Date().toISOString() });
  return true;
}

export function publicReviews(options: Options) {
  const jobsDir = path.join(options.home, "public-reviews");
  const digestsDir = path.join(options.home, "digests");
  const refreshFile = path.join(options.home, "public-review-refresh.json");
  const readRefresh = () => readOptional<Refresh>(refreshFile);
  function snapshot() {
    const state = options.readState();
    const revisions =
      readOptional<{ revisions?: Record<string, RevisionRecord> }>(
        path.join(options.home, "sync-state.json"),
      )?.revisions ?? {};
    const digests = jsonFiles(digestsDir, dayPattern)
      .map((file) => readOptional<DigestRecord>(path.join(digestsDir, file)))
      .filter((row) => row?.account === options.accountId);
    const jobs = reviewJobs(options.home);
    const pending: Review[] = [];
    if (options.articles)
      for (const draft of state.drafts ?? []) {
        const id = draft.draftId;
        const target = draft.source.remId;
        const latest = state.reviews
          ?.filter((r) => r.sourceRemId === target)
          .sort((a, b) => b.checkedAt.localeCompare(a.checkedAt))[0];
        if (
          !id ||
          !platformId.test(id) ||
          !/^[\w-]+$/u.test(target) ||
          draft.status !== "ready" ||
          draft.reviewMode !== "automatic" ||
          !eligibleArticleSource(draft.source) ||
          latest?.status !== "approved" ||
          latest.draftId !== id ||
          latest.fingerprint !== draft.source.fingerprint ||
          state.receipts.some((r) => r.source.remId === target || r.articleId === id) ||
          state.syncFeedback?.articles.some(
            (r) => r.sourceRemId === target && r.status === "blocked",
          )
        )
          continue;
        pending.push({
          kind: "article",
          target,
          draftId: id,
          title: draft.title,
          revision: articleReviewVersion(options.accountId, draft),
          ...(nestedPublicationWaiting(draft.source, draft.nestedLinksReady)
            ? { waitingReason: "等待子 Document 文章公开并刷新超链接。" }
            : {}),
        });
      }
    if (options.revisions)
      for (const row of Object.values(revisions)) {
        if (
          row.stage !== "approved" ||
          !platformId.test(row.articleId) ||
          !platformId.test(row.previewId) ||
          !versionPattern.test(row.version)
        )
          continue;
        pending.push({
          kind: "revision",
          target: row.articleId,
          draftId: row.previewId,
          title: row.prepared.title,
          revision: digestVersion(
            options.accountId,
            "revision",
            row.articleId,
            row.previewId,
            row.version,
          ),
          executorVersion: row.version,
          ...(row.source && nestedPublicationWaiting(row.source, row.prepared.nestedLinksReady)
            ? { waitingReason: "等待子 Document 文章公开并刷新超链接。" }
            : {}),
        });
      }
    if (options.digests)
      for (const row of digests) {
        if (
          row?.stage !== "review" ||
          !dayPattern.test(row.day) ||
          !platformId.test(row.draftId) ||
          !versionPattern.test(row.version)
        )
          continue;
        pending.push({
          kind: "digest",
          target: row.day,
          draftId: row.draftId,
          title: row.title,
          revision: digestVersion(options.accountId, "digest", row.day, row.draftId, row.version),
          executorVersion: row.version,
          ...(options.digestAutoPublishFrom && row.day >= options.digestAutoPublishFrom
            ? { waitingReason: "该日期结束后自动公开，无须手动批准。" }
            : {}),
        });
      }
    return { pending, state, revisions, digests, jobs };
  }

  function published(job: Job, current: ReturnType<typeof snapshot>) {
    if (job.kind === "digest") {
      const row = current.digests.find((d) => d?.day === job.target);
      return row?.stage === "published" &&
        row.approvedVersion === job.executorVersion &&
        row.pinId &&
        platformId.test(row.pinId)
        ? `https://www.zhihu.com/pin/${row.pinId}`
        : undefined;
    }
    const id = job.kind === "revision" ? job.target : job.draftId;
    if (job.kind === "revision") {
      const row = current.revisions[id];
      if (row?.stage !== "completed" || row.version !== job.executorVersion) return undefined;
    }
    const row = current.state.receipts.find(
      (r) => r.articleId === id && (job.kind === "revision" || r.source.remId === job.target),
    );
    return row && ["verified", "archived"].includes(row.stage)
      ? `https://zhuanlan.zhihu.com/p/${id}`
      : undefined;
  }

  // The standing edit authorization follows the original verified publication.
  // A new draft, an unrelated article or a conflicted sync cannot inherit it.
  function automaticRevision(review: Review, current: ReturnType<typeof snapshot>) {
    if (!options.automaticRevisions || review.kind !== "revision") return false;
    const row = current.revisions[review.target];
    if (
      !row?.source?.remId ||
      row.issue ||
      row.previewId === row.articleId ||
      String(row.expectedPublic?.id) !== review.target ||
      row.expectedPublic?.state !== "published" ||
      row.expectedPublic.author?.id !== options.accountId
    )
      return false;
    const receipts = current.state.receipts.filter((r) => r.articleId === review.target);
    if (
      receipts.length !== 1 ||
      receipts[0]?.source.remId !== row.source.remId ||
      !["verified", "archived"].includes(receipts[0].stage)
    )
      return false;
    const feedback = current.state.syncFeedback?.articles.filter(
      (r) => r.articleId === review.target,
    );
    return (
      feedback?.length === 1 &&
      feedback[0]?.sourceRemId === row.source.remId &&
      feedback[0].status === "revision-approved" &&
      !feedback[0].issues.length &&
      (!feedback[0].version || feedback[0].version === row.version)
    );
  }

  function list() {
    const current = snapshot();
    const label = { article: "知乎文章", revision: "知乎文章修订", digest: "知乎想法日报" };
    const item = (review: Review) => ({
      series: label[review.kind],
      title: review.title,
      url: `https://zhuanlan.zhihu.com/p/${review.draftId}/edit`,
    });
    const refresh = readRefresh();
    const refreshing = refresh?.status === "queued" || refresh?.status === "running";
    const history = current.jobs
      .filter(
        (job) =>
          job.status !== "blocked" ||
          !current.jobs.some(
            (next) =>
              next.kind === job.kind &&
              next.target === job.target &&
              next.approvedAt > job.approvedAt,
          ),
      )
      .map((job) => {
        const url = published(job, current);
        const status = url
          ? "public"
          : job.status === "submitting" && !fs.existsSync(path.join(options.home, "run.lock"))
            ? "uncertain"
            : job.status;
        const reason =
          status === "uncertain"
            ? problems.verify
            : status === "blocked" && job.problem && Object.hasOwn(problems, job.problem)
              ? problems[job.problem]
              : undefined;
        return {
          at: job.approvedAt,
          row: {
            ...item(job),
            status,
            ...(url ? { url } : {}),
            ...(reason ? { reason, series: `${label[job.kind]} · ${reason}` } : {}),
          },
        };
      });
    for (const row of current.digests) {
      if (
        row?.publicationMode !== "automatic" ||
        !dayPattern.test(row.day) ||
        !platformId.test(row.draftId) ||
        !versionPattern.test(row.version) ||
        row.approvedVersion !== row.version ||
        current.jobs.some(
          (job) =>
            job.kind === "digest" && job.target === row.day && job.executorVersion === row.version,
        )
      )
        continue;
      const url =
        row.stage === "published" && row.pinId && platformId.test(row.pinId)
          ? `https://www.zhihu.com/pin/${row.pinId}`
          : undefined;
      if (!url && row.stage !== "submitting") continue;
      history.push({
        at: row.publishedAt ?? row.submittedAt ?? row.day,
        row: {
          series: label.digest,
          title: row.title,
          url: url ?? `https://zhuanlan.zhihu.com/p/${row.draftId}/edit`,
          status: url
            ? "public"
            : fs.existsSync(path.join(options.home, "run.lock"))
              ? "submitting"
              : "uncertain",
        },
      });
    }
    return {
      refresh: refresh ?? null,
      ...(current.state.columnIssues?.length ? { columnIssues: current.state.columnIssues } : {}),
      batches: current.pending
        .filter(
          (review) =>
            !(options.automaticRevisions && review.kind === "revision") &&
            (review.kind === "digest" || (!refreshing && refresh?.status !== "failed")),
        )
        .filter(
          (review) =>
            !current.jobs.some(
              (job) =>
                (job.revision === review.revision && job.status !== "blocked") ||
                (job.kind === review.kind &&
                  job.target === review.target &&
                  ["approved", "submitting", "uncertain"].includes(job.status)),
            ),
        )
        .map((review) => ({
          revision: review.revision,
          ...(review.waitingReason ? { waitingReason: review.waitingReason } : {}),
          items: [{ ...item(review), status: "draft" }],
        })),
      history: history
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
        .slice(0, 50)
        .map(({ row }) => row),
    };
  }

  function save(job: Job) {
    fs.mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
    options.save(path.join(jobsDir, `${job.revision}.json`), job);
  }

  function approve(version: string) {
    if (!versionPattern.test(version)) return null;
    if (snapshot().jobs.some((job) => job.revision === version && job.status !== "blocked"))
      return list();
    if (!list().batches.some((batch) => batch.revision === version)) return null;
    const review = snapshot().pending.find((row) => row.revision === version);
    if (!review || review.waitingReason) return null;
    save({ ...review, status: "approved", approvedAt: new Date().toISOString() });
    return list();
  }

  function approveMany(versions: unknown) {
    if (
      !Array.isArray(versions) ||
      !versions.length ||
      !versions.every((version) => typeof version === "string" && versionPattern.test(version)) ||
      new Set(versions).size !== versions.length
    )
      return null;
    const current = snapshot();
    const available = new Set(list().batches.map((batch) => batch.revision));
    const pending: Review[] = [];
    // Validate the complete visible selection before persisting any approval.
    // The caller holds the same lock used by individual approvals and execution.
    for (const version of versions) {
      const existing = current.jobs.find(
        (job) => job.revision === version && job.status !== "blocked",
      );
      if (existing) {
        if (existing.kind === "digest") return null;
        continue;
      }
      const review = current.pending.find((row) => row.revision === version);
      if (!review || review.kind === "digest" || review.waitingReason || !available.has(version))
        return null;
      pending.push(review);
    }
    const approvedAt = Date.now();
    for (const [index, review] of pending.entries())
      save({
        ...review,
        status: "approved",
        approvedAt: new Date(approvedAt + index).toISOString(),
      });
    return list();
  }

  function requestRefresh() {
    if (!options.articles) throw Error("article queue paused");
    const previous = readRefresh();
    if (previous?.status === "queued") return list();
    if (hasApprovedArticles(snapshot().jobs)) return null;
    options.save(refreshFile, { status: "queued", requestedAt: new Date().toISOString() });
    return list();
  }

  // The Bridge may exit after the author readback but before saving the queue
  // outcome. Only the locked worker may settle the exact version. Never submit
  // again or infer success from a draft disappearing.
  function workerSnapshot() {
    const current = snapshot();
    for (const job of current.jobs) {
      if (job.status !== "uncertain" && job.status !== "submitting") continue;
      if (job.kind === "digest" || !published(job, current)) continue;
      if (job.kind === "article") {
        const draft = current.state.drafts?.find(
          (d) => d.draftId === job.draftId && d.source.remId === job.target,
        );
        if (!draft || articleReviewVersion(options.accountId, draft) !== job.revision) continue;
      } else if (current.revisions[job.target]?.previewId !== job.draftId) continue;
      job.status = "public";
      save(job);
    }
    return current;
  }

  async function tick() {
    let refresh = readRefresh();
    if (refresh?.status === "running") {
      // We own the lock, but a previous Bridge's child may still be finishing.
      // Resume only a checkpointed audit, never a pending write or publication.
      const checkpoint = readOptional<{
        auditCursor?: string;
        auditWorkerPid?: number;
        operations?: Record<string, unknown>;
      }>(path.join(options.home, "sync-state.json"));
      const pid = checkpoint?.auditWorkerPid;
      let stopped = false;
      if (pid && Number.isSafeInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          return;
        } catch (error) {
          stopped = (error as NodeJS.ErrnoException).code === "ESRCH";
        }
      }
      const current = workerSnapshot();
      if (
        !stopped ||
        refresh.resumed ||
        !checkpoint?.auditCursor ||
        Object.keys(checkpoint.operations ?? {}).length ||
        Object.values(current.revisions).some((r) =>
          ["creating", "writing", "submitting", "published"].includes(r.stage),
        ) ||
        current.jobs.some((j) => ["approved", "submitting", "uncertain"].includes(j.status)) ||
        current.state.receipts.some((r) => ["submitting", "published"].includes(r.stage)) ||
        current.state.drafts?.some((d) => d.status === "creating")
      ) {
        options.save(refreshFile, {
          ...refresh,
          status: "failed",
          finishedAt: new Date().toISOString(),
        });
        return;
      }
      refresh = { ...refresh, status: "queued", resumed: true };
    }
    if (refresh?.status === "queued" && !hasApprovedArticles(reviewJobs(options.home))) {
      if (!options.articles) {
        options.save(refreshFile, {
          ...refresh,
          status: "failed",
          finishedAt: new Date().toISOString(),
        });
        return;
      }
      options.save(refreshFile, { ...refresh, status: "running" });
      try {
        const result = await options.refresh();
        options.save(refreshFile, {
          ...refresh,
          status: "completed",
          result,
          finishedAt: new Date().toISOString(),
        });
      } catch (error) {
        options.save(refreshFile, {
          ...refresh,
          status: "failed",
          finishedAt: new Date().toISOString(),
        });
        throw error;
      }
      return;
    }
    const current = workerSnapshot();
    if (options.automaticRevisions) {
      for (const review of current.pending) {
        const prior = current.jobs.find((job) => job.revision === review.revision);
        const permitted = automaticRevision(review, current);
        const freshRetry =
          prior?.status === "blocked" &&
          permitted &&
          Date.parse(current.revisions[review.target]?.checkedAt ?? "") >
            Date.parse(prior.approvedAt);
        if (
          review.kind !== "revision" ||
          review.waitingReason ||
          (prior && !freshRetry) ||
          current.jobs.some(
            (job) =>
              job.kind === "revision" &&
              job.target === review.target &&
              ["approved", "submitting", "uncertain"].includes(job.status),
          )
        )
          continue;
        const job: Job = {
          ...review,
          status: permitted ? "approved" : "blocked",
          ...(permitted ? {} : { problem: "prepare" }),
          mode: "automatic-revision",
          approvedAt: new Date().toISOString(),
        };
        save(job);
        if (prior) current.jobs.splice(current.jobs.indexOf(prior), 1);
        current.jobs.push(job);
      }
    }
    const enabled = {
      article: options.articles,
      revision: options.revisions,
      digest: options.digests,
    };
    const job = current.jobs
      .sort((a, b) => a.approvedAt.localeCompare(b.approvedAt))
      .find((row) => row.status === "approved" && enabled[row.kind]);
    if (!job) return;
    if (
      !current.pending.some(
        (review) =>
          review.revision === job.revision &&
          !review.waitingReason &&
          (job.mode !== "automatic-revision" || automaticRevision(review, current)),
      )
    ) {
      save({ ...job, status: "blocked", problem: "version" });
      return;
    }
    save({ ...job, status: "submitting" });
    try {
      const command = {
        article: "publish-now",
        revision: "publish-revision",
        digest: "publish-digest",
      }[job.kind];
      await options.execute(
        job.kind === "revision" &&
          (job.mode === "automatic-revision" ||
            current.pending.some(
              (review) => review.revision === job.revision && automaticRevision(review, current),
            ))
          ? "publish-auto-revision"
          : command,
        job.target,
        job.executorVersion ?? job.revision,
      );
    } catch (error) {
      const actual = snapshot();
      const hasIntent =
        job.kind === "article"
          ? actual.state.receipts.some(
              (row) => row.source.remId === job.target || row.articleId === job.draftId,
            )
          : job.kind === "digest"
            ? actual.digests.some(
                (row) => row?.day === job.target && row.approvedVersion === job.executorVersion,
              )
            : ["submitting", "published", "completed"].includes(
                actual.revisions[job.target]?.stage ?? "",
              );
      const status = published(job, actual) ? "public" : hasIntent ? "uncertain" : "blocked";
      save({ ...job, status, ...(status === "blocked" ? { problem: failureKind(error) } : {}) });
      throw error;
    }
    const confirmed = Boolean(published(job, snapshot()));
    save({ ...job, status: confirmed ? "public" : "uncertain" });
    return confirmed && job.kind !== "digest";
  }
  async function processApproved() {
    // Bound time holding the shared lock. Each tick reopens the ledger and rechecks
    // its exact version. A failed, stale or uncertain result ends this pass.
    const until = Date.now() + 45000;
    for (let count = 0; count < 3; count++) {
      if (!(await tick()) || Date.now() >= until) break;
    }
  }
  return { list, approve, approveMany, requestRefresh, tick, processApproved };
}
