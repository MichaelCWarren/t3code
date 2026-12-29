import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  OrchestratorMcpHostCommandInput,
  OrchestratorMcpHostCommandResult,
  OrchestratorMcpProjectActionInput,
  OrchestratorMcpProjectActionResult,
} from "@t3tools/contracts/orchestratorMcp";
import {
  RuntimePathCheckSummary,
  RuntimeRunState,
  RuntimeStoppedBy,
} from "@t3tools/contracts/projectRuntimeState";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { ProjectActions } from "../../../project/ProjectActions.ts";
import { HostCommands } from "../../../projectRuntimes/HostCommands.ts";
import * as RuntimeService from "../../../projectRuntimes/RuntimeService.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    RuntimeService.RuntimeService,
  ],
};

const Source = Schema.Literals(["auto", "chosen"]);

const RuntimeReadTool = Tool.make("t3_runtime_read", {
  ...shared,
  description:
    "Read whether a project's runtime is running. checkPaths also verifies its folders are shared.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    checkPaths: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    runtimeId: Schema.NullOr(Schema.String),
    state: Schema.optionalKey(RuntimeRunState),
    source: Schema.optionalKey(Source),
    message: Schema.optionalKey(Schema.String),
    pathCheck: Schema.optionalKey(RuntimePathCheckSummary),
    stoppedBy: Schema.optionalKey(RuntimeStoppedBy),
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutRuntimes);

const RuntimeControlTool = Tool.make("t3_runtime_control", {
  ...shared,
  description:
    "Start or stop a project's runtime. Stop ends every session running in it, including yours if you run there. Start works only for a runtime a person has started before and did not stop.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    action: Schema.Literals(["start", "stop"]),
  }),
  success: Schema.Struct({
    runtimeId: Schema.String,
    state: RuntimeRunState,
    source: Source,
    message: Schema.optionalKey(Schema.String),
    stoppedBy: Schema.optionalKey(RuntimeStoppedBy),
  }),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutRuntimes);

const HostCommandTool = Tool.make("t3_host_command", {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    HostCommands,
  ],
  description:
    "Run a command the user configured for this project's runtime, at once, on the host machine outside the container. For steps the runtime cannot do, such as a macOS build or signing. `name` is a key of the runtime's hostCommands; a wrong name returns the list. Blocks until the command ends, then returns status, exitCode, timedOut and outputTail. Use this instead of asking the user to switch Run in to Host.",
  parameters: OrchestratorMcpHostCommandInput,
  success: OrchestratorMcpHostCommandResult,
})
  .annotate(Tool.Title, "Run a host command")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRuntimeThread);

const ProjectActionTool = Tool.make("t3_project_action", {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectActions,
  ],
  description:
    "Run one of this project's saved actions (the user's Run menu, e.g. Dev or Test) in a terminal of this thread. Actions the user set to run on the host run there, outside the container. Returns when it ends or at `timeoutMs`. If still `running`, `read` it later, and `stop` it when no longer needed.",
  parameters: OrchestratorMcpProjectActionInput,
  success: OrchestratorMcpProjectActionResult,
})
  .annotate(Tool.Title, "Run a project action")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessTopLevelThread);

export const RuntimeToolkit = Toolkit.make(
  RuntimeReadTool,
  RuntimeControlTool,
  HostCommandTool,
  ProjectActionTool,
);
