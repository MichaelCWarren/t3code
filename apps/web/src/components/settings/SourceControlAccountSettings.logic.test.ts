import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  emptyHostAccountGroup,
  newOverrideAccount,
  nextAccountRules,
  nextHostAccountChoices,
  ownsLoginHost,
  projectHostAccountRows,
  projectSourceControlAccounts,
  withSavedRuleHosts,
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

describe("ownsLoginHost", () => {
  it("gives a public host to its forge and any other host to GitHub", () => {
    const definitions = [
      { kind: "github", publicHost: "github.com" },
      { kind: "tanstack-source", publicHost: "source.tanstack.com" },
      { kind: "gitlab", publicHost: "gitlab.com" },
    ];
    expect(ownsLoginHost(definitions, "tanstack-source", "source.tanstack.com")).toBe(true);
    expect(ownsLoginHost(definitions, "github", "source.tanstack.com")).toBe(false);
    expect(ownsLoginHost(definitions, "github", "ghe.corp")).toBe(true);
    expect(ownsLoginHost(definitions, "tanstack-source", "ghe.corp")).toBe(false);
  });
});

describe("account rules", () => {
  it("keeps owner and repository rules through a host change, and drops the host once all go", () => {
    const owners = nextAccountRules(undefined, "Acme", "work");
    const repositories = nextAccountRules(undefined, "Acme/Handbook", "docs");
    const ruled = nextHostAccountChoices(
      nextHostAccountChoices({}, "github.com", { owners }),
      "github.com",
      { repositories },
    );
    const pinned = nextHostAccountChoices(ruled, "github.com", { account: "personal" });
    expect(pinned).toEqual({
      "github.com": {
        enabled: true,
        account: "personal",
        owners: { acme: "work" },
        repositories: { "acme/handbook": "docs" },
      },
    });

    const cleared = nextHostAccountChoices(pinned, "github.com", {
      account: null,
      owners: nextAccountRules(owners, "acme", null),
      repositories: nextAccountRules(repositories, "acme/handbook", null),
    });
    expect(cleared).toEqual({});
  });

  it("starts a new override on a login other than the one it reads as now", () => {
    const group = {
      ...emptyHostAccountGroup("github.com"),
      activeAccount: "personal",
      selectable: ["personal", "work"],
    };
    const choice = { enabled: true, owners: { acme: "work" } };
    expect(newOverrideAccount(group, choice, "owner", "other")).toBe("work");
    expect(newOverrideAccount(group, choice, "repository", "acme/web")).toBe("personal");
  });
});

describe("withSavedRuleHosts", () => {
  it("keeps a host gh no longer lists while it has rules, so they can be cleared", () => {
    const discovered = [{ ...emptyHostAccountGroup("github.com"), selectable: ["personal"] }];
    expect(
      withSavedRuleHosts(discovered, {
        "github.com": { enabled: true, owners: { acme: "work" } },
        "ghe.acme.test": { enabled: true, repositories: { "acme/web": "work" } },
        "ghe.other.test": { enabled: true, account: "pinned" },
      }).map((group) => group.host),
    ).toEqual(["github.com", "ghe.acme.test"]);
  });
});
