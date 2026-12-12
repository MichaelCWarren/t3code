import type { SourceControlProviderAuth } from "@t3tools/contracts";
import type { HostCredentialSettings } from "@t3tools/client-runtime/source-control-clients";

import type { ScopedSettingsTarget } from "./scopedSettings";

export type DiscoveredAccount = NonNullable<SourceControlProviderAuth["accounts"]>[number];

export interface HostAccountGroup {
  readonly host: string;
  readonly activeAccount: string | null;
  readonly selectable: ReadonlyArray<string>;
  readonly broken: ReadonlyArray<DiscoveredAccount>;
  readonly environmentVariable: string | null;
}

export function groupHostAccounts(
  accounts: ReadonlyArray<DiscoveredAccount>,
): ReadonlyArray<HostAccountGroup> {
  const hosts = [...new Set(accounts.map((entry) => entry.host))];
  return hosts.map((host) => {
    const entries = accounts.filter((entry) => entry.host === host);
    const stored = entries.filter((entry) => entry.environmentVariable === undefined);
    const selectable = stored.filter((entry) => entry.authenticated);
    return {
      host,
      activeAccount: (selectable.find((entry) => entry.active) ?? selectable[0])?.account ?? null,
      selectable: selectable.map((entry) => entry.account),
      broken: stored.filter((entry) => !entry.authenticated),
      environmentVariable:
        entries.find((entry) => entry.environmentVariable)?.environmentVariable ?? null,
    };
  });
}

export function nextHostAccountChoices(
  current: HostCredentialSettings["hosts"],
  host: string,
  change: { readonly enabled?: boolean; readonly account?: string | null },
): HostCredentialSettings["hosts"] {
  const previous = current[host];
  const enabled = change.enabled ?? previous?.enabled ?? true;
  const account = change.account === undefined ? previous?.account : (change.account ?? undefined);
  const { [host]: _replaced, ...rest } = current;
  if (enabled && account === undefined) return rest;
  return { ...rest, [host]: { enabled, ...(account === undefined ? {} : { account }) } };
}

/** A project's own logins: the server ignores the global `sourceControlAccounts` key, so it is never read. */
export function projectSourceControlAccounts(
  target: Pick<ScopedSettingsTarget, "settings" | "sources">,
): Readonly<Record<string, string>> {
  return target.sources.sourceControlAccounts === "project"
    ? (target.settings.sourceControlAccounts ?? {})
    : {};
}

export interface ProjectHostAccountRow {
  readonly host: string;
  readonly selectable: ReadonlyArray<string>;
  readonly saved: string | null;
  readonly stale: boolean;
  readonly globalAccount: string | null;
}

/** Hosts a project can pick a login for: discovered ones with a login, then saved ones discovery no longer lists. */
export function projectHostAccountRows(
  groups: ReadonlyArray<HostAccountGroup>,
  saved: Readonly<Record<string, string>>,
  globalHosts: HostCredentialSettings["hosts"],
): ReadonlyArray<ProjectHostAccountRow> {
  const savedByHost = new Map(
    Object.entries(saved).map(([host, login]) => [host.toLowerCase(), login]),
  );
  const discovered = groups
    .map((group) => ({ ...group, host: group.host.toLowerCase() }))
    .filter((group) => group.selectable.length > 0);
  const hosts = [
    ...discovered.map((group) => group.host),
    ...[...savedByHost.keys()].filter((host) => !discovered.some((group) => group.host === host)),
  ];
  return hosts.map((host) => {
    const group = discovered.find((entry) => entry.host === host);
    const selectable = group?.selectable ?? [];
    const login = savedByHost.get(host) ?? null;
    const pin = globalHosts[host]?.account;
    return {
      host,
      selectable,
      saved: login,
      stale: login !== null && !selectable.includes(login),
      globalAccount:
        pin !== undefined && selectable.includes(pin) ? pin : (group?.activeAccount ?? null),
    };
  });
}
