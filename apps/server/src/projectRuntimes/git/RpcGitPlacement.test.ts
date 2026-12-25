import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { RUN_IN_HOST } from "@t3tools/contracts/projectRuntimes";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import type { OwningProject } from "../../project/owningProject.ts";
import * as RpcGitPlacement from "./RpcGitPlacement.ts";
import { GitOnHost } from "./RuntimeGitRouter.ts";

const tested = [
  WS_METHODS.vcsListRefs,
  WS_METHODS.subscribeVcsBranch,
  WS_METHODS.worktreeSetupCancel,
] as const;
const group = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
      !(tested as ReadonlyArray<string>).includes(tag),
  ),
).middleware(RpcGitPlacement.RpcGitPlacement);

const hostProject = ProjectId.make("host-project");
const threadId = ThreadId.make("thread-1");
const shellOf = (fields: { runIn?: typeof RUN_IN_HOST }) =>
  ({ projectId: hostProject, ...fields }) as OrchestrationV2ThreadShell;
const ownedBy = (projectId: string): OwningProject => ({
  projectId: ProjectId.make(projectId),
  workspaceRoot: "/repo",
  gitCommonDir: "/repo/.git",
});

const makeClient = (
  shell: OrchestrationV2ThreadShell | null,
  owner: OwningProject | undefined,
  scopes: ReadonlyArray<AuthEnvironmentScope> = [
    AuthOrchestrationReadScope,
    AuthOrchestrationOperateScope,
  ],
) => {
  const shellLookups: Array<ThreadId> = [];
  const client = RpcTest.makeClient(group).pipe(
    Effect.provide(
      Layer.mergeAll(
        group.toLayerHandler(WS_METHODS.vcsListRefs, () =>
          Effect.service(GitOnHost).pipe(
            Effect.map((onHost) => ({ refs: [], isRepo: onHost }) as never),
          ),
        ),
        group.toLayerHandler(WS_METHODS.subscribeVcsBranch, () =>
          Stream.fromEffect(Effect.service(GitOnHost)).pipe(
            Stream.concat(Stream.fromEffect(Effect.service(GitOnHost))),
            Stream.map((onHost) => ({ onHost }) as never),
          ),
        ),
        group.toLayerHandler(WS_METHODS.worktreeSetupCancel, () =>
          Effect.service(GitOnHost).pipe(Effect.map((onHost) => ({ cancelled: onHost }))),
        ),
        RpcAuthorization.layer(scopes),
        RpcGitPlacement.layer(scopes, {
          getThreadShell: (id) => Effect.sync(() => (shellLookups.push(id), shell)),
          findOwningProject: () => Effect.succeed(owner),
        }),
      ),
    ),
  );
  return { client, shellLookups };
};

const listRefsOnHost = (
  client: Effect.Success<ReturnType<typeof makeClient>["client"]>,
  input: { threadId?: ThreadId; runIn?: typeof RUN_IN_HOST } = { threadId },
) =>
  client[WS_METHODS.vcsListRefs]({ cwd: "/repo", ...input }).pipe(
    Effect.map((result) => (result as { isRepo: boolean }).isRepo),
  );

describe("RpcGitPlacement", () => {
  it.effect("runs a git RPC on the host for a host thread in the cwd's project", () =>
    Effect.gen(function* () {
      const { client } = makeClient(shellOf({ runIn: RUN_IN_HOST }), ownedBy(hostProject));
      expect(yield* listRefsOnHost(yield* client)).toBe(true);
    }),
  );

  it.effect("keeps the host placement for every element of a streaming RPC", () =>
    Effect.gen(function* () {
      const { client } = makeClient(shellOf({ runIn: RUN_IN_HOST }), ownedBy(hostProject));
      const rpc = yield* client;
      const elements = yield* rpc[WS_METHODS.subscribeVcsBranch]({ cwd: "/repo", threadId }).pipe(
        Stream.runCollect,
      );
      expect(elements.map((element) => (element as unknown as { onHost: boolean }).onHost)).toEqual(
        [true, true],
      );
    }),
  );

  it.effect("stays on project-default routing without a host thread in the cwd's project", () =>
    Effect.gen(function* () {
      const noThreadId = makeClient(shellOf({ runIn: RUN_IN_HOST }), ownedBy(hostProject));
      expect(yield* listRefsOnHost(yield* noThreadId.client, {})).toBe(false);
      expect(noThreadId.shellLookups).toEqual([]);

      const missing = makeClient(null, ownedBy(hostProject));
      expect(yield* listRefsOnHost(yield* missing.client)).toBe(false);

      const projectDefault = makeClient(shellOf({}), ownedBy(hostProject));
      expect(yield* listRefsOnHost(yield* projectDefault.client)).toBe(false);

      const otherProject = makeClient(shellOf({ runIn: RUN_IN_HOST }), ownedBy("other-project"));
      expect(yield* listRefsOnHost(yield* otherProject.client)).toBe(false);

      const unowned = makeClient(shellOf({ runIn: RUN_IN_HOST }), undefined);
      expect(yield* listRefsOnHost(yield* unowned.client)).toBe(false);
    }),
  );

  it.effect("runs a host draft's git on the host for a session that may launch threads", () =>
    Effect.gen(function* () {
      const { client, shellLookups } = makeClient(null, ownedBy(hostProject));
      expect(yield* listRefsOnHost(yield* client, { runIn: RUN_IN_HOST })).toBe(true);
      expect(shellLookups).toEqual([]);
    }),
  );

  it.effect("runs a host draft's git on the host when it names the draft's unstored id", () =>
    Effect.gen(function* () {
      const { client, shellLookups } = makeClient(null, ownedBy(hostProject));
      expect(yield* listRefsOnHost(yield* client, { threadId, runIn: RUN_IN_HOST })).toBe(true);
      expect(shellLookups).toEqual([threadId]);
    }),
  );

  it.effect(
    "ignores a draft's Host choice without the launch scope or beside a stored thread",
    () =>
      Effect.gen(function* () {
        const reader = makeClient(null, ownedBy(hostProject), [AuthOrchestrationReadScope]);
        expect(yield* listRefsOnHost(yield* reader.client, { runIn: RUN_IN_HOST })).toBe(false);

        const stored = makeClient(shellOf({}), ownedBy(hostProject));
        expect(yield* listRefsOnHost(yield* stored.client, { threadId, runIn: RUN_IN_HOST })).toBe(
          false,
        );
      }),
  );

  it.effect("ignores the thread id on RPCs that are not git placement methods", () =>
    Effect.gen(function* () {
      const { client, shellLookups } = makeClient(
        shellOf({ runIn: RUN_IN_HOST }),
        ownedBy(hostProject),
      );
      const rpc = yield* client;
      const result = yield* rpc[WS_METHODS.worktreeSetupCancel]({ threadId });
      expect(result.cancelled).toBe(false);
      expect(shellLookups).toEqual([]);
    }),
  );
});
