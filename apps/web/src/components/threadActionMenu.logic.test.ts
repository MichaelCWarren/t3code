import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RUN_IN_HOST } from "@t3tools/contracts/projectRuntimes";
import type { ServerConfig } from "@t3tools/contracts/server";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  threadForkTarget,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });
});

describe("buildSidebarThreadMenuItems", () => {
  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "organize",
      "group",
      "move-workspace",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });
});

describe("threadForkTarget", () => {
  const projectId = ProjectId.make("project-1");
  const configWith = (input: {
    readonly driver?: string;
    readonly routes?: { readonly agents: boolean };
    readonly runtimes?: boolean;
    readonly runtimeStates?: boolean;
  }) =>
    ({
      providers: [{ instanceId: "codex", driver: input.driver ?? "codex" }],
      settings: {
        runtimes:
          input.runtimes === false
            ? {}
            : { dev: { displayName: "Dev", ...(input.routes ? { routes: input.routes } : {}) } },
      },
      runtimeStates: input.runtimeStates === false ? [] : [{ projectId, runtimeId: "dev" }],
    }) as unknown as Pick<ServerConfig, "runtimeStates" | "settings" | "providers">;
  const hostThread = {
    projectId,
    providerInstanceId: ProviderInstanceId.make("codex"),
    runIn: RUN_IN_HOST,
  } as const;
  const runtimeThread = { ...hostThread, runIn: undefined };

  it.each([
    { name: "no config", thread: runtimeThread, config: undefined, expected: null },
    {
      name: "project runs on the host",
      thread: runtimeThread,
      config: configWith({ runtimeStates: false }),
      expected: null,
    },
    {
      name: "runtime thread",
      thread: runtimeThread,
      config: configWith({}),
      expected: { kind: "host" },
    },
    {
      name: "host thread on a driver the runtime supports",
      thread: hostThread,
      config: configWith({}),
      expected: { kind: "runtime", displayName: "Dev" },
    },
    {
      name: "host thread on a driver the runtime cannot run",
      thread: hostThread,
      config: configWith({ driver: "opencode" }),
      expected: null,
    },
    {
      name: "unsupported driver when the runtime does not route agents",
      thread: hostThread,
      config: configWith({ driver: "opencode", routes: { agents: false } }),
      expected: { kind: "runtime", displayName: "Dev" },
    },
    {
      name: "unknown provider instance",
      thread: { ...hostThread, providerInstanceId: ProviderInstanceId.make("missing") },
      config: configWith({}),
      expected: null,
    },
    {
      name: "runtime missing from settings",
      thread: hostThread,
      config: configWith({ runtimes: false }),
      expected: { kind: "runtime", displayName: "dev" },
    },
  ])("$name", ({ thread, config, expected }) => {
    expect(threadForkTarget(thread, config)).toEqual(expected);
  });
});

describe("fork-placement menu item", () => {
  const forkItem = (state: Partial<ThreadActionMenuState>) =>
    buildThreadActionMenuItems({ ...baseState, ...state }).find(
      (item) => item.id === "fork-placement",
    );

  it("is labeled and iconed by the target placement", () => {
    expect(forkItem({ forkTarget: { kind: "host" } })).toMatchObject({
      label: "Fork to Host",
      icon: "laptop",
    });
    expect(forkItem({ forkTarget: { kind: "runtime", displayName: "Dev" } })).toMatchObject({
      label: "Fork to Dev",
      icon: "box",
    });
  });

  it("is absent without a target and disabled without permission", () => {
    expect(forkItem({})).toBeUndefined();
    expect(forkItem({ forkTarget: null })).toBeUndefined();
    expect(forkItem({ forkTarget: { kind: "host" }, canOperate: false })?.disabled).toBe(true);
  });
});
