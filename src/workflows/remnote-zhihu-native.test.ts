import { describe, expect, it } from "vitest";
import { ArticleRemNoteMcp } from "./remnote-zhihu-cli.js";
import { markedSnapshotContent } from "./remnote-zhihu-native.js";

describe("native article marks", () => {
  it("preserves partial underline with other marks, links, equations and references", () => {
    expect(
      markedSnapshotContent(
        [
          "Ordinary ",
          { i: "m", text: "marked", u: true, b: true, l: true },
          { i: "m", text: "link", u: true, iUrl: "https://example.org/source" },
          { i: "x", text: "x_1^2", block: false },
          { i: "q", _id: "ref" },
        ],
        [{ targetRemId: "ref", text: "Reference" }],
      ),
    ).toEqual([
      { text: "Ordinary " },
      { text: "marked", underline: true, bold: true, italic: true },
      {
        type: "link",
        url: "https://example.org/source",
        children: [{ text: "link", underline: true }],
      },
      { type: "math", tex: "x_1^2", display: false },
      { text: "[[Reference]]" },
    ]);
  });
  it("preserves native superscript and subscript without changing their text", () => {
    expect(
      markedSnapshotContent(
        [
          "E",
          { i: "m", text: "2", sup: true, b: true },
          { i: "m", text: "n", sub: true, iUrl: "https://example.org" },
          { i: "m", text: " plain", sup: false, sub: false },
        ],
        [],
      ),
    ).toEqual([
      { text: "E" },
      { text: "2", bold: true, superscript: true },
      {
        type: "link",
        url: "https://example.org",
        children: [{ text: "n", subscript: true }],
      },
      { text: " plain" },
    ]);
    expect(() =>
      markedSnapshotContent([{ i: "m", text: "invalid", sup: true, sub: true }], []),
    ).toThrow("script marks are ambiguous");
  });
  it("does not broaden native support or discard unrecognized marks", () => {
    for (const extra of [{ h: {} }, { u: "yes" }, { unknown: true }])
      expect(() =>
        markedSnapshotContent(
          [
            { i: "m", text: "known", u: true },
            { i: "m", text: "other", ...extra },
          ],
          [],
        ),
      ).toThrow();
    expect(markedSnapshotContent([{ i: "m", text: "plain" }], [])).toBeUndefined();
    expect(markedSnapshotContent([{ i: "m", text: "cleared", u: false }], [])).toEqual([
      { text: "cleared" },
    ]);
    expect(() =>
      markedSnapshotContent([{ i: "m", text: "link", u: true, url: "javascript:alert(1)" }], []),
    ).toThrow();
    expect(() =>
      markedSnapshotContent(
        [
          { i: "m", text: "known", u: true },
          { i: "q", _id: "missing" },
        ],
        [],
      ),
    ).toThrow();
  });
  it("accepts a cleared editor flag without changing text or marks and rejects an active flag", () => {
    expect(
      markedSnapshotContent([{ i: "m", text: "ordinary", workInProgressRem: false, b: true }], []),
    ).toEqual([{ text: "ordinary", bold: true }]);
    expect(
      markedSnapshotContent([{ i: "m", text: "active", workInProgressRem: true }], []),
    ).toBeUndefined();
    expect(() =>
      markedSnapshotContent(
        [
          { i: "m", text: "cleared", workInProgressRem: false },
          { i: "m", text: "active", workInProgressRem: true },
        ],
        [],
      ),
    ).toThrow();
  });
  it("retains the target identity and authored alias of a native inline Rem link", () => {
    expect(
      markedSnapshotContent(
        [
          "before ",
          { i: "m", text: "custom alias", qId: "concept-id", workInProgressRem: false, b: true },
          " after",
        ],
        [],
      ),
    ).toEqual([
      { text: "before " },
      { text: "custom alias", bold: true, remLinkTargetId: "concept-id" },
      { text: " after" },
    ]);
    expect(markedSnapshotContent([{ i: "m", text: "alias", qId: "concept" }], [])).toEqual([
      { text: "alias", remLinkTargetId: "concept" },
    ]);
    for (const extra of [
      { qId: "https://private.example" },
      { iUrl: "https://example.com" },
      { workInProgressRem: true },
    ])
      expect(() =>
        markedSnapshotContent([{ i: "m", text: "alias", qId: "concept", ...extra }], []),
      ).toThrow();
  });
  it("preserves an equation within a native inline Rem link", () => {
    expect(
      markedSnapshotContent(
        [
          { i: "m", text: "Choose ", qId: "concept" },
          { i: "x", text: "x_1^2", qId: "concept" },
          { i: "m", text: " now", qId: "concept" },
        ],
        [],
      ),
    ).toEqual([
      { text: "Choose ", remLinkTargetId: "concept" },
      { type: "math", tex: "x_1^2", display: false, remLinkTargetId: "concept" },
      { text: " now", remLinkTargetId: "concept" },
    ]);
    expect(() =>
      markedSnapshotContent([{ i: "x", text: "x", qId: "https://example.com" }], []),
    ).toThrow();
  });
  class Reader extends ArticleRemNoteMcp {
    calls: string[] = [];
    native: unknown[] = ["Ordinary ", { i: "m", text: "underlined", u: true }];
    identity = "node";
    backText: unknown[] | undefined;
    primary: unknown;
    protected override async call(name: string): Promise<unknown> {
      this.calls.push(name);
      if (name === "personalwebsite_richtext") {
        if (this.primary) return this.primary;
        throw Error("Unsupported rich-text field");
      }
      return {
        complete: true,
        nodes: [
          { remId: this.identity, nativeSnapshot: { text: this.native, backText: this.backText } },
        ],
      };
    }
  }
  it("reuses the existing snapshot API when the older bridge rejects underline", async () => {
    const r = new Reader();
    expect(await r.richText("node")).toEqual([
      { text: "Ordinary " },
      { text: "underlined", underline: true },
    ]);
    expect(r.calls).toEqual(["personalwebsite_richtext", "personalwebsite_nodes"]);
  });
  it("reads the cleared flag through the existing snapshot tool while still rejecting card content", async () => {
    const r = new Reader();
    r.native = [{ i: "m", text: "text", workInProgressRem: false }];
    expect(await r.richText("node")).toEqual([{ text: "text" }]);
    r.backText = ["card answer"];
    await expect(r.richText("node")).rejects.toThrow("Unsupported rich-text field");
  });
  it("preserves the native code alias without stripping adjacent plain text", async () => {
    const r = new Reader();
    r.native = [{ i: "m", text: "%", code: true }, " ordinary source text"];
    expect(await r.richText("node")).toEqual([
      { text: "%", code: true },
      { text: " ordinary source text" },
    ]);
  });
  it("omits mixed foreground red and keeps red background and other foreground colors", async () => {
    const r = new Reader();
    r.native = ["black ", { i: "m", text: "red", tc: 1, b: true }];
    expect(await r.richText("node")).toBeNull();
    r.native = [
      { i: "m", text: "highlight", h: 1 },
      { i: "m", text: "blue", tc: 6, b: true },
    ];
    expect(await r.richText("node")).toEqual([{ text: "highlight" }, { text: "blue", bold: true }]);
  });
  it("retains the normal read path and refuses an unrelated failure or wrong identity", async () => {
    const r = new Reader();
    r.primary = { remId: "node", content: [{ text: "normal" }] };
    expect(await r.richText("node")).toEqual([{ text: "normal" }]);
    expect(r.calls).toEqual(["personalwebsite_richtext"]);
    r.primary = undefined;
    r.native = [{ i: "m", text: "plain" }];
    await expect(r.richText("node")).rejects.toThrow("Unsupported rich-text field");
    r.identity = "wrong";
    await expect(r.richText("node")).rejects.toThrow("identity changed");
  });
});
