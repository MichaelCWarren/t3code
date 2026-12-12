import { useAtomValue } from "@effect/atom-react";
import { readHostCredentialSettings } from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentId } from "@t3tools/contracts";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { RedactedLogin } from "./SourceControlAccountSettings";
import {
  groupHostAccounts,
  projectHostAccountRows,
  projectSourceControlAccounts,
} from "./SourceControlAccountSettings.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useUpdateScopedSettings } from "./useScopedSettings";

/** Sentinel select value for "inherit the global host choice"; logins never contain spaces. */
const GLOBAL_CHOICE = "global choice";
const PROVIDER_LABEL = "GitHub";

export function ProjectSourceControlAccountRows() {
  const { scope, target } = useSettingsScope();
  if (
    (scope.kind !== "project" && scope.kind !== "checkout") ||
    scope.environmentIds.length !== 1 ||
    target === undefined ||
    target === null
  ) {
    return null;
  }
  return <SupportedProjectAccountRows environmentId={target.environmentId} />;
}

function useProjectSourceControlAccountsSupported(environmentId: EnvironmentId): boolean {
  return useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.projectSourceControlAccounts === true,
  );
}

function SupportedProjectAccountRows({ environmentId }: { readonly environmentId: EnvironmentId }) {
  return useProjectSourceControlAccountsSupported(environmentId) ? (
    <ProjectAccountRows environmentId={environmentId} />
  ) : null;
}

function ProjectAccountRows({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { target, targets } = useSettingsScope();
  const updateSettings = useUpdateScopedSettings();
  const [revealed, setRevealed] = useState(false);
  const globalHosts = useEnvironmentSettings(
    environmentId,
    (settings) => readHostCredentialSettings(settings, "github").hosts,
  );
  const discovery = useEnvironmentQuery(
    sourceControlEnvironment.discovery({ environmentId, input: {} }),
    useMessages(),
  );
  const provider = discovery.data?.sourceControlProviders.find((item) => item.kind === "github");
  if (target === undefined || target === null || provider?.status !== "available") return null;

  const rows = projectHostAccountRows(
    groupHostAccounts(provider.auth.accounts ?? []),
    projectSourceControlAccounts(target),
    globalHosts,
  );

  const save = (host: string, login: string | null) =>
    updateSettings(
      { sourceControlAccounts: login === null ? {} : { [host]: login } },
      { accountHost: host },
    );

  return rows.map((row, index) => {
    const mixed =
      new Set(targets.map((entry) => projectSourceControlAccounts(entry)[row.host])).size > 1;
    const globalLabel = row.globalAccount ? (
      <T>
        Global choice (<RedactedLogin revealed={revealed} account={row.globalAccount} />)
      </T>
    ) : (
      <T>Global choice</T>
    );
    return (
      <SettingsRow
        key={row.host}
        serverScoped
        settingKeys={["sourceControlAccounts"]}
        settingField={row.host}
        accountsRevealed={revealed}
        mixed={mixed}
        {...(index === 0 ? searchableSetting("project-source-control-account") : {})}
        title={gt`GitHub account`}
        description={
          <T>
            The <Var>{PROVIDER_LABEL}</Var> login this project uses on <Var>{row.host}</Var>. It
            goes ahead of a saved token, the app sign-in and <Var>GH_TOKEN</Var>.
          </T>
        }
        status={
          row.stale ? (
            <span className="mt-0.5 flex items-center gap-2 text-xs text-warning">
              <T>
                This login is not signed in to <Var>gh</Var> on this machine, so{" "}
                <Var>{PROVIDER_LABEL}</Var> requests for this project fail until it is signed in or
                another is picked.
              </T>
              <Button size="xs" variant="outline" onClick={() => save(row.host, null)}>
                <T>Use global choice</T>
              </Button>
            </span>
          ) : null
        }
        onResetOverride={() => save(row.host, null)}
        control={
          <div className="flex items-center gap-1">
            <Button
              size="icon-xs"
              variant="ghost-muted"
              onClick={() => setRevealed((current) => !current)}
              aria-label={
                revealed
                  ? gt`Hide ${{ label: PROVIDER_LABEL }} accounts`
                  : gt`Reveal ${{ label: PROVIDER_LABEL }} accounts`
              }
              aria-pressed={revealed}
            >
              {revealed ? <EyeOffIcon /> : <EyeIcon />}
            </Button>
            <Select
              value={mixed ? null : (row.saved ?? GLOBAL_CHOICE)}
              onValueChange={(value) => {
                if (typeof value === "string")
                  save(row.host, value === GLOBAL_CHOICE ? null : value);
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={gt`${{ label: PROVIDER_LABEL }} account for ${{ host: row.host }}`}
              >
                <SelectValue>
                  {(value: string | null) =>
                    value === null ? (
                      gt({ context: "values differ across targets" })`Mixed`
                    ) : value === GLOBAL_CHOICE ? (
                      <span className="flex min-w-0 items-center gap-1">{globalLabel}</span>
                    ) : (
                      <RedactedLogin revealed={revealed} account={value} />
                    )
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value={GLOBAL_CHOICE}>
                  <span className="flex min-w-0 items-center gap-1">{globalLabel}</span>
                </SelectItem>
                {(row.stale && row.saved !== null
                  ? [...row.selectable, row.saved]
                  : row.selectable
                ).map((account, accountIndex) => (
                  <SelectItem key={account} value={account}>
                    <RedactedLogin
                      revealed={revealed}
                      account={account}
                      label={gt`Account ${{ number: accountIndex + 1 }}`}
                    />
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        }
      />
    );
  });
}
