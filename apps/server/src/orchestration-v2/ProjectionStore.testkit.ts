import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EventId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadRunIn } from "@t3tools/contracts/projectRuntimes";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

/** Real project and projection stores over an in-memory database. */
export const layerMemory = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory), Layer.orDie);

const createdAt = DateTime.makeUnsafe(Date.UTC(2026, 0, 1));

export const createProject = (input: {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: DateTime.formatIso(createdAt),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.projectId,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(createdAt),
        updatedAt: DateTime.formatIso(createdAt),
      },
    }),
  );

export const createThread = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath?: string | null;
  readonly runIn?: ThreadRunIn;
}) => {
  const providerInstanceId = ProviderInstanceId.make("codex");
  return Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projection) =>
    projection.apply({
      id: EventId.make(`created:${input.threadId}`),
      type: "thread.created",
      threadId: input.threadId,
      providerInstanceId,
      occurredAt: createdAt,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: input.threadId,
        projectId: input.projectId,
        title: input.threadId,
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: input.worktreePath ?? null,
        ...(input.runIn === undefined ? {} : { runIn: input.runIn }),
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId },
        forkedFrom: null,
        createdAt,
        updatedAt: createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    }),
  );
};
