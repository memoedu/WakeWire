import { z } from "zod";

const text = z
  .string()
  .max(12000)
  .refine(
    (s) => !/\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(s),
  );
const remLinkTargetId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\w-]+$/u)
  .optional();
const marked = z
  .object({
    i: z.literal("m"),
    text,
    b: z.boolean().optional(),
    l: z.boolean().optional(),
    u: z.boolean().optional(),
    sup: z.boolean().optional(),
    sub: z.boolean().optional(),
    q: z.boolean().optional(),
    code: z.boolean().optional(),
    tc: z.union([z.number(), z.string()]).optional(),
    h: z.union([z.number(), z.string()]).optional(),
    url: z.string().optional(),
    iUrl: z.string().optional(),
    // A native inline Rem link may display text different from its target title.
    qId: remLinkTargetId,
    // A cleared editor work-in-progress flag has no visible formatting.
    workInProgressRem: z.literal(false).optional(),
  })
  .strict();
const math = z
  .object({
    i: z.literal("x"),
    text: text.max(4000),
    block: z.boolean().optional(),
    qId: remLinkTargetId,
  })
  .strict();
const reference = z.object({ i: z.literal("q"), _id: z.string().min(1).max(128) }).strict();

export function hasRedForeground(native: unknown[]): boolean {
  return native.some(
    (part) =>
      part &&
      typeof part === "object" &&
      "i" in part &&
      part.i === "m" &&
      "text" in part &&
      typeof part.text === "string" &&
      part.text.length > 0 &&
      "tc" in part &&
      (part.tc === 1 ||
        (typeof part.tc === "string" && /^(?:1|red|#f00|#ff0000)$/iu.test(part.tc))),
  );
}

/** Convert known native marks that older rich-text bridges reject. */
export function markedSnapshotContent(
  native: unknown[],
  refs: Array<{ targetRemId: string; text: string }>,
): Array<Record<string, unknown>> | undefined {
  if (
    !native.some(
      (part) =>
        part &&
        typeof part === "object" &&
        (("u" in part && typeof part.u === "boolean") ||
          ("sup" in part && typeof part.sup === "boolean") ||
          ("sub" in part && typeof part.sub === "boolean") ||
          ("code" in part && typeof part.code === "boolean") ||
          ("workInProgressRem" in part && part.workInProgressRem === false) ||
          "qId" in part ||
          "tc" in part ||
          "h" in part),
    )
  )
    return undefined;
  if (native.length > 1000) throw Error("native rich text contains too many elements");
  let size = 0;
  const result = native.map((part): Record<string, unknown> => {
    if (typeof part === "string") {
      size += text.parse(part).length;
      return { text: part };
    }
    const run = marked.safeParse(part);
    if (run.success) {
      const p = run.data;
      size += p.text.length;
      if (p.sup && p.sub) throw Error("native rich text script marks are ambiguous");
      const content = {
        text: p.text,
        ...(p.b ? { bold: true } : {}),
        ...(p.l ? { italic: true } : {}),
        ...(p.u ? { underline: true } : {}),
        ...(p.sup ? { superscript: true } : {}),
        ...(p.sub ? { subscript: true } : {}),
        ...(p.q || p.code ? { code: true } : {}),
      };
      const url = p.iUrl ?? p.url;
      if (p.qId) {
        if (p.iUrl !== undefined || p.url !== undefined)
          throw Error("native rich text link is ambiguous");
        return { ...content, remLinkTargetId: p.qId };
      }
      if (!url) return content;
      const parsed = new URL(url);
      if (
        !/^(https?:|mailto:)/u.test(url) ||
        parsed.username ||
        parsed.password ||
        [...url].some((c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127 || c === "\\") ||
        (p.iUrl && p.url && p.iUrl !== p.url)
      )
        throw Error("native rich text link is unsupported");
      return { type: "link", url, children: [content] };
    }
    const equation = math.safeParse(part);
    if (equation.success) {
      size += equation.data.text.length;
      return {
        type: "math",
        tex: equation.data.text,
        display: equation.data.block ?? false,
        ...(equation.data.qId ? { remLinkTargetId: equation.data.qId } : {}),
      };
    }
    const ref = reference.safeParse(part);
    if (ref.success) {
      const matches = refs.filter((r) => r.targetRemId === ref.data._id);
      if (matches.length !== 1 || !matches[0]?.text || /\[\[|\]\]|\n/u.test(matches[0].text))
        throw Error("native rich text reference is unresolved");
      size += matches[0].text.length + 4;
      return { text: `[[${matches[0].text}]]` };
    }
    throw Error("native snapshot contains an unsupported rich-text element");
  });
  if (size > 12000) throw Error("native rich text exceeds supported size");
  return result;
}
