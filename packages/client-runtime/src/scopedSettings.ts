import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isNullableProjectSettingsOverride,
  type ProjectScopedServerSettingKey,
  type ProjectSettingsOverrides,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Equal from "effect/Equal";

import { projectWorktreeCleanupOverride } from "./worktreeCleanupSettings.ts";

const MODEL_SELECTION_KEYS: ReadonlySet<string> = new Set<ProjectScopedServerSettingKey>([
  "defaultModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "textGenerationModelSelection",
]);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A project's own source control settings with a sparse patch applied, so each project keeps its
 * own saved-secret markers. Per-host maps merge per host; null removes a field or a host.
 */
function patchProjectSourceControlHosts(
  current: ProjectSettingsOverrides["sourceControlHosts"],
  patch: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): ProjectSettingsOverrides["sourceControlHosts"] {
  const kinds: Record<string, Record<string, unknown>> = { ...current };
  for (const [kind, fields] of Object.entries(patch)) {
    const next: Record<string, unknown> = { ...kinds[kind] };
    for (const [field, value] of Object.entries(fields)) {
      if (value === null) {
        delete next[field];
      } else if (isPlainObject(value) && !isSecretReference(value)) {
        const byHost: Record<string, unknown> = { ...(next[field] as object | undefined) };
        for (const [host, entry] of Object.entries(value)) {
          if (entry === null) delete byHost[host];
          else byHost[host] = entry;
        }
        if (Object.keys(byHost).length === 0) delete next[field];
        else next[field] = byHost;
      } else {
        next[field] = value;
      }
    }
    if (Object.keys(next).length === 0) delete kinds[kind];
    else kinds[kind] = next;
  }
  return Object.keys(kinds).length === 0 ? undefined : kinds;
}

/**
 * A project's overrides with `patch` applied. Overrides store whole objects, so a patch of some
 * fields is completed from what the project uses now.
 */
export function patchProjectOverrides(
  settings: ServerSettings,
  projectId: ProjectId,
  patch: ServerSettingsPatch,
  options?: {
    /** The hosts a `sourceControlAccounts` patch edits; one left out of the patch is cleared. */
    readonly accountHost?: string | readonly string[] | undefined;
  },
): ProjectSettingsOverrides {
  const effective = resolveProjectSettings(settings, projectId).settings;
  const next: Record<string, unknown> = { ...settings.projectSettingsOverrides[projectId] };
  for (const [key, value] of Object.entries<unknown>(patch)) {
    if (key === "worktreeCleanup" && patch.worktreeCleanup != null) {
      next[key] = projectWorktreeCleanupOverride(settings, projectId, patch.worktreeCleanup);
      continue;
    }
    // Inherit sends null; remove overrides whose keys cannot store null.
    if (
      value === null &&
      !isNullableProjectSettingsOverride(key as ProjectScopedServerSettingKey)
    ) {
      delete next[key];
      continue;
    }
    if (key === "sourceControlAccounts") {
      const edited = new Set([options?.accountHost ?? []].flat());
      const accounts = {
        ...Object.fromEntries(
          Object.entries(next.sourceControlAccounts ?? {}).filter(([host]) => !edited.has(host)),
        ),
        ...patch.sourceControlAccounts,
      };
      if (Object.keys(accounts).length === 0) delete next[key];
      else next[key] = accounts;
      continue;
    }
    if (key === "sourceControlHosts") {
      const hosts = patchProjectSourceControlHosts(
        next.sourceControlHosts as ProjectSettingsOverrides["sourceControlHosts"],
        patch.sourceControlHosts ?? {},
      );
      if (hosts === undefined) delete next[key];
      else next[key] = hosts;
      continue;
    }
    const base: unknown = effective[key as keyof ServerSettings];
    if (!isPlainObject(value) || !isPlainObject(base)) {
      next[key] = value;
      continue;
    }
    // A new model must not inherit the previous model's options.
    next[key] =
      MODEL_SELECTION_KEYS.has(key) && (value.instanceId !== undefined || value.model !== undefined)
        ? { instanceId: base.instanceId, model: base.model, ...value }
        : { ...base, ...value };
  }
  return next as ProjectSettingsOverrides;
}

export function scopedSettingsAreMixed(
  targets: readonly { readonly settings: ServerSettings }[],
  keys: readonly (keyof ServerSettings)[],
): boolean {
  const first = targets[0];
  return (
    first !== undefined &&
    targets.some((candidate) =>
      keys.some((key) => !Equal.equals(first.settings[key], candidate.settings[key])),
    )
  );
}

interface ScopedWrite {
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
}

/** What `plan` sends to one environment once its settings are `settings`; `write` is the first plan. */
export function replanScopedWrite<
  Target extends {
    readonly environment: {
      readonly environmentId: EnvironmentId;
      readonly serverConfig: { readonly settings: ServerSettings };
    };
  },
>(
  targets: readonly Target[],
  plan: (targets: readonly Target[]) => readonly ScopedWrite[],
  write: ScopedWrite,
  settings: ServerSettings | null,
): ServerSettingsPatch {
  if (settings === null) return write.patch;
  const current = targets.map((target) =>
    target.environment.environmentId === write.environmentId
      ? {
          ...target,
          environment: {
            ...target.environment,
            serverConfig: { ...target.environment.serverConfig, settings },
          },
        }
      : target,
  );
  return (
    plan(current).find((next) => next.environmentId === write.environmentId)?.patch ?? write.patch
  );
}
