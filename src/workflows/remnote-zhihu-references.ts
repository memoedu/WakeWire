import { createHash } from "node:crypto";
import type { ArticleNode, ArticleState } from "./remnote-zhihu.js";

type Run = Record<string, unknown>;
type Target = { label: string; url?: string };
type PublicArticle = {
  id: string | number;
  title: string;
  author: { id: string };
  state: string;
  is_visible?: boolean;
  content_need_truncated?: boolean;
};
const internal = /(?:remnote:\/\/|(?:https?:\/\/)?(?:[\w-]+\.)*remnote\.(?:io|com)\/)/iu;
const token =
  /\[\[([^\]\n]+)\]\]|(?:\[([^\]\n]*)\]\()?((?:https?:\/\/(?:www\.)?remnote\.(?:com|io)\/|remnote:\/\/)(?:a|rem|r)\/[\w-]+)(?:\))?/gu;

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
): Promise<{ nodes: ArticleNode[]; referenceVersion?: string; nestedLinksReady?: boolean }> {
  if (!hasReferences(nodes)) return { nodes };
  if (!state) throw Error("reference_ledger_required");
  const { receipts, drafts } = state;
  const resolved = new Map<string, Target>();
  const nestedIds = new Set(
    nodes.filter((node) => node.nestedDocumentRef).map((node) => node.remId),
  );
  async function target(id: string, raw: string): Promise<Target> {
    if (!/^[\w-]+$/u.test(id)) throw Error("reference_unresolved");
    const cached = resolved.get(id);
    if (cached) return cached;
    const matches = receipts.filter((r) => r.source.remId === id);
    if (matches.length > 1) throw Error("reference_ambiguous");
    const receipt = matches[0];
    const pending = Boolean(
      nestedIds.has(id) ||
        receipt ||
        drafts?.some((d) => d.source.remId === id && d.status !== "published") ||
        /^\s*[%％]/u.test(raw),
    );
    const name = raw === id || internal.test(raw) ? "" : label(raw);
    let value: Target = { label: name + (pending ? "（待发布）" : "（未发布）") };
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
        value = { label: title, url: receipt.url };
      } else value = { label: `${name}（未发布）` };
    }
    resolved.set(id, value);
    return value;
  }
  const projected: ArticleNode[] = [];
  for (const node of nodes) {
    if (node.nestedDocumentRef) {
      const value = await target(node.remId, node.text);
      const runs = value.url
        ? [{ type: "link", url: value.url, children: [{ text: value.label }] }]
        : [{ text: value.label }];
      projected.push({ ...node, text: value.label, richText: runs, inlineRefs: [], tags: [] });
      continue;
    }
    const refs = node.inlineRefs ?? [];
    const used = new Set<string>();
    const render = async (id: string, raw: string, style: Run = {}) => {
      const value = await target(id, raw);
      used.add(id);
      const text = { ...style, text: value.label };
      return value.url && node.depth > 0
        ? { type: "link", url: value.url, children: [text] }
        : text;
    };
    const runs: Run[] = [];
    for (const run of node.richText ?? [{ text: refs.length ? node.title : node.text }]) {
      if (run.type === "link" && typeof run.url === "string" && internal.test(run.url)) {
        const url = new URL(run.url);
        if (
          !["https:", "http:", "remnote:"].includes(url.protocol) ||
          (url.protocol !== "remnote:" && !/(^|\.)remnote\.(com|io)$/iu.test(url.hostname))
        )
          throw Error("reference_unresolved");
        const id =
          /\/(?:a|rem|r)\/([\w-]+)\/?$/u.exec(url.pathname)?.[1] ??
          (url.protocol === "remnote:" && ["a", "rem"].includes(url.hostname)
            ? /^\/([\w-]+)$/u.exec(url.pathname)?.[1]
            : undefined);
        if (!id) throw Error("reference_unresolved");
        const raw = Array.isArray(run.children)
          ? run.children.map((c) => c.text ?? "").join("")
          : "";
        runs.push(await render(id, raw));
      } else if (typeof run.text === "string") {
        let from = 0;
        for (const match of run.text.matchAll(token)) {
          if (match[3]) {
            const id = match[3].split("/").at(-1);
            if (!id) throw Error("reference_unresolved");
            if (match.index > from) runs.push({ ...run, text: run.text.slice(from, match.index) });
            runs.push(await render(id, match[2] ?? "", run));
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
          if (match.index > from) runs.push({ ...run, text: run.text.slice(from, match.index) });
          runs.push(await render(ref.targetRemId, ref.text, run));
          from = match.index + match[0].length;
        }
        if (!from || from < run.text.length) runs.push({ ...run, text: run.text.slice(from) });
      } else runs.push(run);
    }
    if (refs.some((r) => !used.has(r.targetRemId)) || internal.test(JSON.stringify(runs)))
      throw Error("reference_unresolved");
    if (!used.size) {
      projected.push(node);
      continue;
    }
    const text = runs
      .map(
        (r) =>
          r.text ??
          (Array.isArray(r.children) ? r.children.map((c) => c.text).join("") : (r.tex ?? "")),
      )
      .join("");
    projected.push({ ...node, text, richText: runs, inlineRefs: [] });
  }
  const referenceVersion = createHash("sha256")
    .update(JSON.stringify([...resolved]))
    .digest("hex");
  return {
    nodes: projected,
    referenceVersion,
    ...(nestedIds.size
      ? { nestedLinksReady: [...nestedIds].every((id) => Boolean(resolved.get(id)?.url)) }
      : {}),
  };
}
