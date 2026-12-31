# Providers

## Choose the integration shape

Generic [ACP](../user/providers-acp.md) follows the spec. No per-agent branches, private APIs or
vendor credential and history readers. Report violations upstream with a minimal transcript and
spec section. Fix misleading T3 permission claims here.

A dedicated driver needs explicit maintainer approval. Precedent grants no exception.
Reserve [ACP flavors](../../packages/provider-acp) for first-party extensions and native
[adapters](../../packages/provider-core/src/server/ProviderAdapter.ts) for non-ACP protocols.
Use `ProviderHost` instead of importing the server. Keep client exports browser and mobile safe.

## Review boundaries

<<<<<<< HEAD
## Honest capabilities and permissions

- **Declare only what the provider actually supports.** Turn off fork, rollback, steering, or
  subagent capabilities the provider lacks so orchestration degrades cleanly (for example, portable
  context handoff for forks). A capability left enabled that fails at runtime is a bug.
- **Never emulate missing permission modes.** Expose only modes the provider enforces natively; do
  not fake a mode by auto-answering approvals in T3. Unoffered stored modes fall back to Supervised.
  Pass native approval and question option IDs through unchanged, and ensure every request can be
  declined.
- **Hide plan mode unless it produces proposed-plan cards.**
- **Startup phases come from real signals.** An adapter reports the step a starting turn is on as
  `startupPhase` on its provider session, and only when the protocol says so: a notification or an
  awaited request with one meaning, never a timer. Clear it the moment the provider can be doing
  something else. Clients show it until the run's first output. A session that serves several
  threads names the one it describes with `startupPhaseThreadId`.
  Before a turn opens, even before the server has the send, clients show "Starting" only when the
  session is not live or reports a phase. A live session with no process reports `launch` while no
  turn is open; an open turn, even one being stopped, would read it as starting.
  Nothing an adapter emits during `openSession` is visible, because the session is not attached yet.
  Turn start republishes `runtime.providerSession`, so a phase that spans it must be on that record.
- **Reject conversation rollback before touching files** when the provider cannot roll back its
  conversation (see [checkpoints](./01_architecture.md#turn-completion-and-checkpoints)).

## Process, setup, and security boundaries

- **Health checks must stay passive.** Background status and model probes must never open a session
  that starts MCP servers, runs hooks, or launches a login flow. Reserve heavier probes for explicit
  refresh or setup.
- **A shared agent process carries nothing of one thread.** Threads of one Antigravity instance use
  one `agy` through [`SharedAcpProcess`](../../packages/provider-acp/src/server/SharedAcpProcess.ts),
  which gives each thread's runtime a connection that looks like a private child. Anything only one
  thread may see, such as its MCP credential, stays out of the process environment and reaches the
  commands of that thread's session instead. Share only an agent proven to keep the sessions of one
  process apart: MCP headers, working directory, cancel, and `session/close` ending the session's
  background work. `agy` keeps the MCP commands it starts until it exits, so a thread that needs one
  gets its own process.
- **Updates run only through a provably owning installer.** Prove ownership from the resolved
  executable path (or use a self-updater that checks its own install); leave ambiguous, pinned, or
  read-only installs (such as Nix) manual-only.
- **Attachments stay outside the project workspace.** Never copy uploads into the project tree to
  bypass a provider's sandbox or approval rules.
- **T3 MCP tools.** Inject the thread's authenticated MCP server so agents can reach T3 tools, and
  keep turns working if that server is unreachable.
- **Runtime sessions.** Only Claude, Codex and Pi run in a runtime, through its exec launcher. Killing
  the host process does not stop them, so stop them inside. Argv, env, and protocol cwds use
  runtime paths; T3's host reads keep host paths. A provider package cannot import the server, so
  it starts its agent through
  [`RuntimeAgentLaunch`](../../packages/provider-core/src/server/RuntimeAgentLaunch.ts). Pi names
  a session by its file, so in a runtime its sessions and T3's extension files live in one folder
  that the path check requires the runtime to share.

## Model manifest

The bundled [`model-manifest.json`](../../apps/server/src/provider/model-manifest.json) enables
offline startup while remote fetches from `main` update metadata between releases. A bundled
manifest outranks the cached remote copy by `updatedAt`, so **bump `updatedAt` on every edit**.
Declare broken-version minimums in the manifest policy rather than as driver constants. Test catalog
and adapter semantics with synthetic model names so adding a model never requires duplicating config
in tests.

## Cross-provider traps and testing

Prove adapter behavior with replay fixtures recorded from the real provider and replayed through the
real orchestrator, adapter, and projections. Hand-written protocol frames guess at wire behavior; use
unit tests for pure logic and failure paths a real provider cannot trigger on demand. Drive new
adapter tests through `@t3tools/provider-testing/adapterHarness`, wire every `ProviderAdapter`
into `@t3tools/provider-testing/adapterContract` for shared lifecycle and fault conformance, and
reuse `@t3tools/provider-acp/testing` (`makeAcpContractDriver`, `AcpScript`) across ACP flavors
instead of copying runtime stubs or JSON-RPC frame builders.

Traps that have broken multiple adapters:

- **Lazy config advertisement.** Providers often advertise options only after a session opens or a
  model runs. Wait for advertisement before applying settings, and skip unoffered stored options
  rather than failing.
- **`"Default"` is a sentinel, not a model ID.** Never send it to a provider; clear or reset the
  session's model selection instead.
- **Early Stop.** Cancelling before the provider registers the prompt can be ignored or strand a
  session. Gate cancellation on the provider's turn-started signal.
- **Work outliving a turn.** Background tasks, subagents, and provider-initiated continuations can
  report after T3's turn settles. Route subagent updates by subagent (not active run), request
  continuations when needed, and report pending background work so idle cleanup does not kill the
  session. A detached server the agent started, such as a dev server or a database, also ends with the
  provider process (a shared one ends with its last thread), and no provider reports it. Check for a listening one before any optional
  process replacement.
- **Terminal settlement.** Every terminal path (completion, Stop, provider error, process exit) must
  settle open tool calls, subagents, and pending requests.
- **Usage limits.** Classify quota/rate-limit errors as `usage_limit` (with reset time when
  available) rather than generic failures.
- **Symlinked workspaces.** Test symlinked paths (such as macOS `/tmp`); providers that compare
  canonical paths break if cwd handling disagrees.
=======
- Isolate caches, sessions and credentials by instance. Strip unconfigured ambient credentials.
  Scope native IDs to session and thread. Route late updates by subagent. Never settle its parent.
- Pass the thread's authenticated T3 MCP server to the provider. Keep turns running if it's unreachable.
- [Shared processes](../../packages/provider-acp/src/server/SharedAcpProcess.ts) must isolate cwd,
  MCP credentials, cancellation and cleanup. Never put thread credentials in shared env.
  Give `agy` a private process for MCP commands because it keeps them alive past session close.
- Expose only permission modes the provider enforces natively. Never emulate a mode by
  auto-answering approvals. Fall back to Supervised if a saved mode disappears.
  Preserve native option IDs and always allow users to decline.
- Advertise only supported capabilities. Plan mode requires plan cards.
  Wait for advertised options. `Default` clears model selection.
- Keep probes passive. Never start MCP, hooks or login in background checks. Update only proven
  installer-owned binaries. Keep uploads outside the workspace.
- Gate Stop on the provider's turn-start signal. Settle pending tools, subagents and requests
  on every exit. Check pending work and listening servers before recycling a process.
- Report quota and rate limits as `usage_limit` with the reset time when known.
- Bump `updatedAt` on every [manifest](../../apps/server/src/provider/model-manifest.json) edit.
  Replay real recordings through orchestration. Register every adapter in `adapterContract`.
>>>>>>> refs/upstream-tags/v0.1.19-nightly.20261231.7071^{commit}
