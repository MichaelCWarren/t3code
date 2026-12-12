import {
  SourceControlProviderKind,
  type PullRequestListEntry,
  type PullRequestListResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_PR_LIST_CONTROLS, filterPullRequestList } from "./pullRequestList.ts";

function entry(
  number: number,
  author: string,
  patch: Partial<PullRequestListEntry> = {},
): PullRequestListEntry {
  return {
    number,
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    repository: "org/repo",
    projectId: "project" as PullRequestListEntry["projectId"],
    projectTitle: "Project",
    title: `Change ${number}`,
    url: `https://github.com/org/repo/pull/${number}`,
    author: { login: author, name: null, avatarUrl: null },
    headBranch: `branch-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "unknown",
    additions: 0,
    deletions: 0,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: `2026-10-${String(number).padStart(2, "0")}T00:00:00Z`,
    observedAt: 1,
    viewerReviewRequested: false,
    labels: [],
    ...patch,
  };
}

const viewers: PullRequestListResult["viewers"] = { "github.com": "me" };

const rows = [
  entry(1, "work-user", { viewerAuthored: true }),
  entry(2, "me", { viewerAuthored: false }),
  entry(3, "me"),
];

describe("filterPullRequestList viewer flag", () => {
  it("reads viewerAuthored for the authored involvement, falling back when absent", () => {
    expect(
      filterPullRequestList(
        rows,
        { ...DEFAULT_PR_LIST_CONTROLS, involvement: "authored" },
        viewers,
        "",
        new Set(),
      )
        .map((row) => row.number)
        .toSorted(),
    ).toEqual([1, 3]);
  });

  it("reads viewerAuthored for author:@me, falling back when absent", () => {
    expect(
      filterPullRequestList(rows, DEFAULT_PR_LIST_CONTROLS, viewers, "author:@me", new Set())
        .map((row) => row.number)
        .toSorted(),
    ).toEqual([1, 3]);
  });
});
