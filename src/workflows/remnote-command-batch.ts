import crypto from "node:crypto";
import { z } from "zod";
import { ensureStartedBucket } from "./remnote-command-sources.js";
import {
  acceptedCommand,
  acknowledgeStarted,
  allChildren,
  fingerprintTaskNodes,
  isCommandSeparator,
  losslessTitle,
  NUMBERED_MARKER,
  QUEUED_BUCKET,
  queuedCommandHead,
  type RemNode,
  type RemNoteReader,
  type TodoReceipt,
  type TodoTask,
} from "./remnote-todo.js";

const MemberSchema = z.object({
  trigger: z.enum(["pending", "queued"]).optional(),
  taskRemId: z.string().min(1),
  parentRemId: z.string().min(1),
  contextRemId: z.string().min(1),
  documentRemId: z.string().min(1),
  sourceDeliveryId: z.string().min(1),
  title: z.string(),
  prompt: z.string(),
  subtreeFingerprint: z.string(),
});
export const CommandBatchSchema = z
  .object({
    documentRemId: z.string().min(1),
    members: z.array(MemberSchema).min(1),
    contiguous: z.literal(true).optional(),
    renumber: z.array(
      z.object({
        remId: z.string().min(1),
        parentRemId: z.string().min(1),
        originalTitle: z.string(),
        title: z.string(),
        number: z.number().int().positive(),
      }),
    ),
    acknowledgedAt: z.string().optional(),
  })
  .superRefine((batch, ctx) => {
    if (
      batch.members.some((t) => t.documentRemId !== batch.documentRemId) ||
      new Set(batch.members.map((t) => t.taskRemId)).size !== batch.members.length
    )
      ctx.addIssue({
        code: "custom",
        message: "batch members must have distinct IDs in one Document",
      });
  });
export type CommandBatch = z.infer<typeof CommandBatchSchema>;

function sequence(title: string): number | undefined {
  const match = NUMBERED_MARKER.exec(title);
  if (!match) return undefined;
  const number = Number(match[2]);
  if (!Number.isSafeInteger(number)) throw new Error("maintenance sequence is too large");
  return number;
}

/** Unnumbered items win; otherwise only the smallest sequence is eligible this scan. */
export function maintenanceBatch(tasks: TodoTask[], contiguous = false): TodoTask | undefined {
  if (!tasks.length) return undefined;
  const documentRemId = tasks[0]?.documentRemId as string;
  if (tasks.some((t) => t.documentRemId !== documentRemId))
    throw new Error("cannot batch different Documents");
  const pending = tasks.filter((t) => t.trigger === "pending" || t.trigger === "queued");
  const unnumbered = tasks.filter((t) => sequence(t.title) === undefined);
  const first =
    pending.length || unnumbered.length
      ? undefined
      : Math.min(...tasks.map((t) => sequence(t.title) as number));
  const members = pending.length
    ? pending
    : unnumbered.length
      ? unnumbered
      : tasks.filter((t) => sequence(t.title) === first);
  const renumber =
    first === undefined
      ? []
      : tasks
          .filter((t) => (sequence(t.title) ?? 0) > first)
          .map((t) => ({
            remId: t.taskRemId,
            parentRemId: t.parentRemId as string,
            originalTitle: t.title,
            title: t.title.replace(
              NUMBERED_MARKER,
              (_token, prefix: string, number: string) => `${prefix}%${Number(number) - 1}`,
            ),
            number: (sequence(t.title) as number) - 1,
          }));
  const batch = CommandBatchSchema.parse({
    documentRemId,
    members,
    renumber,
    ...(contiguous ? { contiguous: true } : {}),
  });
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify([documentRemId, members.map((t) => t.taskRemId).sort()]))
    .digest("hex");
  return {
    ...(members[0] as TodoTask),
    sourceDeliveryId: `remnote-maintenance-batch:${digest}`,
    prompt: members.map((t) => t.prompt).join("\n\n"),
    commandBatch: batch,
    ...(members[0]?.developerInstructions
      ? { developerInstructions: members[0].developerInstructions }
      : {}),
  };
}

async function fingerprint(
  remnote: RemNoteReader,
  taskRemId: string,
  numbered = true,
): Promise<string> {
  const nodes = new Map<string, RemNode>();
  const visit = async (node: RemNode): Promise<void> => {
    if (nodes.has(node.remId)) throw new Error("cycle in batch member");
    nodes.set(node.remId, node);
    for (const child of await allChildren(remnote, node.remId))
      if (!child.parentRemId || child.parentRemId === node.remId) await visit(child);
  };
  await visit(await remnote.read(taskRemId));
  return fingerprintTaskNodes(nodes, taskRemId, undefined, numbered);
}

export async function verifyFrozenCommand(remnote: RemNoteReader, task: TodoTask): Promise<void> {
  const batch = task.commandBatch;
  if (task.trigger === "queued") {
    if (!task.parentRemId) throw new Error("排队命令缺少原节点");
    const parent = await remnote.read(task.parentRemId);
    if (
      parent.title.trim() !== QUEUED_BUCKET ||
      parent.parentRemId !== task.documentRemId ||
      (await queuedCommandHead(remnote, parent.remId))?.remId !== task.taskRemId
    )
      throw new Error("排队首项已变化，保留原回执等待核对");
  }
  if (batch?.contiguous) {
    const first = batch.members[0];
    if (!first) throw new Error("命令批次缺少原节点");
    const siblings = await allChildren(remnote, first.parentRemId);
    const start = siblings.findIndex((node) => node.remId === first.taskRemId);
    const before = siblings[start - 1];
    const after = siblings[start + batch.members.length];
    if (
      start < 0 ||
      !batch.members.every(
        (member, offset) => siblings[start + offset]?.remId === member.taskRemId,
      ) ||
      (before && !(await isCommandSeparator(remnote, before))) ||
      (after && !(await isCommandSeparator(remnote, after)))
    )
      throw new Error("待发送分组已变化，原回执保留，等待核对");
  }
  for (const member of task.commandBatch?.members ?? [task]) {
    const live = await remnote.read(member.taskRemId);
    if (
      live.parentRemId !== member.parentRemId ||
      live.title !== member.title ||
      !member.subtreeFingerprint ||
      (await fingerprint(remnote, member.taskRemId, Boolean(task.commandBatch))) !==
        member.subtreeFingerprint
    )
      throw new Error("命令内容或待发送位置已变化，原回执保留，等待核对");
  }
}

/** Idempotent recovery uses the immutable batch in the original delivery receipt. */
export async function acknowledgeBatch(
  remnote: RemNoteReader,
  batch: CommandBatch,
  receipt: TodoReceipt,
): Promise<void> {
  if (!acceptedCommand(receipt)) throw new Error("batch delivery is not accepted");
  if (batch.acknowledgedAt) return;
  const started = (await allChildren(remnote, batch.documentRemId)).find(
    (n) => n.title === "已开始",
  )?.remId;
  for (const member of batch.members) {
    const node = await remnote.read(member.taskRemId);
    if (node.parentRemId !== member.parentRemId && node.parentRemId !== started)
      throw new Error("batch member moved by user; no placement overwrite");
    if ((await fingerprint(remnote, member.taskRemId)) !== member.subtreeFingerprint)
      throw new Error("batch member changed after export; placement and numbering need review");
  }
  await ensureStartedBucket(remnote, batch.members[0] as TodoTask);
  for (const member of batch.members)
    if ((await acknowledgeStarted(remnote, member, receipt, true)) === "changed")
      throw new Error("batch member marker or location changed; no new dispatch");
  for (const member of batch.members)
    if ((await fingerprint(remnote, member.taskRemId)) !== member.subtreeFingerprint)
      throw new Error("batch member changed during placement; numbering needs review");
  for (const change of batch.renumber) {
    const current = await remnote.read(change.remId);
    if (current.parentRemId !== change.parentRemId)
      throw new Error("later sequence moved by user; no renumber overwrite");
    if (current.title === change.title) continue;
    if (current.title !== change.originalTitle)
      throw new Error("later sequence changed; no renumber overwrite");
    const writeTitle = losslessTitle(current).replace(
      NUMBERED_MARKER,
      (_token, prefix: string) => `${prefix}%${change.number}`,
    );
    await remnote.updateTitle(change.remId, writeTitle);
    const after = await remnote.read(change.remId);
    if (
      after.title !== change.title ||
      after.parentRemId !== current.parentRemId ||
      JSON.stringify(after.inlineRefs ?? []) !== JSON.stringify(current.inlineRefs ?? [])
    )
      throw new Error("sequence readback mismatch");
  }
}
