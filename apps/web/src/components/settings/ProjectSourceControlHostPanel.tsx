import {
  readHostCredentialSettings,
  sourceControlClients,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
} from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import type { SourceControlProviderDiscoveryItem } from "@t3tools/contracts/sourceControl";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { RedactedLogin } from "./SourceControlAccountSettings";
import {
  groupHostAccounts,
  ownsLoginHost,
  projectHostAccountRows,
  projectSourceControlAccounts,
  type ProjectHostAccountRow,
} from "@t3tools/client-runtime/source-control-accounts";
import { SourceControlHostSettingsForm } from "./SourceControlHostSettings";
import { SourceControlTokenForm } from "./SourceControlTokenSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import { useUpdateScopedSettings } from "./useScopedSettings";

/** Sentinel select value for "inherit the environment's choice"; logins never contain spaces. */
const ENVIRONMENT_CHOICE = "environment choice";

/** What one project has set for a host, read from its own override rather than the merged view. */
export function useProjectSourceControlHost(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  definition: SourceControlDefinition,
  item: SourceControlProviderDiscoveryItem,
) {
  const { target } = useSettingsScope();
  const own = useEnvironmentSettings(
    environmentId,
    (settings) =>
      settings.projectSettingsOverrides[projectId]?.sourceControlHosts?.[definition.kind],
  );
  const globalHosts = useEnvironmentSettings(
    environmentId,
    (settings) => readHostCredentialSettings(settings, definition.kind).hosts,
  );
  const loginRows =
    definition.credentials === undefined || target === undefined || target === null
      ? []
      : projectHostAccountRows(
          groupHostAccounts(item.auth.accounts ?? []),
          projectSourceControlAccounts(target),
          globalHosts,
          (host) => ownsLoginHost(sourceControlClients.definitions, definition.kind, host),
        );
  const pickedLogins = loginRows.flatMap((row) => (row.saved === null ? [] : [row.host]));
  return {
    own,
    loginRows,
    pickedLogins,
    overridden: own !== undefined || pickedLogins.length > 0,
  };
}

/** A host's settings for the selected project, kept apart from the environment's. */
export function ProjectSourceControlHostPanel({
  environmentId,
  projectId,
  definition,
  item,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly definition: SourceControlDefinition & {
    readonly settings: NonNullable<SourceControlDefinition["settings"]>;
  };
  readonly item: SourceControlProviderDiscoveryItem;
  readonly onSaved: () => void;
}) {
  const updateSettings = useUpdateScopedSettings();
  const { own, loginRows, pickedLogins, overridden } = useProjectSourceControlHost(
    environmentId,
    projectId,
    definition,
    item,
  );
  const { credentials } = definition;
  const patchOwn = (fields: Record<string, unknown>) =>
    updateSettings({ sourceControlHosts: { [definition.kind]: fields } }, { onSaved });
  const resetToEnvironment = () =>
    updateSettings(
      {
        sourceControlHosts: {
          [definition.kind]: Object.fromEntries(Object.keys(own ?? {}).map((key) => [key, null])),
        },
        sourceControlAccounts: {},
      },
      { accountHost: pickedLogins, onSaved },
    );

  return (
    <div className="grid gap-6">
      <div className="flex items-center justify-between gap-3">
        <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground">
          {overridden ? (
            <T>
              This project uses its own <Var>{definition.label}</Var> settings. Hosts and fields it
              leaves unset use the environment&apos;s.
            </T>
          ) : (
            <T>
              This project uses the environment&apos;s <Var>{definition.label}</Var> settings.
              Anything set here applies to this project only.
            </T>
          )}
        </p>
        {overridden ? (
          <Button size="xs" variant="outline" className="shrink-0" onClick={resetToEnvironment}>
            <T>Use environment settings</T>
          </Button>
        ) : null}
      </div>
      {credentials ? (
        <>
          {loginRows.length > 0 ? (
            <ProjectLoginRows
              definition={definition}
              credentials={credentials}
              rows={loginRows}
              save={(host, login) =>
                updateSettings(
                  { sourceControlAccounts: login === null ? {} : { [host]: login } },
                  { accountHost: host, onSaved },
                )
              }
            />
          ) : null}
          <SourceControlTokenForm
            environmentId={environmentId}
            definition={definition}
            credentials={credentials}
            tokens={(own?.tokens ?? {}) as Readonly<Record<string, SettingsSecretValue>>}
            save={async (host, token) => {
              patchOwn({ tokens: { [host]: token } });
              return true;
            }}
            forProject
          />
          {credentials.appSignIn && item.appSignIn === true ? (
            <p className="text-xs text-muted-foreground">
              <T>
                The <Var>{credentials.appSignIn.appName}</Var> sign-in belongs to the environment
                and is shared by every project. A login or token set here goes ahead of it.
              </T>
            </p>
          ) : null}
        </>
      ) : (
        <SourceControlHostSettingsForm
          environmentId={environmentId}
          definition={definition}
          saved={own}
          save={async (fields) => patchOwn(fields)}
          cleared={null}
          idPrefix={`source-control-${definition.kind}-project-${environmentId}`}
        />
      )}
    </div>
  );
}

function ProjectLoginRows({
  definition,
  credentials,
  rows,
  save,
}: {
  readonly definition: SourceControlDefinition;
  readonly credentials: SourceControlHostCredentials;
  readonly rows: ReadonlyArray<ProjectHostAccountRow>;
  readonly save: (host: string, login: string | null) => void;
}) {
  const gt = useGT();
  const [revealed, setRevealed] = useState(false);
  const { label } = definition;
  const { cliName } = credentials;
  return (
    <div className="grid gap-4">
      <div className="flex items-center justify-between gap-3">
        <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground">
          <T>
            The{" "}
            <code className="rounded bg-muted px-1 py-px text-2xs">
              <Var>{cliName}</Var>
            </code>{" "}
            login this project uses on each host. It goes ahead of a saved token, the app sign-in
            and{" "}
            <code className="rounded bg-muted px-1 py-px text-2xs">
              <Var>{credentials.tokenEnvVar}</Var>
            </code>
            .
          </T>
        </p>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          onClick={() => setRevealed((current) => !current)}
          aria-label={revealed ? gt`Hide ${{ label }} accounts` : gt`Reveal ${{ label }} accounts`}
          aria-pressed={revealed}
        >
          {revealed ? <EyeOffIcon /> : <EyeIcon />}
        </Button>
      </div>
      {rows.map((row) => {
        const environmentLabel = row.globalAccount ? (
          <T>
            Environment&apos;s choice (
            <RedactedLogin revealed={revealed} account={row.globalAccount} />)
          </T>
        ) : (
          <T>Environment&apos;s choice</T>
        );
        return (
          <div key={row.host} className="grid gap-2">
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium text-foreground">{row.host}</span>
              <div className="w-64 max-w-full">
                <Select
                  value={row.saved ?? ENVIRONMENT_CHOICE}
                  onValueChange={(value) => {
                    if (typeof value === "string")
                      save(row.host, value === ENVIRONMENT_CHOICE ? null : value);
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    aria-label={gt`${{ label }} account for ${{ host: row.host }}`}
                  >
                    <SelectValue>
                      {(value: string) =>
                        value === ENVIRONMENT_CHOICE ? (
                          <span className="flex min-w-0 items-center gap-1">
                            {environmentLabel}
                          </span>
                        ) : (
                          <RedactedLogin revealed={revealed} account={value} />
                        )
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    <SelectItem value={ENVIRONMENT_CHOICE}>
                      <span className="flex min-w-0 items-center gap-1">{environmentLabel}</span>
                    </SelectItem>
                    {(row.stale && row.saved !== null
                      ? [...row.selectable, row.saved]
                      : row.selectable
                    ).map((account, index) => (
                      <SelectItem key={account} value={account}>
                        <RedactedLogin
                          revealed={revealed}
                          account={account}
                          label={gt`Account ${{ number: index + 1 }}`}
                        />
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            </div>
            {row.stale ? (
              <div className="flex items-center justify-between gap-3">
                <p className="text-xs text-warning">
                  <T>
                    This login is not signed in to <Var>{cliName}</Var> on this server, so{" "}
                    <Var>{label}</Var> requests for this project fail until it is signed in or
                    another is picked.
                  </T>
                </p>
                <Button size="xs" variant="outline" onClick={() => save(row.host, null)}>
                  <T>Use environment&apos;s choice</T>
                </Button>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
