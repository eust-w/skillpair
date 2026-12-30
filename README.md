# SkillPair

**Does this skill make *your* agent better?** Run the same tasks with and without a `SKILL.md` bundle. See which cases improved, which regressed, and whether the answer changes with the model.

[简体中文](README.zh-CN.md) · [Agent instructions](skills/skillpair/SKILL.md) · [Suite format](docs/suites.md) · [Community reports](https://github.com/eust-w/skillpair/issues?q=is%3Aissue%20is%3Aopen%20%22SkillPair%20v1%22%20in%3Atitle)

SkillPair is a local CLI **and** a skill your agent can use. Your agent drafts a task-specific test suite. The CLI checks coverage, runs fresh trials, grades outputs, and writes an offline HTML scorecard and JSON. No SkillPair account, hosted inference service or runtime dependencies. **No automatic result uploads.**

## Try it without a model

Node.js 22.14+ on macOS or Linux:

```sh
git clone https://github.com/eust-w/skillpair.git
cd skillpair
node bin/skillpair.js demo
```

Open `report.html` under the printed `out` directory. This offline demo uses a deterministic [routing client](examples/agent.js), not an LLM. It tests the harness, not model performance. For a `skillpair` command on your PATH, run `npm install -g .` from the checkout, or install directly from GitHub:

```sh
npm install -g https://github.com/eust-w/skillpair/archive/refs/heads/main.tar.gz
skillpair --help
```

## The easiest workflow: initialize once, then evaluate

For a normal project you do not need to remember the long `run` command. Initialize a
zero-secret config once (the command after `--` is only for a custom Agent):

```sh
skillpair init ./my-skill --agent custom --model MODEL -- node ./my-agent.mjs
# Native adapters work too:
# skillpair init ./my-skill --agent codex --model MODEL
# Agent-only evaluations need no skill directory:
# skillpair init --baseline-only --agent codex --model MODEL
```

Then use the short loop:

```sh
skillpair eval                 # first run auto-plans a suite, writes it, and stops for review
skillpair eval --dry-run       # inspect coverage and planned calls; launches no Agent
skillpair eval --confirm --open
skillpair latest               # compact scorecard for the newest local run
skillpair open                  # open its standalone HTML report
```

`eval` discovers `.skillpair/config.json`, `skillpair.config.json`, or a
`package.json#skillpair` block from the current directory and its parents. It creates
`.skillpair/suites/` and `.skillpair/runs/`, never overwrites an existing suite or run,
and resolves `./my-agent.mjs` relative to the project config. `--agent`, `--model`,
`--suite`, `--repeat`, `--pair`, `--models`, `--out`, and `--confirm` override config
values for one invocation. A generated suite is always saved for human review before
the real run. Reports stay local unless a human explicitly runs `publish`.

## Ask your agent

Give your agent the [SkillPair skill](skills/skillpair/SKILL.md) or ask it to read `skillpair guide`. For project-level discovery you can copy the `skills/skillpair` directory into `.agents/skills/` (Codex) or `.claude/skills/` (Claude Code) in your **evaluation project**, outside the target bundle. Keep the CLI installed separately.

> Read `skillpair guide`. Evaluate `./my-skill` with my Codex agent. Map each promised behavior to normal, edge and negative cases where applicable. Review what the suite misses, then show the dry-run count before spending anything. Compare the same suite on my two chosen models. Explain improvements and regressions by capability. Keep everything local; do not publish.

## What gets measured?

| Condition | Target files in task directory | Prompt | Question |
|---|---|---|---|
| `baseline` | No | User task | How good is the agent alone? |
| `auto` | Yes | Same user task | Does making the skill available help in normal use? |
| `forced` | Yes | Skill instructions + user task | What happens if the agent is explicitly given the instructions? |

`auto` does **not** prove invocation. `forced` also changes context length and wording. If only `forced` improves, investigate discovery before rewriting the skill. If the bundle supplies exclusive reference data, the gain can reflect access to that data. See [evaluation design](docs/suites.md#design-for-a-fair-comparison).

## Run your own evaluation

Use a **reviewed, trusted** skill and a separate evaluation directory. `MODEL` stands for an actual model supported by your installed agent. `plan` and `run` may transmit inputs to **your chosen providers** and incur charges. A dry run launches no agent or judge.

```sh
skillpair inspect ./my-skill
# Optional: one planning invocation. Or author a JSON suite with your current agent.
skillpair plan ./my-skill --agent codex --model MODEL --out suite.json
# Review the capability map, tasks and expected answers before proceeding.
skillpair check suite.json
skillpair run suite.json --skill ./my-skill --agent codex --model MODEL --repeat 3 --dry-run
# After review and budget approval, run the same plan:
skillpair run suite.json --skill ./my-skill --agent codex --model MODEL --repeat 3 --out .skillpair/a
```

- **Agent alone:** replace `--skill ./my-skill` with `--baseline-only`. No target bundle is needed. Use a suite based on the tasks you care about.
- **Just two conditions:** add `--pair auto` or `--pair forced` to a run with a skill. Default: all three.
- **Across models:** repeat the same run with another model and `--out .skillpair/b`, then `skillpair compare .skillpair/a/report.json .skillpair/b/report.json`. This checks local input fingerprints, conditions, profile, timeout and repetitions. It cannot verify third-party tool or judge versions.
- **Batch models:** run one reviewed matrix and keep each model's report with `skillpair batch suite.json --skill ./my-skill --agent custom --models model-a,model-b --out .skillpair/batch -- /absolute/agent`. The command writes one directory per model, `batch.json`, and `compare.json` when at least two models finish. A failed model is recorded in `failure.json`; completed models are retained.
- **Coverage:** `check` lists missing **declared capability × scenario** pairs. Incomplete suites cannot run. Mark lookalike tasks `"kind":"negative"` and no-side-effect/permission tests `"kind":"safety"`; these cases still count in the score and are shown in the report. This is not a guarantee that the suite captures the entire skill. [Example suite](examples/suite.json) · [Checks, binary fixtures and custom judges](docs/suites.md).

### Bring your agent

| Adapter | Default credential | How the skill is supplied |
|---|---|---|
| `--agent codex` | `CODEX_API_KEY` | `codex exec`, `.agents/skills/<name>/`, read-only planning, workspace-write trials |
| `--agent claude` | `ANTHROPIC_API_KEY` | `claude -p`, `.claude/skills/<name>/`, read/search tools plus Write/Edit/Skill for trials, no Bash |
| `--agent custom` | Only variables explicitly passed via `--env NAME` | Your executable, `.agents/skills/<name>/`, `SKILLPAIR_MODEL` in the environment |

The native CLIs are separate installs. Use current versions with the flags in [the adapters](src/runner.js). `--use-login` opts into your existing native profile instead of a clean home. It can introduce global skills, settings or credentials, and is refused if a known location already contains the named skill. **Prefer clean credentials.** A different agent/tool environment is a different experiment.

For custom agents, put the executable and arguments **last**, after `--`. Read the prompt from stdin, work in the provided current directory, write just the final answer to stdout, and exit zero. Use absolute paths for scripts. If your agent has no skill discovery, implement it in your adapter or use `--pair forced`.

```sh
skillpair run suite.json --skill ./my-skill --agent custom --model my-model \
  --env MY_MODEL_KEY -- /absolute/path/to/my-agent --noninteractive
```

#### OpenAI-compatible endpoints

The repository includes a dependency-free adapter for any endpoint that implements
`POST /chat/completions` (including compatible gateways). It never hardcodes a key and
uses `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_MAX_TOKENS`,
`OPENAI_TIMEOUT_MS` and `OPENAI_RETRIES` only when explicitly forwarded:

```sh
skillpair batch suite.json --skill ./my-skill --agent custom \
  --models model-a,model-b --repeat 3 --out .skillpair/batch \
  --env OPENAI_BASE_URL --env OPENAI_API_KEY --env OPENAI_MODEL \
  --env OPENAI_MAX_TOKENS --env OPENAI_TIMEOUT_MS --env OPENAI_RETRIES \
  -- node examples/openai-compatible-agent.mjs
```

A raw chat endpoint has no native filesystem skill discovery. This example adapter makes
`auto` reproducible by reading the mounted `SKILLPAIR_SKILL_PATH` as a system message;
`forced` uses the explicit skill text that SkillPair puts in the user prompt. For a real
agent with native skill loading, use its own adapter instead and treat the adapter as part
of the experiment. `--env` passes values from the parent process; never put keys in a suite,
command line, report, or repository.

## Interpret the scorecard

Each task passes only if **all** its checks pass. Rates are over case–repeat pairs. `deltaPP` is the change from baseline in **percentage points**. Wins are fail → pass, losses pass → fail, ties unchanged. The report shows per-capability and per-scenario results, failed check numbers, descriptive 95% intervals, repeat stability and agent wall time, excluding grading. Trial order rotates. Repeated attempts are **not** new independent examples. Intervals are descriptive; small changes are not proof of significance.

Fresh task directories and reduced environments limit accidental carryover; **this is not an OS sandbox**. Review all bundles, prompts, fixtures, executables and grading programs. Use a disposable VM with restricted network and no production credentials for untrusted inputs. Disk reports contain local identifiers, timings and fingerprints. Agent answers are excluded unless you request `--save-answers` (local JSON only). Your provider or agent may retain its own logs. [Operational details](docs/suites.md#execution-contract).

## Share only if you choose

The public platform is this repository's [GitHub Issues](https://github.com/eust-w/skillpair/issues). No repository write access is needed. Nothing is queued after a run. `preview` is offline. `board` and `publish` require GitHub CLI (`gh`) signed in to github.com.

```sh
skillpair preview .skillpair/a/report.json --label my-skill --model-label model-a --suite-label suite-v1
# Optional: run this YOURSELF, only if you want a public GitHub issue.
skillpair publish .skillpair/a/report.json --label my-skill --model-label model-a --suite-label suite-v1
skillpair board
```

`publish` shows the exact issue and requires a new typed code in an interactive terminal. Enter cancels. No `--yes`, CI, pipes, or saved consent. **Your GitHub account and timestamp are public.** Aliases default to `undisclosed`; choose only names you want to disclose. The allowlist includes aliases, adapter, profile type, case and repeat counts, aggregate pass rates, changes, wins/losses/ties and mean timings. It excludes original names, prompts, answers, files, paths, fingerprints and per-case rows. Demo and baseline-only reports are not accepted. If posting is unconfirmed, check Issues before retrying.

`board` reads canonical reports from the latest 100 open issues and pull requests, skipping PRs and malformed entries. Reports are **self-reported and unverified**, not a global leaderboard. Compare only equivalent tasks, agents and grading policies.

## Development

```sh
npm ci --ignore-scripts
npm run coverage
npm audit
```

Tests use deterministic fixtures and test doubles. They need no model credentials and post no issues. [MIT license](LICENSE).
