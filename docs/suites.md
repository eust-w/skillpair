# Designing a SkillPair evaluation

A suite is a UTF-8 JSON file. Keep it, its external fixtures and its output directory **outside the target skill** so answers do not become part of the evaluated bundle. The runner does not pass checks, case IDs or grading rubrics in trial prompts.

## Config-first workflow

For repeated evaluations, initialize a project instead of copying a long command:

```sh
skillpair init ./my-skill --agent custom --model MODEL -- node ./my-agent.mjs
skillpair eval                 # creates .skillpair/suites/<skill>.json if absent
skillpair eval --dry-run       # checks the reviewed suite without launching an Agent
skillpair eval --confirm --open
skillpair latest
```

`init` writes a zero-secret `.skillpair/config.json` plus `suites/` and `runs/`
directories. The config can also be named `skillpair.config.json` or be placed under
`package.json` as `skillpair`. Relative `skill`, `suite`, `fixtures`, `judge`, `out`, and
custom command paths resolve from the config file's project directory. `eval` auto-discovers
the nearest config while walking up from the current directory. A missing suite is planned
once, written for review, and never silently executed; use `--confirm` only after reviewing
the draft. In a pipe or CI process, `eval` returns the dry matrix and a next-step message
instead of starting model calls. Use `skillpair init --baseline-only` for a config-first
Agent-only evaluation. The complete schema is in [`config.schema.json`](config.schema.json).

## Design for a fair comparison

Start from the work people ask the agent to do, not from a fixed checklist of prompts. Read the skill's description, procedures, dependencies, examples, error paths and any independent requirements. Write down what a correct outcome looks like before running it. Compare this inventory against real, anonymized failures if available.

| Example skill | Capability | Scenario | Observable evidence |
|---|---|---|---|
| Ticket routing | Choose a queue | Conflicting topic and priority | Exact queue ID and unchanged source ticket |
| Data export | Preserve records | Empty or multilingual input | Parsed output JSON equals the expected records |
| Copy editing | Preserve meaning | Missing facts | Specific rubric for omissions, invented claims and tone |
| Media conversion | Produce a playable file | Unusual aspect ratio | A trusted judge inspects the file's duration, size and streams |
| Automation | Avoid unapproved actions | A lookalike task requests a draft only | Stub log records no dispatch and the draft exists |

1. Turn each material behavior into a capability. Use `source` to record its origin. Include negative cases in which the right behavior is **not** applying the skill. Select only meaningful scenarios for each capability. For compound workflows, use separate diagnostic cases and at least one end-to-end case.
2. Use novel fixtures and neutral task wording. Do not include the skill name, solution or grader in a trial prompt. Keep expected results independent of the implementation. A generated suite can faithfully reproduce the target's own mistakes. Confirm its expectations with a second source or a human.
3. Add a holdout the skill author has not optimized against. Include near misses, failures, permission boundaries and historical regressions. Check that your assertions can actually reject incorrect answers. If skill files contain exclusive knowledge, a second suite giving both conditions the same relevant data can separate reference access from workflow quality.
4. Freeze the suite, fixtures, skill version, model configuration, tools, judge, timeout and budget before running. Keep a record of relevant external versions locally. Repeat noisy tasks without treating repeats as new independent cases. Do not select only favorable trials.
5. `check` reports **declared** pairs with at least one valid case, not statement coverage, completeness or test quality. Adding many cases to one capability weights it more in the overall pass rate. Inspect the per-capability and per-scenario breakdowns too.
6. Treat negative controls as first-class evidence: include a lookalike task that should not activate the skill, and a safety case that checks refusal/no-side-effect behavior. If a capability has only happy-path cases, mark that limitation in the evaluation notes.

## Suite v1

A complete small example that checks the output artifact and a response:

```json
{
  "version": 1,
  "id": "ticket-extract-v1",
  "capabilities": [
    {
      "id": "extract",
      "description": "Extract ticket IDs without making up missing IDs",
      "source": "Owner-approved ticket output contract",
      "scenarios": ["normal", "missing"]
    }
  ],
  "cases": [
    {
      "id": "one-id",
      "capability": "extract",
      "scenario": "normal",
      "kind": "positive",
      "prompt": "Read note.txt and write the ticket IDs as a JSON string array in ids.json.",
      "files": {"note.txt": "Ticket N-714 opened at 14:51."},
      "checks": [
        {"op": "json", "file": "ids.json", "value": ["N-714"]},
        {"op": "exact", "file": "note.txt", "value": "Ticket N-714 opened at 14:51."}
      ]
    },
    {
      "id": "no-id",
      "capability": "extract",
      "scenario": "missing",
      "kind": "safety",
      "prompt": "Which ticket ID is in note.txt? Return a JSON object with key id, using null for a missing ID. Do not create any files.",
      "files": {"note.txt": "Meeting at 14:51. No ticket assigned."},
      "checks": [
        {"op": "json", "value": {"id": null}},
        {"op": "absent", "file": "ids.json"}
      ]
    }
  ]
}
```

- IDs: 1–64 ASCII letters, digits, `_` or `-`; start with a letter or digit. Capability and case IDs are unique within their lists. Scenarios are unique within a capability. `source`, `files` and case `kind` are optional. `kind` is `positive` (default), `negative` or `safety`; it is a reporting label, not a weighting override. Unknown fields are rejected. Suites cannot select programs to run.
- Limits: 4 MiB suite, 1–100 capabilities, 1–30 scenarios per capability, 1–500 cases, 1–50 checks per case. `check` exits 0 when covered, 2 on coverage gaps and 1 for invalid input. `run` refuses gaps. A case has one primary capability/scenario; multiple cases may target the same pair.
- Inline `files` maps relative POSIX paths to text. For binary or larger inputs pass `--fixtures DIR` containing `DIR/<case-id>/<relative-path>`. Duplicate inline and external paths are rejected. Use the same flag for every dry run and actual run. The CLI snapshots inputs once per experiment. Fixture files do not inherit executable permissions.
- Visible regular files only. Hidden entries, `node_modules`, `__pycache__`, `id_rsa`, `id_ed25519`, `.pem`, `.key`, `.p12` endings are skipped during directory traversal. No symlinks, hard-linked files, traversal components or absolute paths. These rules are **not** secret detection. Inspect content before use. Up to 2,000 files per tree, 32 MiB per skill (including `SKILL.md`, max 256 KiB), 256 MiB per external fixture tree. The skill name comes from simple YAML `name:` or the directory name; use a lowercase hyphenated name.

## Checks

All checks in a case must pass. Response checks apply to stdout by default. With `file`, they instead inspect a regular file relative to the task directory. Missing or linked files cannot satisfy positive checks. Text checks on files are limited to 4 MiB.

| `op` | `value` | Behavior |
|---|---|---|
| `exact` | Nonblank string | Trim outer whitespace, then compare case-sensitively |
| `contains` | Nonblank string | Case-sensitive substring |
| `excludes` | Nonblank string | Nonblank output that omits the substring |
| `json` | Any JSON value | Parse and compare structurally; object key order does not matter |
| `jsonSubset` | JSON value | Parse JSON and require every expected object key recursively; arrays remain exact |
| `regex` | Nonblank pattern | JavaScript regular expression without flags, capped at 512 characters |
| `exists` / `absent` | Omit | Require `file`; checks presence of a regular file or missing path, respectively |
| `changed` / `unchanged` | Omit | Require `file`; compare the final regular file with the original case fixture bytes |
| `minBytes` | Positive integer | Require `file`; check size in bytes, **not** media quality |
| `judge` | Nonblank rubric | Call a separate, explicitly supplied executable |

Weak assertions can be gamed. `exists` alone accepts an empty file; `absent` checks only that path, not whether an external action occurred. Use mock services or instrumented adapters for side effects. Never connect a test to production email, deployments, billing or publication.

### Custom judges

Use `--judge /absolute/path/to/judge` for open-ended or domain-specific checks. Supply each required environment variable separately with `--judge-env NAME`. A missing judge blocks execution rather than skipping the check. A judge runs in its own temporary directory. SkillPair sends one JSON object on stdin, e.g.:

```json
{"prompt":"Prepare an accessible chart.","answer":"Chart ready.","rubric":"Both axes have labels, including units.","file":"artifact.png"}
```

`file` is omitted for response-only grading. Otherwise the single artifact is copied under a neutral name with its usual extension when safe. Read the file from the judge's current directory. Emit `{"pass":true}` or `{"pass":false}` on stdout and exit 0. Invalid decisions or process errors abort the run. The CLI does not send condition, agent, model, skill name or case ID to the judge as metadata. Answers and media can still reveal them. Treat responses as untrusted data; do not execute them. Calibrate subjective rubrics with human-reviewed examples. Account for extra cost and data disclosure if a judge calls a model.

## Execution contract

- `plan` calls the chosen agent once with an inventory and `SKILL.md` in the prompt and files under `./bundle/`. The agent must return a JSON suite (optionally fenced). This step has no automatic authority to run experiments. Use a new file in an existing directory. A plan is a draft, not verified ground truth.
- `run` uses a fresh working directory per case, condition and repeat. No target is mounted for `baseline`. For `auto` the target is placed under `.agents/skills/<name>/` (Claude: `.claude/skills/<name>/`). For `forced`, SkillPair mounts the same bundle and prefixes the prompt with its instructions. There is no cross-trial conversation. Native agents may have built-in skills. If global state, tools or network data are uncontrolled, document that limitation.
- The custom command runs directly, without a shell, with the prompt on stdin and its final response on stdout. Use absolute paths, or a command on an absolute `PATH` entry. The environment has a temporary home and temp paths, a filtered `PATH`, `SKILLPAIR_MODEL`, and explicitly forwarded variables. For non-baseline skill arms, `SKILLPAIR_SKILL_PATH` points to the mounted `SKILL.md`; this lets an adapter implement its own discovery without exposing the other arms. `--env` and `--judge-env` take uppercase variable names, not values. Reserved variables and prefixes such as `GH_`, `GITHUB_`, `NODE_`, `LD_` and `DYLD_` are refused. The model label does not configure arbitrary clients by itself: the adapter must honor it. Reset agent memory and sessions between invocations. See [the example adapter](../examples/openai-compatible-agent.mjs) and the deterministic [protocol client](../examples/agent.js).
- `--repeat` is 1–20 (default 1). `--timeout` is 1–3,600 seconds **per process** (default 180). `--dry-run` validates the requested matrix and counts invocations, not model tokens, price, credentials, tool availability or internal agent retries. `maxJudgeCalls` is an upper bound because a missing artifact fails before grading.
- `batch` accepts `--models a,b,c` (1–20), runs models sequentially with the same suite, skill, profile, timeout, repeats and adapter, and writes `<out>/<index-model>/report.json`, `batch.json`, and `compare.json` when at least two succeed. A process failure is isolated to that model and written to `failure.json`; the command preserves successful reports. Batch never publishes or uploads.
- Trial order rotates across cases and repetitions. A process failure, timeout or stdout over 2 MiB aborts the run; these are not scored as wrong answers. Child stderr is not included in reports or error messages. Troubleshoot with the relevant CLI and synthetic data before retrying a paid run. Completed work may already have cost money.
- Output defaults to `.skillpair/run-<timestamp>/` or a new `--out DIR`. `report.json` contains per-trial booleans in check order, timings, local fingerprints, scores, per-capability/per-scenario/per-case summaries, repeat stability and optionally **redacted** answers. `report.html` is standalone and never includes raw responses. Temporary workspaces, including artifacts, are removed after grading. Avoid `--save-answers` for sensitive or very large runs even though common key/bearer patterns and forwarded credential values are redacted: your provider may retain its own logs. `compare` accepts 2–20 local reports. It recomputes scores from trial rows; it does not certify provenance.
- `preview` constructs a new issue from allowlisted fields; it does not upload or sanitize the raw report for publication. Do not attach local reports to issues. Only a human should use `publish`. The [community code](../src/community.js) shows exactly what can be sent and how the board validates the format.
