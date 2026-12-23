import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  type HostAccountChoice,
  hostAccountsFor,
  readSourceControlHostSettings,
} from "@t3tools/source-control-core/shared/definition";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as GitHubClient from "../shared/definition.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import {
  parseGitHubRepositorySelector,
  resolveGitHubRepository,
} from "./gitHubRepositoryResolution.ts";

const NONE: Readonly<Record<string, Redacted.Redacted<string>>> = {};

const choosesLogin = ({ account, owners = {}, repositories = {} }: HostAccountChoice) =>
  account !== undefined || Object.keys(owners).length > 0 || Object.keys(repositories).length > 0;

/**
 * `GH_TOKEN` for the `gh` login the project, else the checkout's repository, picks in Settings.
 * Only on github.com and GHE.com: gh sends `GH_TOKEN` to whatever such host a command names, while
 * an Enterprise Server keeps gh's own per-host login. A saved or environment token is never handed
 * over, though it outranks a repository's pick.
 */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const credentials = yield* GitHubCredentials.GitHubCredentials;
  const environment = yield* HostProcess.Environment;

  const gitRead = (cwd: string, args: ReadonlyArray<string>) =>
    sourceControlHost.process
      .run({
        operation: "GitHubAgentEnvironment.resolveRepository",
        command: "git",
        args,
        cwd,
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      })
      .pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout : "")),
        Effect.orElseSucceed(() => ""),
      );

  /** The repository `gh` would act on in `cwd`: GH_REPO, then the remotes. */
  const repositoryOf = Effect.fnUntraced(function* (cwd: string) {
    const defaultHost = (environment.GH_HOST ?? "github.com").toLowerCase();
    const override = environment.GH_REPO?.trim();
    const fromEnvironment = override ? parseGitHubRepositorySelector(override, defaultHost) : null;
    if (fromEnvironment !== null) return fromEnvironment;
    const [remotes, resolved] = yield* Effect.all(
      [
        gitRead(cwd, ["remote", "-v"]),
        gitRead(cwd, ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"]),
      ],
      { concurrency: 2 },
    );
    return resolveGitHubRepository({ remotes, resolved, hostHint: undefined, defaultHost }).locator;
  });

  return Effect.fn("GitHubAgentEnvironment.forCheckout")(function* (cwd: string) {
    const settings = yield* sourceControlHost.settings.get.pipe(Effect.option);
    if (Option.isNone(settings)) return NONE;
    const { hosts } = readSourceControlHostSettings(
      GitHubClient.settings,
      settings.value.sourceControlHosts[GitHubClient.definition.kind],
    );
    // Runs on every turn start: don't spawn git unless a chosen login could apply.
    const projectId = yield* SourceControlHost.Project;
    const projectPicks =
      projectId !== null &&
      Object.keys(settings.value.projectSettingsOverrides[projectId]?.sourceControlAccounts ?? {})
        .length > 0;
    const mayApply =
      projectPicks ||
      Object.entries(hosts).some(
        ([host, choice]) => GitHubCredentials.isGitHubDotCom(host) && choosesLogin(choice),
      );
    if (!mayApply) return NONE;
    const locator = yield* repositoryOf(cwd);
    if (locator === null || !GitHubCredentials.isGitHubDotCom(locator.host)) return NONE;
    const project = yield* credentials.project(locator.host).pipe(Effect.option);
    // The project's login could not be read, and another account must not stand in for it.
    if (Option.isNone(project)) return NONE;
    if (Option.isSome(project.value)) {
      const { token, account } = project.value.value;
      return {
        GH_TOKEN: Redacted.make(Redacted.value(token), {
          label: `${locator.host}/${account}`,
        }),
      };
    }
    const repository = `${locator.owner}/${locator.name}`;
    const chosen = hostAccountsFor(hosts[locator.host], repository);
    if (chosen.length === 0) return NONE;
    const credential = yield* credentials.get(locator.host, repository).pipe(Effect.option);
    return Option.isSome(credential) &&
      credential.value.source === "gh" &&
      credential.value.account !== undefined &&
      chosen.includes(credential.value.account)
      ? {
          GH_TOKEN: Redacted.make(Redacted.value(credential.value.token), {
            label: `${locator.host}/${credential.value.account}`,
          }),
        }
      : NONE;
  });
});
