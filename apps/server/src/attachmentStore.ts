// oxlint-disable effecttsgo/node-builtin-import -- attachment ids and lookups are synchronous helpers: sha256 and randomUUID ids plus existsSync probes
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";

import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  htmlRenderFromToolItem,
  mcpAppFromToolItem,
  previewRecordingIdFromToolItem,
} from "@t3tools/shared/toolOutput";

import {
  attachmentStoragePaths,
  normalizeAttachmentRelativePath,
  resolveAttachmentRelativePath,
} from "./attachmentPaths.ts";
import { inferImageExtension, SAFE_IMAGE_FILE_EXTENSIONS } from "./imageMime.ts";

const ATTACHMENT_FILENAME_EXTENSIONS = [...SAFE_IMAGE_FILE_EXTENSIONS, ".bin"];
export const ATTACHMENT_ID_THREAD_SEGMENT_MAX_CHARS = 80;
const ATTACHMENT_ID_THREAD_SEGMENT_PATTERN = "[a-z0-9_]+(?:-[a-z0-9_]+)*";
const ATTACHMENT_ID_UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ATTACHMENT_ID_FILE_EXTENSION_PATTERN = "[a-z0-9]{1,10}";
const ATTACHMENT_ID_PATTERN = new RegExp(
  `^(${ATTACHMENT_ID_THREAD_SEGMENT_PATTERN})-(${ATTACHMENT_ID_UUID_PATTERN})(?:-(${ATTACHMENT_ID_FILE_EXTENSION_PATTERN}))?$`,
  "i",
);

const THREAD_UUID_PATTERN = new RegExp(`^${ATTACHMENT_ID_UUID_PATTERN}$`);

export const PENDING_ATTACHMENT_THREAD_SEGMENT = "pending";
const PENDING_ATTACHMENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DROPPED_COPIES_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PARTIAL_UPLOAD_MAX_AGE_MS = 60 * 60 * 1000;
const DROPPED_COPIES_DIR = "dropped";

export function toSafeThreadAttachmentSegment(threadId: string): string | null {
  const segment = threadId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gi, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, ATTACHMENT_ID_THREAD_SEGMENT_MAX_CHARS)
    .replace(/[-_]+$/g, "");
  if (segment.length === 0) {
    return null;
  }
  return segment === PENDING_ATTACHMENT_THREAD_SEGMENT ? "_pending" : segment;
}

// shortcut: thread ids differing only by case, punctuation or past 80 chars share a staging folder and are deleted together, move to a hashed segment if thread ids stop being UUID-style.
export function droppedCopiesThreadDir(input: {
  readonly attachmentsDir: string;
  readonly threadId: string;
}): string | null {
  const segment = toSafeThreadAttachmentSegment(input.threadId);
  return segment === null
    ? null
    : resolveAttachmentRelativePath({
        attachmentsDir: input.attachmentsDir,
        relativePath: `${DROPPED_COPIES_DIR}/${segment}`,
      });
}

export function attachmentFileExtension(fileName: string): string {
  const extension = NodePath.extname(fileName).toLowerCase();
  // .part is reserved for pending uploads; the stale-upload sweep would delete stored files.
  if (extension === ".part" || !/^\.[a-z0-9]{1,10}$/.test(extension)) {
    return ".bin";
  }
  return extension;
}

function attachmentIdExtensionSuffix(extension: string | undefined): string {
  if (!extension) {
    return "";
  }
  const normalized = extension.replace(/^\./, "").toLowerCase();
  return new RegExp(`^${ATTACHMENT_ID_FILE_EXTENSION_PATTERN}$`).test(normalized)
    ? `-${normalized}`
    : "-bin";
}

export function createPendingAttachmentId(extension?: string): string {
  return `${PENDING_ATTACHMENT_THREAD_SEGMENT}-${NodeCrypto.randomUUID()}${attachmentIdExtensionSuffix(extension)}`;
}

export function parseAttachmentUuid(attachmentId: string): string | null {
  const normalizedId = normalizeAttachmentRelativePath(attachmentId);
  if (!normalizedId || normalizedId.includes("/") || normalizedId.includes(".")) {
    return null;
  }
  return normalizedId.match(ATTACHMENT_ID_PATTERN)?.[2]?.toLowerCase() ?? null;
}

export function parseAttachmentFileExtension(attachmentId: string): string | null {
  const normalizedId = normalizeAttachmentRelativePath(attachmentId);
  if (!normalizedId || normalizedId.includes("/") || normalizedId.includes(".")) {
    return null;
  }
  return normalizedId.match(ATTACHMENT_ID_PATTERN)?.[3]?.toLowerCase() ?? null;
}

export function createAttachmentId(threadId: string, extension?: string): string | null {
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  if (!threadSegment) {
    return null;
  }
  return `${threadSegment}-${NodeCrypto.randomUUID()}${attachmentIdExtensionSuffix(extension)}`;
}

export function createDeterministicAttachmentId(
  threadId: string,
  stableKey: string,
): string | null {
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  if (!threadSegment) return null;
  const hash = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([threadId, stableKey]))
    .digest("hex")
    .slice(0, 32);
  const uuid = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20)}`;
  return `${threadSegment}-${uuid}`;
}

/** Retries keep ids; changed bytes must get new ids because clients cache images by id. */
export function chatAttachmentStableKey(
  messageId: string,
  index: number,
  bytes: Uint8Array,
): string {
  const digest = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  return `${messageId}:${index}:${digest}`;
}

export function parseThreadSegmentFromAttachmentId(attachmentId: string): string | null {
  const normalizedId = normalizeAttachmentRelativePath(attachmentId);
  if (!normalizedId || normalizedId.includes("/") || normalizedId.includes(".")) {
    return null;
  }
  const match = normalizedId.match(ATTACHMENT_ID_PATTERN);
  if (!match) {
    return null;
  }
  return match[1]?.toLowerCase() ?? null;
}

/** Whether the path leads to a file attached to this thread, or to the text taken from one. */
export const canReadThreadAttachment = (
  fileSystem: FileSystem.FileSystem,
  attachmentsDir: string,
) =>
  Effect.fn("canReadThreadAttachment")(
    function* (threadId: string, attachmentPath: string) {
      const file = yield* fileSystem.realPath(attachmentPath);
      return (
        NodePath.dirname(file) === (yield* fileSystem.realPath(attachmentsDir)) &&
        // Names hold a cleaned id. No other id the apps or server create is cleaned into a plain UUID.
        THREAD_UUID_PATTERN.test(threadId) &&
        parseThreadSegmentFromAttachmentId(NodePath.basename(file).split(".", 1)[0] ?? "") ===
          threadId
      );
    },
    Effect.orElseSucceed(() => false),
  );

/** Only this thread's ids qualify, preserving source pages when deleting a fork. */
export function threadHtmlRenderAttachmentIds(
  threadId: string,
  items: Iterable<{ readonly toolName: string | null | undefined; readonly output?: unknown }>,
) {
  const segment = toSafeThreadAttachmentSegment(threadId);
  if (segment === null) return [];
  return Array.from(items).flatMap((item) => {
    const attachmentId =
      htmlRenderFromToolItem(item)?.attachmentId ??
      mcpAppFromToolItem(item)?.attachmentId ??
      previewRecordingIdFromToolItem(item);
    return attachmentId !== undefined &&
      parseThreadSegmentFromAttachmentId(attachmentId) === segment
      ? [attachmentId]
      : [];
  });
}

export function attachmentRelativePath(attachment: ChatAttachment): string | null {
  switch (attachment.type) {
    case "image": {
      const extension = inferImageExtension({
        mimeType: attachment.mimeType,
        fileName: attachment.name,
      });
      return `${attachment.id}${extension}`;
    }
    case "file":
      return `${attachment.id}${attachmentFileExtension(attachment.name)}`;
    default:
      return null;
  }
}

export function resolveAttachmentPath(input: {
  readonly attachmentsDir: string;
  readonly attachment: ChatAttachment;
}): string | null {
  const relativePath = attachmentRelativePath(input.attachment);
  if (!relativePath) {
    return null;
  }
  return resolveAttachmentRelativePath({
    attachmentsDir: input.attachmentsDir,
    relativePath,
  });
}

export const removeAttachmentFiles = Effect.fn("AttachmentStore.removeAttachmentFiles")(function (
  fileSystem: FileSystem.FileSystem,
  path: string,
) {
  return Effect.forEach(
    attachmentStoragePaths(path),
    (stored) => fileSystem.remove(stored, { force: true }),
    { discard: true },
  );
});

// The realPath guard stops a symlink the runtime planted in the mounted attachments dir from pointing removal outside it.
export const removeDroppedCopies = Effect.fn("AttachmentStore.removeDroppedCopies")(function* (
  fileSystem: FileSystem.FileSystem,
  input: { readonly attachmentsDir: string; readonly threadId: string },
) {
  const threadDir = droppedCopiesThreadDir(input);
  if (threadDir === null || !(yield* fileSystem.exists(threadDir))) {
    return;
  }
  const realRoot = yield* fileSystem.realPath(input.attachmentsDir);
  const expectedThreadDir = NodePath.join(
    realRoot,
    DROPPED_COPIES_DIR,
    NodePath.basename(threadDir),
  );
  if ((yield* fileSystem.realPath(threadDir)) !== expectedThreadDir) {
    yield* Effect.logWarning("Skipped removing dropped copies outside the attachments folder.", {
      threadDir,
    });
    return;
  }
  yield* removeStagedTree(fileSystem, threadDir);
});

// Anything can leave part of a copy read-only after staging: `copy` keeps source modes, and agents and runtimes write into it.
export const removeStagedTree = Effect.fn("AttachmentStore.removeStagedTree")(function* (
  fileSystem: FileSystem.FileSystem,
  root: string,
) {
  yield* addOwnerAccessToFolders(fileSystem, root).pipe(Effect.ignore);
  yield* fileSystem.remove(root, { recursive: true, force: true });
});

const addOwnerAccessToFolders = Effect.fn("AttachmentStore.addOwnerAccessToFolders")(function* (
  fileSystem: FileSystem.FileSystem,
  path: string,
): Effect.fn.Return<void, PlatformError.PlatformError> {
  const info = yield* fileSystem.lstat(path);
  if (info.type !== "Directory") return;
  yield* fileSystem.chmod(path, info.mode | 0o700);
  for (const entry of yield* fileSystem.readDirectoryEntries(path)) {
    if (entry.type === "Directory") {
      yield* addOwnerAccessToFolders(fileSystem, NodePath.join(path, entry.name)).pipe(
        Effect.ignore,
      );
    }
  }
});

export function resolveAttachmentPathById(input: {
  readonly attachmentsDir: string;
  readonly attachmentId: string;
}): string | null {
  const normalizedId = normalizeAttachmentRelativePath(input.attachmentId);
  if (!normalizedId || normalizedId.includes("/") || normalizedId.includes(".")) {
    return null;
  }
  const fileExtension = parseAttachmentFileExtension(normalizedId);
  if (fileExtension) {
    const filePath = resolveAttachmentRelativePath({
      attachmentsDir: input.attachmentsDir,
      relativePath: `${normalizedId}.${fileExtension.toLowerCase()}`,
    });
    return filePath && NodeFS.existsSync(filePath) ? filePath : null;
  }
  for (const extension of ATTACHMENT_FILENAME_EXTENSIONS) {
    const maybePath = resolveAttachmentRelativePath({
      attachmentsDir: input.attachmentsDir,
      relativePath: `${normalizedId}${extension}`,
    });
    if (maybePath && NodeFS.existsSync(maybePath)) {
      return maybePath;
    }
  }
  return null;
}

export type AttachmentClaimPlan =
  | {
      readonly ok: true;
      readonly finalId: string;
      readonly currentPath: string;
      readonly finalPath: string;
    }
  | { readonly ok: false; readonly reason: string };

export function planAttachmentClaim(input: {
  readonly attachmentsDir: string;
  readonly threadId: string;
  readonly attachmentId: string;
}): AttachmentClaimPlan {
  const uuid = parseAttachmentUuid(input.attachmentId);
  const requestedSegment = parseThreadSegmentFromAttachmentId(input.attachmentId);
  if (!uuid || !requestedSegment) {
    return { ok: false, reason: "invalid attachment id" };
  }

  if (!toSafeThreadAttachmentSegment(input.threadId)) {
    return { ok: false, reason: "invalid thread id" };
  }
  if (requestedSegment !== PENDING_ATTACHMENT_THREAD_SEGMENT) {
    return { ok: false, reason: "attachment must be a pending upload" };
  }

  const currentPath = resolveAttachmentPathById({
    attachmentsDir: input.attachmentsDir,
    attachmentId: input.attachmentId,
  });
  if (!currentPath) {
    return { ok: false, reason: "attachment not found (removed or expired)" };
  }
  const fileExtension = parseAttachmentFileExtension(input.attachmentId) ?? undefined;
  const finalId = createAttachmentId(input.threadId, fileExtension);
  if (!finalId) {
    return { ok: false, reason: "failed to create attachment id" };
  }

  const expectedFinalPath = resolveAttachmentRelativePath({
    attachmentsDir: input.attachmentsDir,
    relativePath: `${finalId}${NodePath.extname(currentPath)}`,
  });
  if (!expectedFinalPath) {
    return { ok: false, reason: "failed to resolve attachment path" };
  }
  return {
    ok: true,
    finalId,
    currentPath,
    finalPath: expectedFinalPath,
  };
}

export function sweepStalePendingAttachments(input: {
  readonly attachmentsDir: string;
  readonly nowMs: number;
}): { readonly deleted: number } {
  let entries: string[];
  try {
    entries = NodeFS.readdirSync(input.attachmentsDir);
  } catch {
    return { deleted: 0 };
  }

  let deleted = 0;
  for (const entry of entries) {
    const isPartial = entry.endsWith(".part");
    if (!isPartial) {
      const attachmentId = parseAttachmentIdFromRelativePath(
        entry.endsWith(".txt") && entry.slice(0, -4).includes(".") ? entry.slice(0, -4) : entry,
      );
      if (
        !attachmentId ||
        parseThreadSegmentFromAttachmentId(attachmentId) !== PENDING_ATTACHMENT_THREAD_SEGMENT
      ) {
        continue;
      }
    }

    const resolved = resolveAttachmentRelativePath({
      attachmentsDir: input.attachmentsDir,
      relativePath: entry,
    });
    if (!resolved) {
      continue;
    }
    try {
      const maxAgeMs = isPartial ? PARTIAL_UPLOAD_MAX_AGE_MS : PENDING_ATTACHMENT_MAX_AGE_MS;
      if (input.nowMs - NodeFS.statSync(resolved).mtimeMs > maxAgeMs) {
        NodeFS.unlinkSync(resolved);
        deleted += 1;
      }
    } catch {
      continue;
    }
  }

  return { deleted };
}

// Startup and every drop that tries a copy both start a sweep; a second one at once only repeats the work.
const droppedCopiesSweep = Semaphore.makeUnsafe(1);

// Symlinks are never followed: entries are typed by lstat and removal unlinks a link itself, so a planted link cannot reach outside the root.
export const sweepStaleDroppedCopies = Effect.fn("AttachmentStore.sweepStaleDroppedCopies")(
  function* (
    fileSystem: FileSystem.FileSystem,
    input: { readonly attachmentsDir: string; readonly nowMs: number },
  ) {
    const root = NodePath.join(input.attachmentsDir, DROPPED_COPIES_DIR);
    const rootIsFolder = yield* fileSystem.lstat(root).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );
    const segments = rootIsFolder
      ? yield* fileSystem.readDirectoryEntries(root).pipe(Effect.orElseSucceed(() => []))
      : [];

    let deleted = 0;
    for (const segment of segments) {
      if (segment.type !== "Directory") continue;
      const threadDir = NodePath.join(root, segment.name);
      for (const entry of yield* fileSystem
        .readDirectory(threadDir)
        .pipe(Effect.orElseSucceed(() => []))) {
        const entryPath = NodePath.join(threadDir, entry);
        const removed = yield* fileSystem.lstat(entryPath).pipe(
          Effect.flatMap((info) =>
            Option.exists(
              info.mtime,
              (mtime) => input.nowMs - mtime.getTime() > DROPPED_COPIES_MAX_AGE_MS,
            )
              ? removeStagedTree(fileSystem, entryPath).pipe(Effect.as(true))
              : Effect.succeed(false),
          ),
          Effect.orElseSucceed(() => false),
        );
        if (removed) deleted += 1;
      }
      // A folder that still holds copies fails as not empty and stays.
      yield* fileSystem.remove(threadDir).pipe(Effect.ignore);
    }
    if (deleted > 0) {
      yield* Effect.logInfo("Removed expired dropped copies.", { deleted });
    }
    return { deleted };
  },
  droppedCopiesSweep.withPermitsIfAvailable(1),
);

function parseAttachmentIdFromRelativePath(relativePath: string): string | null {
  const normalized = normalizeAttachmentRelativePath(relativePath);
  if (!normalized || normalized.includes("/")) {
    return null;
  }
  const extensionIndex = normalized.lastIndexOf(".");
  if (extensionIndex <= 0) {
    return null;
  }
  const id = normalized.slice(0, extensionIndex);
  return id.length > 0 && !id.includes(".") ? id : null;
}
