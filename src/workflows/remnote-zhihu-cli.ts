import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { allChildren } from "./remnote-todo.js";
import { RemNoteMcp, UnsafeLinkReadError } from "./remnote-todo-cli.js";
import {
  type ArticleBinding,
  type ArticleDraft,
  type ArticleImage,
  type ArticleNode,
  type ArticlePublisher,
  type ArticleReader,
  type ArticleRem,
  type ArticleState,
  adoptPublishedArticle,
  applyDraftDate,
  articleMarker,
  type CloudDraft,
  type ColumnDocument,
  columnDocumentTitle,
  eligibleArticleSource,
  ensureArticleBucket,
  expandColumnPublicationMarkers,
  isPublicationDraft,
  type MentionBinding,
  nextPublicationSlot,
  publicationSlot,
  readTagContent,
  resolveArticleColumns,
  reviewSlot,
  type SeriesStats,
  saveReviewDraft,
  scanArticles,
  WRITING_BUCKET,
} from "./remnote-zhihu.js";
import type { DraftTimeConfig } from "./remnote-zhihu-draft-time.js";
import { hasRedForeground, markedSnapshotContent } from "./remnote-zhihu-native.js";
import {
  articleReviewVersion,
  deferScheduledAudit,
  publicReviews,
} from "./remnote-zhihu-public-reviews.js";
import {
  archivePreparedArticles,
  preparedPublicationSummary,
  publishPreparedArticles,
} from "./remnote-zhihu-publish.js";
import {
  type BlogFooter,
  hasReferences,
  type Publication,
  projectFooter,
  projectReferences,
} from "./remnote-zhihu-references.js";
import { articleFeedback, auditArticles, reviewIssue } from "./remnote-zhihu-review.js";

const WorkerSsh = z
  .string()
  .refine(
    (value) =>
      path.isAbsolute(value) &&
      /^ssh(?:\.exe)?$/iu.test(path.basename(value)) &&
      !/[\r\n\0]/u.test(value),
  )
  .optional();
const ColumnId = z.string().regex(/^[A-Za-z0-9_-]+$/u);
const ColumnIds = z.array(ColumnId).refine((ids) => new Set(ids).size === ids.length);
const Config = z
  .object({
    documentRemId: z.string().regex(/^[A-Za-z0-9_-]+$/u),
    documentTitle: z.string().optional(),
    retired: z.boolean().optional(),
    unified: z
      .object({
        articlesEnabled: z.boolean(),
        digestEnabled: z.boolean(),
        secondary: z.object({ documentRemId: ColumnId, publishedTagRemId: ColumnId }),
        digestAutoPublishFrom: z.iso.date().optional(),
        sharedPublishedTagRemId: ColumnId.optional(),
      })
      .strict()
      .optional(),
    knowledgeBaseId: z.string().min(1).optional(),
    mcpUrl: z.url(),
    publishing: z
      .object({
        module: z.string().refine(path.isAbsolute),
        active: z.string().refine(path.isAbsolute),
        origin: z.url(),
      })
      .strict()
      .optional(),
    python: z.string().min(1),
    cookieSnapshot: z.string().min(1),
    accountId: z.string().min(1),
    columnId: ColumnId.optional(),
    columnRouting: z.literal("tags").optional(),
    columnBrowser: z
      .object({
        playwrightModule: z.string().refine(path.isAbsolute),
        executablePath: z.string().refine(path.isAbsolute),
        autoCreateTaggedColumns: z.boolean().optional(),
      })
      .optional(),
    seriesStartDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/u)
      .optional(),
    publishedTagRemId: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/u)
      .optional(),
    aiGeneratedTagRemId: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/u)
      .optional(),
    declarationTagRemIds: ColumnIds.min(1).optional(),
    editableTagContent: z.boolean().optional(),
    writingTags: z
      .object({
        catalog: z.string().refine(path.isAbsolute),
        ids: z.record(z.string().regex(/^[a-z][a-z-]*$/u), z.string().regex(/^[A-Za-z0-9_-]+$/u)),
      })
      .strict()
      .optional(),
    mentionBindings: z
      .array(
        z.object({ name: z.string().min(1).max(100), id: z.string().regex(/^[a-f0-9]{32}$/u) }),
      )
      .optional(),
    requirePreflight: z.boolean().optional(),
    controlledSync: z.boolean().optional(),
    articlePropertyTags: z
      .object({
        pinned: ColumnId,
        pinWritesEnabled: z.boolean().optional(),
        permission: z.object({ public: ColumnId, need_review: ColumnId, reserved: ColumnId }),
      })
      .refine((tags) => new Set([tags.pinned, ...Object.values(tags.permission)]).size === 4)
      .optional(),
    automaticDraftTime: z
      .object({
        columnDocumentRemIds: ColumnIds.min(1),
        recordingManifestsDirectory: z.string().refine(path.isAbsolute).optional(),
      })
      .strict()
      .optional(),
    seriesWorker: z
      .object({
        host: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u),
        sshExecutable: WorkerSsh,
        python: z.string().refine(path.posix.isAbsolute),
        script: z.string().refine(path.posix.isAbsolute),
        tabReader: z.string().refine(path.posix.isAbsolute),
      })
      .optional(),
    layoutWorker: z
      .object({
        host: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u),
        sshExecutable: WorkerSsh,
        python: z.string().refine(path.posix.isAbsolute),
        script: z.string().refine(path.posix.isAbsolute),
        diagramRenderer: z
          .object({
            modules: z.string().refine(path.posix.isAbsolute),
            browserExecutable: z.string().refine(path.posix.isAbsolute),
            node: z.string().refine(path.posix.isAbsolute),
          })
          .optional(),
      })
      .optional(),
    diagrams: z
      .object({
        modules: z.string().refine(path.isAbsolute),
        browserExecutable: z.string().refine(path.isAbsolute),
        node: z.string().refine(path.isAbsolute),
        cache: z.string().refine(path.isAbsolute),
        mermaidVersion: z.string().min(1),
        playwrightVersion: z.string().min(1),
      })
      .optional(),
  })
  .refine(
    (config) =>
      (!config.declarationTagRemIds && !config.editableTagContent) || !!config.knowledgeBaseId,
    "editable tag content requires a bound knowledge base",
  )
  .refine(
    (config) =>
      !config.unified ||
      Boolean(
        config.columnRouting === "tags" &&
          config.publishedTagRemId &&
          config.knowledgeBaseId &&
          !config.seriesWorker,
      ),
    "unified queue requires bound tag routing",
  )
  .refine(
    (config) =>
      config.columnRouting === "tags"
        ? !config.columnId && !config.seriesStartDate && config.requirePreflight === true
        : Boolean(config.columnId),
    "choose one column routing mode; tag routing requires preflight",
  );
type Config = z.infer<typeof Config>;

// Freeze the same local palette for scanning, review and projection in one run.
const palettes = new WeakMap<Config, Map<string, string>>();
const pendingFormulas = new WeakMap<Config, string>();
export function writingPalette(config: Config) {
  if (!config.writingTags) return undefined;
  const cached = palettes.get(config);
  if (cached) return cached;
  const { catalog, ids } = config.writingTags;
  const formulas = z
    .record(
      z.string(),
      z
        .string()
        .regex(
          /^\\color\{#[a-fA-F0-9]{6}\}\{\\text\{[A-Za-z\u4e00-\u9fff]+(?: [A-Za-z\u4e00-\u9fff]+)*\}\}$/u,
        ),
    )
    .parse(
      JSON.parse(
        execFileSync(config.python, ["-B", "-X", "utf8", catalog, "--zhihu"], {
          encoding: "utf8",
          timeout: 30000,
          windowsHide: true,
        }),
      ),
    );
  const palette = new Map<string, string>();
  if (formulas["ai-todo"]) pendingFormulas.set(config, formulas["ai-todo"]);
  for (const [key, id] of Object.entries(ids)) {
    if (
      key === "ai-generated" ||
      !Object.hasOwn(formulas, key) ||
      id === config.aiGeneratedTagRemId ||
      palette.has(id)
    ) {
      throw new Error("invalid writing tag binding");
    }
    palette.set(id, formulas[key] as string);
  }
  palettes.set(config, palette);
  return palette;
}

export async function configureArticleWritingLabels(reader: ArticleReader, config: Config) {
  reader.writingPalette = writingPalette(config);
  const pendingWritingLabel = pendingFormulas.get(config);
  if (!config.publishing || !pendingWritingLabel) return;
  const engine = await import(pathToFileURL(config.publishing.module).href);
  reader.pendingWritingLabels = async (nodes) => {
    const root = nodes[0];
    if (!root) throw Error("missing writing command source root");
    const children = new Map<string, string[]>();
    for (const node of nodes.slice(1)) {
      if (!node.parentRemId) throw Error("missing writing command parent");
      const siblings = children.get(node.parentRemId) ?? [];
      siblings.push(node.remId);
      children.set(node.parentRemId, siblings);
    }
    const ids: string[] = await engine.pendingWritingCommands({
      rootIds: [root.remId],
      notes: nodes.map((node) => ({ ...node, children: children.get(node.remId) ?? [] })),
    });
    return { ids, label: pendingWritingLabel };
  };
}

const ArticleRemSchema = z.object({
  remId: z.string().min(1),
  createdAt: z.number().int().positive().optional(),
  title: z.string(),
  headline: z.string().optional(),
  parentRemId: z.string().optional(),
  inlineRefs: z.array(z.object({ targetRemId: z.string(), text: z.string() })).optional(),
  media: z.array(z.unknown()).optional(),
  remType: z.string().optional(),
  tags: z.array(z.object({ tagRemId: z.string().min(1), name: z.string() })).optional(),
});

/** Article-only tag extension; the existing command adapter remains unchanged. */
export class ArticleRemNoteMcp extends RemNoteMcp implements ArticleReader {
  async nativeImage(node: ArticleRem): Promise<ArticleImage> {
    const media = z
      .object({
        mediaId: z.string(),
        kind: z.literal("image"),
        field: z.literal("text"),
        elementIndex: z.literal(0),
        imageIndex: z.literal(0),
        source: z.literal("remnote_managed_local"),
        title: z.string().optional(),
      })
      .parse(node.media?.[0]);
    if (node.remType !== "text" || node.media?.length !== 1 || node.inlineRefs?.length)
      throw Error("article_native_image_must_be_standalone");
    const snapshot = z
      .object({
        nodes: z.array(
          z.object({
            remId: z.string(),
            nativeSnapshot: z.object({
              text: z.array(z.unknown()),
              backText: z.array(z.unknown()).nullable(),
            }),
          }),
        ),
      })
      .parse(await this.call("personalwebsite_nodes", { remIds: [node.remId] }));
    const actual = snapshot.nodes[0];
    const atom = actual?.nativeSnapshot.text[0] as { i?: string; url?: string } | undefined;
    if (
      snapshot.nodes.length !== 1 ||
      actual?.remId !== node.remId ||
      actual.nativeSnapshot.text.length !== 1 ||
      actual.nativeSnapshot.backText?.length ||
      atom?.i !== "i" ||
      !atom.url?.startsWith("%LOCAL_FILE%")
    )
      throw Error("article_native_image_must_be_standalone");
    const response = z
      .object({
        structuredContent: z.object({
          remId: z.string(),
          field: z.literal("text"),
          mediaId: z.string(),
          source: z.literal("remnote_managed_local"),
          mimeType: z.string(),
          sizeBytes: z.number().int().positive(),
        }),
        content: z.array(
          z.object({
            type: z.string(),
            data: z.string().optional(),
            mimeType: z.string().optional(),
          }),
        ),
      })
      .parse(
        await this.call(
          "remnote_get_media",
          {
            remId: node.remId,
            field: media.field,
            mediaId: media.mediaId,
            maxInlineBytes: 10 * 1024 * 1024,
          },
          true,
        ),
      );
    const info = response.structuredContent,
      blocks = response.content.filter((block) => block.type === "image");
    const block = blocks[0];
    if (
      info.remId !== node.remId ||
      info.mediaId !== media.mediaId ||
      blocks.length !== 1 ||
      !block?.data ||
      block.mimeType !== info.mimeType
    )
      throw Error("article_native_image_identity_changed");
    const bytes = Buffer.from(block.data, "base64");
    if (bytes.length !== info.sizeBytes) throw Error("article_native_image_bytes_incomplete");
    const ext = new Map([
      ["image/png", ".png"],
      ["image/jpeg", ".jpg"],
      ["image/gif", ".gif"],
      ["image/webp", ".webp"],
    ]).get(info.mimeType);
    if (!ext) throw Error("article_native_image_type_unsupported");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const directory =
      process.platform === "win32"
        ? "D:/AppData/RemNotePublishing/native-images"
        : path.join(homedir(), "Agent/AppData/RemNotePublishing/native-images");
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, sha256 + ext);
    if (fs.existsSync(file)) {
      if (createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== sha256)
        throw Error("article_native_image_cache_changed");
    } else fs.writeFileSync(file, bytes, { flag: "wx" });
    return { file, sha256, mimeType: info.mimeType, alt: media.title || node.title || "插图" };
  }
  declarationTagRemIds?: string[] | undefined;
  editableTagContent?: boolean | undefined;
  async referenceTitle(
    id: string,
    readTitle: (
      call: (name: string, args: Record<string, unknown>) => Promise<unknown>,
      id: string,
    ) => Promise<string>,
  ) {
    return readTitle((name, args) => {
      if (
        name !== "remnote_read_note" ||
        args.remId !== id ||
        args.depth !== 0 ||
        args.contentMode !== "none"
      )
        throw Error("invalid_reference_read");
      return this.call(name, args);
    }, id);
  }
  writingPalette?: ReadonlyMap<string, string> | undefined;
  pendingWritingLabels?: ArticleReader["pendingWritingLabels"];
  automaticDraftTime?: DraftTimeConfig | undefined;
  sharedPublishedTagRemId?: string | undefined;
  secondary?: ArticleBinding;
  columnDocuments?: ColumnDocument[];
  unmatchedColumnDocuments?: string[];

  async discoverColumns(
    publisher: Pick<ZhihuPublisher, "managedColumns"> &
      Partial<Pick<ZhihuPublisher, "createManagedColumn">>,
    creation?: { state: ArticleState; save: () => void },
  ): Promise<void> {
    if (!this.boundKb) throw new Error("column discovery requires the bound knowledge base");
    const documents: ColumnDocument[] = [];
    const search = async (args: Record<string, unknown>) => {
      try {
        return await this.call("remnote_search", args);
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (
          !/^remnote_search: .*?(?:MCP request failed|timeout|timed out|connection lost|fetch failed)/iu.test(
            message,
          )
        )
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const status = z
          .object({ connected: z.literal(true), knowledgeBaseId: z.literal(this.boundKb) })
          .parse(await this.call("remnote_status", {}));
        if (!status.connected) throw error;
        return this.call("remnote_search", args);
      }
    };
    const exact = async (title: string, documentOnly: boolean) => {
      const matches = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = z
          .object({
            results: z.array(
              z.object({ remId: ColumnId, title: z.string(), remType: z.string().optional() }),
            ),
            hasMore: z.boolean().optional(),
            nextCursor: z.string().optional(),
            truncated: z.boolean().optional(),
          })
          .parse(
            await search({
              query: title,
              view: "compact",
              contentMode: "none",
              limit: 50,
              ...(this.automaticDraftTime ? { timeoutMs: 50_000 } : {}),
              ...(cursor ? { cursor } : {}),
            }),
          );
        if (page.truncated) throw new Error("column Document search incomplete");
        for (const node of page.results)
          if (
            documentOnly
              ? node.remType === "document" && columnDocumentTitle(node.title) === title
              : node.title === title && node.remType !== "portal"
          )
            matches.add(node.remId);
        if (!page.hasMore) break;
        if (!page.nextCursor || cursors.has(page.nextCursor) || cursors.size >= 100)
          throw new Error("invalid column Document cursor");
        cursor = page.nextCursor;
        cursors.add(cursor);
      } while (cursor);
      return matches;
    };
    const taggedDocuments = new Map<string, string>();
    const tagIds = await exact("知乎专栏", false);
    if (tagIds.size > 1) throw Error("ambiguous 知乎专栏 tag");
    const tagId = [...tagIds][0];
    if (tagId) {
      if (this.editableTagContent && (await readTagContent(this, tagId)) !== "column")
        throw Error("sync_tag_content_invalid");
      const cursors = new Set<string>();
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await this.tagged(tagId, cursor);
        if (page.truncated) throw Error("column tag search incomplete");
        for (const result of page.results) {
          if (seen.has(result.remId) || seen.size >= 20000)
            throw Error("invalid column tag results");
          seen.add(result.remId);
          const node = await this.read(result.remId);
          if (!node.tags?.some((tag) => tag.tagRemId === tagId))
            throw Error("column tag changed during discovery");
          if (node.remType !== "document") continue;
          const title = columnDocumentTitle(node.title);
          if (taggedDocuments.has(title)) throw Error("ambiguous tagged column Document");
          taggedDocuments.set(title, node.remId);
        }
        if (!page.hasMore) break;
        if (!page.nextCursor || cursors.has(page.nextCursor) || cursors.size >= 100)
          throw Error("invalid column tag cursor");
        cursor = page.nextCursor;
        cursors.add(cursor);
      } while (cursor);
    }
    let managed = await publisher.managedColumns();
    if (creation) {
      creation.state.columnCreations ??= {};
      const attempts = creation.state.columnCreations;
      for (const [title, remId] of taggedDocuments) {
        const existing = managed.find((column) => column.title === title);
        const prior = attempts[remId];
        if (existing) {
          if (
            prior &&
            prior.title === title &&
            (!prior.columnId || prior.columnId === existing.id)
          ) {
            attempts[remId] = { title, status: "verified", columnId: existing.id };
            creation.save();
          }
          continue;
        }
        if (prior || !publisher.createManagedColumn) continue;
        const fresh = await this.read(remId);
        if (
          fresh.remType !== "document" ||
          columnDocumentTitle(fresh.title) !== title ||
          !fresh.tags?.some((tag) => tag.tagRemId === tagId)
        )
          throw Error("column Document changed before creation");
        attempts[remId] = { title, status: "submitting" };
        creation.save();
        try {
          managed = await publisher.createManagedColumn(title);
          const created = managed.find((column) => column.title === title);
          if (!created) throw Error("column creation unconfirmed");
          attempts[remId] = { title, status: "verified", columnId: created.id };
          creation.save();
        } catch {}
      }
    }
    for (const column of managed) {
      const tagged = taggedDocuments.get(column.title);
      const matches = tagged ? new Set([tagged]) : await exact(column.title, true);
      if (matches.size > 1) throw new Error("ambiguous column Document");
      for (const documentRemId of matches) documents.push({ ...column, documentRemId });
    }
    this.columnDocuments = documents;
    this.unmatchedColumnDocuments = [...taggedDocuments.values()].filter(
      (id) => !documents.some((document) => document.documentRemId === id),
    );
  }
  async dateTrash(): Promise<string> {
    if (!this.boundKb) throw Error("draft_date_requires_bound_library");
    const page = z
      .object({
        results: z.array(ArticleRemSchema),
        hasMore: z.boolean().optional(),
        truncated: z.boolean().optional(),
      })
      .parse(
        await this.call("remnote_search", {
          query: "trash",
          view: "full",
          contentMode: "none",
          limit: 150,
        }),
      );
    const roots = page.results.filter(
      (n) => n.title === "trash" && !n.parentRemId && n.remType === "document",
    );
    const id = roots[0]?.remId;
    if (page.hasMore || page.truncated || roots.length !== 1 || !id)
      throw Error("draft_date_trash_ambiguous");
    const trash = await this.read(id);
    if (
      trash.remId !== id ||
      trash.parentRemId ||
      trash.title !== "trash" ||
      trash.remType !== "document"
    )
      throw Error("draft_date_trash_changed");
    // Windows loopback reports the two live identities separately. Guarded
    // deployments additionally report the pinned write policy on both routes.
    const live = z.object({
      connected: z.literal(true),
      kbWriteGuard: z
        .object({ expectedKbId: z.literal(this.boundKb), writesAllowed: z.literal(true) })
        .optional(),
    });
    const general = live
      .extend({ acceptWriteOperations: z.literal(true), knowledgeBaseId: z.literal(this.boundKb) })
      .parse(await this.call("remnote_status", {}));
    const bulk = live
      .extend({ kbId: z.literal(this.boundKb), busy: z.literal(false) })
      .parse(await this.call("bulk_import_status", {}));
    if (Boolean(general.kbWriteGuard) !== Boolean(bulk.kbWriteGuard))
      throw Error("draft_date_guard_mismatch");
    return id;
  }
  private boundKb: string | undefined;
  override async connect(url: string, knowledgeBaseId?: string): Promise<void> {
    this.boundKb = undefined;
    await super.connect(url);
    if (knowledgeBaseId) {
      const status = (await this.call("remnote_status", {})) as { knowledgeBaseId?: string };
      if (status.knowledgeBaseId !== knowledgeBaseId)
        throw new Error("RemNote knowledge base changed; source library is not connected");
      this.boundKb = knowledgeBaseId;
    }
  }

  // Never use this recovery for article bodies. Rebuild the whole ordered queue
  // from physical IDs, retaining both archive buckets and all Document checks.
  async queueChildren(parentRemId: string): Promise<ArticleRem[]> {
    try {
      return await allChildren(this, parentRemId);
    } catch (error) {
      if (!(error instanceof Error && error.cause instanceof UnsafeLinkReadError) || !this.boundKb)
        throw error;
    }
    const kbId = this.boundKb;
    const native = async (id: string) => {
      const result = z
        .object({
          kbId: z.literal(kbId),
          nodes: z.tuple([
            z.object({
              id: z.literal(id),
              parentId: z.string().nullable(),
              text: z.array(z.unknown()).optional(),
              children: z.array(z.string().min(1)).max(20000),
              meta: z.object({ document: z.boolean() }),
            }),
          ]),
        })
        .parse(await this.call("selective_native_read", { kbId, remIds: [id], shallow: true }));
      return result.nodes[0];
    };
    const ids = (await native(parentRemId)).children;
    if (new Set(ids).size !== ids.length) throw new Error("duplicate queue children");
    const children: ArticleRem[] = [];
    for (const id of ids) {
      try {
        const node = await this.read(id);
        if (node.remId !== id || node.parentRemId !== parentRemId)
          throw new Error("queue child changed");
        children.push(node);
      } catch (error) {
        if (!(error instanceof Error && error.cause instanceof UnsafeLinkReadError)) throw error;
        const node = await native(id);
        if (node.parentId !== parentRemId || node.meta.document) throw error;
        // Inspect only the marker. Never use native content to bypass link validation.
        let blocked = false;
        if (this.columnDocuments?.some((c) => c.documentRemId === parentRemId)) {
          if (!node.text) throw error;
          const label = node.text
            .map((part) =>
              typeof part === "string"
                ? part
                : part &&
                    typeof part === "object" &&
                    "text" in part &&
                    typeof part.text === "string"
                  ? part.text
                  : "…",
            )
            .join("");
          blocked = Boolean(articleMarker(label));
        }
        children.push({
          remId: id,
          parentRemId,
          title: "",
          remType: "text",
          ...(blocked ? { unreadableMarkedRoot: true } : {}),
        });
      }
    }
    const after = (await native(parentRemId)).children;
    if (ids.length !== after.length || ids.some((id, i) => id !== after[i]))
      throw new Error("queue changed during recovery");
    return children;
  }
  /** A self-reference search view is rendered by RemNote, including its empty result wrappers. */
  async isDerivedBacklinkPortal(portalRemId: string, articleRemId: string): Promise<boolean> {
    const kbId = this.boundKb;
    if (!kbId) throw Error("backlink view verification requires the bound knowledge base");
    const id = z.string().min(1);
    const node = z.object({
      id,
      parentId: id.nullable(),
      type: z.number(),
      portalType: z.number().optional(),
      text: z.array(z.unknown()),
      backText: z.array(z.unknown()).nullable(),
      children: z.array(id).max(5000),
      portal: z.array(id).max(5000).optional(),
      refs: z.array(id),
      tags: z.array(id),
      sources: z.array(id),
      aliases: z.array(z.unknown()),
      meta: z.object({
        document: z.boolean(),
        folder: z.boolean(),
        cardItem: z.boolean(),
        todo: z.boolean(),
      }),
    });
    type NativeNode = z.infer<typeof node>;
    const read = async (remIds: string[]) => {
      const result = z
        .object({ kbId: z.literal(kbId), nodes: z.array(node) })
        .parse(await this.call("selective_native_read", { kbId, remIds, shallow: false }));
      if (result.nodes.map((item) => item.id).join("\0") !== remIds.join("\0"))
        throw Error("backlink view identity changed");
      return result.nodes;
    };
    const emptyMetadata = (item: NativeNode) =>
      !item.backText?.length &&
      !item.tags.length &&
      !item.sources.length &&
      !item.aliases.length &&
      !item.meta.document &&
      !item.meta.folder &&
      !item.meta.cardItem &&
      !item.meta.todo;
    const [view] = await read([portalRemId]);
    if (
      view?.type !== 6 ||
      view.portalType !== 4 ||
      view.parentId !== articleRemId ||
      !emptyMetadata(view) ||
      !z
        .tuple([
          z.literal("query:"),
          z.object({ i: z.literal("q"), _id: z.literal(articleRemId) }).strict(),
        ])
        .safeParse(view.text).success ||
      view.refs.length !== 1 ||
      view.refs[0] !== articleRemId ||
      !view.portal ||
      new Set(view.children).size !== view.children.length ||
      view.children.length !== view.portal.length ||
      [...view.children].sort().join("\0") !== [...view.portal].sort().join("\0")
    )
      return false;
    for (let offset = 0; offset < view.children.length; offset += 24) {
      const wrappers = await read(view.children.slice(offset, offset + 24));
      if (
        wrappers.some(
          (item) =>
            item.type !== 6 ||
            item.parentId !== portalRemId ||
            !emptyMetadata(item) ||
            item.text.length ||
            item.refs.length ||
            item.children.length ||
            // A search result wrapper may have no loaded target after RemNote starts.
            !item.portal ||
            item.portal.length > 1,
        )
      )
        return false;
    }
    // A newly added authored child or changed query invalidates the original check.
    const [after] = await read([portalRemId]);
    return JSON.stringify(after) === JSON.stringify(view);
  }

  async richText(remId: string): Promise<Array<Record<string, unknown>> | null> {
    let raw: unknown;
    try {
      raw = await this.call("personalwebsite_richtext", { remId, preserveReferences: true });
    } catch (error) {
      // The normalized MCP tool rejects native color marks. Read the raw SDK runs
      // before attempting format conversion so a red span can omit its whole node.
      const snapshot = z
        .object({
          complete: z.literal(true),
          nodes: z.array(
            z.object({
              remId: z.string(),
              inlineRefs: z
                .array(z.object({ targetRemId: z.string(), text: z.string() }))
                .optional(),
              nativeSnapshot: z.object({
                text: z.array(z.unknown()),
                backText: z.array(z.unknown()).nullish(),
              }),
            }),
          ),
        })
        .parse(await this.call("personalwebsite_nodes", { remIds: [remId] }));
      const node = snapshot.nodes[0];
      if (snapshot.nodes.length !== 1 || node?.remId !== remId)
        throw new Error("native rich text identity changed");
      if (
        hasRedForeground(node.nativeSnapshot.text) ||
        hasRedForeground(node.nativeSnapshot.backText ?? [])
      )
        return null;
      if (node.nativeSnapshot.backText?.length) throw error;
      const content = markedSnapshotContent(node.nativeSnapshot.text, node.inlineRefs ?? []);
      if (!content) throw error;
      return content;
    }
    const result = z
      .object({ remId: z.string(), content: z.array(z.record(z.string(), z.unknown())) })
      .parse(raw);
    if (result.remId !== remId) throw new Error("native rich text identity changed");
    return result.content;
  }
  override async read(remId: string): Promise<ArticleRem> {
    return ArticleRemSchema.parse(
      await this.call("remnote_read_note", {
        remId,
        depth: 0,
        contentMode: "none",
        view: "full",
        includeMediaMetadata: true,
        renderNativeMarkdown: true,
      }),
    );
  }
  async tagged(tagRemId: string, cursor?: string) {
    return z
      .object({
        results: z.array(ArticleRemSchema),
        hasMore: z.boolean().optional(),
        nextCursor: z.string().optional(),
        truncated: z.boolean().optional(),
      })
      .parse(
        await this.call("remnote_search_by_tag", {
          tagRemId,
          resultMode: "tagged",
          contentMode: "none",
          limit: 150,
          view: "full",
          ...(cursor ? { cursor } : {}),
        }),
      );
  }
  async updateTags(
    remId: string,
    addTagRemIds: string[],
    removeTagRemIds: string[],
  ): Promise<void> {
    await this.call("remnote_update_tags", { remId, addTagRemIds, removeTagRemIds });
  }
  async moveFromRoot(remId: string, parentRemId: string): Promise<void> {
    const args = { remId, newParentRemId: parentRemId, position: "last" };
    const schema = z.object({
      remId: z.string(),
      newParentRemId: z.string(),
      oldParentRemId: z.string().optional(),
    });
    const before = schema.parse(await this.call("remnote_move_note", { ...args, dryRun: true }));
    if (before.remId !== remId || before.newParentRemId !== parentRemId || before.oldParentRemId)
      throw new Error("external draft root placement changed");
    const moved = schema.parse(await this.call("remnote_move_note", { ...args, dryRun: false }));
    if (moved.remId !== remId || moved.newParentRemId !== parentRemId || moved.oldParentRemId)
      throw new Error("external draft root move readback mismatch");
  }
}

export class ZhihuPublisher implements ArticlePublisher {
  readonly columnsForTags?: (tags: string[]) => Promise<Array<{ id: string; title: string }>>;

  constructor(
    private readonly config: Config,
    private readonly diagramMode: "local" | "upload" | "cache" = "cache",
  ) {
    if (config.columnRouting === "tags") {
      this.columnsForTags = async (tags) =>
        z
          .array(z.object({ id: ColumnId, title: z.string().min(1) }))
          .parse(await this.call("columns-for-tags", { tags }));
    }
  }
  projectionPolicyVersion(): string {
    const hash = createHash("sha256");
    if (this.config.publishing) {
      hash
        .update(this.config.publishing.origin)
        .update(fs.readFileSync(this.config.publishing.module));
      const engine = path.dirname(this.config.publishing.module);
      for (const name of [
        "illustration_review.py",
        "illustration_registry.py",
        "illustration_native.py",
        "illustration_release.py",
      ]) {
        const file = path.join(engine, name);
        if (fs.existsSync(file)) hash.update(name).update(fs.readFileSync(file));
      }
    }
    hash.update(
      JSON.stringify({
        unified: this.config.unified && {
          articlesEnabled: this.config.unified.articlesEnabled,
          digestEnabled: this.config.unified.digestEnabled,
          secondary: this.config.unified.secondary,
        },
        automaticDraftTime: this.config.automaticDraftTime,
        aiGeneratedTagRemId: this.config.aiGeneratedTagRemId,
        declarationTagRemIds: this.config.declarationTagRemIds,
        editableTagContent: this.config.editableTagContent,
        writingPalette: Array.from(writingPalette(this.config) ?? []),
        pendingWritingLabel: pendingFormulas.get(this.config),
        mentionBindings: this.config.mentionBindings,
        seriesStartDate: this.config.seriesStartDate,
        diagrams: this.config.diagrams && {
          mermaidVersion: this.config.diagrams.mermaidVersion,
          playwrightVersion: this.config.diagrams.playwrightVersion,
        },
      }),
    );
    for (const file of [
      "../../scripts/zhihu-client.py",
      "../../scripts/zhihu_article_format.py",
      "../../scripts/zhihu_article_diagrams.py",
      "../../scripts/zhihu_layout_worker.py",
      "./remnote-zhihu-native.js",
      "./remnote-zhihu-references.js",
      "./remnote-zhihu-draft-time.js",
      "./remnote-zhihu.js",
    ]) {
      hash.update(file).update(fs.readFileSync(new URL(file, import.meta.url)));
    }
    return hash.digest("hex");
  }
  private async call<T>(
    action: string,
    args: Record<string, unknown> = {},
    helper = false,
  ): Promise<T> {
    const script = fileURLToPath(
      new URL(
        helper ? "../../scripts/zhihu_sync.py" : "../../scripts/zhihu-client.py",
        import.meta.url,
      ),
    );
    return new Promise((resolve, reject) => {
      const child = spawn(this.config.python, ["-X", "utf8", script], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdout.setEncoding("utf8");
      let stdout = "";
      let settled = false;
      const finish = (error?: Error, value?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value as T);
      };
      const timeout =
        action === "prepare" && this.config.diagrams && this.diagramMode !== "cache"
          ? 300000
          : 90000;
      const timer = setTimeout(() => {
        child.kill();
        finish(new Error("Zhihu client timed out; never replay a publish"));
      }, timeout);
      child.on("error", () => finish(new Error("Zhihu client could not start")));
      child.stdin.on("error", () => finish(new Error("Zhihu client input failed")));
      child.stdout.on("data", (data: string) => {
        stdout += data;
        if (stdout.length > 2000000) {
          child.kill();
          finish(new Error("Zhihu client response too large"));
        }
      });
      child.stderr.resume(); // Upstream exceptions must never leak credentials or HTTP response bodies.
      child.on("close", (code) => {
        try {
          const result = JSON.parse(stdout) as { ok: boolean; data: T; error?: string };
          if (!result.ok || code !== 0)
            return finish(
              new Error(
                `Zhihu client failed: ${/^[A-Za-z_]+$/u.test(result.error ?? "") ? result.error : "invalid_response"}`,
              ),
            );
          finish(undefined, result.data);
        } catch {
          finish(new Error("Zhihu client returned invalid JSON"));
        }
      });
      child.stdin.end(
        JSON.stringify({
          action,
          plainBody: Boolean(this.config.unified),
          snapshotPath: this.config.cookieSnapshot,
          expectedAccountId: this.config.accountId,
          columnId: this.config.columnId,
          ...(this.config.publishing &&
          fs.existsSync(
            path.join(path.dirname(this.config.publishing.module), "illustration_native.py"),
          )
            ? {
                illustrationEngine: path.join(
                  path.dirname(this.config.publishing.module),
                  "illustration_native.py",
                ),
              }
            : {}),
          ...args,
        }),
      );
    });
  }
  private async submitColumnForm(title: string) {
    const browser = this.config.columnBrowser;
    if (!browser) throw Error("column browser is not configured");
    const script = fileURLToPath(
      new URL("../../scripts/zhihu-column-browser.mjs", import.meta.url),
    );
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [script], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
      let stdout = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(Error("column creation form timed out"));
      }, 90000);
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
        if (stdout.length > 10000) child.kill();
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        try {
          const response = JSON.parse(stdout) as { ok?: boolean; submitted?: boolean };
          if (code !== 0 || !response.ok || response.submitted !== true)
            throw Error("column creation failed");
          resolve();
        } catch {
          reject(Error("column creation form result unknown"));
        }
      });
      child.stdin.on("error", () => {});
      child.stdin.end(
        JSON.stringify({
          browser,
          snapshotPath: this.config.cookieSnapshot,
          expectedAccountId: this.config.accountId,
          title,
        }),
      );
    });
  }
  async createManagedColumn(title: string) {
    if (!this.config.columnBrowser?.autoCreateTaggedColumns)
      throw Error("column creation disabled");
    const before = await this.managedColumns();
    if (before.some((column) => column.title === title)) return before;
    try {
      await this.submitColumnForm(title);
    } catch {
      // A lost form response must be settled by the managed-list read, never another click.
    }
    const managed = await this.managedColumns();
    if (!managed.some((column) => column.title === title))
      throw Error("column creation independent readback missing");
    return managed;
  }
  async managedColumns() {
    return z
      .array(z.object({ id: ColumnId, title: z.string().min(1) }))
      .parse(await this.call("managed-columns"));
  }
  referenceState?: ArticleState;
  referenceReader?: ArticleRemNoteMcp;
  async currentBlogFooter(root: ArticleNode) {
    const settings = this.config.publishing;
    if (!settings) return;
    const engine = await import(pathToFileURL(settings.module).href);
    return engine
      .publication({ platform: "zhihu", blog: engine.verifiedBlog(settings) })
      .articleFooter(root);
  }
  private async project(nodes: ArticleNode[]) {
    const settings = this.config.publishing;
    let temporary: ArticleRemNoteMcp | undefined;
    try {
      let publication: Publication | undefined;
      if (settings) {
        const engine = await import(pathToFileURL(settings.module).href);
        publication = engine.publication({
          platform: "zhihu",
          blog: engine.verifiedBlog(settings),
          readTitle: async (id: string) => {
            if (this.referenceReader)
              return this.referenceReader.referenceTitle(id, engine.titleOnly);
            if (!temporary) {
              temporary = new ArticleRemNoteMcp();
              await temporary.connect(this.config.mcpUrl, this.config.knowledgeBaseId);
            }
            return temporary.referenceTitle(id, engine.titleOnly);
          },
        });
      }
      const projected = await projectReferences(
        nodes,
        this.referenceState,
        this.config.accountId,
        (id) => this.syncModel("read-article", { id }),
        publication,
      );
      return projectFooter(nodes[0], projected, publication);
    } finally {
      await temporary?.close();
    }
  }
  async prepare(
    nodes: ArticleNode[],
    firstPublishedAt?: string,
    seriesLabel?: string,
    draftCompletedOn?: string,
    legacyFooter = false,
  ): Promise<{
    title: string;
    html: string;
    text: string;
    format: string;
    bodyText?: string;
    hierarchyMode?: string;
    referenceVersion?: string;
    blogFooter?: BlogFooter | undefined;
    nestedLinksReady?: boolean;
    tableOfContents?: boolean;
    mentionBindings?: MentionBinding[];
  }> {
    const projection = await this.project(nodes);
    const result = await this.call<Awaited<ReturnType<ArticlePublisher["prepare"]>>>("prepare", {
      nodes: projection.nodes,
      declaration: nodes[0]?.declaration?.text,
      blogFooter: projection.blogFooter,
      ...(draftCompletedOn && this.config.unified && !legacyFooter ? { draftCompletedOn } : {}),
      ...(firstPublishedAt && (!this.config.unified || legacyFooter) ? { firstPublishedAt } : {}),
      ...(seriesLabel && (!this.config.unified || legacyFooter) ? { seriesLabel } : {}),
      ...(this.config.aiGeneratedTagRemId
        ? { aiGeneratedTagRemId: this.config.aiGeneratedTagRemId }
        : {}),
      ...(this.config.mentionBindings ? { mentionBindings: this.config.mentionBindings } : {}),
      ...(this.config.layoutWorker ? { layoutWorker: this.config.layoutWorker } : {}),
      diagramMode: this.diagramMode,
      ...(this.config.diagrams ? { diagrams: this.config.diagrams } : {}),
    });
    return Object.assign(
      result,
      { blogFooter: projection.blogFooter },
      projection.referenceVersion ? { referenceVersion: projection.referenceVersion } : {},
      projection.nestedLinksReady === undefined
        ? {}
        : { nestedLinksReady: projection.nestedLinksReady },
    );
  }
  check(): Promise<{ id: string; name: string; urlToken: string; columnId?: string }> {
    return this.call("check");
  }
  publish(title: string, html: string, draft?: ArticleDraft): Promise<{ id: string }> {
    return this.call("publish", {
      title,
      html,
      ...(draft?.columnIds ? { columnIds: draft.columnIds } : {}),
      ...(draft?.draftId ? { draftId: draft.draftId, expected: draft.cloudBefore ?? draft } : {}),
    });
  }
  digest(home: string, mode: string, day?: string, version?: string) {
    return this.call<{
      status: string;
      editorUrl?: string;
      url?: string;
      day: string;
      historical?: Array<{
        day: string;
        status: string;
        editorUrl?: string;
        url?: string;
        issue?: string;
      }>;
    }>("digest", {
      home,
      mode,
      day,
      version,
      ...(mode === "digest" && !day && this.config.unified?.digestAutoPublishFrom
        ? { autoPublishFrom: this.config.unified.digestAutoPublishFrom }
        : {}),
    });
  }
  seriesStats(): Promise<SeriesStats> {
    return this.call(
      "series",
      this.config.seriesWorker ? { seriesWorker: this.config.seriesWorker } : {},
    );
  }
  createDraft(): Promise<{ id: string }> {
    return this.call("create-draft");
  }
  syncModel<T>(action: string, args: Record<string, unknown> = {}): Promise<T> {
    return this.call(action, args, true);
  }
  updatePublished(args: Record<string, unknown>): Promise<{ id: string }> {
    return this.call("update-published", args);
  }
  restoreRevisionColumn(args: Record<string, unknown>): Promise<{ id: string }> {
    return this.call("restore-revision-column", args);
  }
  async ensurePublicationPermission(
    id: string,
    expected: Pick<CloudDraft, "title" | "text" | "format" | "tableOfContents">,
    permission: "public" | "need_review" | "reserved" = "public",
  ): Promise<void> {
    if (!this.config.articlePropertyTags) return;
    await this.syncModel("ensure-publication-permission", {
      id,
      permission,
      expected: {
        title: expected.title,
        text: expected.text,
        format: expected.format,
        tableOfContents: expected.tableOfContents,
      },
    });
  }
  readDraft(articleId: string): Promise<CloudDraft> {
    return this.call("read-draft", { articleId });
  }
  async matchesLegacyScriptDraft(html: string, cloud: CloudDraft): Promise<boolean> {
    return z
      .object({ matched: z.boolean() })
      .parse(await this.syncModel("legacy-script-draft", { html, cloud })).matched;
  }
  writeDraft(
    articleId: string,
    title: string,
    html: string,
    expected: CloudDraft,
  ): Promise<CloudDraft> {
    return this.call("write-draft", { articleId, title, html, expected });
  }
  verify(articleId: string): Promise<{
    id: string;
    authorId: string;
    title: string;
    text: string;
    format: string;
    tableOfContents?: boolean;
    columnIds: string[];
    url: string;
  }> {
    return this.call("verify", { articleId });
  }
}

async function matchesCurrentReferences(config: Config, state: ArticleState, draft: ArticleDraft) {
  const publisher = new ZhihuPublisher(config, "cache");
  publisher.referenceState = state;
  const prepared = await publisher.prepare(
    draft.source.nodes,
    "待发布",
    draft.seriesLabel,
    draft.source.draftCompletedOn,
  );
  return (
    prepared.referenceVersion === draft.referenceVersion &&
    prepared.title === draft.title &&
    prepared.text === draft.text &&
    prepared.format === draft.format
  );
}

function atomicJson(file: string, value: unknown): void {
  const temporary = `${file}.${process.pid}.tmp`;
  const descriptor = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.renameSync(temporary, file);
}

async function controlledHook(
  action: string,
  configFile: string,
  state: ArticleState,
  slot?: string,
): Promise<{
  updated?: number;
  checked?: number;
  synchronized?: number;
  pulled?: number;
  issues?: number;
  revisions?: number;
  promotionSlotConsumed?: boolean;
  updates?: Array<{ id: string; title: string; url: string; kind: string }>;
}> {
  try {
    return await new Promise((resolve, reject) => {
      const script = fileURLToPath(
        new URL("../../scripts/zhihu-controlled-sync.mjs", import.meta.url),
      );
      const child = spawn(
        process.execPath,
        [script, action, configFile, String(process.pid), ...(slot ? [slot] : [])],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
      );
      child.stdout.setEncoding("utf8");
      let output = "";
      let stopped: string | undefined;
      const stop = (reason: string) => {
        if (stopped) return;
        stopped = reason;
        if (process.platform === "win32" && child.pid) {
          // Terminate only this owned hook and its API helpers before releasing the workflow lock.
          const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
          killer.on("error", () => child.kill());
        } else child.kill();
      };
      const idleTimeout = () => setTimeout(() => stop("sync_hook_timeout_requires_review"), 600000);
      let timer = idleTimeout();
      child.stdout.on("data", (data: string) => {
        output += data;
        if (output.length > 16384) {
          stop("sync_hook_output_invalid");
        }
      });
      child.stderr.setEncoding("utf8");
      let diagnostic = "";
      child.stderr.on("data", (data: string) => {
        if (!stopped && data.includes("controlled_sync_progress\n")) {
          clearTimeout(timer);
          timer = idleTimeout();
        }
        if (diagnostic.length < 4096)
          diagnostic += data.replaceAll("controlled_sync_progress\n", "");
      });
      child.on("error", () => {
        clearTimeout(timer);
        reject(new Error("sync_hook_failed"));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (stopped) {
          reject(new Error(stopped));
          return;
        }
        if (code !== 0) {
          const reason = /controlled_sync_failed:([a-z_]+)/u.exec(diagnostic)?.[1];
          reject(new Error(reason ? `sync_${reason}` : "sync_hook_failed"));
          return;
        }
        try {
          resolve(JSON.parse(output));
        } catch {
          reject(new Error("sync_hook_failed"));
        }
      });
    });
  } finally {
    // The child owns the same workflow state under our existing run lock.
    const fresh = readState(path.join(path.dirname(configFile), "state.json"));
    for (const key of Object.keys(state))
      if (!(key in fresh)) delete (state as unknown as Record<string, unknown>)[key];
    Object.assign(state, fresh);
  }
}

function lock(file: string): () => void {
  try {
    const descriptor = fs.openSync(file, "wx", 0o600);
    fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid }));
    fs.closeSync(descriptor);
    return () => fs.unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const previous = z
      .object({ pid: z.number().int().positive() })
      .parse(JSON.parse(fs.readFileSync(file, "utf8")));
    try {
      process.kill(previous.pid, 0);
    } catch (probe) {
      if ((probe as NodeJS.ErrnoException).code === "ESRCH") {
        fs.unlinkSync(file);
        return lock(file);
      }
      throw probe;
    }
    throw new Error("another Zhihu workflow process owns the lock");
  }
}

function readState(file: string): ArticleState {
  if (!fs.existsSync(file)) return { receipts: [] };
  const state = JSON.parse(fs.readFileSync(file, "utf8")) as ArticleState;
  if (!Array.isArray(state.receipts)) throw new Error("invalid article state");
  for (const r of state.receipts) {
    if (
      !r.source?.remId ||
      (!r.source.parentRemId && !r.source.tagTrigger) ||
      !r.source.fingerprint ||
      !r.source.nodes?.length ||
      !r.html ||
      !r.text ||
      !r.title ||
      !r.format ||
      (r.columnIds === undefined
        ? !ColumnId.safeParse(r.columnId).success
        : !ColumnIds.safeParse(r.columnIds).success || r.columnId !== (r.columnIds[0] ?? "")) ||
      !r.slot ||
      !["submitting", "published", "verified", "archived"].includes(r.stage) ||
      (r.stage !== "submitting" && !/^\d+$/u.test(r.articleId ?? ""))
    )
      throw new Error("invalid article receipt; state was preserved");
  }
  const route = z.object({
    triggerTagRemId: z.string().regex(/^[A-Za-z0-9_-]+$/u),
    publishedTagRemId: ColumnId.optional(),
  });
  for (const source of [
    ...state.receipts.map((item) => item.source),
    ...(state.drafts ?? []).map((item) => item.source),
  ])
    if (source?.tagTrigger) {
      const trigger = route.parse(source.tagTrigger);
      if (
        !trigger.publishedTagRemId &&
        !source.columnTargets?.some((c) => c.documentRemId === trigger.triggerTagRemId)
      )
        throw new Error("unknown article archive");
    }
  if (state.drafts !== undefined) {
    if (!Array.isArray(state.drafts)) throw new Error("invalid draft state");
    for (const draft of state.drafts)
      if (
        !draft.source?.remId ||
        !draft.source.fingerprint ||
        !draft.title ||
        !draft.html ||
        !draft.text ||
        !draft.format ||
        (draft.columnIds !== undefined && !ColumnIds.safeParse(draft.columnIds).success) ||
        !["creating", "review", "ready", "published"].includes(draft.status) ||
        (draft.status !== "creating" && !/^\d+$/u.test(draft.draftId ?? ""))
      )
        throw new Error("invalid saved draft; state was preserved");
  }
  if (state.reviews !== undefined)
    z.array(
      z
        .object({
          sourceRemId: z.string().min(1),
          title: z.string(),
          slot: z.string().regex(/^\d{4}-\d{2}-\d{2}T(11|17|22):30\+08:00$/u),
          checkedAt: z.iso.datetime(),
          fingerprint: z
            .string()
            .regex(/^[a-f0-9]{64}$/u)
            .optional(),
          draftId: z.string().regex(/^\d+$/u).optional(),
          columnIds: ColumnIds.optional(),
          editorUrl: z.string().optional(),
          status: z.enum(["approved", "blocked", "resolved", "withdrawn"]),
          issues: z.array(z.string()),
        })
        .refine((r) => r.status !== "approved" || Boolean(r.fingerprint && r.draftId)),
    ).parse(state.reviews);
  return state;
}

import { requireAuthorApproval, reviewAction } from "./platform-review.js";

async function main(args = process.argv.slice(2), workbenchApproval = false): Promise<void> {
  const [requested, configFile, sourceRemId, articleId] = args;
  const action = reviewAction(requested);
  const digest =
    action && ["digest", "digest-check", "publish-digest", "verify-digest"].includes(action);
  if (
    !action ||
    (!digest &&
      ![
        "check",
        "scan",
        "preview",
        "run",
        "tick",
        "audit",
        "publish-now",
        "publish-revision",
        "publish-auto-revision",
        "public-reviews",
        "adopt",
        "draft",
        "approve-draft",
        "init-writing",
      ].includes(action)) ||
    !configFile ||
    !path.isAbsolute(configFile)
  )
    throw new Error(
      "usage: remnote-zhihu-cli.js digest|digest-check|publish-digest|verify-digest|check|scan|preview|run|tick|audit|publish-now|publish-revision|public-reviews|adopt|draft|approve-draft|init-writing <absolute-config.json> [sourceRemId articleId]",
    );
  const config = Config.parse(JSON.parse(fs.readFileSync(configFile, "utf8")));
  for (const target of [config.python, config.cookieSnapshot])
    if (!path.isAbsolute(target)) throw new Error("runtime paths must be absolute");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(config.mcpUrl).hostname))
    throw new Error("RemNote endpoint must be loopback");
  const home = path.dirname(configFile);
  if (action === "public-reviews") {
    if (!config.unified || config.retired) throw Error("public_reviews_unavailable");
    const review = publicReviews({
      home,
      accountId: config.accountId,
      articles: config.unified.articlesEnabled,
      revisions: config.unified.articlesEnabled && Boolean(config.controlledSync),
      automaticRevisions: config.unified.articlesEnabled && Boolean(config.controlledSync),
      digests: config.unified.digestEnabled,
      digestAutoPublishFrom: config.unified.digestAutoPublishFrom,
      readState: () => readState(path.join(home, "state.json")),
      save: atomicJson,
      refresh: async () => {
        await main(["audit", configFile], true);
        return z
          .object({
            reviewed: z.number(),
            approved: z.number(),
            blocked: z.number(),
            synchronization: z
              .object({ checked: z.number(), pulled: z.number().optional(), issues: z.number() })
              .optional(),
          })
          .parse(JSON.parse(fs.readFileSync(path.join(home, "last-run.json"), "utf8")));
      },
      execute: (command, target, version) => main([command, configFile, target, version], true),
    });
    if (sourceRemId === "list") {
      console.log(JSON.stringify(review.list()));
      return;
    }
    if (
      sourceRemId !== "approve" &&
      sourceRemId !== "approve-many" &&
      sourceRemId !== "tick" &&
      sourceRemId !== "refresh"
    )
      throw Error("invalid_public_reviews_action");
    const release = lock(path.join(home, "run.lock"));
    try {
      if (sourceRemId === "approve") console.log(JSON.stringify(review.approve(articleId ?? "")));
      else if (sourceRemId === "approve-many")
        console.log(JSON.stringify(review.approveMany(JSON.parse(fs.readFileSync(0, "utf8")))));
      else if (sourceRemId === "refresh") console.log(JSON.stringify(review.requestRefresh()));
      else await review.processApproved();
    } finally {
      release();
    }
    return;
  }
  if (digest) {
    if (
      !config.unified ||
      config.retired ||
      (action !== "digest-check" && !config.unified.digestEnabled)
    )
      throw new Error("digest is not enabled");
    if (action === "publish-digest" && (!sourceRemId || !articleId))
      throw new Error("exact digest date and approved version required");
    const unlock = workbenchApproval ? () => {} : lock(path.join(home, "run.lock"));
    try {
      readState(path.join(home, "state.json"));
      const result = await new ZhihuPublisher(config).digest(home, action, sourceRemId, articleId);
      if (action !== "digest-check") {
        const summary =
          result.status === "review"
            ? config.unified.digestAutoPublishFrom && action === "digest" && !sourceRemId
              ? "知乎想法日报预览已核验，日期结束后自动公开。"
              : "知乎想法日报已存入知乎草稿箱，等待作者审核。"
            : result.status === "empty"
              ? "当天没有新公开的文章。"
              : "想法已公开并回读。";
        atomicJson(path.join(home, "digest-last-run.json"), {
          ...result,
          summary,
          issues: result.historical?.filter((item) => item.issue).length ?? 0,
          finishedAt: new Date().toISOString(),
        });
      }
      console.log(JSON.stringify(result));
    } catch (error) {
      if (action !== "digest-check")
        atomicJson(path.join(home, "digest-last-run.json"), {
          status: "error",
          summary: "日报核验未完成，请先查阅当天回执。",
          issues: 1,
          finishedAt: new Date().toISOString(),
        });
      throw error;
    } finally {
      unlock();
    }
    return;
  }
  if (
    (config.retired || config.unified?.articlesEnabled === false) &&
    !["check", "scan", "preview"].includes(action)
  )
    throw new Error("article queue paused");

  if (action === "publish-revision" || action === "publish-auto-revision") {
    if (
      !config.unified ||
      !config.controlledSync ||
      (action === "publish-auto-revision" && !workbenchApproval) ||
      !sourceRemId ||
      !/^[1-9]\d*$/u.test(sourceRemId) ||
      !articleId ||
      !/^[a-f0-9]{64}$/u.test(articleId)
    )
      throw Error("exact article ID and approved revision version required");
    const unlock = workbenchApproval ? () => {} : lock(path.join(home, "run.lock"));
    try {
      const result = await controlledHook(
        action,
        configFile,
        readState(path.join(home, "state.json")),
        `${sourceRemId}:${articleId}`,
      );
      if (!result.updates?.some((u) => u.id === sourceRemId))
        throw Error("revision unconfirmed, inspect existing receipt");
      console.log(JSON.stringify(result));
    } finally {
      unlock();
    }
    return;
  }
  if (action === "publish-now" && !sourceRemId)
    throw new Error("publish-now requires an exact approved source");
  const release =
    [
      "run",
      "tick",
      "audit",
      "publish-now",
      "adopt",
      "draft",
      "approve-draft",
      "init-writing",
    ].includes(action) && !workbenchApproval
      ? lock(path.join(home, "run.lock"))
      : () => {};
  const remnote = new ArticleRemNoteMcp();
  remnote.declarationTagRemIds = config.declarationTagRemIds;
  remnote.editableTagContent = config.editableTagContent;
  await configureArticleWritingLabels(remnote, config);
  remnote.automaticDraftTime = config.automaticDraftTime;
  if (config.unified) {
    remnote.secondary = config.unified.secondary;
    remnote.sharedPublishedTagRemId = config.unified.sharedPublishedTagRemId;
  }
  let remnoteConnected = false;
  const reader = async () => {
    if (!remnoteConnected) {
      await remnote.connect(config.mcpUrl, config.knowledgeBaseId);
      remnoteConnected = true;
      if (config.unified) {
        const discovery = new ZhihuPublisher(config);
        const creation =
          action === "audit" &&
          !sourceRemId &&
          config.columnBrowser?.autoCreateTaggedColumns &&
          activeState
            ? {
                state: activeState,
                save: () => atomicJson(path.join(home, "state.json"), activeState),
              }
            : undefined;
        await remnote.discoverColumns(discovery, creation);
      }
    }
    return remnote;
  };
  const now = new Date();
  const preparedPublication = action === "publish-now";
  let activeState: ArticleState | undefined;
  try {
    if (
      requested === "tick" &&
      config.unified?.articlesEnabled &&
      !config.retired &&
      deferScheduledAudit(home, atomicJson)
    ) {
      console.log(JSON.stringify({ status: "deferred", reason: "workbench-review" }));
      return;
    }
    if (["run", "tick", "audit", "publish-now", "adopt", "draft", "approve-draft"].includes(action))
      activeState = readState(path.join(home, "state.json"));
    if (!preparedPublication && action !== "approve-draft") await reader();
    if (action === "init-writing") {
      const document = await remnote.read(config.documentRemId);
      if (document.remType !== "document") throw new Error("source Document changed");
      if (config.publishedTagRemId) {
        const published = await remnote.read(config.publishedTagRemId);
        if (
          published.title !== "已发布" ||
          published.parentRemId !== config.documentRemId ||
          published.remType === "portal"
        )
          throw new Error("published sibling does not belong to the source Document");
      }
      await ensureArticleBucket(remnote, config.documentRemId, WRITING_BUCKET);
      console.log(JSON.stringify({ status: "writing-bucket-verified" }));
      return;
    }
    const diagramMode =
      action === "preview"
        ? "local"
        : preparedPublication || action === "adopt"
          ? "cache"
          : "upload";
    const publisher = new ZhihuPublisher(config, diagramMode);
    if (remnoteConnected) publisher.referenceReader = remnote;
    if (activeState) publisher.referenceState = activeState;
    else if (action === "preview")
      publisher.referenceState = readState(path.join(home, "state.json"));
    if (
      ["run", "tick", "audit", "publish-now", "adopt", "draft", "approve-draft"].includes(action)
    ) {
      const stateFile = path.join(home, "state.json");
      const state = activeState as ArticleState;
      activeState = state;
      const mayPromote = state.receipts.some(
        (receipt) => isPublicationDraft(receipt.source) || receipt.promotionSlot,
      );
      const revisionWorkflow = config.controlledSync || mayPromote;
      const shared = {
        remnote,
        publisher,
        documentRemId: config.documentRemId,
        accountId: config.accountId,
        columnId: config.columnId ?? "",
        ...(config.publishedTagRemId ? { publishedTagRemId: config.publishedTagRemId } : {}),
        ...(config.aiGeneratedTagRemId ? { aiGeneratedTagRemId: config.aiGeneratedTagRemId } : {}),
        state,
        ...(config.requirePreflight ? { requirePreflight: true } : {}),
        save: () => atomicJson(stateFile, state),
      };
      if (config.controlledSync && !fs.existsSync(stateFile)) shared.save();
      if (preparedPublication) {
        const draft = state.drafts?.find((d) => d.source.remId === sourceRemId);
        if (workbenchApproval) {
          if (
            draft?.status !== "ready" ||
            draft.reviewMode !== "automatic" ||
            articleReviewVersion(config.accountId, draft) !== articleId
          )
            throw Error("workbench_review_version_changed");
        } else requireAuthorApproval(draft);
        const result = await publishPreparedArticles({
          ...shared,
          now,
          currentTime: () => new Date(),

          manualSourceRemId: sourceRemId as string,
          ...(config.seriesStartDate ? { seriesStartDate: config.seriesStartDate } : {}),
        });
        if (result.status === "published") {
          delete state.reviewFailure;
          shared.save();
        }
        const report = () => {
          const finishedAt = new Date().toISOString();
          const baseFeedback = articleFeedback(
            state,
            new Date(),
            "publish",
            publicationSlot(new Date()),
          );
          const blocking = result.blockingIssues ?? [];
          const feedback = {
            ...baseFeedback,
            generalIssues: [...baseFeedback.generalIssues, ...blocking],
            issues: baseFeedback.issues + blocking.length,
            publications: result.publications,
          };
          const summary = preparedPublicationSummary(result, 0);
          const value = {
            at: finishedAt,
            finishedAt,
            ...result,
            status: result.status,
            updated: 0,
            issues: feedback.issues,
            summary,
            feedback,
          };
          atomicJson(path.join(home, "last-run.json"), value);
          return value;
        };
        report(); // Persist publication status before any attempt to connect to RemNote.
        Object.assign(result, await archivePreparedArticles({ ...shared, reader }));
        if (config.controlledSync) await controlledHook("seed", configFile, state);
        console.log(JSON.stringify(report()));
        return;
      }
      if (action === "audit") {
        if (sourceRemId) {
          if (state.receipts.some((r) => r.source.remId === sourceRemId)) {
            if (!config.controlledSync)
              throw Error("targeted public audit requires controlled sync");
            const synchronization = await controlledHook(
              "audit-public",
              configFile,
              state,
              sourceRemId,
            );
            console.log(
              JSON.stringify({ status: "audited", published: 0, sourceRemId, synchronization }),
            );
            return;
          }
          const prior = state.reviews
            ?.filter((r) => r.sourceRemId === sourceRemId)
            .sort((a, b) => b.checkedAt.localeCompare(a.checkedAt))[0];
          if (!prior) throw Error("targeted audit requires an unresolved first-draft review");
          const draft = state.drafts?.find((r) => r.source.remId === sourceRemId);
          if (
            prior.status === "approved" &&
            draft?.draftId &&
            draft?.draftId === prior.draftId &&
            draft?.source.fingerprint === prior.fingerprint &&
            draft.status === "ready" &&
            draft.reviewMode === "automatic"
          ) {
            if (config.controlledSync) await controlledHook("seed", configFile, state, sourceRemId);
            console.log(
              JSON.stringify({
                status: "review-approved",
                published: 0,
                sourceRemId,
                review: prior,
              }),
            );
            return;
          }
          if (prior.status !== "blocked")
            throw Error("targeted audit requires an unresolved first-draft review");
          if (
            config.controlledSync &&
            state.syncFeedback?.articles.some(
              (row) => row.sourceRemId === sourceRemId && row.status === "blocked",
            )
          ) {
            await controlledHook("recover-draft", configFile, state, sourceRemId);
          }
          const result = await auditArticles({
            ...shared,
            now,
            slot: prior.slot,
            sourceRemId,
            ...(config.seriesStartDate ? { seriesStartDate: config.seriesStartDate } : {}),
          });
          if (config.controlledSync && result.approved)
            await controlledHook("seed", configFile, state, sourceRemId);
          console.log(
            JSON.stringify({
              ...result,
              sourceRemId,
              review: state.reviews?.find(
                (r) => r.sourceRemId === sourceRemId && r.slot === prior.slot,
              ),
            }),
          );
          return;
        }
        const groupMarked = await expandColumnPublicationMarkers(
          remnote,
          state,
          config.documentRemId,
        );
        const recovered = await archivePreparedArticles({ ...shared, reader });
        const slot = reviewSlot(now) ?? nextPublicationSlot(now);
        const synchronization = revisionWorkflow
          ? await controlledHook("audit", configFile, state, slot)
          : undefined;
        const result = await auditArticles({
          ...shared,
          now,
          slot,
          ...(config.seriesStartDate ? { seriesStartDate: config.seriesStartDate } : {}),
        });
        result.archived = recovered.archived;
        if (config.controlledSync) await controlledHook("seed", configFile, state);
        const feedback = articleFeedback(state, new Date(), "audit", slot);
        const finishedAt = new Date().toISOString();
        const summary = `${synchronization ? `同步核对 ${synchronization.checked ?? 0} 篇；` : ""}格式审核完成：新稿通过 ${result.approved} 篇，修订通过 ${synchronization?.revisions ?? 0} 篇，待处理 ${feedback.issues} 项。${result.reviewed || synchronization?.revisions ? "请在知乎草稿箱审核，未经作者确认不会公开。" : "当前没有符合条件的待发布文章。"}`;
        atomicJson(path.join(home, "last-run.json"), {
          at: finishedAt,
          finishedAt,
          ...result,
          groupMarked,
          ...(synchronization ? { synchronization } : {}),
          issues: feedback.issues,
          summary,
          feedback,
        });
        console.log(JSON.stringify({ ...result, summary, feedback }));
        return;
      }
      if (action === "draft") {
        if (!config.seriesStartDate && !config.columnRouting)
          throw new Error("series start date must be configured for preview");
        const result = await saveReviewDraft({
          ...shared,
          ...(config.seriesStartDate ? { seriesStartDate: config.seriesStartDate } : {}),
          now: new Date(),
          ...(sourceRemId ? { sourceRemId } : {}),
          ...(articleId === "--new-version" ? { newVersion: true } : {}),
        });
        console.log(JSON.stringify(result));
        return;
      }
      if (action === "approve-draft") {
        const draft = state.drafts?.find(
          (item) =>
            item.source.remId === sourceRemId &&
            (item.status === "review" ||
              (item.status === "ready" && item.reviewMode === "automatic")),
        );
        if (!draft?.draftId) throw new Error("no review draft for this source");
        if (!eligibleArticleSource(draft.source))
          throw new Error("ineligible article source for review");
        if (config.publishing || draft.referenceVersion || hasReferences(draft.source.nodes)) {
          const current = await matchesCurrentReferences(config, state, draft);
          if (!current) throw Error("reference_changed_review_required");
        }
        const cloud = await publisher.readDraft(draft.draftId);
        if (
          cloud.id !== draft.draftId ||
          (draft.tableOfContents !== undefined &&
            cloud.tableOfContents !== draft.tableOfContents) ||
          cloud.state !== "draft" ||
          cloud.title !== draft.title ||
          cloud.text !== draft.text ||
          cloud.format !== draft.format ||
          cloud.authorId !== config.accountId
        )
          throw new Error("review draft changed; approval not applied");
        delete draft.reviewMode;
        draft.status = "ready";
        shared.save();
        console.log(
          JSON.stringify({
            status: "draft-approved",
            draftId: draft.draftId,
            published: 0,
            moved: 0,
          }),
        );
        return;
      }
      if (action === "adopt") {
        if (!sourceRemId || !articleId)
          throw new Error("adopt requires exact source and published article IDs");
        console.log(
          JSON.stringify(await adoptPublishedArticle({ ...shared, sourceRemId, articleId })),
        );
        return;
      }
      throw new Error("unsupported review action");
    }
    const scan = await scanArticles(
      remnote,
      config.documentRemId,
      config.publishedTagRemId,
      config.aiGeneratedTagRemId,
      readState(path.join(home, "state.json")),
    );
    const result: Record<string, unknown> = {
      ready: true,
      scanned: scan.nodeCount,
      pending: scan.sources.length,
      workingDraftPending: scan.sources.filter(isPublicationDraft).length,
      promotionPending: scan.promotions.length,
      externalPending: scan.sources.filter((source) => source.tagTrigger).length,
      ...(config.publishedTagRemId
        ? { tagged: scan.taggedCount, taggedAwaitingMarker: scan.taggedAwaitingMarker }
        : {}),
      blocked: scan.blocked.length,
      unmatchedColumnDocuments: remnote.unmatchedColumnDocuments?.length ?? 0,
      published: 0,
      moved: 0,
    };
    if (action === "check") {
      const account = await publisher.check();
      if (account.id !== config.accountId)
        throw new Error("configured account does not match current login");
      result.account = { name: account.name, urlToken: account.urlToken };
      result.columnId = account.columnId;
    }
    const source = [...scan.sources, ...scan.promotions].find(
      (item) => !sourceRemId || item.remId === sourceRemId,
    );
    if (action === "preview" && sourceRemId && !source)
      throw new Error("no eligible marked source for preview");
    if (action === "preview" && source) {
      if (publisher.referenceState)
        await applyDraftDate(remnote, source, publisher.referenceState, now);
      const prepared = await publisher.prepare(
        source.nodes,
        config.columnRouting ? "待发布" : undefined,
        undefined,
        source.draftCompletedOn,
      );
      const columns = await resolveArticleColumns(publisher, source);
      const file = path.join(home, "preview.html");
      fs.writeFileSync(
        file,
        `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>知乎文章预览</title><style>body{max-width:720px;margin:40px auto;padding:0 20px;font:18px/1.8 system-ui}li{margin:8px 0}</style><h1>${prepared.title.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</h1>${prepared.html}</html>`,
        { mode: 0o600 },
      );
      atomicJson(path.join(home, "preview.json"), {
        sourceRemId: source.remId,
        fingerprint: source.fingerprint,
        ...(columns ? { columns } : {}),
        ...prepared,
      });
      result.previewFile = file;
      result.characters = prepared.text.length;
      result.nodes = source.nodes.length;
      if (columns) result.columns = columns;
    }
    console.log(JSON.stringify(result));
  } catch (error) {
    if (["run", "tick", "audit", "publish-now"].includes(action)) {
      const finishedAt = new Date().toISOString();
      const message = error instanceof Error ? error.message : "";
      const reason = /^remnote_|^RemNote bridge/u.test(message)
        ? "remnote-unavailable"
        : "workflow-error";
      if (activeState) {
        activeState.reviewFailure = { at: finishedAt, issue: reviewIssue(error) };
        atomicJson(path.join(home, "state.json"), activeState);
      }
      atomicJson(path.join(home, "last-run.json"), {
        at: finishedAt,
        finishedAt,
        status: "error",
        reason,
        summary: reviewIssue(error),
        issues: Math.max(
          1,
          activeState ? articleFeedback(activeState, new Date(), "error").issues : 0,
        ),
        ...(activeState ? { feedback: articleFeedback(activeState, new Date(), "error") } : {}),
      });
    }
    throw error;
  } finally {
    await remnote.close();
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Zhihu workflow failed");
    process.exitCode = 1;
  });
