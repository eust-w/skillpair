import { parseArgs } from 'node:util';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, realpathSync, rmdirSync, writeFileSync } from 'node:fs';
import { bundle, readText, MB } from './files.js';
import { inventory, validate } from './suite.js';
import { experiment, plan, redactSecrets } from './runner.js';
import { render, summarize, byCapability, byScenario, byCase, stability, compare } from './report.js';
import { board, publication, publish } from './community.js';

export const help = `SkillPair · measure your agent with and without a skill (Node ≥22.14)

  skillpair demo [--out NEW_DIR]                       Offline protocol demo
  skillpair inspect SKILL_DIR                          List non-hidden bundle files & headings
  skillpair plan SKILL_DIR --out NEW_SUITE.json AGENT  Ask your agent for a draft; review it!
  skillpair check SUITE.json                           Validate cases and report coverage gaps
  skillpair run SUITE.json (--skill DIR | --baseline-only) AGENT [OPTIONS]
  skillpair batch SUITE.json (--skill DIR | --baseline-only) AGENT --models A,B [OPTIONS]
  skillpair compare A.json B.json [...]                Compare matching local reports across models
  skillpair preview REPORT.json [LABELS]               Exact public issue, offline
  skillpair publish REPORT.json [LABELS]               Interactive human approval + gh required
  skillpair board                                     Read self-reports from GitHub via gh
  skillpair guide                                     Print the agent workflow (SKILL.md)

Batch creates one isolated report per model, records failed models without losing completed
results, and writes compare.json when at least two models finish. It never uploads results.

AGENT: --agent codex|claude --model MODEL [--use-login] or
       --agent custom --model LABEL [--env NAME] -- COMMAND [ARGS...] (command last)
OPTIONS: --repeat 1..20  --pair auto|forced  --timeout SECONDS  --out NEW_DIR
         --fixtures DIR  --judge /absolute/executable  --judge-env NAME  --save-answers  --dry-run
LABELS: --label PUBLIC_SKILL_ALIAS --model-label ALIAS --suite-label ALIAS (default: undisclosed)

Default compares baseline, auto (available), forced (inline). No result uploads on run.
Plan and run may send provided data to your chosen model provider and incur costs.
Use reviewed inputs and trusted programs only; temp workspaces are not security sandboxes.`;

const agentOpts = ['agent', 'model', 'use-login', 'env', 'timeout', 'out'];
const labels = ['label', 'model-label', 'suite-label'];
const spec = {
  demo: ['out'],
  guide: [],
  inspect: [],
  plan: agentOpts,
  check: [],
  preview: labels,
  publish: labels,
  board: [],
  run: [
    ...agentOpts,
    'skill',
    'baseline-only',
    'repeat',
    'pair',
    'save-answers',
    'dry-run',
    'fixtures',
    'judge',
    'judge-env',
  ],
  batch: [
    'agent',
    'model',
    'use-login',
    'env',
    'timeout',
    'out',
    'models',
    'skill',
    'baseline-only',
    'repeat',
    'pair',
    'save-answers',
    'dry-run',
    'fixtures',
    'judge',
    'judge-env',
  ],
};
const booleans = ['use-login', 'baseline-only', 'save-answers', 'dry-run'];
function options(cmd, args) {
  if (!Object.hasOwn(spec, cmd)) throw Error('Unknown command; see skillpair --help');
  const schema = Object.fromEntries(
    spec[cmd].map((key) => [
      key,
      {
        type: booleans.includes(key) ? 'boolean' : 'string',
        multiple: ['env', 'judge-env'].includes(key),
      },
    ]),
  );
  const split = args.indexOf('--');
  const {
    values: o,
    positionals,
    tokens,
  } = parseArgs({
    options: schema,
    args: split < 0 ? args : args.slice(0, split),
    allowPositionals: true,
    strict: true,
    tokens: true,
  });
  const seen = new Set();
  for (const t of tokens)
    if (t.kind === 'option') {
      if (seen.has(t.name) && !schema[t.name].multiple) throw Error(`Duplicate --${t.name}`);
      if (t.value === '') throw Error(`Missing --${t.name} value`);
      seen.add(t.name);
    }
  if (positionals.length !== (['guide', 'demo', 'board'].includes(cmd) ? 0 : 1))
    throw Error(`Wrong arguments for ${cmd}; see skillpair --help`);
  if (o.agent !== 'custom' && (split >= 0 || o.env))
    throw Error('Only --agent custom accepts --env and -- COMMAND');
  return { o, arg: positionals[0], argv: split < 0 ? [] : args.slice(split + 1) };
}
function number(input, max) {
  if (!/^[1-9]\d*$/.test(input) || +input > max) throw Error(`Expected a positive integer up to ${max}`);
  return +input;
}
function configuration(o, argv) {
  if (
    !['codex', 'claude', 'custom'].includes(o.agent) ||
    !o.model ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(o.model)
  ) {
    throw Error('Specify --agent codex|claude|custom and --model MODEL');
  }
  if (o.agent === 'custom' && o['use-login']) throw Error('--use-login is only for native adapters');
  if (o.pair && !['auto', 'forced'].includes(o.pair)) throw Error('--pair must be auto or forced');
  if (o.judge && !isAbsolute(o.judge)) throw Error('--judge must be an absolute executable path');
  return {
    agent: o.agent,
    model: o.model,
    argv,
    env: o.env,
    login: o['use-login'],
    timeout: 1000 * number(o.timeout ?? '180', 3600),
    pair: o.pair,
    repeat: number(o.repeat ?? '1', 20),
    fixtures: o.fixtures,
    judge: o.judge,
    judgeEnv: o['judge-env'],
    save: o['save-answers'],
    dry: o['dry-run'],
  };
}


function batchModels(o) {
  if (!o.models || o.model) throw Error('batch requires --models MODEL[,MODEL...] and does not accept --model');
  const models = o.models.split(',').map((model) => model.trim()).filter(Boolean);
  if (!models.length || models.length > 20) throw Error('batch needs 1–20 comma-separated models');
  const seen = new Set();
  for (const model of models) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model) || seen.has(model))
      throw Error(`Invalid or duplicate model: ${model}`);
    seen.add(model);
  }
  return models;
}

function modelSlug(model, index) {
  const slug = model.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  return `${String(index + 1).padStart(2, '0')}-${slug || 'model'}`;
}

function safeFailure(error) {
  const message = redactSecrets(error?.message ?? String(error));
  return message.length > 512 ? `${message.slice(0, 509)}...` : message;
}

const examples = fileURLToPath(new URL('../examples/', import.meta.url));
const save = (path, data) => writeFileSync(path, data, { flag: 'wx', mode: 0o600 });
const json = (data) => JSON.stringify(data, null, 2) + '\n';
function outside(dir, path) {
  if (!dir || !path) return;
  // Resolve symlinked parent directories too, including for not-yet-created outputs.
  let existing = resolve(path);
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) throw Error('Cannot resolve path');
    existing = parent;
  }
  const actual = resolve(realpathSync(existing), relative(existing, resolve(path)));
  const rel = relative(realpathSync(dir), actual);
  if (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
    throw Error('Keep suites, fixtures and reports outside the skill directory');
}

async function runReport({ suite, skill, cfg, coverage, out }) {
  if (cfg.dry) return experiment(suite, skill, cfg, coverage);
  if (existsSync(out)) throw Error('Output already exists; choose a new directory');
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  mkdirSync(out, { mode: 0o700 });
  try {
    const report = await experiment(suite, skill, cfg, coverage);
    report.scores = summarize(report.rows);
    report.byCapability = byCapability(report.rows);
    report.byScenario = byScenario(report.rows);
    report.byCase = byCase(report.rows);
    report.stability = stability(report.rows);
    save(join(out, 'report.json'), json(report));
    save(join(out, 'report.html'), render(report));
    return report;
  } catch (e) {
    try {
      rmdirSync(out);
    } catch {
      /* never delete non-empty directories */
    }
    throw e;
  }
}

function loadRunInputs(path, target) {
  const skill = target ? bundle(target) : null;
  const suite = JSON.parse(readText(path));
  const coverage = validate(suite);
  return { skill, suite, coverage };
}

export async function main(args) {
  const [cmd, ...rest] = args;
  if (!cmd || ['help', '--help', '-h'].includes(cmd)) return help;
  if (cmd === 'compare') {
    if (rest.length < 2 || rest.length > 20) throw Error('Compare 2–20 report.json files');
    return compare(rest.map((path) => JSON.parse(readText(path, 64 * MB))));
  }
  const { o, arg, argv } = options(cmd, rest);
  if (cmd === 'guide')
    return readText(fileURLToPath(new URL('../skills/skillpair/SKILL.md', import.meta.url)));
  if (cmd === 'inspect') return inventory(arg);
  if (cmd === 'check') return validate(JSON.parse(readText(arg)));
  if (cmd === 'board') return board();
  if (cmd === 'preview' || cmd === 'publish') {
    const issue = publication(JSON.parse(readText(arg, 64 * MB)), o);
    if (cmd === 'preview') return issue;
    const url = await publish(issue);
    return { published: !!url, url };
  }
  if (cmd === 'plan') {
    if (!o.out || existsSync(o.out))
      throw Error('Pass --out NEW_SUITE.json; never overwrite an existing suite');
    outside(arg, o.out);
    const suite = await plan(bundle(arg), configuration(o, argv));
    const draft = json(suite);
    if (Buffer.byteLength(draft) > 4 * MB) throw Error('Suite too large');
    save(o.out, draft);
    return {
      path: resolve(o.out),
      coverage: validate(suite),
      review: 'Review generated prompts, expectations and coverage before run.',
    };
  }
  const demo = cmd === 'demo';
  if (cmd !== 'run' && cmd !== 'batch' && !demo)
    throw Error('Unknown command; see skillpair --help');

  if (demo) {
    const cfg = {
      demo: true,
      agent: 'custom',
      model: 'offline-router',
      argv: [process.execPath, join(examples, 'agent.js')],
      timeout: 5000,
      repeat: 1,
    };
    const path = join(examples, 'suite.json');
    const target = join(examples, 'dispatch');
    const out = resolve(o.out ?? join('.skillpair', `run-${Date.now()}`));
    outside(target, path);
    outside(target, out);
    const { skill, suite, coverage } = loadRunInputs(path, target);
    const report = await runReport({ suite, skill, cfg, coverage, out });
    return {
      out,
      demo: true,
      calls: report.calls,
      coverage,
      scores: report.scores,
      byCapability: report.byCapability,
    };
  }

  const target = o.skill;
  if (!target && !o['baseline-only']) throw Error('Choose --skill DIR or --baseline-only');
  if (target && o['baseline-only']) throw Error('Choose --skill DIR or --baseline-only, not both');
  if (o['baseline-only'] && o.pair) throw Error('--baseline-only cannot use --pair');
  const path = arg;
  const { skill, suite, coverage } = loadRunInputs(path, target);
  const out = resolve(o.out ?? join('.skillpair', `${cmd}-${Date.now()}`));
  outside(target, path);
  outside(target, o.fixtures);
  outside(target, out);

  if (cmd === 'run') {
    const cfg = configuration(o, argv);
    const report = await runReport({ suite, skill, cfg, coverage, out });
    return {
      out,
      demo: false,
      calls: report.calls,
      coverage,
      scores: report.scores,
      byCapability: report.byCapability,
      byScenario: report.byScenario,
      stability: report.stability,
    };
  }

  const models = batchModels(o);
  const base = { ...o, model: models[0] };
  // Validate shared adapter, judge, timeout and repeat options before creating any
  // batch output. A bad common option is a user/configuration error, not a
  // per-model failure, and dry-run should remain side-effect free.
  const baseCfg = configuration(base, argv);
  if (o['dry-run']) {
    const dryRuns = models.map((model) => experiment(suite, skill, { ...baseCfg, model }, coverage));
    return {
      format: 'skillpair/batch/1',
      suite: suite.id,
      models,
      runs: await Promise.all(dryRuns),
      note: 'Dry run only validates the matrix; no agent or judge was launched.',
    };
  }

  if (existsSync(out)) throw Error('Output already exists; choose a new directory');
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  mkdirSync(out, { mode: 0o700 });
  const reports = [];
  const results = [];
  try {
    for (const [index, model] of models.entries()) {
      const modelOut = join(out, modelSlug(model, index));
      const cfg = { ...baseCfg, model };
      try {
        const report = await runReport({ suite, skill, cfg, coverage, out: modelOut });
        reports.push(report);
        results.push({ model, status: 'completed', out: modelOut, scores: report.scores });
      } catch (error) {
        mkdirSync(modelOut, { recursive: true, mode: 0o700 });
        save(join(modelOut, 'failure.json'), json({ format: 'skillpair/failure/1', model, error: safeFailure(error) }));
        results.push({ model, status: 'failed', out: modelOut, error: safeFailure(error) });
      }
    }
    let comparison = null;
    let comparisonPath = null;
    if (reports.length >= 2) {
      comparison = compare(reports);
      comparisonPath = join(out, 'compare.json');
      save(comparisonPath, json(comparison));
    }
    const manifest = {
      format: 'skillpair/batch/1',
      created: new Date().toISOString(),
      suite: suite.id,
      skill: skill?.name ?? null,
      agent: o.agent,
      repeats: Number(o.repeat ?? 1),
      requestedModels: models,
      completed: reports.length,
      failed: results.length - reports.length,
      results,
      compare: comparisonPath,
    };
    save(join(out, 'batch.json'), json(manifest));
    return { out, ...manifest, comparison };
  } catch (error) {
    // Preserve completed model directories and the error context for recovery.
    try {
      save(join(out, 'batch-failure.json'), json({ format: 'skillpair/batch-failure/1', error: safeFailure(error) }));
    } catch {
      /* best effort only */
    }
    throw error;
  }
}
