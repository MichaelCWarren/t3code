# Runtimes

A runtime is a container or dev environment that a project runs inside. When a project's **Run in** setting names a runtime, Claude, Codex and Pi sessions, terminals, project scripts, and git run inside it instead of on your machine. Other providers show "not supported in a runtime", but a [host thread](#host-threads) runs any provider on your machine. From a thread in a runtime you can still open a terminal on your machine with **New host terminal** in the terminal drawer, and it is marked Host.

## Get started

1. Open **Settings → Runtimes** and choose **Add runtime**.
2. Pick a preset. Only the Devcontainer (`dev`) preset is tested; the others are marked **Unverified**, so read their commands before you rely on them.
3. Choose **Test** to check that T3 Code can read the runtime's status. Turn on **Check shared paths** to confirm the folders below are visible inside it. Test never starts or stops the runtime.
4. Open the project's settings and set **Run in** to the runtime, or leave it on **Auto**.

## Auto

**Auto** picks the first runtime in your list that has a detect path that exists in the project, such as `.devcontainer/devcontainer.json`. Relative detect paths are inside the project. Paths that start with `~`, such as the Devcontainer preset's `~/.dev/devcontainers/{name}`, are on the machine T3 Code runs on. The Dev Containers CLI preset detects `.devcontainer/devcontainer.json` and `.devcontainer.json`. The Docker Compose and Docker container presets have no detect path, so Auto never picks them; choose them in the project's **Run in**. The row shows which runtime Auto picked and the path that matched. If nothing matches, the project runs on the host.

You can also set `runIn` in the project's [`t3.json`](./t3-json.md).

## Starting a runtime

The first start of a runtime for a project has to come from you. Sending a message in one of the project's threads that runs in the runtime counts: the thread shows **Starting…** while the runtime builds, then runs the turn. A message in a [host thread](#host-threads) doesn't start or approve it. You can also choose **Start runtime** from the runtime control in thread details, or **Start** in the **Runtime** tab. Agents, scheduled tasks, and guests never make that first start; until you have started it, their turns fail and ask you to start it. After that, T3 Code starts the runtime for that project on its own whenever it is needed, and an agent can restart a runtime you have started before.

T3 Code asks again after the runtime's commands or its definition files change, for example `.devcontainer/` or the dev preset's folder. The next start must then come from you.

While a runtime starts, its row and the **Runtime** tab show when the start began and the last line its start command printed. **Cancel start** ends the start command and runs the stop command, if the runtime has one. Without a stop command, a runtime that already reports running stays up, and Cancel says so. Turns waiting for the runtime fail. A Cancel that arrives after the start finished does nothing. A start that fails shows its full error in the **Runtime** tab.

After you stop a runtime or cancel its start, nothing starts it again, not even an agent, until you start it or send a message. This holds across restarts. Removing the runtime from Settings withdraws your approval, so adding it back asks again.

## Same paths inside the runtime

The project folder, its worktrees folder, and T3 Code's attachments folder must exist at the same paths inside the runtime. If a folder is missing there, add a bind mount at the same path and rebuild the runtime. If the paths cannot match, add a path map entry under **Settings → Runtimes** instead. The path map also covers file paths an agent in the runtime writes in chat, such as screenshots and file links, so they open in T3 Code. A path outside the map still opens from the host.

A file or folder you drag, paste or pick from outside the shared folders goes in as its runtime path when the runtime can see it. Otherwise T3 Code copies it into its attachments folder, and edits don't reach the original. Items over 1 GB are refused; mount them instead. Copies are deleted with the thread, or after 7 days.

Claude and Codex keep their history in `~/.claude` and `~/.codex`. Mount these in the runtime user's home so that sessions there can resume earlier conversations. If one isn't shared, the thread shows a warning, and that provider still runs with its own history inside the runtime.

Pi is stricter: its sessions folder, `~/.pi/agent/sessions` on the machine T3 Code runs on, must be shared at the same path, or through a path map entry. A Pi turn fails with the missing folder's name until it is. See [Pi in a runtime](./providers-pi.md#pi-in-a-runtime).

**Settings → Tools** lists, under **Found in your agents**, the MCP servers agents load from their config files inside a running runtime.

Agents in a runtime reach T3 Code's tools through the runtime's host address. If the runtime can't reach it, the thread and the path check show a warning, and agents run without those tools.

## Environment variables

T3 Code never sends the values under **Variables** to any connected app; they show as `••••••`, and saving keeps them. They are still stored in plain text in the server's settings file, so for a secret, add its name under **Passed through from <environment>** instead. That forwards the variable from the environment T3 Code runs in.

T3 Code also forwards its own `CLAUDE_`, `T3CODE_` and `MCP_` variables, such as `CLAUDE_CODE_OAUTH_TOKEN`. It skips the ones that point at a file, folder or program on this machine, such as `CLAUDE_CONFIG_DIR` or `CLAUDE_CODE_SHELL_PREFIX`, because that path usually doesn't exist in the runtime. If it does, add the name under **Passed through from <environment>**.

## Runtime tab

A project that runs in a runtime shows a box icon under the composer, in the project picker, and at the end of the machine row in thread details. In the sidebar, each thread that runs in the runtime shows the box next to its machine name; a [host thread](#host-threads) shows its machine name without it. The color is the state: green is running, grey is stopped, amber is starting, and red is an error. Open it to **Start**, **Retry** or **Stop** the runtime, or to **Cancel start** while it starts. It also shows who stopped a stopped runtime. To change where the project runs, set **Run in** in the project's settings; it applies to every thread in the project except [host threads](#host-threads), which show **Host** instead. **Stop** asks first, and agents, terminals and turns running in the runtime end, including ones started on other devices. Host threads keep running.

Open the **Runtime** tab in the right panel to see the runtime's state, start, stop, or retry it, and read the last path check. The tab also shows each panel set up for the runtime, such as the job queue in the Devcontainer preset. A panel's command runs only while the tab is open, unless it shows counts. Turn on **Show running and queued counts in thread details** for a panel to count its running and queued rows on the runtime control in thread details. When the panel's rows name threads, as the Devcontainer job queue's do, the control counts only that thread's jobs, including those of its subagents and side chats, and each subagent and side chat shows its own counts on its row in thread details and the **Subagents** tab. Its command then also runs while that control is on screen and the runtime is running. Unless the panel's command uses `{threadId}`, the sidebar also shows each thread's counts on its row and the folder's total on its header, so the command also runs while the sidebar is open and the runtime is running. A thread's counts sit next to its provider icon; to move or hide them, drag **Running and queued jobs** under **Settings → Appearance → Sidebar thread rows**. The Devcontainer preset turns this on for its job queue. A panel can offer row actions, such as cancelling a job. They always ask before they run, and they run the command from your runtime settings. A host panel that uses no project placeholders, like the Devcontainer job queue, is shared by every project on that runtime and runs once.

## Host threads

In a project that runs in a runtime, a host thread runs on your machine instead. Any provider works in it, not only Claude, Codex and Pi.

On web or desktop, pick **Host** from the runtime control under the composer before you send the first message. It works with the project folder or with **New worktree**. After the first message, the composer and thread details show **Host**. The mobile app can't start a host thread, but it can use one started elsewhere.

To go back, choose **Fork to Host** or **Fork to <runtime>** in the thread menu in the header, or in the command palette. It makes a new thread from the latest stable point of the thread, on the other side. The original thread stays as it is. **Fork to <runtime>** doesn't show for providers that can't run in a runtime.

- The choice is fixed when the thread is created.
- Everything for the thread runs on your machine, including its agent and provider session, terminals, git, project actions and scripts, and worktree creation.
- Files the runtime installed, such as `node_modules` and build output, were built for the runtime. Builds, tests and git hooks (for example, a commit hook that runs your linter) may fail on your machine, and you may need to install the project's tools there.
- Starting a host thread in a new worktree runs the project's setup script on your machine. Settle scripts run there too.
- Stopping the runtime doesn't stop host threads. A host thread never starts the runtime and doesn't need it running.
- A fork to the other side continues the provider's own conversation only when `~/.claude` and `~/.codex` are mounted in the runtime. Without them, its first message is slower and the fork starts from a summary of the thread. See [Same paths inside the runtime](#same-paths-inside-the-runtime).
- An agent can start a new host thread when you ask for one, even from a thread in the runtime. Otherwise threads an agent starts, such as subagents, delegated tasks, forks and side chats, follow the thread that started them.

Servers in a host thread already listen on your machine, so previews work as they do in a project on the host, with no port forwarding.

## Servers and previews

While a runtime is running and servers or previews are on screen in its threads, T3 Code forwards every port a server listens on inside the container to the same `localhost` port on the machine T3 Code runs on. Previews and the Browser panel can then reach it from any device. A port already in use on that machine isn't forwarded. Forwards end when the runtime stops. The container needs `nc`, `ncat`, `netcat`, or `socat` installed; slim images often have none of them.

Forwarded ports that answer as a web page show under **Servers** in the project's threads, labelled **Runtime**, and as previews. A port with an address shows under that name, such as a `.test` name, with its localhost port underneath. Click it to open the preview. ⌘-click or Ctrl-click opens the address in your browser on the machine T3 Code runs on; elsewhere it opens the port, because those names only resolve on that machine. They can't be stopped from T3 Code.

Opening a `localhost:<port>` address in the Browser, or an agent opening one, forwards that port right away when the runtime's container listens on it. If another program on the T3 Code host already uses the port, the tab says so instead of showing that program.

A runtime's **Ports** command (under **Settings → Runtimes**) is still how you list the host ports its container publishes, and it can give each one an address. The Docker presets come with one that lists ports only. Other presets have none, so add your own if you want addresses. Only published ports keep the project's agent sessions loaded while they answer.

The **Ports** command also runs when a session is idle-checked. Reading what the container listens on happens only while servers or previews are on screen. Neither runs unless the runtime is running.

## Host commands

Some steps have to run on your own machine even while a project runs in a container, such as a release build that needs your Mac's tools. A host command lets an agent ask T3 Code to run one of those steps.

Add one in **Settings → Runtimes**, under **Host commands**. Give it a name, a label, the arguments (one per line), and an optional timeout. The agent asks for a command by name. It can't send its own command.

A host command runs on the machine T3 Code runs on, in the thread's worktree, or in the project folder when the thread has none. Arguments can use `{projectRoot}`, `{cwd}`, `{name}`, `{threadId}`, and `{runtimeId}`. The timeout defaults to 10 minutes and can be at most 60 minutes.

A host command only runs for threads that run in that runtime. A [host thread](#host-threads) can't use one, because it already runs on your machine. If T3 Code picked the runtime up from the project's files, it also waits until you approve the runtime by starting it or sending a message in one of the project's threads that runs in it, or set it as the project's **Run in**.

## Run a project action on your machine

To run a step on your machine yourself, such as `./scripts/release.sh`, turn on **Run on the host** when you add or edit a project action. The action opens in a host terminal instead of the runtime, and its menu entry ends in "(on host)". In a host thread, every action already runs on your machine. A host action never runs on worktree creation or when a thread settles. The mobile app lists host actions but can't start them.

You can also ask an agent to run a project action by name, on your machine or in the runtime. It runs in a terminal of the agent's thread, and the agent can read its output and stop it. Any agent in the runtime can start a host action, in any access mode, so save only commands you are fine with an agent running. Agents can't add, change, or remove a host action. In a thread that runs on your machine, an agent needs Full access to run actions and can't run them in plan mode. The same goes for actions other than host actions if the runtime opens its terminals on your machine. Subagents can't run actions.

## If a runtime is removed

A project whose **Run in**, or `runIn` in its `t3.json`, names a runtime this server doesn't have shows it as missing. In threads that run in it, turns, terminals, scripts and git changes fail with an error until you set **Run in** to Host or add the runtime. They do not fall back to the host. Git status still shows. [Host threads](#host-threads) in the project keep working, because they don't use the runtime.

Runtimes are not available when the T3 Code server runs on Windows. **Settings → Runtimes** says so there, and projects run on the host.
