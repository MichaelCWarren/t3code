import {
  isSecretReference,
  type EnvironmentId,
  type SecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import {
  readHostCredentialSettings,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
} from "@t3tools/client-runtime/source-control-clients";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";

const hasToken = (token: SettingsSecretValue | undefined) =>
  typeof token === "string" ? token.length > 0 : token !== undefined;

export function SourceControlTokenSettings({
  environmentId,
  definition,
  credentials,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly definition: SourceControlDefinition;
  readonly credentials: SourceControlHostCredentials;
  readonly onSaved: () => void;
}) {
  const { tokens } = useEnvironmentSettings(environmentId, (settings) =>
    readHostCredentialSettings(settings, definition.kind),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `save ${definition.label} token`,
  });
  const save = async (target: string, token: SettingsSecretValue | null) => {
    const result = await updateSettings({
      environmentId,
      // Send the whole map; other tokens' redaction markers preserve their values.
      input: {
        patch: {
          sourceControlHosts: {
            [definition.kind]: { tokens: { ...tokens, [target]: token ?? "" } },
          },
        },
      },
    });
    if (result._tag !== "Success") return false;
    onSaved();
    return true;
  };
  return (
    <SourceControlTokenForm
      environmentId={environmentId}
      definition={definition}
      credentials={credentials}
      tokens={tokens}
      save={save}
      forProject={false}
    />
  );
}

/** `forProject` edits a project's own tokens, used for it in place of the environment's. */
export function SourceControlTokenForm({
  environmentId,
  definition,
  credentials,
  tokens,
  save: persist,
  forProject,
}: {
  readonly environmentId: EnvironmentId;
  readonly definition: SourceControlDefinition;
  readonly credentials: SourceControlHostCredentials;
  readonly tokens: Readonly<Record<string, SettingsSecretValue>>;
  readonly save: (host: string, token: SettingsSecretValue | null) => Promise<boolean>;
  readonly forProject: boolean;
}) {
  const gt = useGT();
  // Translates the GitHub definition's English `tokenAccess`.
  const tokenAccess =
    definition.kind === "github"
      ? gt`read and write access to pull requests and contents`
      : credentials.tokenAccess;
  const defaultHost = definition.publicHost ?? "";
  const [host, setHost] = useState(defaultHost);
  const secretSources = useSecretSources(environmentId);
  const [pending, setPending] = useState<{
    readonly key: string;
    readonly draft: string | SecretReference;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const normalizedHost = host.trim().toLowerCase();
  const savedToken = tokens[normalizedHost];
  const isSaved = hasToken(savedToken);
  const savedHosts = Object.entries(tokens)
    .filter(([, value]) => hasToken(value))
    .map(([saved]) => saved);
  const sourceKey = JSON.stringify([normalizedHost, savedToken ?? ""]);
  const draft =
    pending?.key === sourceKey ? pending.draft : isSecretReference(savedToken) ? savedToken : "";
  const submission = typeof draft === "string" ? draft.trim() : draft;
  const idSuffix = `${forProject ? "project-" : ""}${environmentId}`;

  const save = async (target: string, token: SettingsSecretValue | null) => {
    setSaving(true);
    const saved = await persist(target, token);
    setSaving(false);
    if (saved) setPending(null);
  };

  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (normalizedHost && submission !== "") void save(normalizedHost, submission);
      }}
    >
      {/* Locked while saving: a successful save clears the draft, which would drop edits made mid-request. */}
      <fieldset disabled={saving} className="contents">
        <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground">
          {forProject ? (
            <T>
              A token saved here is used for this project in place of the environment&apos;s token
              for that host, and before{" "}
              <code className="rounded bg-muted px-1 py-px text-2xs">
                <Var>{credentials.tokenEnvVar}</Var>
              </code>{" "}
              and the{" "}
              <code className="rounded bg-muted px-1 py-px text-2xs">
                <Var>{credentials.cliName}</Var>
              </code>{" "}
              login. Give it <Var>{tokenAccess}</Var>.
            </T>
          ) : (
            <T>
              A token saved here is used before{" "}
              <code className="rounded bg-muted px-1 py-px text-2xs">
                <Var>{credentials.tokenEnvVar}</Var>
              </code>{" "}
              and the{" "}
              <code className="rounded bg-muted px-1 py-px text-2xs">
                <Var>{credentials.cliName}</Var>
              </code>{" "}
              login, so <Var>{definition.label}</Var> works without the{" "}
              <Var>{credentials.cliLabel}</Var>. Give it <Var>{tokenAccess}</Var>.
            </T>
          )}{" "}
          {normalizedHost || defaultHost ? (
            <InlineButton
              render={
                <a
                  href={credentials.newTokenUrl(normalizedHost || defaultHost)}
                  target="_blank"
                  rel="noreferrer noopener"
                />
              }
            >
              <T>Create a token</T>
              <ExternalLinkIcon aria-hidden className="size-3" />
            </InlineButton>
          ) : null}
        </p>
        <div className="grid gap-3 sm:grid-cols-[12rem_1fr]">
          <div className="grid gap-1.5">
            <Label htmlFor={`${definition.kind}-token-host-${idSuffix}`}>
              <T>Host</T>
            </Label>
            <Input
<<<<<<< HEAD
              id={`${definition.kind}-token-host-${idSuffix}`}
=======
              dir="ltr"
              id={`${definition.kind}-token-host-${environmentId}`}
>>>>>>> refs/upstream-tags/v0.1.18-nightly.20261222.6627^{commit}
              autoComplete="off"
              size="sm"
              placeholder={defaultHost}
              value={host}
              onChange={(event) => setHost(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${definition.kind}-token-${idSuffix}`}>
              <T>Token</T>
            </Label>
            <SecretSourceInput
              id={`${definition.kind}-token-${idSuffix}`}
              size="sm"
              aria-label={gt`${{ host: definition.label }} token`}
              environmentId={environmentId}
              configured={isSaved && !isSecretReference(savedToken)}
              value={draft}
              sources={secretSources}
              onChange={(event) => setPending({ key: sourceKey, draft: event.target.value })}
              onSecretChange={(secret) => setPending({ key: sourceKey, draft: secret ?? "" })}
            />
          </div>
        </div>
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">
            {savedHosts.length > 0
              ? forProject
                ? gt`Saved for this project for ${{ hosts: savedHosts.join(", ") }}.`
                : gt`Saved for ${{ hosts: savedHosts.join(", ") }}.`
              : forProject
                ? gt`No token for this project; it uses the environment's.`
                : gt`No token saved; the server uses ${{ envVar: credentials.tokenEnvVar }} or the ${{ cliName: credentials.cliName }} login.`}
          </p>
          <div className="flex shrink-0 gap-2">
            {isSaved ? (
              <Button
                size="xs"
                variant="outline"
                disabled={saving}
                onClick={() => void save(normalizedHost, forProject ? null : "")}
              >
                <T>Remove</T>
              </Button>
            ) : null}
            <Button
              type="submit"
              size="xs"
              disabled={!normalizedHost || submission === "" || saving}
            >
              <T>Save</T>
            </Button>
          </div>
        </div>
      </fieldset>
    </form>
  );
}
