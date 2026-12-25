#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { isReleaseNoteCommit } from "../generate-release-notes.ts";
import { isNewer, parseNightlyTag } from "./select-upstream-tag.ts";

const UPSTREAM_REPOSITORY = "pingdotgg/t3code";
const FULL_CHANGELOG = /<details>\s*<summary>\s*Full changelog\s*<\/summary>/i;
const CHANGE_LINE = /^\* (.+?) by @\S+ in https:\/\/\S+$/;
const PLUS_FOOTER = /^### Plus (\d+) more /;
const CONVENTIONAL_PREFIX = /^([a-z]+)(?:\(([^)]*)\))?!?:\s*/i;
// GitHub rejects release bodies over 125,000 characters.
const BODY_LIMIT = 120_000;
const FORK_ONLY_SCOPES = new Set(["fork", "ci"]);
const SKIP_CI = /\s*\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]/gi;

export interface UpstreamRelease {
  readonly tag: string;
  readonly body: string;
}

interface UpstreamNotes {
  readonly highlights: ReadonlyArray<string>;
  readonly folded: number;
  readonly changes: ReadonlyArray<string>;
}

const asCommit = (subject: string) => ({ subject, authorName: "" });

function typeOf(subject: string) {
  const match = CONVENTIONAL_PREFIX.exec(subject);
  return { type: match?.[1]?.toLowerCase(), scopes: match?.[2]?.split(",").map((s) => s.trim()) };
}

function bulletOf(subject: string): string {
  const text = subject.replace(CONVENTIONAL_PREFIX, "");
  return `- ${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/** Upstream's own summary when it has one, otherwise its feature list with fixes counted. */
export function readUpstreamNotes(body: string): UpstreamNotes {
  const cut = body.search(FULL_CHANGELOG);
  const lines = body.split(/\r?\n/).map((line) => line.trim());
  const changes = lines.filter((line) => CHANGE_LINE.test(line));
  if (cut >= 0) {
    const summary = body
      .slice(0, cut)
      .split(/\r?\n/)
      .map((line) => line.trim());
    return {
      highlights: summary.filter((line) => line.startsWith("- ")),
      folded: summary.reduce((sum, line) => sum + Number(PLUS_FOOTER.exec(line)?.[1] ?? 0), 0),
      changes,
    };
  }
  const highlights: string[] = [];
  let folded = 0;
  for (const line of changes) {
    const subject = CHANGE_LINE.exec(line)![1]!;
    if (!isReleaseNoteCommit(asCommit(subject))) continue;
    const { type } = typeOf(subject);
    if (type === "feat") highlights.push(bulletOf(subject));
    if (type === "fix" || type === "perf") folded += 1;
  }
  return { highlights, folded, changes };
}

/** Fork commits users would notice; release plumbing and chores stay in the full list only. */
export function forkHighlights(subjects: ReadonlyArray<string>): ReadonlyArray<string> {
  return subjects.flatMap((subject) => {
    const { type, scopes } = typeOf(subject);
    if (type !== "feat" && type !== "fix" && type !== "perf") return [];
    if (scopes?.some((scope) => FORK_ONLY_SCOPES.has(scope.toLowerCase()))) return [];
    return isReleaseNoteCommit(asCommit(subject)) ? [bulletOf(subject)] : [];
  });
}

function newestFirst(releases: ReadonlyArray<UpstreamRelease>) {
  return releases.toSorted((a, b) => {
    const left = parseNightlyTag(a.tag);
    const right = parseNightlyTag(b.tag);
    if (!left || !right) return 0;
    return isNewer(left, right) ? -1 : isNewer(right, left) ? 1 : 0;
  });
}

/** Matches upstream's layout, which the update popover reads up to the folded full changelog. */
export function buildForkReleaseNotes(input: {
  readonly version: string;
  readonly sha: string;
  readonly upstreamTag: string;
  readonly previousTag: string;
  readonly forkSubjects: ReadonlyArray<string>;
  readonly upstreamReleases: ReadonlyArray<UpstreamRelease>;
}): string {
  const upstream = newestFirst(input.upstreamReleases).map((release) => ({
    ...release,
    notes: readUpstreamNotes(release.body),
  }));
  const upstreamChanges = upstream.reduce((sum, release) => sum + release.notes.changes.length, 0);
  const changes = input.forkSubjects.length + upstreamChanges;
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  const header = `**v${input.version}** · ${plural(changes, "change")}, ${input.forkSubjects.length} from this fork`;

  const highlights = [
    ...forkHighlights(input.forkSubjects),
    ...upstream.flatMap((release) => release.notes.highlights),
  ];
  const folded = upstream.reduce((sum, release) => sum + release.notes.folded, 0);
  const summary =
    changes === 0
      ? `No changes since ${input.previousTag || "the previous fork release"}.`
      : [
          highlights.join("\n"),
          folded > 0
            ? `### Plus ${folded} more ${folded === 1 ? "fix" : "fixes and improvements"}.`
            : "",
        ]
          .filter(Boolean)
          .join("\n\n");

  const forkSection =
    input.forkSubjects.length > 0
      ? [`## This fork`, ...input.forkSubjects.map((subject) => `* ${subject}`)].join("\n")
      : "";
  const upstreamSections = upstream.map(({ tag, notes }) =>
    [`## Upstream ${tag}`, ...notes.changes].join("\n"),
  );
  const footer = `Built from commit ${input.sha}.\nContains upstream ${input.upstreamTag}.`;
  const assemble = (sections: ReadonlyArray<string>) => {
    const fullList = [forkSection, ...sections].filter(Boolean).join("\n\n");
    const details = fullList
      ? `<details>\n<summary>Full changelog</summary>\n\n${fullList}\n\n</details>`
      : "";
    return [header, summary, details, footer].filter(Boolean).join("\n\n") + "\n";
  };

  // Oldest upstream lists give way to a link first; the popover never reads them.
  const sections = [...upstreamSections];
  let body = assemble(sections);
  for (let index = sections.length - 1; body.length > BODY_LIMIT && index >= 0; index--) {
    const { tag } = upstream[index]!;
    sections[index] =
      `## Upstream ${tag}\nhttps://github.com/${UPSTREAM_REPOSITORY}/releases/tag/${tag}`;
    body = assemble(sections);
  }
  return body;
}

const readLines = Effect.fn("writeReleaseNotes.readLines")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(path);
  return contents
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
});

const readUpstreamRelease = Effect.fn("writeReleaseNotes.readUpstreamRelease")(function* (
  tag: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // The spawner ignores exit codes, so a tag with no release reads as an empty body.
  const body = yield* spawner.string(
    ChildProcess.make("gh", [
      "api",
      `repos/${UPSTREAM_REPOSITORY}/releases/tags/${tag}`,
      "--jq",
      ".body",
    ]),
  );
  if (body.trim() === "") {
    yield* Effect.logWarning(`no upstream release body for ${tag}`);
    return [];
  }
  return [{ tag, body }];
});

const command = Command.make(
  "write-release-notes",
  {
    version: Flag.String("version").pipe(Flag.withDescription("Fork version being released.")),
    sha: Flag.String("sha").pipe(Flag.withDescription("Commit being released.")),
    upstreamTag: Flag.String("upstream-tag").pipe(
      Flag.withDescription("Newest upstream tag the commit contains."),
    ),
    previousTag: Flag.String("previous-tag").pipe(
      Flag.withDescription("Newest fork release before this one; empty for the first."),
      Flag.withDefault(""),
    ),
    forkCommitsFile: Flag.String("fork-commits-file").pipe(
      Flag.withDescription("Fork commit subjects since the previous release, one per line."),
    ),
    upstreamTagsFile: Flag.String("upstream-tags-file").pipe(
      Flag.withDescription("Upstream tags new since the previous release, one per line."),
    ),
    output: Flag.String("output").pipe(Flag.withDescription("File to write the notes to.")),
  },
  (options) =>
    Effect.gen(function* () {
      const forkSubjects = (yield* readLines(options.forkCommitsFile)).map((subject) =>
        subject.replace(SKIP_CI, ""),
      );
      const tags = (yield* readLines(options.upstreamTagsFile)).filter((tag) =>
        parseNightlyTag(tag),
      );
      const upstreamReleases = (yield* Effect.forEach(tags, readUpstreamRelease, {
        concurrency: 4,
      })).flat();
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        options.output,
        buildForkReleaseNotes({ ...options, forkSubjects, upstreamReleases }),
      );
    }),
).pipe(Command.withDescription("Write fork release notes from upstream's notes and fork commits."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
