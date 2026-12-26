import fs from "node:fs";
import path from "node:path";
import type { ArticleSource } from "./remnote-zhihu.js";

export interface DraftTimeConfig {
  columnDocumentRemIds: string[];
  recordingManifestsDirectory?: string | undefined;
}

export interface DraftTimeEvidence {
  remId: string;
  timestamp: number;
  recordingId?: string;
}

export interface AutomaticDraftTime {
  sourceId: string;
  date: string;
  evidence: DraftTimeEvidence[];
}

interface RecordingEvidence {
  recordingId: string;
  rootId: string;
  timestamp: number;
  content: string;
}

function normalized(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

// A substantial literal overlap survives punctuation, formatting and local ASR errors.
// Short titles and isolated common phrases cannot establish recording provenance.
function overlaps(text: string, recording: string): boolean {
  const chars = [...text];
  if (chars.length < 24) return false;
  if (recording.includes(text)) return true;
  for (let start = 0; start + 24 <= chars.length; start += 6) {
    if (recording.includes(chars.slice(start, start + 24).join(""))) return true;
  }
  return false;
}

function validTime(timestamp: unknown, now: Date): timestamp is number {
  return (
    typeof timestamp === "number" &&
    Number.isSafeInteger(timestamp) &&
    timestamp >= Date.UTC(2000, 0, 1) &&
    timestamp <= now.getTime()
  );
}

function processingTime(value: unknown): number {
  return typeof value === "string" && /(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
    ? Date.parse(value)
    : Number.NaN;
}

// AsyncWorkflow's manifest is the durable link from the verified Rem to its recording.
// Read the existing segment text as additional evidence when blocks were combined or moved.
export function readRecordingEvidence(directory: string): RecordingEvidence[] {
  const result: RecordingEvidence[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/u.test(entry.name)) continue;
    try {
      const raw = JSON.parse(
        fs.readFileSync(path.join(directory, entry.name, "manifest.json"), "utf8"),
      );
      if (raw.recording_id !== entry.name || raw.schema_version !== 1) continue;
      for (const [key, unknownEffect] of Object.entries(raw.effects ?? {})) {
        const effect = unknownEffect as Record<string, unknown>;
        if (
          effect.status !== "verified" ||
          typeof effect.root_id !== "string" ||
          effect.backend !== "independent-remnote-plugin"
        )
          continue;
        const segments = Array.isArray(raw.segments) ? raw.segments : [];
        const segment = segments.find((value: { key?: unknown }) => value.key === key);
        const content = [segment?.markdown, segment?.content_text, segment?.raw_text]
          .filter((value): value is string => typeof value === "string")
          .map(normalized)
          .join("\n");
        const asrTime = processingTime(raw.asr?.finished_at);
        const timestamp = Number.isFinite(asrTime) ? asrTime : processingTime(effect.verified_at);
        result.push({ recordingId: entry.name, rootId: effect.root_id, timestamp, content });
      }
    } catch {
      // A missing/incomplete recording receipt is not timestamp evidence.
    }
  }
  return result;
}

export function inDraftTimeScope(source: ArticleSource, config: DraftTimeConfig): boolean {
  const targets = new Set(config.columnDocumentRemIds);
  return (
    targets.has(source.parentRemId) ||
    targets.has(source.columnParent?.documentRemId ?? "") ||
    Boolean(source.columnTargets?.some((column) => targets.has(column.documentRemId))) ||
    Boolean(source.nodes[0]?.tags?.some((tag) => targets.has(tag.tagRemId)))
  );
}

export function automaticDraftTime(
  source: ArticleSource,
  recordings: RecordingEvidence[],
  now: Date,
): AutomaticDraftTime | undefined {
  const evidence: DraftTimeEvidence[] = [];
  for (const node of source.nodes) {
    if (node.nestedDocumentRef) continue;
    const text = normalized(node.text);
    if (!text) continue;
    if (validTime(node.createdAt, now))
      evidence.push({ remId: node.remId, timestamp: node.createdAt });
    for (const recording of recordings) {
      if (
        validTime(recording.timestamp, now) &&
        (recording.rootId === node.remId || overlaps(text, recording.content))
      ) {
        evidence.push({
          remId: node.remId,
          timestamp: recording.timestamp,
          recordingId: recording.recordingId,
        });
      }
    }
  }
  if (!evidence.length) return;
  const latest = evidence.reduce((time, item) => Math.max(time, item.timestamp), 0);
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
      .formatToParts(latest)
      .map((part) => [part.type, part.value]),
  );
  return {
    sourceId: source.remId,
    date: `${parts.year}.${parts.month}.${parts.day} ${parts.hour}:${parts.minute}`,
    evidence,
  };
}
