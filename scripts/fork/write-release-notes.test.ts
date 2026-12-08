import { expect, it } from "vite-plus/test";

import {
  buildForkReleaseNotes,
  forkHighlights,
  readUpstreamNotes,
  type UpstreamRelease,
} from "./write-release-notes.ts";

const change = (subject: string, number: number) =>
  `* ${subject} by @someone in https://github.com/pingdotgg/t3code/pull/${number}`;

const summarized: UpstreamRelease = {
  tag: "v0.1.16-nightly.20261208.5905",
  body: [
    "**v0.1.16-nightly.20261208.5905** · 3 changes from 2 contributors",
    "",
    "- **Thread groups (beta).** Group related threads in the sidebar.",
    "",
    "### Plus 2 more bug fixes.",
    "",
    "<details>",
    "<summary>Full changelog</summary>",
    "",
    "## What's Changed",
    change("feat(threads): group related threads", 1),
    change("fix(web): one", 2),
    change("fix(server): two", 3),
    "",
    "</details>",
  ].join("\n"),
};

const plain: UpstreamRelease = {
  tag: "v0.1.16-nightly.20261208.5901",
  body: [
    "## What's Changed",
    change("feat(server): show Input when a wait needs the user", 4),
    change("feat(mobile): only on phones", 5),
    change("fix(pi): a steer no longer folds the answer", 6),
    change("chore(deps): bump something", 7),
    "",
    "**Full Changelog**: https://github.com/pingdotgg/t3code/compare/a...b",
  ].join("\n"),
};

it("reuses upstream's summary and its count of folded fixes", () => {
  expect(readUpstreamNotes(summarized.body)).toEqual({
    highlights: ["- **Thread groups (beta).** Group related threads in the sidebar."],
    folded: 2,
    changes: [
      change("feat(threads): group related threads", 1),
      change("fix(web): one", 2),
      change("fix(server): two", 3),
    ],
  });
});

it("turns an unsummarized release's features into bullets and counts its fixes", () => {
  const notes = readUpstreamNotes(plain.body);
  expect(notes.highlights).toEqual(["- Show Input when a wait needs the user"]);
  expect(notes.folded).toBe(1);
  expect(notes.changes).toHaveLength(4);
});

it("keeps fork release plumbing and chores out of the highlights", () => {
  expect(
    forkHighlights([
      "fix(fork): build the fork mac release on Intel runners (#13)",
      "fix(server): runtimes no longer get the host's path (#12)",
      "feat: run agents inside a dev container (#11)",
      "chore: tidy (#10)",
      "ci(fork): retry (#9)",
    ]),
  ).toEqual([
    "- Runtimes no longer get the host's path (#12)",
    "- Run agents inside a dev container (#11)",
  ]);
});

it("leads with fork changes, then newer upstream notes, and folds every list", () => {
  const notes = buildForkReleaseNotes({
    version: "0.1.16-nightly.20261209.590504",
    sha: "abc123",
    upstreamTag: "v0.1.16-nightly.20261208.5905",
    previousTag: "v0.1.16-nightly.20261208.590503",
    forkSubjects: ["fix(server): runtimes no longer get the host's path (#12)"],
    upstreamReleases: [plain, summarized],
  });
  const [popover, rest] = notes.split("<details>");
  expect(popover).toBe(
    [
      "**v0.1.16-nightly.20261209.590504** · 8 changes, 1 from this fork",
      "",
      "- Runtimes no longer get the host's path (#12)",
      "- **Thread groups (beta).** Group related threads in the sidebar.",
      "- Show Input when a wait needs the user",
      "",
      "### Plus 3 more fixes and improvements.",
      "",
      "",
    ].join("\n"),
  );
  expect(rest!.indexOf("## This fork")).toBeLessThan(
    rest!.indexOf("## Upstream v0.1.16-nightly.20261208.5905"),
  );
  expect(rest!.indexOf("5905")).toBeLessThan(
    rest!.indexOf("## Upstream v0.1.16-nightly.20261208.5901"),
  );
  expect(
    notes.endsWith("Built from commit abc123.\nContains upstream v0.1.16-nightly.20261208.5905.\n"),
  ).toBe(true);
});

it("says so when a rebuild has nothing new", () => {
  const notes = buildForkReleaseNotes({
    version: "0.1.16-nightly.20261209.590505",
    sha: "abc123",
    upstreamTag: "v0.1.16-nightly.20261208.5905",
    previousTag: "v0.1.16-nightly.20261209.590504",
    forkSubjects: [],
    upstreamReleases: [],
  });
  expect(notes).toBe(
    [
      "**v0.1.16-nightly.20261209.590505** · 0 changes, 0 from this fork",
      "No changes since v0.1.16-nightly.20261209.590504.",
      "Built from commit abc123.\nContains upstream v0.1.16-nightly.20261208.5905.\n",
    ].join("\n\n"),
  );
});

it("links the oldest upstream lists instead when the body would pass GitHub's limit", () => {
  const huge = (tag: string, from: number): UpstreamRelease => ({
    tag,
    body: Array.from({ length: 700 }, (_, i) =>
      change(`fix(web): ${"x".repeat(80)}`, from + i),
    ).join("\n"),
  });
  const notes = buildForkReleaseNotes({
    version: "0.1.16-nightly.20261209.590504",
    sha: "abc123",
    upstreamTag: "v0.1.16-nightly.20261208.5905",
    previousTag: "",
    forkSubjects: [],
    upstreamReleases: [
      huge("v0.1.16-nightly.20261208.5905", 0),
      huge("v0.1.16-nightly.20261208.5901", 1000),
    ],
  });
  expect(notes.length).toBeLessThan(125_000);
  expect(notes).toContain(
    "## Upstream v0.1.16-nightly.20261208.5901\nhttps://github.com/pingdotgg/t3code/releases/tag/v0.1.16-nightly.20261208.5901",
  );
  expect(notes).toContain("## Upstream v0.1.16-nightly.20261208.5905\n* fix(web)");
});
