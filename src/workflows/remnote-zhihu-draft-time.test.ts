import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type ArticleReader,
  type ArticleSource,
  type ArticleState,
  applyAutomaticDraftDate,
} from "./remnote-zhihu.js";
import {
  automaticDraftTime,
  inDraftTimeScope,
  readRecordingEvidence,
} from "./remnote-zhihu-draft-time.js";

const now = new Date("2026-12-26T12:00:00Z");
const config = { columnDocumentRemIds: ["column"] };
function fixture(): ArticleSource {
  return {
    remId: "root",
    parentRemId: "column",
    fingerprint: "original",
    nodes: [
      {
        remId: "root",
        depth: 0,
        title: "A title",
        text: "A title",
        createdAt: Date.parse("2026-12-25T09:10:00Z"),
      },
      {
        remId: "block",
        depth: 1,
        title: "A meaningful and independent original paragraph",
        text: "A meaningful and independent original paragraph",
        createdAt: Date.parse("2026-12-25T10:33:45Z"),
      },
      { remId: "empty", depth: 1, title: "", text: "", createdAt: now.getTime() },
      { remId: "missing", depth: 1, title: "No match", text: "No match" },
    ],
  };
}

describe("automatic initial draft time", () => {
  it("recognizes the configured direct parent and external exact tag", () => {
    const source = fixture();
    expect(inDraftTimeScope(source, config)).toBe(true);
    source.parentRemId = "elsewhere";
    expect(inDraftTimeScope(source, config)).toBe(false);
    source.nodes = source.nodes.map((node) =>
      node.depth === 0
        ? { ...node, tags: [{ tagRemId: "column", name: "changed display title" }] }
        : node,
    );
    expect(inDraftTimeScope(source, config)).toBe(true);
  });

  it("takes the latest supported timestamp and tolerates missing blocks", () => {
    const source = fixture();
    source.nodes.push({
      remId: "nested",
      depth: 1,
      title: "Separate nested article",
      text: "Separate nested article",
      nestedDocumentRef: true,
      createdAt: now.getTime(),
    });
    const recording = {
      recordingId: "recording",
      rootId: "other",
      timestamp: Date.parse("2026-12-25T16:01:02Z"),
      content: "ameaningfulandindependentoriginalparagraph",
    };
    expect(automaticDraftTime(source, [recording], now)?.date).toBe("2026.12.26 00:01");
    expect(automaticDraftTime(source, [{ ...recording, content: "nomatch" }], now)?.date).toBe(
      "2026.12.25 18:33",
    );
    expect(
      automaticDraftTime(
        { ...source, nodes: source.nodes.filter((node) => node.remId === "missing") },
        [],
        now,
      ),
    ).toBeUndefined();
  });

  it("reads verified recording receipts and freezes the date after preview", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "draft-time-"));
    const id = "a".repeat(64);
    try {
      fs.mkdirSync(path.join(directory, id));
      fs.writeFileSync(
        path.join(directory, id, "manifest.json"),
        JSON.stringify({
          schema_version: 1,
          recording_id: id,
          asr: { finished_at: "2026-12-25T16:01:02Z" },
          effects: {
            matched: {
              backend: "independent-remnote-plugin",
              status: "verified",
              root_id: "block",
            },
            pending: { status: "outcome_unknown", root_id: "root" },
          },
          segments: [
            { key: "matched", markdown: "A meaningful and independent original paragraph" },
          ],
        }),
      );
      expect(readRecordingEvidence(directory)).toHaveLength(1);
      const reader = {
        automaticDraftTime: { ...config, recordingManifestsDirectory: directory },
      } as ArticleReader;
      const state: ArticleState = { receipts: [] };
      const preview = fixture();
      applyAutomaticDraftDate(reader, preview, state, now);
      expect(preview.draftCompletedOn).toBe("2026.12.26 00:01");
      expect(state.automaticDraftTimes).toBeUndefined();
      applyAutomaticDraftDate(reader, fixture(), state, now, () => {});
      expect(state.automaticDraftTimes?.[0]?.evidence.some((e) => e.recordingId === id)).toBe(true);
      const updated = fixture();
      updated.nodes = updated.nodes.map((node) =>
        node.remId === "block" ? { ...node, createdAt: now.getTime() } : node,
      );
      applyAutomaticDraftDate(reader, updated, state, now, () => {});
      expect(updated.draftCompletedOn).toBe(preview.draftCompletedOn);
      expect(state.automaticDraftTimes).toHaveLength(1);
    } finally {
      fs.unlinkSync(path.join(directory, id, "manifest.json"));
      fs.rmdirSync(path.join(directory, id));
      fs.rmdirSync(directory);
    }
  });
});
