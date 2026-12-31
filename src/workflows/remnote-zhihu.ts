import crypto from "node:crypto";
import { allChildren, losslessTitle, type RemNode, type RemNoteReader } from "./remnote-todo.js";
import {
  type AutomaticDraftTime,
  automaticDraftTime,
  type DraftTimeConfig,
  inDraftTimeScope,
  readRecordingEvidence,
} from "./remnote-zhihu-draft-time.js";

export interface ArticleRem extends RemNode {
  createdAt?: number | undefined;
  unreadableMarkedRoot?: true;
  tags?: Array<{ tagRemId: string; name: string }> | undefined;
}
export interface ArticleBinding {
  documentRemId: string;
  publishedTagRemId: string;
}
export interface ColumnDocument {
  documentRemId: string;
  id: string;
  title: string;
}
export interface ArticleReader extends RemNoteReader {
  nativeImage?(node: ArticleRem): Promise<ArticleImage>;
  declarationTagRemIds?: string[] | undefined;
  editableTagContent?: boolean | undefined;
  writingPalette?: ReadonlyMap<string, string> | undefined;
  pendingWritingLabels?:
    | ((nodes: ArticleNode[]) => Promise<{ ids: string[]; label: string }>)
    | undefined;
  automaticDraftTime?: DraftTimeConfig | undefined;
  columnDocuments?: ColumnDocument[];
  unmatchedColumnDocuments?: string[];
  secondary?: ArticleBinding | undefined;
  sharedPublishedTagRemId?: string | undefined;
  dateTrash?(): Promise<string>;
  queueChildren?(parentRemId: string): Promise<ArticleRem[]>;
  read(remId: string): Promise<ArticleRem>;
  richText?(remId: string): Promise<Array<Record<string, unknown>> | null>;
  isDerivedBacklinkPortal?(portalRemId: string, articleRemId: string): Promise<boolean>;
  moveFromRoot?(remId: string, parentRemId: string): Promise<void>;
  tagged?(
    tagRemId: string,
    cursor?: string,
  ): Promise<{
    results: ArticleRem[];
    hasMore?: boolean | undefined;
    nextCursor?: string | undefined;
    truncated?: boolean | undefined;
  }>;
  updateTags?(remId: string, add: string[], remove: string[]): Promise<void>;
}
export interface ArticleImage {
  file: string;
  sha256: string;
  mimeType: string;
  alt: string;
}
export interface ArticleNode extends ArticleRem {
  nativeImage?: ArticleImage;
  declaration?: { tagRemId: string; text: string };
  writingLabel?: string;
  writingTodo?: true;
  depth: number;
  text: string;
  richText?: Array<Record<string, unknown>>;
  publicationDraft?: true;
  nestedDocumentRef?: true;
}
export interface ArticleSource {
  draftCompletedOn?: string;
  nestedParentRemId?: string;
  columnParent?: ColumnDocument;
  columnTargets?: ColumnDocument[];
  archiveBinding?: ArticleBinding;
  remId: string;
  parentRemId: string;
  fingerprint: string;
  nodes: ArticleNode[];
  aiGeneratedTagRemId?: string;
  nativeRichText?: boolean;
  omittedRedRemIds?: string[];
  omittedBacklinkPortalRemIds?: string[];
  tagTrigger?: { triggerTagRemId: string; publishedTagRemId?: string | undefined };
}
export interface ArticleReceipt {
  blogFooter?: { text: string; href: string } | undefined;
  referenceVersion?: string;
  publishedEpoch?: number;
  legacyArchived?: true;
  source: ArticleSource;
  slot: string;
  title: string;
  html: string;
  text: string;
  format: string;
  tableOfContents?: boolean;
  seriesLabel?: string;
  stage: "submitting" | "published" | "verified" | "archived";
  bodyText?: string;
  firstPublishedAt?: string;
  mentionBindings?: MentionBinding[];
  articleId?: string;
  columnId: string;
  columnIds?: string[];
  url?: string;
  archiveIssue?: string;
  promotionSlot?: string;
}
export interface ArticleState {
  automaticDraftTimes?: AutomaticDraftTime[];
  dateRemovals?: DateRemoval[];
  receipts: ArticleReceipt[];
  drafts?: ArticleDraft[];
  previousDrafts?: ArticleDraft[];
  reviews?: ArticleReview[];
  reviewFailure?: { at: string; issue: string };
  columnIssues?: Array<{ title: string; reason: string }>;
  columnCreations?: Record<
    string,
    { title: string; status: "submitting" | "verified"; columnId?: string }
  >;
  syncFeedback?: {
    updatedAt: string;
    phase: string;
    issues: number;
    articles: Array<{
      articleId: string;
      sourceRemId?: string;
      title: string;
      status: string;
      issues: string[];
      publicationSlot?: string;
      version?: string;
      editorUrl?: string;
      url?: string;
    }>;
  };
}
export interface ArticleReview {
  sourceRemId: string;
  title: string;
  slot: string;
  checkedAt: string;
  fingerprint?: string;
  draftId?: string;
  columnIds?: string[];
  editorUrl?: string;
  status: "approved" | "blocked" | "resolved" | "withdrawn";
  issues: string[];
  carriedFromSlot?: string;
}
export interface CloudDraft {
  id: string;
  authorId: string;
  title: string;
  text: string;
  format: string;
  state: string;
  tableOfContents?: boolean;
  editorUrl: string;
}
export interface ArticleDraft {
  blogFooter?: { text: string; href: string } | undefined;
  nestedLinksReady?: boolean;
  referenceVersion?: string;
  source: ArticleSource;
  title: string;
  html: string;
  text: string;
  format: string;
  tableOfContents?: boolean;
  seriesLabel?: string;
  columnIds?: string[];
  status: "creating" | "review" | "ready" | "published";
  draftId?: string;
  editorUrl?: string;
  cloudBefore?: Pick<CloudDraft, "title" | "text" | "format">;
  mentionBindings?: MentionBinding[];
  reviewMode?: "automatic";
}
export interface MentionBinding {
  name: string;
  id: string;
}
export function mentionIdentity(bindings?: MentionBinding[]): string {
  return JSON.stringify((bindings ?? []).map((binding) => [binding.name, binding.id]).sort());
}

export function sameColumnIds(left?: string[], right?: string[]): boolean {
  if (!left || !right) return left === right;
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
}

export function verifyArticleColumns(
  actual: string[],
  expected: Pick<ArticleReceipt, "columnId" | "columnIds">,
): boolean {
  return expected.columnIds
    ? sameColumnIds(actual, expected.columnIds)
    : actual.includes(expected.columnId);
}

export async function resolveArticleColumns(
  publisher: ArticlePublisher,
  source: ArticleSource,
): Promise<Array<{ id: string; title: string }> | undefined> {
  if (!publisher.columnsForTags) {
    if (source.columnParent || source.columnTargets?.length)
      throw new Error("column routing unavailable");
    return undefined;
  }
  const targets = source.columnTargets;
  const names = targets?.map((c) => c.title) ?? source.nodes[0]?.tags?.map((tag) => tag.name);
  const columns = await publisher.columnsForTags([...new Set(names)]);
  if (
    targets &&
    !sameColumnIds(
      columns.map((c) => c.id),
      targets.map((c) => c.id),
    )
  )
    throw new Error("article column identities changed");
  for (const expected of [
    ...(targets ?? []),
    ...(source.columnParent ? [source.columnParent] : []),
  ])
    if (!columns.some((c) => c.id === expected.id && c.title === expected.title))
      throw new Error("article column changed or missing");
  return columns;
}

export async function saveReviewDraft(options: {
  remnote: ArticleReader;
  publisher: ArticlePublisher;
  documentRemId: string;
  accountId: string;
  columnId: string;
  seriesStartDate?: string;
  state: ArticleState;
  save: () => void;
  now: Date;
  sourceRemId?: string;
  publishedTagRemId?: string;
  aiGeneratedTagRemId?: string;
  newVersion?: boolean;
  reviewMode?: "automatic";
}): Promise<{
  status: string;
  id: string;
  title: string;
  editorUrl: string;
  published: number;
  moved: number;
}> {
  const { publisher, remnote, state, save } = options;
  if (!publisher.createDraft || !publisher.readDraft || !publisher.writeDraft)
    throw new Error("cloud draft capabilities are unavailable");
  const scan = await scanArticles(
    remnote,
    options.documentRemId,
    options.publishedTagRemId,
    options.aiGeneratedTagRemId,
    state,
  );
  const source = scan.sources.find(
    (candidate) =>
      !state.receipts.some((receipt) => receipt.source.remId === candidate.remId) &&
      (!options.sourceRemId || candidate.remId === options.sourceRemId),
  );
  if (!source) throw new Error("no eligible marked source for draft preview");
  await applyDraftDate(remnote, source, state, options.now, save);
  const base = await publisher.prepare(source.nodes, "待发布", undefined, source.draftCompletedOn);
  let seriesLabel: string | undefined;
  if (options.seriesStartDate) {
    if (!publisher.seriesStats) throw new Error("series listing is unavailable");
    const numbered = seriesTitle(
      base.title,
      options.now,
      options.seriesStartDate,
      await publisher.seriesStats(),
      state,
    );
    seriesLabel =
      state.drafts?.find((d) => d.source.remId === source.remId)?.seriesLabel ??
      numbered.slice(numbered.lastIndexOf("（") + 1, -1);
  }
  const columns = await resolveArticleColumns(publisher, source);
  const prepared = {
    ...(seriesLabel ? await publisher.prepare(source.nodes, "待发布", seriesLabel) : base),
    ...(seriesLabel ? { seriesLabel } : {}),
    ...(columns ? { columnIds: columns.map((column) => column.id) } : {}),
  };
  const account = await publisher.check();
  if (account.id !== options.accountId || (account.columnId ?? "") !== options.columnId)
    throw new Error("draft account or column changed");
  state.drafts ??= [];
  let draft = state.drafts.find((item) => item.source.remId === source.remId);
  let cloud: CloudDraft | undefined;
  if (draft && options.newVersion && draft.status !== "creating") {
    if (!draft.draftId)
      throw new Error("unknown draft creation result; automatic recreation blocked");
    const previous = await publisher.readDraft(draft.draftId);
    if (
      previous.id !== draft.draftId ||
      previous.authorId !== options.accountId ||
      previous.state !== "draft"
    )
      throw new Error("previous draft identity or state changed");
    state.previousDrafts ??= [];
    state.previousDrafts.push(draft);
    state.drafts = state.drafts.filter((item) => item !== draft);
    draft = undefined;
  }
  if (draft) {
    if (!draft.draftId)
      throw new Error("unknown draft creation result; automatic recreation blocked");
    cloud = await publisher.readDraft(draft.draftId);
    const matches = (expected: Pick<CloudDraft, "title" | "text" | "format" | "tableOfContents">) =>
      cloud?.title === expected.title &&
      cloud.text === expected.text &&
      cloud.format === expected.format &&
      (expected.tableOfContents === undefined ||
        cloud.tableOfContents === expected.tableOfContents);
    if (
      cloud.id !== draft.draftId ||
      cloud.authorId !== options.accountId ||
      cloud.state !== "draft" ||
      (!matches(draft) &&
        !(
          draft.status === "creating" &&
          ((!cloud.title && !cloud.text) ||
            (draft.cloudBefore && matches(draft.cloudBefore)) ||
            (draft.title !== draft.title.trim() &&
              matches({ ...draft, title: draft.title.trim() })))
        ))
    )
      throw new Error("cloud draft changed; author edits were preserved");
    if (!prepared.referenceVersion) delete draft.referenceVersion;
    if (prepared.nestedLinksReady === undefined) delete draft.nestedLinksReady;
    Object.assign(draft, prepared, {
      source,
      status: "creating",
      cloudBefore: cloud,
      ...(options.reviewMode ? { reviewMode: options.reviewMode } : {}),
    });
  } else {
    draft = {
      source,
      ...prepared,
      status: "creating",
      ...(options.reviewMode ? { reviewMode: options.reviewMode } : {}),
    };
    state.drafts.push(draft);
  }
  save(); // Fence draft creation so another invocation cannot create a duplicate.
  if (!draft.draftId) {
    const created = await publisher.createDraft();
    if (!/^\d+$/u.test(created.id)) throw new Error("new draft ID missing");
    draft.draftId = created.id;
    save(); // Persist the ID before writing or reading the newly created draft.
    cloud = await publisher.readDraft(created.id);
    if (
      cloud.title ||
      cloud.text ||
      cloud.authorId !== options.accountId ||
      cloud.state !== "draft"
    )
      throw new Error("new cloud draft is not empty and owned by the configured account");
  }
  draft.cloudBefore = cloud as CloudDraft;
  save();
  const saved = await publisher.writeDraft(
    draft.draftId,
    prepared.title,
    prepared.html,
    cloud as CloudDraft,
  );
  if (
    saved.id !== draft.draftId ||
    saved.authorId !== options.accountId ||
    saved.state !== "draft" ||
    saved.title !== prepared.title ||
    saved.text !== prepared.text ||
    saved.format !== prepared.format ||
    (prepared.tableOfContents !== undefined && saved.tableOfContents !== prepared.tableOfContents)
  )
    throw new Error("saved cloud draft readback mismatch");
  draft.editorUrl = saved.editorUrl;
  draft.status = "review";
  delete draft.cloudBefore;
  save();
  return {
    status: "draft-review",
    id: saved.id,
    title: saved.title,
    editorUrl: saved.editorUrl,
    published: 0,
    moved: 0,
  };
}
export interface SeriesStats {
  publishedCount: number;
  maxOrdinal: number;
}
export interface ArticlePublisher {
  prepare(
    nodes: ArticleNode[],
    firstPublishedAt?: string,
    seriesLabel?: string,
    draftCompletedOn?: string,
  ): Promise<{
    title: string;
    html: string;
    text: string;
    format: string;
    bodyText?: string;
    hierarchyMode?: string;
    referenceVersion?: string;
    blogFooter?: { text: string; href: string } | undefined;
    nestedLinksReady?: boolean;
    tableOfContents?: boolean;
    mentionBindings?: MentionBinding[];
  }>;
  check(): Promise<{ id: string; name: string; urlToken: string; columnId?: string }>;
  columnsForTags?(tags: string[]): Promise<Array<{ id: string; title: string }>>;
  publish(title: string, html: string, draft?: ArticleDraft): Promise<{ id: string }>;
  seriesStats?(): Promise<SeriesStats>;
  createDraft?(): Promise<{ id: string }>;
  readDraft?(id: string): Promise<CloudDraft>;
  writeDraft?(id: string, title: string, html: string, expected: CloudDraft): Promise<CloudDraft>;
  ensurePublicationPermission?(
    id: string,
    expected: Pick<CloudDraft, "title" | "text" | "format" | "tableOfContents">,
    permission?: "public" | "need_review" | "reserved",
  ): Promise<void>;
  verify(id: string): Promise<{
    publishedEpoch?: number;
    id: string;
    authorId: string;
    title: string;
    text: string;
    format: string;
    tableOfContents?: boolean;
    columnIds: string[];
    url: string;
  }>;
}

const SERIES_SUFFIX = /（第(\d+)\s*篇\s*\|\s*day\s*\d+）$/u;
export function seriesTitle(
  base: string,
  now: Date,
  startDate: string,
  stats: SeriesStats,
  state: ArticleState,
): string {
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const start = Date.parse(`${startDate}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/u.test(startDate) ||
    !Number.isFinite(start) ||
    new Date(start).toISOString().slice(0, 10) !== startDate
  )
    throw new Error("invalid series start date");
  const day = (Date.parse(`${date}T00:00:00Z`) - start) / 86400000 + 1;
  if (!Number.isInteger(day) || day < 1) throw new Error("series date precedes first publication");
  const local = state.receipts.map((receipt) =>
    Number(
      SERIES_SUFFIX.exec(receipt.title)?.[1] ??
        /^第(\d+) 篇/u.exec(receipt.seriesLabel ?? "")?.[1] ??
        0,
    ),
  );
  const ordinal = Math.max(stats.publishedCount, stats.maxOrdinal, ...local, 0) + 1;
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) throw new Error("invalid series ordinal");
  const title = `${base.replace(SERIES_SUFFIX, "")}（第${ordinal} 篇 | day ${day}）`;
  if ([...base.replace(SERIES_SUFFIX, "")].length > 100)
    throw new Error("article title exceeds 100 characters");
  return title;
}

export const WRITING_BUCKET = "撰写中";
const ARTICLE_MARKER = /^(\s*(?:\*\*|__|~~|\*|_)*)(%{1,2})(?!%)(?=\s*\S)/u;

export function articleMarker(title: string): "%" | "%%" | undefined {
  return ARTICLE_MARKER.exec(title)?.[2] as "%" | "%%" | undefined;
}

function clearArticleMarker(title: string): string {
  return title.replace(ARTICLE_MARKER, "$1");
}

/** A single publication marker on a column Document names the same column. */
export function columnDocumentTitle(title: string): string {
  return articleMarker(title) === "%" ? clearArticleMarker(title).trim() : title;
}

export function nestedPublicationWaiting(source: ArticleSource, ready?: boolean): boolean {
  return (
    source.nodes[0]?.remType === "document" &&
    source.nodes.some(
      (node) =>
        node.depth > 0 &&
        node.remType === "document" &&
        (!node.nestedDocumentRef || ready !== true),
    )
  );
}

export function isPublicationDraft(source: ArticleSource): boolean {
  return source.nodes[0]?.publicationDraft === true;
}

class RedArticleTitle extends Error {}

function visible(node: RemNode, root: boolean): string {
  let value = root
    ? clearArticleMarker(node.headline ?? node.title)
    : (node.headline ?? node.title);
  for (const ref of node.inlineRefs ?? []) {
    value = value
      .replaceAll(`[[${ref.text}]]`, ref.text)
      .replaceAll(`[[id:${ref.targetRemId}]]`, ref.text);
  }
  if (/\[\[[^\]]+\]\]/u.test(value)) throw new Error("unresolved Rem reference");
  return value;
}

function fingerprint(nodes: ArticleNode[], aiGeneratedTagRemId?: string): string {
  // Placement of the root changes during archive; content and all descendant identities do not.
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify(
        nodes.map((n, index) => [
          n.remId,
          index === 0 || n.nestedDocumentRef ? clearArticleMarker(n.title) : n.title,
          n.text,
          n.depth,
          n.inlineRefs ?? [],
          // Native display dimensions arrive asynchronously and are not source image bytes.
          n.nativeImage ? [] : (n.media ?? []),
          ...(n.nativeImage
            ? [["native-image", n.nativeImage.sha256, n.nativeImage.mimeType]]
            : []),
          ...(aiGeneratedTagRemId ? [!n.nestedDocumentRef && hasTag(n, aiGeneratedTagRemId)] : []),
          ...(n.richText && index > 0 && !n.nestedDocumentRef ? [n.richText] : []),
          ...(index === 0 && n.richText?.some((run) => "remLinkTargetId" in run)
            ? [
                n.richText
                  .filter((run) => "remLinkTargetId" in run)
                  .map((run) => [run.text, run.remLinkTargetId]),
              ]
            : []),
          ...(n.nestedDocumentRef ? ["nested-document"] : []),
          ...(n.writingLabel ? [["writing-label", n.writingLabel]] : []),
          ...(n.writingTodo ? ["writing-todo"] : []),
          ...(n.declaration ? [["declaration", n.declaration]] : []),
          ...(n.publicationDraft ? [true] : []),
        ]),
      ),
    )
    .digest("hex");
}

async function markPendingWriting(reader: ArticleReader, nodes: ArticleNode[]) {
  if (!reader.pendingWritingLabels) return;
  const { ids, label } = await reader.pendingWritingLabels(nodes);
  const pending = new Set(ids);
  for (const node of nodes) {
    if (node.writingTodo) {
      delete node.writingTodo;
      delete node.writingLabel;
      const staticLabel = [...(reader.writingPalette ?? [])].find(([id]) => hasTag(node, id))?.[1];
      if (staticLabel) node.writingLabel = staticLabel;
    }
    if (pending.delete(node.remId)) {
      if (!node.depth || node.remType !== "text" || node.nestedDocumentRef)
        throw Error("invalid pending writing command");
      node.writingLabel = label;
      node.writingTodo = true;
    }
  }
  if (pending.size) throw Error("invalid pending writing command identity");
}

export async function refreshFrozenWritingLabels(reader: ArticleReader, source: ArticleSource) {
  if (!reader.pendingWritingLabels) return;
  await markPendingWriting(reader, source.nodes);
  source.fingerprint = fingerprint(source.nodes, source.aiGeneratedTagRemId);
}

export function parseDraftDate(title: string, now: Date): string | undefined {
  const match = /^(?:(\d{2}|[1-9]\d{3})\.)?(\d{1,2})\.(\d{1,2})$/u.exec(title.trim());
  if (!match) return;
  const year = match[1]
    ? match[1].length === 2
      ? `20${match[1]}`
      : match[1]
    : new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", year: "numeric" }).format(now);
  const iso = [year, String(match[2]).padStart(2, "0"), String(match[3]).padStart(2, "0")].join(
    "-",
  );
  const date = new Date(`${iso}T00:00:00Z`);
  if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso)
    return iso.replaceAll("-", ".");
}

interface DateRemoval {
  sourceId: string;
  markerId: string;
  title: string;
  date: string;
  trashId: string;
  verified: boolean;
}

// Only for selected, marked articles. Without a save callback this projects a read-only preview.
async function applyExplicitDraftDate(
  reader: ArticleReader,
  source: ArticleSource,
  state: ArticleState,
  now: Date,
  save?: () => void,
) {
  const root = source.nodes[0];
  if (!reader.secondary || !root || !articleMarker(root.title)) return;
  let record = state.dateRemovals?.find((r) => r.sourceId === source.remId);
  if (record?.verified) {
    // Do not consume another date exposed by removing the last child.
    source.draftCompletedOn = record.date;
    return;
  }
  if (!record) {
    const last = source.nodes.findLast((n) => n.depth === 1);
    if (
      !last ||
      last.remType === "document" ||
      last.parentRemId !== source.remId ||
      last.inlineRefs?.length ||
      (last.headline ?? last.title).trim() !== last.title.trim()
    )
      return;
    const date = parseDraftDate(last.title, now);
    if (!date) return;
    // Rendering can omit entire red subtrees. Physical order is authoritative.
    const tail = async () => (await allChildren(reader, source.remId)).at(-1)?.remId;
    if ((await tail()) !== last.remId) return;
    if (last !== source.nodes.at(-1) || (await allChildren(reader, last.remId)).length)
      throw Error("draft_date_has_children");
    if (save) {
      if (!reader.dateTrash) throw Error("draft_date_trash_unavailable");
      const trashId = await reader.dateTrash();
      const parent = await reader.read(source.remId);
      const marker = await reader.read(last.remId);
      if (
        parent.remId !== source.remId ||
        parent.title !== root.title ||
        (parent.parentRemId ?? "") !== source.parentRemId ||
        JSON.stringify(parent.tags) !== JSON.stringify(root.tags) ||
        marker.remId !== last.remId ||
        marker.parentRemId !== source.remId ||
        marker.title !== last.title ||
        marker.headline !== last.headline ||
        marker.media?.length ||
        marker.inlineRefs?.length ||
        (await allChildren(reader, last.remId)).length ||
        (await tail()) !== last.remId
      )
        throw Error("source changed before draft date removal");
      record = {
        sourceId: source.remId,
        markerId: last.remId,
        title: last.title,
        date,
        trashId,
        verified: false,
      };
      state.dateRemovals ??= [];
      state.dateRemovals.push(record);
      save();
      await reader.move(last.remId, trashId, source.remId);
    }
    source.nodes.pop();
    source.fingerprint = fingerprint(source.nodes, source.aiGeneratedTagRemId);
    source.draftCompletedOn = date;
  }
  if (record) {
    // A lost response is resolved by reads only, never by replaying the move.
    const moved = await reader.read(record.markerId);
    if (
      moved.remId !== record.markerId ||
      moved.parentRemId !== record.trashId ||
      moved.title !== record.title ||
      (await allChildren(reader, record.sourceId)).some((n) => n.remId === moved.remId) ||
      source.nodes.some((n) => n.remId === moved.remId)
    )
      throw Error("draft_date_removal_unconfirmed");
    source.draftCompletedOn = record.date;
    if (save) {
      record.verified = true;
      save();
    }
  }
}

const recordingEvidence = new WeakMap<ArticleReader, ReturnType<typeof readRecordingEvidence>>();

// Generated metadata shares the existing footer and review contract. The first
// evidence-backed timestamp is frozen before draft creation and reused on retries.
export function applyAutomaticDraftDate(
  reader: ArticleReader,
  source: ArticleSource,
  state: ArticleState,
  now: Date,
  save?: () => void,
) {
  if (source.draftCompletedOn) return;
  const config = reader.automaticDraftTime;
  if (!config || !inDraftTimeScope(source, config)) return;
  const saved = state.automaticDraftTimes?.find((item) => item.sourceId === source.remId);
  if (saved) {
    source.draftCompletedOn = saved.date;
    return;
  }
  let recordings = recordingEvidence.get(reader);
  if (!recordings) {
    recordings = config.recordingManifestsDirectory
      ? readRecordingEvidence(config.recordingManifestsDirectory)
      : [];
    recordingEvidence.set(reader, recordings);
  }
  const result = automaticDraftTime(source, recordings, now);
  if (!result) return;
  source.draftCompletedOn = result.date;
  if (save) {
    state.automaticDraftTimes ??= [];
    state.automaticDraftTimes.push(result);
    save();
  }
}

export async function applyDraftDate(
  reader: ArticleReader,
  source: ArticleSource,
  state: ArticleState,
  now: Date,
  save?: () => void,
) {
  await applyExplicitDraftDate(reader, source, state, now, save);
  applyAutomaticDraftDate(reader, source, state, now, save);
}

/** Read a tag's single physical payload, ignoring its native self-tag query view. */
export async function readTagContent(reader: ArticleReader, id: string): Promise<string> {
  const tag = await reader.read(id);
  if (tag.remId !== id || tag.remType === "portal") throw Error("sync_tag_identity_changed");
  const children = (await allChildren(reader, id)).filter(
    (child) =>
      !(
        child.remType === "portal" &&
        child.title.startsWith("query:#") &&
        child.inlineRefs?.length === 1 &&
        child.inlineRefs[0]?.targetRemId === id
      ),
  );
  const child = children[0];
  if (
    children.length !== 1 ||
    !child ||
    child.parentRemId !== id ||
    child.remType !== "text" ||
    child.inlineRefs?.length ||
    child.media?.length ||
    (await allChildren(reader, child.remId)).length
  )
    throw Error("sync_tag_content_invalid");
  const runs = await reader.richText?.(child.remId);
  if (
    runs === null ||
    runs?.some((run) => typeof run.text !== "string" || Object.keys(run).length !== 1)
  )
    throw Error("sync_tag_content_invalid");
  const text = (runs ? runs.map((run) => run.text).join("") : child.title).trim();
  if (!text || /[\r\n]/u.test(text)) throw Error("sync_tag_content_invalid");
  return text;
}

async function refreshDeclaration(reader: ArticleReader, root: ArticleNode) {
  if (!reader.declarationTagRemIds) return;
  const ids = reader.declarationTagRemIds.filter((id) => hasTag(root, id));
  if (ids.length > 1) throw Error("sync_declaration_tags_conflict");
  if (ids[0]) root.declaration = { tagRemId: ids[0], text: await readTagContent(reader, ids[0]) };
  else delete root.declaration;
}

async function writingTagLabel(
  reader: ArticleReader,
  node: ArticleRem,
  depth: number,
  aiGeneratedTagRemId: string | undefined,
  cache: Map<string, string>,
) {
  if (!depth || node.remType !== "text" || hasTag(node, aiGeneratedTagRemId)) return;
  const tag = [...(reader.writingPalette ?? [])].find(([id]) => hasTag(node, id));
  if (!tag || !reader.editableTagContent) return tag?.[1];
  const id = tag[0];
  if (!cache.has(id)) {
    const value = await readTagContent(reader, id);
    const match = /^(#[a-fA-F0-9]{6}) ([A-Za-z\u4e00-\u9fff ]{1,20})$/u.exec(value);
    if (!match) throw Error("sync_tag_content_invalid");
    cache.set(id, `\\color{${match[1]}}{\\text{${match[2]}}}`);
  }
  return cache.get(id);
}

export async function refreshSourceTagContent(reader: ArticleReader, source: ArticleSource) {
  if (!reader.declarationTagRemIds && !reader.editableTagContent) return;
  const root = source.nodes[0];
  if (!root) throw Error("sync_tag_identity_changed");
  await refreshDeclaration(reader, root);
  if (reader.editableTagContent) {
    const cache = new Map<string, string>();
    for (const node of source.nodes) {
      if (node.writingTodo) continue;
      const label = await writingTagLabel(
        reader,
        node,
        node.depth,
        source.aiGeneratedTagRemId,
        cache,
      );
      if (label) node.writingLabel = label;
      else delete node.writingLabel;
    }
  }
  source.fingerprint = fingerprint(source.nodes, source.aiGeneratedTagRemId);
}

export async function snapshotArticle(
  remnote: ArticleReader,
  remId: string,
  allowRoot = false,
  aiGeneratedTagRemId?: string,
  nativeRichText = Boolean(remnote.richText),
  publicationDraft?: boolean,
  splitNestedDocuments = true,
): Promise<ArticleSource> {
  const nodes: ArticleNode[] = [];
  const omittedRedRemIds: string[] = [];
  const omittedBacklinkPortalRemIds: string[] = [];
  const seen = new Set<string>();
  const tagContent = new Map<string, string>();
  const visit = async (id: string, depth: number, parent?: string): Promise<void> => {
    if (seen.has(id)) throw new Error("cycle or duplicate in article subtree");
    if (depth > 80 || seen.size > 5000) throw new Error("article subtree exceeds safety bounds");
    seen.add(id);
    const node = await remnote.read(id);
    if (parent && node.parentRemId !== parent) throw new Error("article subtree moved during scan");
    if (
      depth === 1 &&
      (nodes[0]?.remType === "document" || columnRootType(nodes[0]?.remType)) &&
      node.remType === "portal" &&
      !node.media?.length &&
      (await remnote.isDerivedBacklinkPortal?.(id, remId))
    ) {
      omittedBacklinkPortalRemIds.push(id);
      return;
    }
    const nativeImage =
      depth > 0 && node.media?.length && remnote.nativeImage
        ? await remnote.nativeImage(node)
        : undefined;
    const richText =
      !nativeImage && nativeRichText && remnote.richText ? await remnote.richText(id) : undefined;
    if (richText === null) {
      if (depth === 0) throw new RedArticleTitle("red foreground in article title");
      omittedRedRemIds.push(id);
      return;
    }
    if (
      node.remType === "portal" ||
      (!nativeImage && (node.media?.length || /!\[|<img\b|<video\b/iu.test(node.title)))
    )
      throw new Error("article contains media or portal; manual handling required");
    const nested =
      splitNestedDocuments &&
      depth > 0 &&
      nodes[0]?.remType === "document" &&
      node.remType === "document";
    const writingLabel = await writingTagLabel(
      remnote,
      node,
      depth,
      aiGeneratedTagRemId,
      tagContent,
    );
    nodes.push({
      ...node,
      ...(nativeImage ? { nativeImage } : {}),
      ...(writingLabel ? { writingLabel } : {}),
      ...(nested ? { nestedDocumentRef: true } : {}),
      depth,
      text: visible(node, depth === 0 || nested),
      ...(richText ? { richText } : {}),
      ...(depth === 0 && (publicationDraft ?? articleMarker(node.title) === "%%")
        ? { publicationDraft: true }
        : {}),
    });
    if (nested) return;
    for (const child of await allChildren(remnote, id)) {
      if (child.parentRemId !== id) throw new Error("nonphysical child in article subtree");
      await visit(child.remId, depth + 1, id);
    }
  };
  await visit(remId, 0);
  await markPendingWriting(remnote, nodes);
  const root = nodes[0];
  if (!root || (!root.parentRemId && !allowRoot)) throw new Error("article root parent is missing");
  await refreshDeclaration(remnote, root);
  return {
    remId,
    parentRemId: root.parentRemId ?? "",
    fingerprint: fingerprint(nodes, aiGeneratedTagRemId),
    nodes,
    ...(aiGeneratedTagRemId ? { aiGeneratedTagRemId } : {}),
    ...(nativeRichText ? { nativeRichText: true } : {}),
    ...(omittedRedRemIds.length ? { omittedRedRemIds } : {}),
    ...(omittedBacklinkPortalRemIds.length ? { omittedBacklinkPortalRemIds } : {}),
  };
}

function hasTag(node: ArticleRem, tagRemId: string | undefined): boolean {
  if (!tagRemId) return false;
  return node.tags?.some((tag) => tag.tagRemId === tagRemId) ?? false;
}

export async function sourceSnapshot(
  remnote: ArticleReader,
  source: ArticleSource,
): Promise<ArticleSource> {
  return snapshotArticle(
    remnote,
    source.remId,
    Boolean(source.tagTrigger),
    source.aiGeneratedTagRemId,
    Boolean(source.nativeRichText),
    isPublicationDraft(source),
    !source.nodes.some(
      (node) => node.depth > 0 && node.remType === "document" && !node.nestedDocumentRef,
    ),
  );
}

async function validatePublishedTag(
  remnote: ArticleReader,
  documentRemId: string,
  tagRemId: string,
): Promise<void> {
  const node = await remnote.read(tagRemId);
  if (
    node.remId !== tagRemId ||
    (tagRemId !== remnote.sharedPublishedTagRemId && node.parentRemId !== documentRemId) ||
    node.title !== "已发布" ||
    node.remType === "portal"
  )
    throw new Error("published tag is not the bound Document's 已发布 node");
  if (
    remnote.editableTagContent &&
    tagRemId === remnote.sharedPublishedTagRemId &&
    (await readTagContent(remnote, tagRemId)) !== "published"
  )
    throw Error("sync_tag_content_invalid");
}

function queueChildren(reader: ArticleReader, parent: string): Promise<ArticleRem[]> {
  return reader.queueChildren?.(parent) ?? allChildren(reader, parent);
}

export function documentSource(source: ArticleSource): boolean {
  const root = source.nodes[0];
  return root?.remId === source.remId && root.remType === "document";
}

function columnRootType(type: string | undefined): boolean {
  return type === "text" || type === "concept" || type === "descriptor" || type === "dailyDocument";
}

// Publication uses the frozen physical route. resolveArticleColumns independently
// verifies the account, exact column identities and titles before submission.
export function eligibleArticleSource(
  source: ArticleSource,
  current: ArticleSource = source,
): boolean {
  if (source.remId !== current.remId) return false;
  if (documentSource(source) && documentSource(current)) return true;
  const parent = source.columnParent;
  if (
    !parent?.documentRemId ||
    !parent.id ||
    !parent.title ||
    !source.columnTargets?.some(
      (c) =>
        c.documentRemId === parent.documentRemId && c.id === parent.id && c.title === parent.title,
    )
  )
    return false;
  const root = source.nodes[0];
  if (!root || !columnRootType(root.remType) || !articleMarker(root.title)) return false;
  return [source, current].every((snapshot) => {
    const node = snapshot.nodes[0];
    return (
      !snapshot.tagTrigger &&
      snapshot.parentRemId === parent.documentRemId &&
      node?.remId === source.remId &&
      node.parentRemId === parent.documentRemId &&
      node.remType === root.remType &&
      articleMarker(node.title) === articleMarker(root.title) &&
      isPublicationDraft(snapshot) === (articleMarker(node.title) === "%%")
    );
  });
}

/** Transfer a marked column container into ordinary, independently approved article roots. */
export async function expandColumnPublicationMarkers(
  remnote: ArticleReader,
  state: ArticleState,
  primaryDocumentRemId?: string,
): Promise<number> {
  const columns = remnote.columnDocuments ?? [];
  const shared = remnote.sharedPublishedTagRemId;
  if (shared) await validatePublishedTag(remnote, primaryDocumentRemId ?? "", shared);
  const containers = new Set(columns.map((column) => column.documentRemId));
  if (primaryDocumentRemId) containers.add(primaryDocumentRemId);
  if (remnote.secondary) containers.add(remnote.secondary.documentRemId);
  const published = new Set(state.receipts.map((receipt) => receipt.source.remId));
  let marked = 0;
  for (const column of columns) {
    const parent = await remnote.read(column.documentRemId);
    if (parent.remType !== "document" || columnDocumentTitle(parent.title) !== column.title)
      throw new Error("column Document changed");
    if (articleMarker(parent.title) !== "%") continue;
    const parentTitle = clearArticleMarker(losslessTitle(parent)).trim();
    const plan = async () => {
      const children = await queueChildren(remnote, parent.remId);
      if (
        new Set(children.map((child) => child.remId)).size !== children.length ||
        children.some((child) => child.parentRemId !== parent.remId)
      )
        throw new Error("column publication children changed");
      const tags = children.filter((child) => child.title === "已发布");
      if (!shared && tags.length > 1) throw new Error("ambiguous column archive");
      for (const tag of tags) await validatePublishedTag(remnote, parent.remId, tag.remId);
      const unmarked: Array<{ root: ArticleRem; title: string }> = [];
      for (const child of children) {
        if (
          containers.has(child.remId) ||
          published.has(child.remId) ||
          ["已发布", WRITING_BUCKET].includes(child.title)
        )
          continue;
        if (child.unreadableMarkedRoot) throw new Error("column publication root is unreadable");
        const root = await remnote.read(child.remId);
        if (root.parentRemId !== parent.remId) throw new Error("column publication root moved");
        if (
          hasTag(root, shared) ||
          tags.some((tag) => hasTag(root, tag.remId)) ||
          articleMarker(root.title) ||
          /^\s*(?:\*\*|__|~~|\*|_)*%{3,}/u.test(root.title)
        )
          continue;
        if (root.tags?.some((tag) => tag.name === "已发布"))
          throw new Error("column publication root has an unbound published tag");
        if (root.remType !== "document" && !columnRootType(root.remType)) {
          // A portal is not a physical article root; never enter its virtual descendants.
          if (root.remType === "portal") continue;
          if ((await queueChildren(remnote, root.remId)).length)
            throw new Error("unsupported column publication root type");
          continue;
        }
        if (!(await queueChildren(remnote, root.remId)).length) continue;
        if (remnote.richText && (await remnote.richText(root.remId)) === null) continue;
        const title = `%${losslessTitle(root)}`;
        if (articleMarker(title) !== "%")
          throw new Error("column publication title has an invalid marker");
        unmarked.push({ root, title });
      }
      return { ids: children.map((child) => child.remId), unmarked };
    };
    const before = await plan();
    for (const { root, title } of before.unmarked) {
      const freshParent = await remnote.read(parent.remId);
      const fresh = await remnote.read(root.remId);
      if (
        freshParent.title !== parent.title ||
        freshParent.parentRemId !== parent.parentRemId ||
        fresh.parentRemId !== parent.remId ||
        fresh.title !== root.title ||
        fresh.remType !== root.remType ||
        !sameColumnIds(
          (fresh.tags ?? []).map((tag) => tag.tagRemId),
          (root.tags ?? []).map((tag) => tag.tagRemId),
        )
      )
        throw new Error("column publication root changed before marking");
      await remnote.updateTitle(root.remId, title);
      const added = await remnote.read(root.remId);
      if (
        added.parentRemId !== parent.remId ||
        articleMarker(added.title) !== "%" ||
        clearArticleMarker(added.title) !== root.title ||
        !(root.tags ?? []).every((tag) => hasTag(added, tag.tagRemId))
      )
        throw new Error("column publication marker readback mismatch");
      marked++;
    }
    const after = await plan();
    const freshParent = await remnote.read(parent.remId);
    if (
      freshParent.title !== parent.title ||
      freshParent.parentRemId !== parent.parentRemId ||
      freshParent.remType !== "document" ||
      before.ids.join("\0") !== after.ids.join("\0") ||
      after.unmarked.length
    )
      throw new Error("column publication changed; container marker retained");
    await remnote.updateTitle(parent.remId, parentTitle);
    const cleared = await remnote.read(parent.remId);
    if (
      cleared.title !== column.title ||
      cleared.remType !== "document" ||
      cleared.parentRemId !== parent.parentRemId ||
      !(parent.tags ?? []).every((tag) => hasTag(cleared, tag.tagRemId))
    )
      throw new Error("column publication container marker readback mismatch");
  }
  return marked;
}

export async function scanArticles(
  remnote: ArticleReader,
  documentRemId: string,
  publishedTagRemId?: string,
  aiGeneratedTagRemId?: string,
  state?: ArticleState,
): Promise<{
  sources: ArticleSource[];
  promotions: ArticleSource[];
  blocked: string[];
  nodeCount: number;
  taggedCount?: number;
  taggedAwaitingMarker?: number;
}> {
  const secondary = remnote.secondary;
  const shared = remnote.sharedPublishedTagRemId;
  if (shared) await validatePublishedTag(remnote, documentRemId, shared);
  const bindings = new Map<string, string | undefined>([[documentRemId, publishedTagRemId]]);
  if (secondary) {
    if (
      !publishedTagRemId ||
      new Set([
        documentRemId,
        publishedTagRemId,
        secondary.documentRemId,
        secondary.publishedTagRemId,
      ]).size !== 4
    )
      throw new Error("invalid unified article bindings");
    bindings.set(secondary.documentRemId, secondary.publishedTagRemId);
  }
  const columns = remnote.columnDocuments;
  for (const column of columns ?? []) {
    if (!bindings.has(column.documentRemId)) bindings.set(column.documentRemId, undefined);
  }
  const scans = [];
  const roots = new Set(bindings.keys());
  for (const [id, done] of bindings) {
    const column = columns?.find((c) => c.documentRemId === id);
    const scan = await scanBinding(remnote, id, done, aiGeneratedTagRemId, roots, column);
    for (const source of [...scan.sources, ...scan.promotions]) {
      if (secondary && id === secondary.documentRemId) source.archiveBinding = secondary;
      if (columns)
        source.columnTargets = columns.filter(
          (c) =>
            c.documentRemId === source.columnParent?.documentRemId ||
            source.nodes[0]?.tags?.some((tag) => tag.tagRemId === c.documentRemId),
        );
    }
    scans.push(scan);
  }
  const sources = scans.flatMap((scan) => scan.sources);
  const promotions = scans.flatMap((scan) => scan.promotions);
  const blocked = new Set([
    ...scans.flatMap((scan) => scan.blocked),
    ...(remnote.unmatchedColumnDocuments ?? []),
  ]);
  const inherited = new Map<string, ArticleSource>();
  const completed = new Set(state?.receipts.map((receipt) => receipt.source.remId));
  const expanded = new Map<string, string>();
  const expand = async (parent: ArticleSource, depth = 0): Promise<void> => {
    const routeKey = JSON.stringify([
      parent.nestedParentRemId,
      parent.columnParent,
      parent.columnTargets,
      parent.archiveBinding,
      parent.tagTrigger,
      isPublicationDraft(parent),
    ]);
    if (expanded.get(parent.remId) === routeKey) return;
    if (depth > 80 || expanded.size > 5000)
      throw Error("nested Document discovery exceeds safety bounds");
    expanded.set(parent.remId, routeKey);
    for (const node of parent.nodes.filter((item) => item.nestedDocumentRef)) {
      try {
        if (roots.has(node.remId) || /^\s*%{3}/u.test(node.title))
          throw Error("nested Document is excluded or a column root");
        const marker = articleMarker(node.title);
        const child = await snapshotArticle(
          remnote,
          node.remId,
          false,
          aiGeneratedTagRemId,
          Boolean(remnote.richText),
          marker ? undefined : isPublicationDraft(parent),
        );
        if (
          child.parentRemId !== node.parentRemId ||
          child.nodes[0]?.remType !== "document" ||
          articleMarker(child.nodes[0].title) !== marker
        )
          throw Error("nested Document moved during discovery");
        child.nestedParentRemId = parent.remId;
        const route =
          parent.columnParent ??
          parent.columnTargets?.find(
            (column) => column.documentRemId === parent.tagTrigger?.triggerTagRemId,
          );
        if (route) child.columnParent = route;
        if (parent.columnTargets) child.columnTargets = parent.columnTargets;
        if (parent.archiveBinding) child.archiveBinding = parent.archiveBinding;
        const existing = inherited.get(child.remId);
        if (existing && existing.nestedParentRemId !== parent.remId)
          throw Error("ambiguous nested Document parent");
        inherited.set(child.remId, child);
        await expand(child, depth + 1);
      } catch {
        blocked.add(node.remId);
      }
    }
  };
  for (const source of [...sources, ...promotions])
    await expand(inherited.get(source.remId) ?? source);
  for (const receipt of state?.receipts ?? []) {
    const prior = receipt.source;
    if (
      !["verified", "archived"].includes(receipt.stage) ||
      receipt.legacyArchived ||
      prior.nodes[0]?.remType !== "document" ||
      expanded.has(prior.remId)
    )
      continue;
    try {
      if (
        prior.columnTargets?.some(
          (column) =>
            !columns?.some(
              (current) =>
                current.documentRemId === column.documentRemId &&
                current.id === column.id &&
                current.title === column.title,
            ),
        )
      )
        throw Error("published parent column changed");
      const parent = await snapshotArticle(
        remnote,
        prior.remId,
        Boolean(prior.tagTrigger),
        aiGeneratedTagRemId,
        Boolean(remnote.richText),
        isPublicationDraft(prior),
      );
      await expand({ ...prior, ...parent });
    } catch {
      blocked.add(prior.remId);
    }
  }
  const candidates = sources.filter((source) => !inherited.has(source.remId));
  for (const source of inherited.values()) {
    if (completed.has(source.remId)) continue;
    const root = source.nodes[0] as ArticleNode;
    const documentId =
      source.columnParent?.documentRemId ?? source.archiveBinding?.documentRemId ?? documentRemId;
    const legacyDone =
      bindings.get(documentId) ??
      (await queueChildren(remnote, documentId)).find((node) => node.title === "已发布")?.remId;
    if (hasTag(root, shared) || hasTag(root, legacyDone)) continue;
    candidates.push(source);
  }
  const owners = new Map<string, string>();
  for (const source of [
    ...candidates,
    ...promotions.filter((item) => !inherited.has(item.remId)),
  ]) {
    for (const node of source.nodes) {
      if (node.nestedDocumentRef) continue;
      const other = owners.get(node.remId);
      if (other) {
        blocked.add(source.remId);
        blocked.add(other);
      }
      owners.set(node.remId, source.remId);
    }
  }
  for (const source of inherited.values()) {
    let parent = source.nestedParentRemId;
    const seen = new Set<string>();
    while (parent) {
      if (blocked.has(parent) || seen.has(parent)) {
        blocked.add(source.remId);
        break;
      }
      seen.add(parent);
      parent = inherited.get(parent)?.nestedParentRemId;
    }
  }
  return {
    sources: candidates.filter((s) => !blocked.has(s.remId)),
    promotions: promotions.filter((s) => !inherited.has(s.remId) && !blocked.has(s.remId)),
    blocked: [...blocked],
    nodeCount: scans.reduce((sum, s) => sum + s.nodeCount, 0),
    taggedCount: scans.reduce((sum, s) => sum + s.taggedCount, 0),
    taggedAwaitingMarker: scans.reduce((sum, s) => sum + s.taggedAwaitingMarker, 0),
  };
}

async function scanBinding(
  remnote: ArticleReader,
  documentRemId: string,
  publishedTagRemId: string | undefined,
  aiGeneratedTagRemId: string | undefined,
  roots: Set<string>,
  column: ColumnDocument | undefined,
) {
  const document = await remnote.read(documentRemId);
  if (document.remType !== "document") throw new Error("configured source is no longer a Document");
  const sources: ArticleSource[] = [];
  const promotions: ArticleSource[] = [];
  const blocked: string[] = [];
  const seen = new Set<string>();
  let taggedCount = 0;
  let taggedAwaitingMarker = 0;
  if (
    column &&
    (document.remId !== column.documentRemId ||
      columnDocumentTitle(document.title) !== column.title)
  )
    throw new Error("column Document changed");
  const direct = await queueChildren(remnote, documentRemId);
  const buckets = direct.filter((node) => node.title === "已发布");
  const shared = remnote.sharedPublishedTagRemId;
  if (!shared && !publishedTagRemId && buckets.length > 1)
    throw new Error("ambiguous column archive");
  const legacyDone = publishedTagRemId ?? buckets[0]?.remId;
  const done = shared ?? legacyDone;
  if (legacyDone && !shared) await validatePublishedTag(remnote, documentRemId, legacyDone);
  const isDone = (node: ArticleRem) =>
    hasTag(node, done) ||
    hasTag(node, legacyDone) ||
    Boolean(
      shared && buckets.some((bucket) => bucket.remType !== "portal" && hasTag(node, bucket.remId)),
    );
  const writing = direct.filter((node) => node.title === WRITING_BUCKET);
  if (writing.length > 1 || writing[0]?.remType === "portal")
    throw new Error("invalid 撰写中 bucket in the bound Document");
  const visit = async (parent: string, children: ArticleRem[]): Promise<void> => {
    for (const child of children) {
      if (seen.has(child.remId) || child.parentRemId !== parent)
        throw new Error("source scan contains duplicate or nonphysical children");
      seen.add(child.remId);
      if (seen.size > 20000) throw new Error("source exceeds safety bounds");
      if (roots.has(child.remId)) continue;
      if (column && parent === documentRemId && child.unreadableMarkedRoot) {
        blocked.push(child.remId);
        continue;
      }
      const marker = articleMarker(child.title);
      const promoting = parent !== documentRemId;
      if (!marker || (promoting && marker !== "%")) continue;
      if (child.remType !== "document" && (promoting || !column || !columnRootType(child.remType)))
        continue;
      try {
        const source = await snapshotArticle(remnote, child.remId, false, aiGeneratedTagRemId);
        if (column) {
          source.columnParent = column;
          source.columnTargets = [column];
        }
        if (
          !eligibleArticleSource(source) ||
          source.nodes[0]?.remType !== child.remType ||
          source.parentRemId !== parent ||
          articleMarker(source.nodes[0]?.title ?? "") !== marker
        )
          throw new Error("article source changed during scan");
        if (isDone(source.nodes[0] as ArticleNode)) {
          // A published tag prevents a second first publication. Only a marked
          // Document can be a candidate for promoting an existing public draft.
          if (marker === "%" && documentSource(source)) promotions.push(source);
        } else {
          (promoting ? promotions : sources).push(source);
        }
      } catch (error) {
        if (!(error instanceof RedArticleTitle)) blocked.push(child.remId);
      }
      // Only direct children are article roots. A percent inside an unmarked
      // article/body is source text, never a second publication entry point.
    }
  };
  await visit(documentRemId, direct);
  if (writing[0]) await visit(writing[0].remId, await queueChildren(remnote, writing[0].remId));
  if (publishedTagRemId || column) {
    if (!remnote.tagged || !remnote.updateTags)
      throw new Error("tag source capabilities are unavailable");
    const tagged = new Map<string, ArticleRem>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await remnote.tagged(documentRemId, cursor);
      if (page.truncated) throw new Error("tag search was truncated; scan stopped");
      for (const node of page.results) {
        if (tagged.has(node.remId)) throw new Error("duplicate tag search result");
        tagged.set(node.remId, await remnote.read(node.remId));
        if (tagged.size > 20000) throw new Error("tag sources exceed safety bounds");
      }
      if (!page.hasMore) break;
      if (!page.nextCursor || cursors.has(page.nextCursor))
        throw new Error("invalid tag search cursor");
      cursors.add(page.nextCursor);
      cursor = page.nextCursor;
    } while (cursor);
    const eligible = new Set(
      [...tagged.values()]
        .filter(
          (node) =>
            node.remType === "document" &&
            articleMarker(node.title) &&
            hasTag(node, documentRemId) &&
            !isDone(node),
        )
        .map((node) => node.remId),
    );
    taggedCount = tagged.size;
    taggedAwaitingMarker = [...tagged.values()].filter(
      (node) =>
        hasTag(node, documentRemId) &&
        !isDone(node) &&
        node.remType === "document" &&
        !articleMarker(node.title),
    ).length;
    for (const id of [...eligible].sort()) {
      try {
        if (roots.has(id)) continue;
        let parent = tagged.get(id)?.parentRemId;
        const ancestors = new Set<string>([id]);
        let excluded = false;
        while (parent) {
          if (roots.has(parent)) {
            excluded = true;
            break;
          }
          if (ancestors.has(parent) || ancestors.size > 200)
            throw new Error("invalid source ancestry");
          ancestors.add(parent);
          const node = await remnote.read(parent);
          if (
            node.remType === "document" &&
            articleMarker(node.title) === "%%" &&
            !eligible.has(parent)
          ) {
            excluded = true;
            break;
          }
          if (eligible.has(parent)) {
            excluded = true;
            break;
          }
          parent = node.parentRemId;
        }
        if (excluded) continue;
        const source = await snapshotArticle(remnote, id, true, aiGeneratedTagRemId);
        if (
          source.nodes.some(
            (node) => node.depth > 0 && !node.nestedDocumentRef && eligible.has(node.remId),
          )
        )
          throw new Error("overlapping tag sources");
        const root = source.nodes[0] as ArticleNode;
        if (
          !documentSource(source) ||
          !articleMarker(root.title) ||
          !hasTag(root, documentRemId) ||
          isDone(root)
        )
          throw new Error("tag source changed during scan");
        source.tagTrigger = { triggerTagRemId: documentRemId, publishedTagRemId: done };
        sources.push(source);
      } catch (error) {
        if (!(error instanceof RedArticleTitle)) blocked.push(id);
      }
    }
    for (const id of tagged.keys()) seen.add(id);
  }
  return {
    sources,
    promotions,
    blocked: [...new Set(blocked)],
    nodeCount: seen.size,
    taggedCount,
    taggedAwaitingMarker,
  };
}

/** Exact local date/window; late wakeups cannot burst-post missed windows. */
export function publicationSlot(now: Date): string | undefined {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );
  if (
    !["11", "17", "22"].includes(parts.hour ?? "") ||
    Number(parts.minute) < 30 ||
    Number(parts.minute) >= 45
  )
    return undefined;
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:30+08:00`;
}

export function reviewSlot(now: Date): string | undefined {
  return publicationSlot(new Date(now.getTime() + 2 * 60 * 60 * 1000));
}

export function nextPublicationSlot(now: Date): string {
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  for (const hour of ["11", "17", "22"]) {
    const slot = `${day}T${hour}:30+08:00`;
    if (Date.parse(slot) > now.getTime()) return slot;
  }
  const nextDay = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(Date.parse(`${day}T00:00+08:00`) + 86400000));
  return `${nextDay}T11:30+08:00`;
}

export function validateArticle(
  source: ArticleSource,
  prepared: { title: string; text: string; bodyText?: string; hierarchyMode?: string },
  state: ArticleState,
): void {
  const maxDepth = Math.max(
    ...source.nodes.filter((node) => node.text.trim()).map((node) => node.depth),
  );
  if (
    (maxDepth === 6 && prepared.hierarchyMode !== "section-headings") ||
    (maxDepth > 6 && prepared.hierarchyMode !== "overflow-spaces")
  )
    throw new Error("Zhihu supports at most five list levels; source hierarchy requires review");
  if (!prepared.title.trim() || [...prepared.title].length > 100 || /[\r\n]/u.test(prepared.title))
    throw new Error("article title must be one line within 100 characters");
  if ((prepared.bodyText ?? prepared.text).length < 9 || [...prepared.text].length > 100000)
    throw new Error("article body must contain 9 to 100000 characters");
  if (
    state.receipts.some(
      (r) =>
        r.title.replace(SERIES_SUFFIX, "") === prepared.title.replace(SERIES_SUFFIX, "") &&
        (r.bodyText ?? r.text) === (prepared.bodyText ?? prepared.text),
    )
  )
    throw new Error("duplicate article content; automatic publication blocked");
}

export async function ensureArticleBucket(
  remnote: ArticleReader,
  documentRemId: string,
  name: string,
): Promise<string> {
  const buckets = (await queueChildren(remnote, documentRemId)).filter((n) => n.title === name);
  if (buckets.length > 1) throw new Error(`multiple ${name} nodes`);
  const bucketId = buckets[0]?.remId ?? (await remnote.create(documentRemId, name));
  const bucket = await remnote.read(bucketId);
  if (bucket.title !== name || bucket.parentRemId !== documentRemId || bucket.remType === "portal")
    throw new Error("archive bucket readback mismatch");
  return bucketId;
}

export async function archiveArticle(
  remnote: ArticleReader,
  documentRemId: string,
  receipt: ArticleReceipt,
  primaryPublishedTagRemId?: string,
): Promise<void> {
  if (receipt.stage !== "verified") throw new Error("publication has not been verified");
  const source = receipt.source;
  const shared = remnote.sharedPublishedTagRemId;
  let boundPublishedTag = primaryPublishedTagRemId;
  if (source.archiveBinding) {
    const binding = remnote.secondary;
    if (
      !binding ||
      binding.documentRemId !== source.archiveBinding.documentRemId ||
      binding.publishedTagRemId !== source.archiveBinding.publishedTagRemId ||
      (await remnote.read(binding.documentRemId)).remType !== "document"
    )
      throw new Error("secondary archive binding changed");
    await validatePublishedTag(remnote, binding.documentRemId, shared ?? binding.publishedTagRemId);
    documentRemId = binding.documentRemId;
    boundPublishedTag = binding.publishedTagRemId;
  }
  const parent =
    source.columnParent ??
    source.columnTargets?.find((c) => c.documentRemId === source.tagTrigger?.triggerTagRemId);
  if (parent) {
    const doc = await remnote.read(parent.documentRemId);
    if (
      doc.remType !== "document" ||
      columnDocumentTitle(doc.title) !== parent.title ||
      !remnote.columnDocuments?.some(
        (c) =>
          c.id === parent.id &&
          c.documentRemId === parent.documentRemId &&
          c.title === parent.title,
      ) ||
      (source.archiveBinding && documentRemId !== parent.documentRemId)
    )
      throw new Error("column archive binding changed");
    if (documentRemId !== parent.documentRemId) boundPublishedTag = undefined;
    documentRemId = parent.documentRemId;
  }
  const current = await sourceSnapshot(remnote, source);
  if (current.fingerprint !== source.fingerprint)
    throw new Error("source changed after publication; archive paused");
  const root = current.nodes[0] as ArticleNode;
  const original = source.nodes[0] as ArticleNode;
  const cleared = clearArticleMarker(original.title);
  if (root.title !== original.title && root.title !== cleared)
    throw new Error("source marker changed");
  if (!remnote.updateTags) throw new Error("published tag operations are unavailable");
  const external = source.tagTrigger;
  if (external && external.triggerTagRemId !== documentRemId)
    throw new Error("external tag route changed");
  if (external && !external.publishedTagRemId && !parent && !boundPublishedTag && !shared)
    throw new Error("unbound external archive");
  if (
    external?.publishedTagRemId &&
    boundPublishedTag &&
    !shared &&
    external.publishedTagRemId !== boundPublishedTag
  )
    throw new Error("published tag binding changed");
  const title = clearArticleMarker(losslessTitle(original));
  const parentId = current.parentRemId;
  const legacyPlaced = parentId !== source.parentRemId;
  if (legacyPlaced) {
    // Recover only a previously verified receipt already placed in a former
    // archive bucket. Keep that location and never move an article.
    if (!parentId) throw new Error("source moved after publication; archive paused");
    const bucket = await remnote.read(parentId);
    if (
      bucket.parentRemId !== documentRemId ||
      bucket.remType === "portal" ||
      !["已发布", WRITING_BUCKET].includes(bucket.title)
    )
      throw new Error("source moved after publication; archive paused");
  }
  const publishedTagRemId =
    shared ??
    external?.publishedTagRemId ??
    boundPublishedTag ??
    (await ensureArticleBucket(remnote, documentRemId, "已发布"));
  await validatePublishedTag(remnote, documentRemId, publishedTagRemId);
  const previousPublishedTag =
    shared && external?.publishedTagRemId !== shared ? external?.publishedTagRemId : undefined;
  if (previousPublishedTag && hasTag(root, previousPublishedTag))
    await validatePublishedTag(remnote, documentRemId, previousPublishedTag);
  if (
    external &&
    !legacyPlaced &&
    !hasTag(root, external.triggerTagRemId) &&
    !hasTag(root, publishedTagRemId) &&
    !hasTag(root, previousPublishedTag)
  )
    throw new Error("external trigger removed before completion");
  const otherTags = [...(original.tags ?? []), ...(root.tags ?? [])].filter(
    (tag) =>
      ![external?.triggerTagRemId, publishedTagRemId, previousPublishedTag].includes(tag.tagRemId),
  );
  const verified = (snapshot: ArticleSource) =>
    snapshot.fingerprint === source.fingerprint &&
    snapshot.parentRemId === parentId &&
    otherTags.every((tag) => hasTag(snapshot.nodes[0] as ArticleNode, tag.tagRemId));
  if (!verified(current)) throw new Error("source tags changed after publication");
  if (!hasTag(root, publishedTagRemId))
    await remnote.updateTags(source.remId, [publishedTagRemId], []);
  const added = await sourceSnapshot(remnote, source);
  if (!verified(added) || !hasTag(added.nodes[0] as ArticleNode, publishedTagRemId))
    throw new Error("published tag readback mismatch");
  const obsolete = [external?.triggerTagRemId, previousPublishedTag].filter((id): id is string =>
    Boolean(id && id !== publishedTagRemId && hasTag(added.nodes[0] as ArticleNode, id)),
  );
  if (obsolete.length) await remnote.updateTags(source.remId, [], obsolete);
  const switched = await sourceSnapshot(remnote, source);
  if (
    !verified(switched) ||
    !hasTag(switched.nodes[0] as ArticleNode, publishedTagRemId) ||
    hasTag(switched.nodes[0] as ArticleNode, previousPublishedTag) ||
    (external && hasTag(switched.nodes[0] as ArticleNode, external.triggerTagRemId))
  )
    throw new Error("trigger tag removal readback mismatch");
  if (original.title !== cleared && switched.nodes[0]?.title === original.title)
    await remnote.updateTitle(source.remId, title);
  const final = await sourceSnapshot(remnote, source);
  if (
    !verified(final) ||
    final.nodes[0]?.title !== cleared ||
    !hasTag(final.nodes[0] as ArticleNode, publishedTagRemId) ||
    hasTag(final.nodes[0] as ArticleNode, previousPublishedTag) ||
    (external && hasTag(final.nodes[0] as ArticleNode, external.triggerTagRemId))
  )
    throw new Error("publication tag completion readback mismatch");
}

export async function runArticles(options: {
  remnote: ArticleReader;
  publisher: ArticlePublisher;
  documentRemId: string;
  accountId: string;
  columnId: string;
  state: ArticleState;
  save: () => void;
  now: Date;
  currentTime?: () => Date;
  manualSourceRemId?: string;
  seriesStartDate?: string;
  publishedTagRemId?: string;
  aiGeneratedTagRemId?: string;
  requirePreflight?: boolean;
  promotionSlotConsumed?: boolean;
}): Promise<{ status: string; published: number; archived: number; blocked: number }> {
  const { remnote, publisher, documentRemId, accountId, state, save } = options;
  // Verify source identity even if this is an archive-only recovery run.
  const document = await remnote.read(documentRemId);
  if (document.remType !== "document") throw new Error("source Document changed");
  let archived = 0;
  for (const receipt of state.receipts) {
    if (receipt.stage === "archived") continue;
    if (receipt.stage === "submitting" && !receipt.articleId)
      throw new Error("unknown publication result; automatic replay blocked");
    if (receipt.stage === "published" || receipt.stage === "submitting") {
      const result = await publisher.verify(receipt.articleId as string);
      if (
        result.id !== receipt.articleId ||
        result.authorId !== accountId ||
        result.title !== receipt.title ||
        result.text !== receipt.text ||
        result.format !== receipt.format ||
        (receipt.tableOfContents !== undefined &&
          result.tableOfContents !== receipt.tableOfContents) ||
        !result.columnIds.includes(receipt.columnId) ||
        result.url !== `https://zhuanlan.zhihu.com/p/${receipt.articleId}`
      )
        throw new Error("published article readback mismatch");
      await publisher.ensurePublicationPermission?.(result.id, receipt);
      receipt.url = result.url;
      receipt.stage = "verified";
      save();
    }
    await archiveArticle(remnote, documentRemId, receipt, options.publishedTagRemId);
    receipt.stage = "archived";
    save();
    archived++;
  }
  for (const draft of state.drafts ?? []) {
    if (!draft.draftId || draft.status === "published" || !publisher.readDraft) continue;
    const cloud = await publisher.readDraft(draft.draftId);
    if (cloud.state === "published") {
      const adopted = await adoptPublishedArticle({
        ...options,
        sourceRemId: draft.source.remId,
        articleId: draft.draftId,
      });
      draft.status = "published";
      save();
      archived += adopted.archived;
    }
  }
  const manual = options.manualSourceRemId;
  if (
    manual &&
    !state.drafts?.some(
      (draft) => draft.source.remId === manual && draft.status === "ready" && draft.draftId,
    )
  )
    throw new Error("manual publication requires the exact approved cloud draft");
  const slot = manual
    ? `manual:${manual}:${options.now.toISOString()}`
    : publicationSlot(options.now);
  if (!slot) return { status: "outside-window", published: 0, archived, blocked: 0 };
  if (
    options.promotionSlotConsumed ||
    state.receipts.some((r) => r.slot === slot || r.promotionSlot === slot)
  )
    return { status: "slot-consumed", published: 0, archived, blocked: 0 };
  const scan = await scanArticles(
    remnote,
    documentRemId,
    options.publishedTagRemId,
    options.aiGeneratedTagRemId,
    state,
  );
  const completed = new Set(state.receipts.map((r) => r.source.remId));
  const held = new Set(
    (state.drafts ?? [])
      .filter((draft) => ["creating", "review"].includes(draft.status))
      .map((draft) => draft.source.remId),
  );
  const candidates = scan.sources.filter(
    (s) => !completed.has(s.remId) && !held.has(s.remId) && (!manual || s.remId === manual),
  );
  if (options.requirePreflight && !manual) {
    state.reviews ??= [];
    for (const candidate of candidates) {
      if (
        state.reviews.some(
          (review) =>
            review.sourceRemId === candidate.remId &&
            review.slot === slot &&
            review.status === "approved" &&
            review.fingerprint === candidate.fingerprint &&
            state.drafts?.some(
              (draft) =>
                draft.source.remId === candidate.remId &&
                draft.status === "ready" &&
                draft.draftId === review.draftId,
            ),
        )
      )
        continue;
      const existing = state.reviews.find(
        (review) => review.sourceRemId === candidate.remId && review.slot === slot,
      );
      const issue = {
        sourceRemId: candidate.remId,
        title: candidate.nodes[0]?.text ?? "待发布文章",
        slot,
        checkedAt: options.now.toISOString(),
        status: "blocked" as const,
        issues: ["尚无本时段有效审核，或审核后源内容发生变化；保留原稿，等待重新审核。"],
      };
      if (existing) Object.assign(existing, issue);
      else state.reviews.push(issue);
    }
    save();
  }
  const source = candidates.find(
    (s) =>
      !options.requirePreflight ||
      manual ||
      state.reviews?.some(
        (review) =>
          review.sourceRemId === s.remId &&
          review.slot === slot &&
          review.status === "approved" &&
          review.fingerprint === s.fingerprint,
      ),
  );
  if (!source)
    return {
      status:
        scan.blocked.length || candidates.length ? "blocked" : held.size ? "draft-review" : "empty",
      published: 0,
      archived,
      blocked: scan.blocked.length + candidates.length,
    };
  losslessTitle(source.nodes[0] as ArticleNode);
  const prepared = await publisher.prepare(source.nodes);
  validateArticle(source, prepared, state);
  if (nestedPublicationWaiting(source, prepared.nestedLinksReady))
    throw Error("nested_document_links_pending");
  const savedDraft = state.drafts?.find(
    (draft) => draft.source.remId === source.remId && draft.status === "ready",
  );
  if (savedDraft) {
    if (mentionIdentity(savedDraft.mentionBindings) !== mentionIdentity(prepared.mentionBindings))
      throw new Error("mention identity changed after review");
    if (
      !savedDraft.draftId ||
      !publisher.readDraft ||
      savedDraft.source.fingerprint !== source.fingerprint
    )
      throw new Error("saved draft source changed");
    const cloud = await publisher.readDraft(savedDraft.draftId);
    if (
      cloud.state !== "draft" ||
      cloud.authorId !== accountId ||
      cloud.title !== savedDraft.title ||
      cloud.text !== savedDraft.text ||
      cloud.format !== savedDraft.format ||
      (savedDraft.tableOfContents !== undefined &&
        cloud.tableOfContents !== savedDraft.tableOfContents)
    )
      throw new Error("cloud draft changed; preserve author edits before publication");
  }
  const account = await publisher.check();
  if (account.id !== accountId) throw new Error("publishing account changed");
  if (account.columnId !== options.columnId) throw new Error("publishing column changed");
  const fresh = await sourceSnapshot(remnote, source);
  if (
    !eligibleArticleSource(source, fresh) ||
    fresh.fingerprint !== source.fingerprint ||
    fresh.parentRemId !== source.parentRemId ||
    articleMarker(fresh.nodes[0]?.title ?? "") !== articleMarker(source.nodes[0]?.title ?? "")
  )
    throw new Error("source changed before publication");
  if (
    source.tagTrigger &&
    (!hasTag(fresh.nodes[0] as ArticleNode, source.tagTrigger.triggerTagRemId) ||
      hasTag(fresh.nodes[0] as ArticleNode, source.tagTrigger.publishedTagRemId))
  )
    throw new Error("source trigger changed before publication");
  if (!manual && publicationSlot(options.currentTime?.() ?? options.now) !== slot)
    return { status: "window-ended", published: 0, archived, blocked: scan.blocked.length };
  let seriesLabel: string | undefined;
  if (options.seriesStartDate) {
    if (!publisher.seriesStats) throw new Error("series listing is unavailable");
    const numbered = seriesTitle(
      prepared.title,
      options.currentTime?.() ?? options.now,
      options.seriesStartDate,
      await publisher.seriesStats(),
      state,
    );
    seriesLabel = numbered.slice(numbered.lastIndexOf("（") + 1, -1);
    if (!manual && publicationSlot(options.currentTime?.() ?? options.now) !== slot)
      return { status: "window-ended", published: 0, archived, blocked: scan.blocked.length };
  }
  const bodyText = prepared.bodyText ?? prepared.text;
  const firstPublishedAt = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(options.currentTime?.() ?? options.now)
    .replaceAll("-", ".");
  const stamped = await publisher.prepare(source.nodes, firstPublishedAt, seriesLabel);
  if (nestedPublicationWaiting(source, stamped.nestedLinksReady))
    throw Error("nested_document_links_pending");
  if (mentionIdentity(stamped.mentionBindings) !== mentionIdentity(prepared.mentionBindings))
    throw new Error("mention identity changed before submission");
  prepared.html = stamped.html;
  prepared.text = stamped.text;
  prepared.format = stamped.format;
  if (!manual && publicationSlot(options.currentTime?.() ?? options.now) !== slot)
    return { status: "window-ended", published: 0, archived, blocked: scan.blocked.length };
  const receipt: ArticleReceipt = {
    source,
    slot,
    ...prepared,
    bodyText,
    firstPublishedAt,
    ...(seriesLabel ? { seriesLabel } : {}),
    columnId: options.columnId,
    stage: "submitting",
    ...(savedDraft?.draftId ? { articleId: savedDraft.draftId } : {}),
  };
  state.receipts.push(receipt);
  save(); // Durable fence BEFORE any mutation; timeout/crash cannot cause another POST.
  let deliveryDraft = savedDraft;
  if (!deliveryDraft && publisher.createDraft && publisher.readDraft) {
    const created = await publisher.createDraft();
    if (!/^\d+$/u.test(created.id)) throw new Error("created publication draft ID missing");
    receipt.articleId = created.id;
    save(); // Persist the cloud identity before any body write or publication.
    const cloud = await publisher.readDraft(created.id);
    if (
      cloud.id !== created.id ||
      cloud.authorId !== accountId ||
      cloud.state !== "draft" ||
      cloud.title ||
      cloud.text
    )
      throw new Error("new publication draft identity or content changed");
    deliveryDraft = {
      source,
      ...prepared,
      status: "ready",
      draftId: created.id,
      cloudBefore: cloud,
    };
  }
  const result = await publisher.publish(prepared.title, prepared.html, deliveryDraft);
  if (!/^\d+$/u.test(result.id))
    throw new Error("publication ID missing; automatic replay blocked");
  if (receipt.articleId && result.id !== receipt.articleId)
    throw new Error("publication draft identity changed; automatic replay blocked");
  receipt.articleId = result.id;
  receipt.stage = "published";
  save();
  const verified = await publisher.verify(result.id);
  if (
    verified.id !== result.id ||
    verified.authorId !== accountId ||
    verified.title !== prepared.title ||
    verified.text !== prepared.text ||
    verified.format !== prepared.format ||
    (prepared.tableOfContents !== undefined &&
      verified.tableOfContents !== prepared.tableOfContents) ||
    !verified.columnIds.includes(receipt.columnId) ||
    verified.url !== `https://zhuanlan.zhihu.com/p/${result.id}`
  )
    throw new Error("published article readback mismatch");
  await publisher.ensurePublicationPermission?.(verified.id, prepared);
  receipt.url = verified.url;
  receipt.stage = "verified";
  save();
  await archiveArticle(remnote, documentRemId, receipt, options.publishedTagRemId);
  receipt.stage = "archived";
  if (savedDraft) savedDraft.status = "published";
  save();
  return {
    status: "published",
    published: 1,
    archived: archived + 1,
    blocked: scan.blocked.length,
  };
}

/** Register an explicitly identified manual publication without creating/editing a Zhihu article. */
export async function adoptPublishedArticle(options: {
  remnote: ArticleReader;
  publisher: ArticlePublisher;
  documentRemId: string;
  accountId: string;
  columnId: string;
  sourceRemId: string;
  articleId: string;
  state: ArticleState;
  save: () => void;
  publishedTagRemId?: string;
  aiGeneratedTagRemId?: string;
}): Promise<{ status: string; published: number; archived: number; url: string }> {
  const { remnote, publisher, state, sourceRemId, articleId } = options;
  if (!/^\d+$/u.test(articleId)) throw new Error("invalid published article ID");
  const existing = state.receipts.find(
    (receipt) => receipt.source.remId === sourceRemId || receipt.articleId === articleId,
  );
  if (
    existing?.stage === "archived" &&
    existing.articleId === articleId &&
    existing.source.remId === sourceRemId
  )
    return { status: "already-adopted", published: 0, archived: 0, url: existing.url as string };
  if (existing)
    throw new Error("source or article already has a receipt; inspect it before adoption");
  const scan = await scanArticles(
    remnote,
    options.documentRemId,
    options.publishedTagRemId,
    options.aiGeneratedTagRemId,
    state,
  );
  const source = scan.sources.find((candidate) => candidate.remId === sourceRemId);
  if (!source)
    throw new Error("manual source is not a pending marked subtree in the bound Document");
  const prepared = await publisher.prepare(source.nodes);
  const published = await publisher.verify(articleId);
  const columns = await resolveArticleColumns(publisher, source);
  const columnIds = columns?.map((column) => column.id);
  const column = {
    columnId: columnIds?.[0] ?? options.columnId,
    ...(columnIds ? { columnIds } : {}),
  };
  if (
    published.id !== articleId ||
    published.authorId !== options.accountId ||
    (isPublicationDraft(source) && published.title !== prepared.title) ||
    published.text !== prepared.text ||
    published.format !== prepared.format ||
    !verifyArticleColumns(published.columnIds, column) ||
    published.url !== `https://zhuanlan.zhihu.com/p/${articleId}`
  )
    throw new Error(
      "manual publication does not match the complete source, layout, author and column",
    );
  const fresh = await sourceSnapshot(remnote, source);
  if (
    !eligibleArticleSource(source, fresh) ||
    fresh.fingerprint !== source.fingerprint ||
    fresh.parentRemId !== source.parentRemId
  )
    throw new Error("source changed during manual publication readback");
  losslessTitle(source.nodes[0] as ArticleNode);
  const receipt: ArticleReceipt = {
    source,
    slot: `manual:${articleId}`,
    ...prepared,
    title: published.title,
    ...(published.publishedEpoch ? { publishedEpoch: published.publishedEpoch } : {}),
    ...column,
    articleId,
    url: published.url,
    stage: "verified",
  };
  if (published.tableOfContents === undefined) delete receipt.tableOfContents;
  else receipt.tableOfContents = published.tableOfContents;
  state.receipts.push(receipt);
  options.save();
  await archiveArticle(remnote, options.documentRemId, receipt, options.publishedTagRemId);
  receipt.stage = "archived";
  options.save();
  return { status: "adopted", published: 0, archived: 1, url: published.url };
}
