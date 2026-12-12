import { DEFAULT_SERVER_SETTINGS, ProjectId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  nextHostAccountChoices,
  projectHostAccountRows,
  projectSourceControlAccounts,
} from "./SourceControlAccountSettings.logic";

describe("nextHostAccountChoices", () => {
  it("pins an account, keeps other hosts, and drops a host back on the CLI defaults", () => {
    const other = { "ghe.acme.test": { enabled: false } };
    const pinned = nextHostAccountChoices(other, "github.com", { account: "work" });
    expect(pinned).toEqual({ ...other, "github.com": { enabled: true, account: "work" } });

    const disabled = nextHostAccountChoices(pinned, "github.com", { enabled: false });
    expect(disabled["github.com"]).toEqual({ enabled: false, account: "work" });

    expect(
      nextHostAccountChoices(disabled, "github.com", { enabled: true, account: null }),
    ).toEqual(other);
  });
});

describe("projectHostAccountRows", () => {
  const group = (host: string, selectable: string[], activeAccount: string | null) => ({
    host,
    activeAccount,
    selectable,
    broken: [],
    environmentVariable: null,
  });

  it("keeps saved hosts discovery dropped, flags stale logins and resolves the global label", () => {
    const rows = projectHostAccountRows(
      [
        group("github.com", ["personal", "work"], "personal"),
        group("ghe.acme.test", ["me"], "me"),
        group("empty.test", [], null),
      ],
      { "github.com": "gone", "Old.Example.test": "ghost" },
      {
        "github.com": { enabled: true, account: "work" },
        "ghe.acme.test": { enabled: true, account: "other" },
      },
    );

    expect(rows).toEqual([
      {
        host: "github.com",
        selectable: ["personal", "work"],
        saved: "gone",
        stale: true,
        globalAccount: "work",
      },
      { host: "ghe.acme.test", selectable: ["me"], saved: null, stale: false, globalAccount: "me" },
      {
        host: "old.example.test",
        selectable: [],
        saved: "ghost",
        stale: true,
        globalAccount: null,
      },
    ]);
  });

  it("never shows a global-only login as the project's login", () => {
    const projectId = ProjectId.make("project");
    const accounts = (overrides: typeof DEFAULT_SERVER_SETTINGS.projectSettingsOverrides) =>
      projectSourceControlAccounts(
        resolveProjectSettings(
          {
            ...DEFAULT_SERVER_SETTINGS,
            sourceControlAccounts: { "github.com": "global" },
            projectSettingsOverrides: overrides,
          },
          projectId,
        ),
      );

    expect(accounts({})).toEqual({});
    expect(
      projectHostAccountRows([group("github.com", ["global"], "global")], accounts({}), {}),
    ).toMatchObject([{ host: "github.com", saved: null }]);
    expect(accounts({ [projectId]: { sourceControlAccounts: { "github.com": "work" } } })).toEqual({
      "github.com": "work",
    });
  });
});
