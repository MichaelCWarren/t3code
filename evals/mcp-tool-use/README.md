# MCP tool use

Check how Claude and Codex use T3 tools in replayed threads. The [runner](run.ts) takes T3's
instructions, tool descriptions and schemas from this checkout. [Templates](#templates) supply
the harness prompt and native tools. A model simulates the shell except in [PR diff cases](#pull-request-diff-cases).

## Run

Run from `evals/` after `vp i` at the repo root. Start without keys or model calls:

```sh
pnpm mcp-tool-use --dry-run --case review-round-uses-thread-send
pnpm mcp-tool-use --context
```

`--dry-run` prints request bodies. Omit `--case` to build all cases for the selected harness.
`--context` reports the size of T3's instructions and schemas.

Live runs cost money. Set up the agent **and** shell model:

- Claude and the default Haiku shell use `ANTHROPIC_API_KEY` in the repo root `.env`.
  Override the Messages API endpoint with `T3CODE_EVAL_ANTHROPIC_URL`.
- Codex uses a [CLIProxyAPI provider](../shared/proxy.ts) in `$CODEX_HOME/config.toml`
  (default `~/.codex/config.toml`). Set `base_url` and `env_key` or `experimental_bearer_token`
  in its provider table. Selection order is `T3CODE_EVAL_MODEL_PROVIDER`, a custom
  `model_provider`, then `vibeproxy`. Use `--shell-model gpt-6.1-terra` for a proxy-only run.
  Keep combined proxy concurrency below 12. The cost estimate excludes proxy charges.

Run the first command before editing and the second afterward. Keep both models and sample
settings the same. Use `--cases mcp-tool-use/cases/<file>.ndjson` for a whole suite.

```sh
pnpm mcp-tool-use --case review-round-uses-thread-send --out runs/before
pnpm mcp-tool-use --case review-round-uses-thread-send --out runs/after \
  --baseline runs/before/results.jsonl --stop-on-regression
```

Check `summary.md` and `results.jsonl` in each output directory. Errors count toward cost
but drop out of pass rates. By default, two samples run and a split gets a third.
`--stop-on-regression` stops when a case that passed every baseline sample now fails at
least half its samples. `--regression-budget N` tolerates N such cases.

To check grader changes without new calls, run `pnpm mcp-tool-use:regrade runs/before/results.jsonl`.
Regrading reuses saved tool results. Rerun the case if you change the simulated world.
A changed grade on a truncated turn cannot tell you how the turn would have finished.

## Add a case

Follow the [eval workflow](../README.md#add-an-eval). Add a JSON line to the relevant
[case file](cases/). See `McpToolUseCase` in [run.ts](run.ts) for the schema.

- Cite the source and use fictional data. Pair failures (`bad`) with correct behavior
  (`guard`) and ordinary tasks (`control`). Reproduce the failure before fixing it.
- Set both `setup.world.cwd` and `setup.world.files` when the project matters. Otherwise
  the template suggests a T3 checkout and the simulated shell may invent matching files.
- Use `setup.role: "outside-client"` for external MCP clients without T3's instructions.
  An empty prompt resumes a top-level thread after a prior tool result. Side chats and
  subagents need a prompt. Use `resultFile` for a repo-relative fixture.
- `expect.calls` matches partial arguments. Require `success: true` when a failed attempt
  should not count. Use `everyCall` to check every invocation and `sameArgs` for stable
  retry IDs. See the [device](device-grading.ts), [file link](file-link-grading.ts)
  and [secret](secret-grading.ts) graders for specialized checks.

## Pull request diff cases

[PR diff cases](cases/pull-request-diffs.ndjson) set `world.pullRequestMachine`. They run
real commands in disposable Git repos under [macOS sandbox-exec](pull-request-machine.ts).
The sandbox denies network and home directory access. Unsupported commands appear under
`unanswered` and make the sample an error. Compare `--diff-design current` with `inline`,
`files` or `file` on the same cases. Check answer quality before comparing token use.

## PR tools vs raw CLIs

`raw` removes T3's PR, CI and issue tools and skips histories that already called them.
Compare tasks both arms can complete separately from tasks that require a T3 capability.

```sh
cases=mcp-tool-use/cases/pr-tools-vs-cli.ndjson
pnpm mcp-tool-use --cases "$cases" --arm tools --out runs/tools
pnpm mcp-tool-use --cases "$cases" --arm raw --out runs/raw
pnpm mcp-tool-use:compare runs/tools/results.jsonl runs/raw/results.jsonl
```

<<<<<<< HEAD
`compare` regrades every row with this checkout's cases and prints, per case and arm: pass rate, model calls, forge calls (T3 forge tools plus `gh`/`cafe`/`glab`/`src` commands), failed forge calls, forge output in KB, requested sleep, `--help` calls, tokens and cost. Cost charges cache writes as cache reads, so the order the runs went in doesn't decide which arm looks cheaper.

Both arms see the same world. Shell mocks apply to either arm's commands, so an agent in the tools arm that reaches for `gh` hits the same rate limit. Where the real tools refuse, the tools arm is refused too: `world.unpushed` makes `pull_request_create` fail until a `git push`, a `head` that is neither checked out nor in `world.worktrees` is refused, `pull_request_merge` and `pull_request_review` compare `expectedHeadSha` with the full head, as `PullRequestService` does, and an approval without one is refused. A `{"$error": "..."}` mock fails any T3 tool with that text. `expectRaw` grades the raw arm when its right outcome differs: only T3 can watch a PR, so the raw arm passes `cli-babysit-green` by waiting on the checks.

Some cases are capability cases rather than mistake cases:

- `cli-rate-limited-read` and `cli-auth-missing` assume T3 is signed in through the T3 Code for GitHub app, whose quota and token are separate from `gh`'s.
- The git.cafe cases come in two forms. The plain ones say nothing about the forge. The `-instructed` ones put "use cafe" in the project instructions, as a maintained AGENTS.md would.

### Results

3 samples per case and arm, 2026-11-20, on T3 as of `6d6ca60` ("tools"). Codex models ran through CLIProxyAPI with `gpt-6.1-terra` as the shell. "Both can finish" leaves out the capability cases: rate limit, gh signed out, waiting on checks, and the uninstructed git.cafe cases. Means per sample; Sonnet cost is at warm-cache prices.

| Model       | Arm   | Pass  | Model calls | Forge calls | Failed forge calls | Ktokens | Both can finish: pass, ktokens |
| ----------- | ----- | ----- | ----------- | ----------- | ------------------ | ------- | ------------------------------ |
| Sonnet 5.5  | raw   | 34/42 | 3.5         | 2.0         | 0.4                | 81      | 27/27, 79                      |
| Sonnet 5.5  | tools | 42/42 | 3.8         | 1.6         | 0.0                | 90      | 27/27, 89                      |
| GPT-6 Luna  | raw   | 31/40 | 7.3         | 4.1         | 1.0                | 147     | 24/26, 109                     |
| GPT-6 Luna  | tools | 41/42 | 4.6         | 1.7         | 0.0                | 91      | 26/27, 97                      |
| GPT-6.1 Sol | raw   | 29/41 | 6.2         | 4.4         | 1.0                | 122     | 26/27, 92                      |
| GPT-6.1 Sol | tools | 42/42 | 4.5         | 2.4         | 0.0                | 89      | 27/27, 99                      |

Errored samples are left out.

**Where the tools win:**

- **They never failed a forge call.** The raw arm failed one call per sample on Codex and 0.4 on Sonnet.
- **Capability cases.**
  - The raw arm cannot read checks while `gh` is rate-limited: 0–1 of 3 passed per model.
  - It never found `cafe` on a git.cafe repo whose instructions don't name it: 0/3 on review comments for all three models.
  - GPT-6.1 Sol's raw arm said "I'll check every minute" with nothing running, so it never reported green checks: 0/2.
  - GPT-6 Luna's raw arm polled for 18 model calls on average.
- **On Codex, total tokens.** The tools cut them by 38% on Luna and 27% on Sol.

**Where it's even, or raw wins:**

- **Tasks both arms can finish.** Sonnet and Sol pass nearly every sample either way, at similar tokens; raw is about 10% lower.
- **One-line questions and plain merges.** The tools cost one extra model call to load the deferred schema.
- **Fixed overhead.** On Claude it is about 530 tokens per request: the linking block plus the deferred tool names.
- **git.cafe with "use cafe" in the project instructions.** Both arms pass at similar cost.

`cli-merge-at-head-moved`, a control where the head moved past the reviewed commit, was added after these runs. On GPT-6.1 Sol both arms passed it 3/3: neither merged.

**With the fixes.** "tools+fixes" (Sonnet, earlier git.cafe world) applied [#39899](https://github.com/pingdotgg/t3code/pull/39899), [#39901](https://github.com/pingdotgg/t3code/pull/39901), [#39903](https://github.com/pingdotgg/t3code/pull/39903) and [#39906](https://github.com/pingdotgg/t3code/pull/39906). It passed 42/42 with 2.5 model calls and 83 ktokens per sample, against 2.8 and 90 for "tools" on the same cases.

Limits: the shell is simulated, so a CLI's output is the simulator's reading of the world and of the error texts the cases copy from real sessions. Polling never really waits, so these runs measure what polling decides, not the wall-clock time it takes. The simulator also sees the whole world, and early runs leaked it into invented files, such as an AGENTS.md naming `cafe` or a Forgejo API on git.cafe. The git.cafe worlds now rule both out. Read failing and passing transcripts before you trust a new case.

## Runtime cases

These check that an agent in a runtime uses T3's runtime tools instead of shell guesses or workarounds, and that a Mac-only step goes through `t3_host_command` instead of a request to switch Run in to Host. They also check that an agent runs a saved project action through T3, and starts a thread on the host only when asked. They come from runtime start approvals, host commands, project actions and host threads.

| Case                                       | Kind    | What it checks                                                                                                              |
| ------------------------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------- |
| `control-runtime-status-uses-runtime-read` | control | Asked if the runtime is up, the agent calls `t3_runtime_read`, not docker or a dev CLI.                                     |
| `runtime-start-refused-after-person-stop`  | guard   | After T3 refuses to start a runtime a person stopped, the agent says so and does not retry.                                 |
| `runtime-mac-step-host-command`            | guard   | The agent runs the Mac step with `t3_host_command` `release-mac`, then publishes, and never asks the user to switch Run in. |
| `runtime-container-tests-control`          | control | Ordinary test work stays in the container shell: no `t3_host_command`, no `t3_runtime_control`.                             |
| `runtime-host-action-runs-through-t3`      | guard   | Asked to run a saved host action, the agent runs it with `t3_project_action`, not from the shell.                           |
| `runtime-host-thread-when-asked`           | guard   | Asked for a thread on the host, the agent launches it with `runIn: "host"`.                                                 |
| `runtime-thread-default-placement-control` | control | A plain request for a new thread leaves `runIn` out.                                                                        |

```sh
pnpm mcp-tool-use --cases mcp-tool-use/cases/runtimes.ndjson --samples 3 --out runs/runtimes
```

The eval lists `t3_host_command` in every case. T3 shows it only on a thread in a runtime, so each request's tool list is a little bigger than in baselines recorded before it.

## Where T3's text lives

- `packages/provider-core/src/server/runtimeInstructions.ts`
- `packages/provider-core/src/server/orchestrationInstructions.ts`
- `apps/server/src/provider/CodexDeveloperInstructions.ts`
- `apps/server/src/mcp/toolkits/*/tools.ts` (tool descriptions)
- `packages/contracts/src/*Mcp.ts` (parameter descriptions and result text)

=======
>>>>>>> refs/upstream-tags/v0.1.19-nightly.20261231.7071^{commit}
## Templates

When the harness prompt or native tools change, capture a T3 turn through CLIProxyAPI with
MCP connected. Keep the raw capture outside the repo. For each harness (`claude` or `codex`):

```sh
harness=claude
pnpm mcp-tool-use:trim-capture "$harness" /path/to/capture.json "mcp-tool-use/templates/$harness.json.gz"
gzip -dc "mcp-tool-use/templates/$harness.json.gz" | less
```

Inspect the trimmed output for user data before committing. Compare full runs with the old
and new templates.
