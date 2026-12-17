// oxlint-disable effecttsgo/node-builtin-import -- builds temp attachment directories and backdates file mtimes synchronously around each case
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { extractedTextPath } from "./attachmentPaths.ts";
import {
  chatAttachmentStableKey,
  createAttachmentId,
  createDeterministicAttachmentId,
  planAttachmentClaim,
  parseThreadSegmentFromAttachmentId,
  removeDroppedCopies,
  sweepStaleDroppedCopies,
  sweepStalePendingAttachments,
  threadHtmlRenderAttachmentIds,
} from "./attachmentStore.ts";

describe("attachmentStore", () => {
  it("derives stable attachment ids for idempotent message retries", () => {
    const first = createDeterministicAttachmentId("thread-1", "message-1:0");
    const retry = createDeterministicAttachmentId("thread-1", "message-1:0");
    const next = createDeterministicAttachmentId("thread-1", "message-1:1");

    expect(first).toBe(retry);
    expect(next).not.toBe(first);
    expect(first && parseThreadSegmentFromAttachmentId(first)).toBe("thread-1");
  });

  it("gives a queued edit's new image its own id instead of an earlier image's", () => {
    const imageA = new Uint8Array([1, 2, 3]);
    const imageB = new Uint8Array([4, 5, 6]);
    const sent = createDeterministicAttachmentId(
      "thread-1",
      chatAttachmentStableKey("message-1", 0, imageA),
    );
    const retried = createDeterministicAttachmentId(
      "thread-1",
      chatAttachmentStableKey("message-1", 0, imageA),
    );
    const edited = createDeterministicAttachmentId(
      "thread-1",
      chatAttachmentStableKey("message-1", 0, imageB),
    );

    expect(retried).toBe(sent);
    expect(edited).not.toBe(sent);
  });

  it("rejects thread-owned attachments even when thread segments collide", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-attachment-ownership-"),
    );
    try {
      const attachmentId = "a-b-00000000-0000-4000-8000-000000000003";
      NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${attachmentId}.png`), "pixels");

      expect(planAttachmentClaim({ attachmentsDir, threadId: "a b", attachmentId })).toEqual({
        ok: false,
        reason: "attachment must be a pending upload",
      });
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });

  it("removes expired pending and partial files without touching thread attachments", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-attachment-sweep-"),
    );
    try {
      const now = 1_800_000_000_000;
      const oldTimeSeconds = (now - 2 * 24 * 60 * 60 * 1000) / 1000;
      const uuid = "00000000-0000-4000-8000-000000000002";
      const pendingPath = NodePath.join(attachmentsDir, `pending-${uuid}.png`);
      const pendingFilePath = NodePath.join(attachmentsDir, `pending-${uuid}-rtf.rtf`);
      const sidecarPath = extractedTextPath(pendingFilePath);
      const legacySidecarPath = `${pendingFilePath}.txt`;
      const threadPath = NodePath.join(attachmentsDir, `thread-1-${uuid}.png`);
      const partialPath = NodePath.join(attachmentsDir, `${uuid}.part`);
      for (const filePath of [
        pendingPath,
        pendingFilePath,
        sidecarPath,
        legacySidecarPath,
        threadPath,
        partialPath,
      ]) {
        NodeFS.writeFileSync(filePath, Buffer.from("pixels"));
        NodeFS.utimesSync(filePath, oldTimeSeconds, oldTimeSeconds);
      }

      expect(sweepStalePendingAttachments({ attachmentsDir, nowMs: now })).toEqual({ deleted: 5 });
      expect(NodeFS.existsSync(pendingPath)).toBe(false);
      expect(NodeFS.existsSync(pendingFilePath)).toBe(false);
      expect(NodeFS.existsSync(sidecarPath)).toBe(false);
      expect(NodeFS.existsSync(legacySidecarPath)).toBe(false);
      expect(NodeFS.existsSync(partialPath)).toBe(false);
      expect(NodeFS.existsSync(threadPath)).toBe(true);
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });
});

const DAY_MS = 24 * 60 * 60 * 1000;

function setMtime(path: string, mtimeMs: number): void {
  NodeFS.utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
}

describe("dropped copies", () => {
  it.effect("sweeps staged copies older than seven days and empty thread folders", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const attachmentsDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "t3code-dropped-sweep-"),
      );
      const threadA = NodePath.join(attachmentsDir, "dropped", "thread-a");
      const oldFolder = NodePath.join(threadA, "old-folder");
      const lockedFolders = [
        { path: NodePath.join(oldFolder, "read-only"), mode: 0o555 },
        { path: NodePath.join(oldFolder, "no-access"), mode: 0o000 },
      ];
      try {
        const now = 1_800_000_000_000;
        const threadB = NodePath.join(attachmentsDir, "dropped", "thread-b");
        const threadC = NodePath.join(attachmentsDir, "dropped", "thread-c");
        const oldFile = NodePath.join(threadA, "old.png");
        const freshFile = NodePath.join(threadA, "fresh.png");
        const threadBFile = NodePath.join(threadB, "old.png");
        const topLevelAttachment = NodePath.join(
          attachmentsDir,
          "thread-a-00000000-0000-4000-8000-000000000004.png",
        );
        NodeFS.mkdirSync(oldFolder, { recursive: true });
        NodeFS.mkdirSync(threadB, { recursive: true });
        NodeFS.mkdirSync(threadC, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(oldFolder, "child.png"), "pixels");
        for (const { path, mode } of lockedFolders) {
          NodeFS.mkdirSync(NodePath.join(path, "nested"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(path, "nested", "child.png"), "pixels");
          NodeFS.chmodSync(path, mode);
        }
        NodeFS.writeFileSync(oldFile, "pixels");
        NodeFS.writeFileSync(freshFile, "pixels");
        NodeFS.writeFileSync(threadBFile, "pixels");
        NodeFS.writeFileSync(topLevelAttachment, "pixels");
        setMtime(oldFile, now - 8 * DAY_MS);
        setMtime(oldFolder, now - 8 * DAY_MS);
        setMtime(freshFile, now - DAY_MS);
        setMtime(threadBFile, now - 8 * DAY_MS);
        setMtime(topLevelAttachment, now - 8 * DAY_MS);

        expect(yield* sweepStaleDroppedCopies(fileSystem, { attachmentsDir, nowMs: now })).toEqual(
          Option.some({ deleted: 3 }),
        );
        expect(NodeFS.existsSync(oldFile)).toBe(false);
        expect(NodeFS.existsSync(oldFolder)).toBe(false);
        expect(NodeFS.existsSync(freshFile)).toBe(true);
        expect(NodeFS.existsSync(threadA)).toBe(true);
        expect(NodeFS.existsSync(threadB)).toBe(false);
        expect(NodeFS.existsSync(threadC)).toBe(false);
        expect(NodeFS.existsSync(topLevelAttachment)).toBe(true);
      } finally {
        for (const { path } of lockedFolders) {
          if (NodeFS.existsSync(path)) NodeFS.chmodSync(path, 0o755);
        }
        NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("never follows links out of the attachments folder while sweeping", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-dropped-contain-"));
      try {
        const now = 1_800_000_000_000;
        const outsideKeep = NodePath.join(root, "outside", "keep.txt");
        const outsideThread = NodePath.join(root, "outside", "thread-x");
        const outsideOld = NodePath.join(outsideThread, "old");
        NodeFS.mkdirSync(outsideOld, { recursive: true });
        NodeFS.writeFileSync(outsideKeep, "keep");
        setMtime(outsideOld, now - 8 * DAY_MS);

        const attachmentsDir = NodePath.join(root, "attachments");
        const stagedFolder = NodePath.join(attachmentsDir, "dropped", "thread-a", "old-folder");
        NodeFS.mkdirSync(stagedFolder, { recursive: true });
        NodeFS.symlinkSync(outsideKeep, NodePath.join(stagedFolder, "link.txt"));
        setMtime(stagedFolder, now - 8 * DAY_MS);
        NodeFS.symlinkSync(outsideThread, NodePath.join(attachmentsDir, "dropped", "thread-link"));

        const linkedRootDir = NodePath.join(root, "attachments-linked");
        NodeFS.mkdirSync(linkedRootDir);
        NodeFS.symlinkSync(NodePath.join(root, "outside"), NodePath.join(linkedRootDir, "dropped"));

        expect(yield* sweepStaleDroppedCopies(fileSystem, { attachmentsDir, nowMs: now })).toEqual(
          Option.some({ deleted: 1 }),
        );
        expect(
          yield* sweepStaleDroppedCopies(fileSystem, { attachmentsDir: linkedRootDir, nowMs: now }),
        ).toEqual(Option.some({ deleted: 0 }));
        expect(NodeFS.existsSync(outsideKeep)).toBe(true);
        expect(NodeFS.existsSync(outsideOld)).toBe(true);
        expect(NodeFS.existsSync(outsideThread)).toBe(true);
        expect(NodeFS.existsSync(stagedFolder)).toBe(false);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("removes one thread's staged copies and leaves other threads alone", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const attachmentsDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "t3code-dropped-remove-"),
      );
      try {
        const threadA = NodePath.join(attachmentsDir, "dropped", "thread-a");
        const threadBFile = NodePath.join(attachmentsDir, "dropped", "thread-b", "file.txt");
        NodeFS.mkdirSync(NodePath.join(threadA, "nested"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(threadA, "nested", "file.txt"), "a");
        NodeFS.mkdirSync(NodePath.dirname(threadBFile), { recursive: true });
        NodeFS.writeFileSync(threadBFile, "b");

        yield* removeDroppedCopies(fileSystem, { attachmentsDir, threadId: "thread-a" });
        expect(NodeFS.existsSync(threadA)).toBe(false);
        expect(NodeFS.existsSync(threadBFile)).toBe(true);

        yield* removeDroppedCopies(fileSystem, { attachmentsDir, threadId: "thread-a" });
        yield* removeDroppedCopies(fileSystem, { attachmentsDir, threadId: "thread-missing" });
      } finally {
        NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps files reached through a symlinked dropped folder", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-dropped-link-"));
      try {
        const attachmentsDir = NodePath.join(root, "attachments");
        const outsideFile = NodePath.join(root, "outside", "thread-a", "file.txt");
        NodeFS.mkdirSync(NodePath.dirname(outsideFile), { recursive: true });
        NodeFS.writeFileSync(outsideFile, "keep");
        NodeFS.mkdirSync(attachmentsDir);
        NodeFS.symlinkSync(
          NodePath.join(root, "outside"),
          NodePath.join(attachmentsDir, "dropped"),
        );

        yield* removeDroppedCopies(fileSystem, { attachmentsDir, threadId: "thread-a" });
        expect(NodeFS.existsSync(outsideFile)).toBe(true);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("threadHtmlRenderAttachmentIds", () => {
  it("returns pages this thread published and skips other threads' and failed calls", () => {
    const own = createAttachmentId("thread-a", "html")!;
    const other = createAttachmentId("thread-b", "html")!;
    const render = (attachmentId: string, extra = {}) => ({
      toolName: "mcp__t3-code__html_render",
      output: [
        {
          type: "text",
          text: JSON.stringify({ htmlRender: { attachmentId, title: "x", height: 300 }, ...extra }),
        },
      ],
    });
    expect(
      threadHtmlRenderAttachmentIds("thread-a", [
        render(own),
        render(other),
        render(createAttachmentId("thread-a", "html")!, { isError: true }),
        { toolName: "mcp__t3-code__html_preview", output: render(own).output },
      ]),
    ).toEqual([own]);
  });
});
