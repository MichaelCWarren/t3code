import { DEFAULT_SERVER_SETTINGS, ServerSettingsError } from "@t3tools/contracts/settings";
import {
  type AuthEnvironmentScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_RUNTIME_PRESETS } from "@t3tools/contracts/projectRuntimePresets";
import { ProjectRuntimeId } from "@t3tools/contracts/projectRuntimes";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import type { EnvironmentPresentation } from "../../state/environments";
import { render } from "../../../test/render";
import { EnvironmentRuntimesEditor, ProjectRuntimesSettings } from "./ProjectRuntimesSettings";
import type { UpdateRuntimeSettings } from "./useSaveProjectRuntime";

const devId = ProjectRuntimeId.make("dev");
const dev = PROJECT_RUNTIME_PRESETS.find((preset) => preset.id === "dev")!.runtime;
const serverSentence =
  'Devcontainer (dev): path map host path "/nope" does not exist on this machine. Create the folder or fix the entry.';

const environmentOn = (os: string) =>
  ({
    environmentId: EnvironmentId.make("env"),
    label: "MAC1",
    connection: { phase: "connected" },
    serverConfig: {
      environment: {
        platform: { os },
        capabilities: { projectRuntimeSettings: true },
      },
    },
  }) as unknown as EnvironmentPresentation;

function renderEditor(
  permissions: ReadonlyArray<AuthEnvironmentScope>,
  updateSettings = vi.fn<UpdateRuntimeSettings>(),
) {
  return render(
    <EnvironmentRuntimesEditor
      environment={environmentOn("linux")}
      projectScoped={false}
      sessionState={{
        data: { authenticated: true, permissions },
        isPending: false,
        hasError: false,
      }}
      canUpdateSettings
      runtimes={{ [devId]: dev }}
      updateSettings={updateSettings}
    />,
  );
}

it("shows the server's sentence in an alert and keeps the draft when saving fails", async () => {
  const updateSettings = vi.fn<UpdateRuntimeSettings>().mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(
        new ServerSettingsError({
          settingsPath: "settings.json",
          operation: "write-runtime",
          runtimeId: "dev",
          detail: serverSentence,
        }),
      ),
    ),
  );
  await using _screen = await renderEditor(
    [AuthSettingsWriteScope, AuthProvidersManageScope],
    updateSettings,
  );

  const name = page.getByLabelText("Name", { exact: true });
  await name.fill("Renamed runtime");
  await page.getByRole("button", { name: "Save" }).click();

  await expect.element(page.getByRole("alert")).toHaveTextContent(serverSentence);
  await expect.element(name).toHaveValue("Renamed runtime");
  expect(updateSettings).toHaveBeenCalledTimes(1);
});

it("offers no Add, Save or Remove without the providers grant", async () => {
  await using _screen = await renderEditor([AuthSettingsWriteScope]);

  await expect.element(page.getByText("Limited permissions")).toBeVisible();
  await expect.element(page.getByLabelText("Name", { exact: true })).toHaveValue(dev.displayName);
  await expect.element(page.getByLabelText("Name", { exact: true })).toBeDisabled();
  await expect.element(page.getByText("How the runtime reaches MAC1.")).toBeVisible();
  await expect.element(page.getByLabelText("Ports arguments")).toBeVisible();
  for (const name of ["Add runtime", "Save", "Remove"]) {
    await expect.element(page.getByRole("button", { name })).not.toBeInTheDocument();
  }
});

it("says runtimes aren't supported when the server runs on Windows", async () => {
  await using _screen = await render(
    <ProjectRuntimesSettings environment={environmentOn("windows")} projectScoped={false} />,
  );

  await expect
    .element(
      page.getByText(
        /Runtimes aren't supported when T3 Code runs on Windows\. Projects on MAC1 run on the host\./,
      ),
    )
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Add runtime" })).not.toBeInTheDocument();
});

it("saves a host command added in the editor", async () => {
  const updateSettings = vi
    .fn<UpdateRuntimeSettings>()
    .mockResolvedValueOnce(
      AsyncResult.success({ ...DEFAULT_SERVER_SETTINGS, runtimes: { [devId]: dev } }),
    );
  await using _screen = await renderEditor(
    [AuthSettingsWriteScope, AuthProvidersManageScope],
    updateSettings,
  );

  await page.getByRole("button", { name: "Add host command" }).click();
  await page.getByLabelText("Command name").fill("release-mac");
  await page.getByLabelText("Command label").fill("Release on Mac");
  await page.getByLabelText("Command arguments").fill("./release.sh\n{cwd}");
  await page.getByRole("button", { name: "Save" }).click();

  await vi.waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(1));
  const { input } = updateSettings.mock.calls[0]![0];
  expect(input.patch.runtimes?.[devId]?.hostCommands?.["release-mac"]).toEqual({
    label: "Release on Mac",
    args: ["./release.sh", "{cwd}"],
  });
});
