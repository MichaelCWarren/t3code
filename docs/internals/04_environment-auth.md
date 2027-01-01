# Environment authentication

[The environment](../../SECURITY.md) owns authorization. Neither a [relay](06_t3-connect.md)
login nor a socket handshake authorizes an RPC. Check each method in
[RpcAuthorization](../../apps/server/src/auth/RpcAuthorization.ts).

## Scoped sessions and delegation

- Exchange can only narrow grants. Ignore retired scopes, reject empty results before consuming
  a link and never expand stored grants on upgrade. Preserve legacy scopes alongside exact permissions.
- Issuing credentials requires `access:write` **and every delegated scope**, including guest reads.
  Revocation and Connect device approval need only `access:write`. Execution scopes already confer
  OS-user authority. Return raw credentials only on creation.
- Device keys group listings across environments but prove nothing about another host.
  Revoke only on confirmed hosts, covering all sessions bound to that key there.
- Invalid DPoP proofs never fall back to bearer. Keep RPC tickets proof-bound. Never put
  long-lived credentials in URLs. Only send upgrade headers on verified direct routes when
  pending connections can be cancelled on network change. Start ticket fallback concurrently
  until [headers have worked at that address](../../packages/client-runtime/src/connection/headerAddressStore.ts).
  A later ticket request must check a plain HTTP address again first. Only the connect that made
  a check may rely on it, [before the check expires](../../packages/client-runtime/src/connection/driver.ts)
  (`ATTEMPT_CHECK_TTL_MS`) and on the same network.
  Plain pairings renew in place. CLI and Connect sessions cannot self-renew.
- Saving or using a secret reference requires `providers:manage` in addition to the method grant.
  Hide the picker without it. Plain typed answers need only the method grant.
- Saving project scripts requires both `settings:write` and
  `orchestration:operate` on every path. Keep gate scripts out of MCP scheduling.

## Non-standard principals

- [Guest shares](../../apps/server/src/guest/GuestShareService.ts) never authorize sessions, RPC,
  sockets or MCP. Require the active share and a hostname still served by Connect.
  Closing, replacing or archiving invalidates every token.
- [Outside MCP](../../apps/server/src/auth/McpOAuth.ts) uses PKCE and stateless registration.
  Reject this audience outside `/mcp` except dedicated [peer routes](05_remote.md#peer-links).
  Declare [tool access](../../apps/server/src/mcp/McpToolAccess.ts) and enforce thread-only access
  in handlers. Workflows choose their own modes, so mutations and webhook paths require the
  highest mode allowed here. Narrower callers may read runs.
- Local MCP credentials belong to one current provider session. Worktrees share discovery files.
  Never write credentials, arguments or environment settings there.
- [Layout commands](../../apps/server/src/workspace/TaskFolders.ts) require human approval of
  exact text per project via a `terminal:operate` client. Recheck caller, policy, file and approval
  after waiting. Never run cleanup for a refused creation. Below Full access, agents get neither
  layout nor setup scripts. Missing threads and modes above the administrative ceiling fail closed.
- Below Full access keep Git hooks disabled throughout PR creation except for a human-approved
  push. Cover configured and file hooks, including known shim inputs. Recheck the digest immediately
  before push. Ask again on changes and fail on unreadable inputs. Isolate approved launchers outside
  checkouts and verify executability where supported. Approval covers named inputs only.
- [Elicitation](../../apps/server/src/mcp/McpClientInput.ts) can restart a sessionless tool.
  Consume the reply before side effects. Decline or cancellation always stops the push.
  Where the app asks the person, require their recorded one-use answer for that exact request
  and state. Never accept an adapter's substitute. Without elicitation keep hooks off.
- T3 Code starts a project's runtime on its own only as a person approved its definition. A
  detected `devcontainer.json` or compose file, or `t3.json` `runIn`, can pick the runtime, whose
  start command runs as the server's OS user. Approval covers the runtime's commands plus its
  detected definition files, so a change to either asks again. Only client RPCs record it:
  `runtimes.start`, or a person's message or launch in a thread that runs in the runtime. A host
  thread never records it. Undo an approval made for a send if intake rejects that command.
  [`RuntimeService`](../../apps/server/src/projectRuntimes/RuntimeService.ts) refuses an automatic
  start when approval is missing or stale, or after an explicit Stop, which persists across
  restarts. `t3_runtime_control start` needs an existing approval and never undoes a Stop. Keep the
  write side out of MCP tools.
- A container port forward listens only on the server host's `127.0.0.1`, and only while its
  runtime is running. Any local OS user on that host can connect, as with `dev forward`.
  [`RuntimePortRelay`](../../apps/server/src/projectRuntimes/RuntimePortRelay.ts) holds the listeners.
- A host command runs only if a person saved it in a runtime's `hostCommands` in server settings.
  `t3_host_command` takes only a name. Repository files, `t3.json` included, cannot define host
  commands and no MCP tool writes them. Saving one trusts every agent in a thread that runs in that
  runtime, in any access mode, to run it on the host as the server's OS user with no per-run
  approval, which would guard nothing since the command usually points at scripts the agent can
  edit. Refuse it to a host thread. [`HostCommands`](../../apps/server/src/projectRuntimes/HostCommands.ts) runs it.
- In a project that runs in a runtime, a project script runs on the host only if a person saved it
  as a `runOnHost` script, or for a host thread. `T3ProjectFileScript` has no such field, and
  `t3_project_create` and `t3_project_update` refuse to add, edit or drop one. An agent may start a
  saved one with `t3_project_action`, which takes only its id, in an approved runtime. Setup and
  settle hooks still skip host scripts.
- On the host, an agent below Full access cannot run project actions, in a host project or host
  thread. A runtime whose `routes.terminal` is off opens its terminals on the host, so the same
  applies, except for a saved host action.
  [`ProjectActions`](../../apps/server/src/project/ProjectActions.ts) checks both rules.
- An agent in a runtime can start a host thread, and that is accepted. `t3_thread_launch` takes
  `runIn: "host"`; the same agent can already launch a thread without a project, which runs on the
  host, under the same access-mode cap. Without `runIn`, threads an agent starts inherit the
  calling thread's placement. A runtime separates a project's tools and files from the host. It
  does not contain an agent that means to get out.
- A draft's Host choice comes from the client. A draft has no stored thread, so the client sends
  the choice with each git call and opens its terminals as host terminals. The server takes it only
  from a session that may launch threads
  ([`RpcGitPlacement`](../../apps/server/src/projectRuntimes/git/RpcGitPlacement.ts)).

### Desktop frontend selection

Only the [native picker](../../apps/desktop/src/window/DesktopFrontendPicker.ts) may grant bridge access
to a new source. Pin a canonical folder or origin plus worktree key. A port can change hands.
[Verify fresh proofs](../../apps/desktop/src/electron/FrontendServer.ts) for connections and assets.
Keep signing keys outside the served tree. The renderer may restore the bundled frontend.

### Reusable dev credential

The [dev token](../operations/00_development.md#reusable-dev-credential) grants admin access on
web dev servers only. Keep signing and revocation independent per host. Never fall back to it
after another credential fails.

## The environment is the filesystem boundary

`filesystem:read` covers the OS user's readable files. [Writes](../../apps/server/src/workspace/WorkspaceFileSystem.ts)
must stay under the workspace root after resolving symlinks.

[Signed assets](../../apps/server/src/assets/AssetAccess.ts) remain valid until expiry after revocation.
Recheck canonical file identity on serve. Only workspace HTML may load additional files beneath
its folder. Exclude hidden paths and links escaping the folder.
