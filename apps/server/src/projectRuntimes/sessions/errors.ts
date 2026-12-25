import {
  PROJECT_RUNTIME_EXEC_FAILED_CODE,
  PROJECT_RUNTIME_PROVIDER_UNSUPPORTED_CODE,
} from "@t3tools/contracts/projectRuntimes";
import * as Schema from "effect/Schema";

export class RuntimeProviderUnsupportedError extends Schema.TaggedError<RuntimeProviderUnsupportedError>()(
  "RuntimeProviderUnsupportedError",
  { providerLabel: Schema.String, runtimeDisplayName: Schema.String },
) {
  /** A getter, not a field, so the wire shape matches the other runtime errors. */
  get code(): string {
    return PROJECT_RUNTIME_PROVIDER_UNSUPPORTED_CODE;
  }

  override get message(): string {
    return `${this.providerLabel} can't run in ${this.runtimeDisplayName}. Only Claude, Codex and Pi run in a runtime. Pick one of them for this thread, or set the project's Run in to Host.`;
  }
}

export class RuntimeExecFailedError extends Schema.TaggedError<RuntimeExecFailedError>()(
  "RuntimeExecFailedError",
  {
    runtimeDisplayName: Schema.String,
    exitCode: Schema.NullOr(Schema.Number),
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  get code(): string {
    return PROJECT_RUNTIME_EXEC_FAILED_CODE;
  }

  override get message(): string {
    return `${this.runtimeDisplayName} couldn't run the agent: ${this.reason.replace(/[.\s]+$/u, "")}. Check that ${this.runtimeDisplayName} is running and its commands work, then try again.`;
  }
}
