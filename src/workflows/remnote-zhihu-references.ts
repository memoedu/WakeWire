import { createHash } from "node:crypto";
import type { ArticleNode, ArticleState } from "./remnote-zhihu.js";

type Run = Record<string, unknown>;
type ReferenceStatus = "[此文未发布]" | "[此文待发布]";
type Target = { label: string; status?: ReferenceStatus; url?: string };
export type BlogFooter = { text: string; href: string };
export interface Publication {
  articleFooter?(root: ArticleNode): BlogFooter | undefined;
  resolveTarget(
    id: string,
    title: string,
    alias: boolean,
    verified?: { url: string; title: string },
  ): Promise<{ kind: "zhihu" | "blog" | "notice"; href: string; title: string }>;
  noteId(url: string): string | undefined;
}
export function projectFooter(
  root: ArticleNode | undefined,
  projection: { nodes: ArticleNode[]; referenceVersion?: string; nestedLinksReady?: boolean },
  publication?: Publication,
) {
  const blogFooter = root && publication?.articleFooter?.(root);
  if (!blogFooter) return { ...projection, blogFooter: undefined };
  const referenceVersion = createHash("sha256")
    .update(JSON.stringify([projection.referenceVersion, blogFooter.href, blogFooter.text]))
    .digest("hex");
  return { ...projection, blogFooter, referenceVersion };
}
type PublicArticle = {
  id: string | number;
  title: string;
  author: { id: string };
  state: string;
  is_visible?: boolean;
  content_need_truncated?: boolean;
};
const internal =
  /(?:remnote:\/\/|(?:https?:\/\/)?(?:[\w-]+\.)*remnote\.(?:io|com)\.?\/(?:a|rem|r|w)(?:\/|\b))/iu;
const token =
  /\[\[([^\]\n]+)\]\]|(?:\[([^\]\n]*)\]\()?((?:https?:\/\/(?:[\w-]+\.)*remnote\.(?:com|io)\/|remnote:\/\/)(?:a|rem|r)\/[\w-]+\/?(?:[?#][^\s)\]，。！？；、]*)?)(?:\))?/giu;

function label(value: string) {
  const result = value
    .trim()
    .replace(/^(?:[\p{S}%％#@!！~*_^=|:：?？/\\-]+\s*)+/u, "")
    .trim();
  if (/\[\[|\]\]|[\r\n]/u.test(result) || internal.test(result))
    throw Error("reference_unresolved");
  return result;
}

export function hasReferences(nodes: ArticleNode[]) {
  return nodes.some(
    (n) =>
      n.nestedDocumentRef ||
      n.inlineRefs?.length ||
      n.richText?.some((run) => "remLinkTargetId" in run) ||
      internal.test(n.text) ||
      internal.test(JSON.stringify(n.richText)) ||
      n.text.includes("[["),
  );
}

// Render a copy only. The source ledger and all RemNote comparisons keep native tokens and IDs.
export async function projectReferences(
  nodes: ArticleNode[],
  state: ArticleState | undefined,
  accountId: string,
  read: (id: string) => Promise<PublicArticle>,
  publication?: Publication,
): Promise<{ nodes: ArticleNode[]; referenceVersion?: string; nestedLinksReady?: boolean }> {
  if (!hasReferences(nodes)) return { nodes };
  if (!state) throw Error("reference_ledger_required");
  const { receipts, drafts } = state;
  const resolved = new Map<string, Target>();
  const inlineLinks = new Map<string, string | null>();
  const nestedIds = new Set(
    nodes.filter((node) => node.nestedDocumentRef).map((node) => node.remId),
  );
  async function target(id: string, raw: string, alias = false): Promise<Target> {
    if (!/^[\w-]+$/u.test(id)) throw Error("reference_unresolved");
    const cached = resolved.get(id);
    if (cached) {
      if (!alias && cached.status && raw && raw !== id && !internal.test(raw)) {
        const name = label(raw);
        if (name)
          return {
            ...cached,
            label: `「${name}」`,
            status: /^\s*[%％]/u.test(raw) ? "[此文待发布]" : cached.status,
          };
      }
      return cached;
    }
    const matches = receipts.filter((r) => r.source.remId === id);
    if (matches.length > 1) throw Error("reference_ambiguous");
    const receipt = matches[0];
    const pending = Boolean(
      nestedIds.has(id) ||
        receipt ||
        drafts?.some((d) => d.source.remId === id && d.status !== "published") ||
        /^\s*[%％]/u.test(raw),
    );
    const name = alias || raw === id || internal.test(raw) ? "" : label(raw);
    let value: Target = {
      label: name ? `「${name}」` : "",
      status: pending ? "[此文待发布]" : "[此文未发布]",
    };
    if (receipt && ["verified", "archived"].includes(receipt.stage)) {
      const articleId = receipt.articleId;
      if (
        !articleId ||
        !/^[1-9]\d*$/u.test(articleId) ||
        receipt.url !== `https://zhuanlan.zhihu.com/p/${articleId}`
      )
        throw Error("reference_invalid_receipt");
      const article = await read(articleId);
      if (String(article.id) !== articleId || article.author?.id !== accountId)
        throw Error("reference_identity_changed");
      if (
        article.state === "published" &&
        article.is_visible === true &&
        !article.content_need_truncated
      ) {
        const title = label(article.title);
        if (!title) throw Error("reference_unresolved");
        value = { label: `「${title}」`, url: receipt.url };
      } else value = { ...value, status: "[此文未发布]" };
    }
    if (publication) {
      const link = await publication.resolveTarget(
        id,
        name,
        alias,
        value.url ? { url: value.url, title: value.label.slice(1, -1) } : undefined,
      );
      if (link.kind === "zhihu" && link.href !== value.url)
        throw Error("reference_invalid_receipt");
      if (!value.label && link.title) value.label = `「${label(link.title)}」`;
      value.url = link.href;
    }
    resolved.set(id, value);
    return value;
  }
  const projected: ArticleNode[] = [];
  for (const node of nodes) {
    const runs: Run[] = [];
    let referenceBoundary = false;
    const append = (run: Run) => {
      if (referenceBoundary && typeof run.text === "string") {
        run = { ...run, text: run.text.replace(/^ +/u, "") };
        if (!run.text) return;
      }
      referenceBoundary = false;
      runs.push(run);
    };
    const appendReference = (value: Target, style: Run = {}) => {
      const previous = runs.at(-1);
      if (previous && typeof previous.text === "string") {
        previous.text = previous.text.replace(/ +$/u, "");
        if (!previous.text) runs.pop();
      }
      runs.push({ text: " " });
      if (value.label) {
        const text = { ...style, text: value.label };
        runs.push(
          value.url && node.depth > 0
            ? {
                type: "link",
                url: value.url,
                children: [text],
                ...(publication ? { referenceLink: true } : {}),
              }
            : text,
        );
      }
      if (value.status) {
        if (value.label) runs.push({ text: " " });
        runs.push(
          node.depth > 0
            ? {
                type: "math",
                tex: `\\color{#0000ff}{\\text{${value.status}}}`,
                display: false,
                referenceStatus: value.status,
              }
            : { text: value.status },
        );
      }
      runs.push({ text: " " });
      referenceBoundary = true;
    };
    const displayText = () =>
      runs
        .map(
          (r) =>
            r.text ??
            r.referenceStatus ??
            (Array.isArray(r.children)
              ? r.children.map((c) => c.text ?? c.tex ?? "").join("")
              : (r.tex ?? "")),
        )
        .join("");
    if (node.nestedDocumentRef) {
      const value = await target(node.remId, node.text);
      appendReference(value);
      projected.push({ ...node, text: displayText(), richText: runs, inlineRefs: [], tags: [] });
      continue;
    }
    const refs = node.inlineRefs ?? [];
    const used = new Set<string>();
    let projectedInlineLink = false;
    const render = async (id: string, raw: string, style: Run = {}) => {
      const value = await target(id, raw);
      used.add(id);
      appendReference(value, style);
    };
    for (const run of node.richText ?? [{ text: refs.length ? node.title : node.text }]) {
      if ("remLinkTargetId" in run) {
        const { remLinkTargetId: id, ...display } = run;
        const alias = display.type === "math" ? display.tex : display.text;
        if (
          typeof id !== "string" ||
          !/^[\w-]+$/u.test(id) ||
          typeof alias !== "string" ||
          internal.test(alias) ||
          (display.type !== "math" && /\[\[|\]\]/u.test(alias))
        )
          throw Error("reference_unresolved");
        // Preserve the authored alias. Title references and aliases share one destination.
        if (!inlineLinks.has(id)) {
          const value =
            publication || receipts.some((receipt) => receipt.source.remId === id)
              ? await target(id, alias, true)
              : undefined;
          inlineLinks.set(id, value?.url ?? null);
        }
        const url = inlineLinks.get(id);
        append(
          url && node.depth > 0
            ? {
                type: "link",
                url,
                children: [display],
                ...(publication ? { referenceLink: true } : {}),
              }
            : display,
        );
        used.add(id);
        projectedInlineLink = true;
      } else if (run.type === "link" && typeof run.url === "string" && internal.test(run.url)) {
        const url = new URL(run.url);
        if (
          !["https:", "http:", "remnote:"].includes(url.protocol) ||
          (url.protocol !== "remnote:" && !/(^|\.)remnote\.(com|io)$/iu.test(url.hostname))
        )
          throw Error("reference_unresolved");
        const id = publication
          ? publication.noteId(run.url)
          : (/\/(?:a|rem|r)\/([\w-]+)\/?$/u.exec(url.pathname)?.[1] ??
            (url.protocol === "remnote:" && ["a", "rem"].includes(url.hostname)
              ? /^\/([\w-]+)$/u.exec(url.pathname)?.[1]
              : undefined));
        if (!id) throw Error("reference_unresolved");
        const raw = Array.isArray(run.children)
          ? run.children.map((c) => c.text ?? "").join("")
          : "";
        await render(id, raw);
      } else if (typeof run.text === "string") {
        let from = 0;
        for (const match of run.text.matchAll(token)) {
          if (match[3]) {
            const id = publication
              ? publication.noteId(match[3])
              : match[3].split(/[?#]/u)[0]?.replace(/\/$/u, "").split("/").at(-1);
            if (!id) throw Error("reference_unresolved");
            if (match.index > from) append({ ...run, text: run.text.slice(from, match.index) });
            await render(id, match[2] ?? "", run);
            from = match.index + match[0].length;
            continue;
          }
          const ids = new Set(
            refs
              .filter((r) => r.text === match[1] || `id:${r.targetRemId}` === match[1])
              .map((r) => r.targetRemId),
          );
          const ref = refs.find((r) => ids.has(r.targetRemId));
          if (!ref || ids.size !== 1) throw Error("reference_unresolved");
          if (match.index > from) append({ ...run, text: run.text.slice(from, match.index) });
          await render(ref.targetRemId, ref.text, run);
          from = match.index + match[0].length;
        }
        if (!from || from < run.text.length) append({ ...run, text: run.text.slice(from) });
      } else append(run);
    }
    if (refs.some((r) => !used.has(r.targetRemId)) || internal.test(JSON.stringify(runs)))
      throw Error("reference_unresolved");
    if (!used.size && !projectedInlineLink) {
      projected.push(node);
      continue;
    }
    projected.push({ ...node, text: displayText(), richText: runs, inlineRefs: [] });
  }
  const referenceVersion = createHash("sha256")
    .update(
      JSON.stringify(
        inlineLinks.size
          ? { references: [...resolved], inlineLinks: [...inlineLinks] }
          : [...resolved],
      ),
    )
    .digest("hex");
  return {
    nodes: projected,
    referenceVersion,
    ...(nestedIds.size
      ? {
          nestedLinksReady: [...nestedIds].every(
            (id) => Boolean(resolved.get(id)?.url) && !resolved.get(id)?.status,
          ),
        }
      : {}),
  };
}
