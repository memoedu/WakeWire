import { describe, expect, it, vi } from "vitest";
import type { ArticleNode, ArticleReceipt, ArticleState } from "./remnote-zhihu.js";
import { projectFooter, projectReferences } from "./remnote-zhihu-references.js";

it("binds a footer without inline links to the review version without editing the source", async () => {
  const root = { remId: "a", depth: 0, title: "Title", text: "Title" };
  const nodes = [root];
  const before = structuredClone(nodes);
  const projection = await projectReferences(nodes, undefined, "author", vi.fn());
  const footer = { text: "在我的 Blog 上阅读", href: "https://example.org/blog/r-61#node-r-61" };
  const engine = { articleFooter: vi.fn(() => footer), resolveTarget: vi.fn(), noteId: vi.fn() };
  const first = projectFooter(root, projection, engine);
  expect(first.blogFooter).toEqual(footer);
  expect(first.referenceVersion).toBeTruthy();
  expect(first.referenceVersion).toEqual(projectFooter(root, projection, engine).referenceVersion);
  expect(projectFooter(root, projection).referenceVersion).toBeUndefined();
  engine.articleFooter.mockReturnValue({
    ...footer,
    href: "https://example.org/blog/r-62#node-r-61",
  });
  expect(first.referenceVersion).not.toEqual(
    projectFooter(root, projection, engine).referenceVersion,
  );
  expect(nodes).toEqual(before);
});

function body(id: string, name: string): ArticleNode[] {
  return [
    {
      remId: "body",
      depth: 1,
      title: "See",
      text: `See ${name}`,
      richText: [{ text: `50% [[${name}]] and [[id:${id}]]`, bold: true }],
      inlineRefs: [{ targetRemId: id, text: name }],
    },
  ];
}
function receipt(remId: string, id: string) {
  return {
    stage: "archived",
    source: { remId },
    articleId: id,
    url: `https://zhuanlan.zhihu.com/p/${id}`,
  } as ArticleReceipt;
}
const publicRead = async (id: string) => ({
  id,
  state: "published",
  is_visible: true,
  title: `Published ${id}`,
  author: { id: "author" },
});
describe("Zhihu reference rendering", () => {
  it("routes ordinary titles and native aliases together, without marking a blog fallback as published", async () => {
    const publication = {
      noteId: () => "child",
      resolveTarget: vi.fn(async () => ({
        kind: "blog" as const,
        href: "https://example.org/blog/r-61#node-r-62",
        title: "Work",
      })),
    };
    const nodes = body("child", "%Work");
    nodes[0]?.richText?.push(
      { text: "the alias", remLinkTargetId: "child", italic: true },
      { type: "link", url: "https://www.remnote.com/pricing", children: [{ text: "pricing" }] },
    );
    const before = structuredClone(nodes);
    const result = await projectReferences(
      nodes,
      { receipts: [] },
      "author",
      publicRead,
      publication,
    );
    expect(publication.resolveTarget).toHaveBeenCalledTimes(1);
    const runs = result.nodes[0]?.richText ?? [];
    expect(runs.filter((run) => run.referenceLink).map((run) => run.children)).toEqual([
      [{ text: "「Work」", bold: true }],
      [{ text: "「Work」", bold: true }],
      [{ text: "the alias", italic: true }],
    ]);
    expect(runs.at(-1)?.url).toBe("https://www.remnote.com/pricing");
    expect(runs.filter((run) => run.referenceStatus)).toHaveLength(2);
    expect(nodes).toEqual(before);
    const nested = await projectReferences(
      [{ remId: "child", title: "Work", text: "Work", nestedDocumentRef: true, depth: 1 }],
      { receipts: [] },
      "author",
      publicRead,
      publication,
    );
    expect(nested.nestedLinksReady).toBe(false);
    expect(nested.nodes[0]?.richText?.[1]?.url).toBe("https://example.org/blog/r-61#node-r-62");
  });
  it("preserves native inline Rem-link aliases and exposes only verified public targets", async () => {
    const nodes: ArticleNode[] = [
      {
        remId: "node",
        depth: 1,
        title: "Choose this path",
        text: "Choose this path",
        richText: [
          { text: "Choose " },
          { text: "this path", remLinkTargetId: "concept", bold: true },
        ],
      },
    ];
    const state: ArticleState = { receipts: [] };
    const original = structuredClone(nodes);
    const read = vi.fn(publicRead);
    const privateLink = await projectReferences(nodes, state, "author", read);
    expect(privateLink.nodes[0]?.text).toBe("Choose this path");
    expect(privateLink.nodes[0]?.richText).toEqual([
      { text: "Choose " },
      { text: "this path", bold: true },
    ]);
    expect(read).not.toHaveBeenCalled();
    state.receipts.push(receipt("concept", "123"));
    const publicLink = await projectReferences(nodes, state, "author", read);
    expect(publicLink.nodes[0]?.richText).toEqual([
      { text: "Choose " },
      {
        type: "link",
        url: "https://zhuanlan.zhihu.com/p/123",
        children: [{ text: "this path", bold: true }],
      },
    ]);
    expect(publicLink.nodes[0]?.text).toBe("Choose this path");
    expect(publicLink.referenceVersion).not.toBe(privateLink.referenceVersion);
    expect(nodes).toEqual(original);
  });
  it("projects linked equations without losing the LaTeX or exposing a private target", async () => {
    const equation = { type: "math", tex: "x_1^2", display: false };
    const nodes: ArticleNode[] = [
      {
        remId: "node",
        depth: 1,
        title: "Choose the variable",
        text: "Choose the variable",
        richText: [{ text: "Choose " }, { ...equation, remLinkTargetId: "concept" }],
      },
    ];
    const state: ArticleState = { receipts: [] };
    const original = structuredClone(nodes);
    const read = vi.fn(publicRead);
    const privateLink = await projectReferences(nodes, state, "author", read);
    expect(privateLink.nodes[0]?.richText).toEqual([{ text: "Choose " }, equation]);
    expect(privateLink.nodes[0]?.text).toBe("Choose x_1^2");
    expect(read).not.toHaveBeenCalled();
    state.receipts.push(receipt("concept", "123"));
    const publicLink = await projectReferences(nodes, state, "author", read);
    expect(publicLink.nodes[0]?.richText).toEqual([
      { text: "Choose " },
      { type: "link", url: "https://zhuanlan.zhihu.com/p/123", children: [equation] },
    ]);
    expect(publicLink.nodes[0]?.text).toBe("Choose x_1^2");
    expect(nodes).toEqual(original);
  });
  it("resolves a cycle in publication order without reading private subtrees or rewriting the source", async () => {
    const state: ArticleState = { receipts: [] };
    const a = body("b", "%%Second"),
      b = body("a", "%First");
    const before = structuredClone(a);
    const read = vi.fn(publicRead);
    const initial = await projectReferences(a, state, "author", read);
    expect(initial.nodes[0]?.text).toBe("50% 「Second」 [此文待发布] and 「Second」 [此文待发布] ");
    expect(initial.nodes[0]?.richText).toContainEqual({
      type: "math",
      tex: "\\color{#0000ff}{\\text{[此文待发布]}}",
      display: false,
      referenceStatus: "[此文待发布]",
    });
    expect(read).not.toHaveBeenCalled();
    state.receipts.push(receipt("a", "101"));
    const second = await projectReferences(b, state, "author", read);
    expect(second.nodes[0]?.richText?.[2]).toEqual({
      type: "link",
      url: "https://zhuanlan.zhihu.com/p/101",
      children: [{ text: "「Published 101」", bold: true }],
    });
    expect(read).toHaveBeenCalledTimes(1);
    state.receipts.push(receipt("b", "202"));
    const revised = await projectReferences(a, state, "author", read);
    expect(revised.nodes[0]?.text).toContain("Published 202");
    expect(revised.referenceVersion).not.toBe(initial.referenceVersion);
    expect(
      (await projectReferences(body("b", "★Second"), state, "author", read)).referenceVersion,
    ).toBe(revised.referenceVersion);
    expect(a).toEqual(before);
  });
  it("does not leak private URLs, ID tokens, or a draft link", async () => {
    const rows = body("target", "★Private");
    const state: ArticleState = { receipts: [] };
    const value = await projectReferences(rows, state, "author", publicRead);
    expect(value.nodes[0]?.text).toContain("「Private」 [此文未发布]");
    const row = rows[0] as ArticleNode;
    row.richText = [
      { type: "link", url: "https://www.remnote.com/a/target", children: [{ text: "%%Private" }] },
    ];
    expect((await projectReferences(rows, state, "author", publicRead)).nodes[0]?.text).toBe(
      " 「Private」 [此文待发布] ",
    );
    state.receipts.push(receipt("target", "300"));
    row.richText = [{ text: "See https://www.remnote.com/a/target" }];
    expect(
      (await projectReferences(rows, state, "author", publicRead)).nodes[0]?.richText?.[2]?.url,
    ).toBe("https://zhuanlan.zhihu.com/p/300");
  });
  it("rejects ambiguity, mismatched ownership and missing public visibility", async () => {
    const state = { receipts: [receipt("b", "102")] };
    const rows = body("b", "%Same");
    await expect(projectReferences(rows, state, "other", publicRead)).rejects.toThrow("identity");
    const hidden = await projectReferences(rows, state, "author", async (id) => ({
      ...(await publicRead(id)),
      is_visible: false,
    }));
    expect(hidden.nodes[0]?.text).toContain("「Same」 [此文未发布]");
    expect(JSON.stringify(hidden.nodes[0]?.richText)).not.toContain("http");
    rows[0]?.inlineRefs?.push({ targetRemId: "other", text: "%Same" });
    await expect(projectReferences(rows, state, "author", publicRead)).rejects.toThrow(
      "unresolved",
    );
  });
});

it("projects a nested Document as a plain structural link only after public verification", async () => {
  const rows: ArticleNode[] = [
    {
      remId: "child",
      remType: "document",
      title: "Child",
      text: "Child",
      depth: 2,
      nestedDocumentRef: true,
    },
  ];
  const state: ArticleState = { receipts: [] };
  const waiting = await projectReferences(rows, state, "author", publicRead);
  expect(waiting.nestedLinksReady).toBe(false);
  expect(waiting.nodes[0]?.text).toBe(" 「Child」 [此文待发布] ");
  state.receipts.push(receipt("child", "123"));
  const ready = await projectReferences(rows, state, "author", publicRead);
  expect(ready.nestedLinksReady).toBe(true);
  expect(ready.nodes[0]).toMatchObject({
    depth: 2,
    nestedDocumentRef: true,
    richText: [
      { text: " " },
      {
        type: "link",
        url: "https://zhuanlan.zhihu.com/p/123",
        children: [{ text: "「Published 123」" }],
      },
      { text: " " },
    ],
  });
  expect(ready.referenceVersion).not.toBe(waiting.referenceVersion);
  expect(rows[0]?.text).toBe("Child");
});
