import type { EnvironmentId } from "@t3tools/contracts";
import type { SourceControlDefinition } from "@t3tools/client-runtime/source-control-clients";
import * as Equal from "effect/Equal";
import { T } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { ProviderSettingsForm } from "./ProviderSettingsForm";

type HostDefinition = SourceControlDefinition & {
  readonly settings: NonNullable<SourceControlDefinition["settings"]>;
};

export function SourceControlHostSettings({
  environmentId,
  definition,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly definition: HostDefinition;
  readonly onSaved: () => void;
}) {
  const saved = useEnvironmentSettings(
    environmentId,
    (settings) => settings.sourceControlHosts[definition.kind],
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `save ${definition.label} settings`,
  });
  const save = async (fields: Record<string, unknown>) => {
    const result = await updateSettings({
      environmentId,
      input: { patch: { sourceControlHosts: { [definition.kind]: fields } } },
    });
    if (result._tag === "Success") onSaved();
  };
  return (
    <SourceControlHostSettingsForm
      environmentId={environmentId}
      definition={definition}
      saved={saved}
      save={save}
      cleared=""
      idPrefix={`source-control-${definition.kind}-${environmentId}`}
    />
  );
}

/**
 * The fields of a host's settings form. `cleared` is what a removed field is saved as: an empty
 * value in the environment, or null to drop a project's own field.
 */
export function SourceControlHostSettingsForm({
  environmentId,
  definition,
  saved,
  save: persist,
  cleared,
  idPrefix,
}: {
  readonly environmentId: EnvironmentId;
  readonly definition: HostDefinition;
  readonly saved: Readonly<Record<string, unknown>> | undefined;
  readonly save: (fields: Record<string, unknown>) => Promise<void>;
  readonly cleared: "" | null;
  readonly idPrefix: string;
}) {
  const [saving, setSaving] = useState(false);
  const formDefinition = { settingsSchema: definition.settings };
  const hasSaved = Object.values(saved ?? {}).some((value) => value !== "");

  const save = async (fields: Record<string, unknown>) => {
    setSaving(true);
    await persist(fields);
    setSaving(false);
  };

  return (
    // Locked while saving, so an edit made mid-request is not overwritten by the saved value.
    <fieldset disabled={saving} className="contents">
      <ProviderSettingsForm
        definition={formDefinition}
        value={saved ?? {}}
<<<<<<< HEAD
        idPrefix={idPrefix}
        variant="settings"
=======
        idPrefix={`source-control-${definition.kind}-${environmentId}`}
>>>>>>> refs/upstream-tags/v0.1.18-nightly.20261223.6683^{commit}
        environmentId={environmentId}
        onChange={(next) => {
          const fields = next ?? {};
          const changed = Object.fromEntries(
            Object.entries(fields).filter(([key, value]) => !Equal.equals(saved?.[key], value)),
          );
          const removed = Object.keys(saved ?? {}).filter((key) => !(key in fields));
          void save({ ...changed, ...Object.fromEntries(removed.map((key) => [key, cleared])) });
        }}
      />
      {hasSaved ? (
        <div className="flex justify-end pt-2">
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              void save(Object.fromEntries(Object.keys(saved ?? {}).map((key) => [key, cleared])))
            }
          >
            <T>Remove</T>
          </Button>
        </div>
      ) : null}
    </fieldset>
  );
}
