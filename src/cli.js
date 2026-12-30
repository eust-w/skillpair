import { parseArgs } from 'node:util';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { existsSync, mkdirSync, realpathSync, rmdirSync, writeFileSync } from 'node:fs';
import { bundle, readText, MB } from './files.js';
import { inventory, validate } from './suite.js';
import { experiment, plan, redactSecrets } from './runner.js';
import { render, summarize, byCapability, byScenario, byCase, stability, compare } from './report.js';
import { board, publication, publish } from './community.js';
import {
  defaultConfig,
  findLatestRun,
  listRuns,
  loadProjectConfig,
  readRun,
  reportHtmlPath,
  reportSummary,
  resolveConfigPath,
  writeProjectConfig,
} from './config.js';

export const help = `SkillPair · measure your agent with and without a skill (Node ≥22.14)

  skillpair demo [--out NEW_DIR]                       Offline protocol demo
  skillpair init [SKILL_DIR] [AGENT OPTIONS]           Create a zero-secret project config
  skillpair eval [SKILL_DIR] [OPTIONS]                 Plan, check and run from config
  skillpair inspect SKILL_DIR                          List non-hidden bundle files & headings
  skillpair plan SKILL_DIR --out NEW_SUITE.json AGENT  Ask your agent for a draft; review it!
  skillpair check SUITE.json                           Validate cases and report coverage gaps
  skillpair run SUITE.json (--skill DIR | --baseline-only) AGENT [OPTIONS]
  skillpair batch SUITE.json (--skill DIR | --baseline-only) AGENT --models A,B [OPTIONS]
  skillpair compare A.json B.json [...]                Compare matching local reports across models
  skillpair preview REPORT.json [LABELS]               Exact public issue, offline
  skillpair publish REPORT.json [LABELS]               Interactive human approval + gh required
  skillpair board                                     Read self-reports from GitHub via gh
  skillpair runs                                      List local runs (newest first)
  skillpair latest                                    Show the newest local run
  skillpair show [RUN_DIR|report.json]                Show a compact local scorecard
  skillpair open [RUN_DIR|report.json]                Open a local HTML report
  skillpair guide                                     Print the agent workflow (SKILL.md)

Batch creates one isolated report per model, records failed models without losing completed
results, and writes compare.json when at least two models finish. It never uploads results.

AGENT: --agent codex|claude --model MODEL [--use-login] or
       --agent custom --model LABEL [--env NAME] -- COMMAND [ARGS...] (command last)
OPTIONS: --repeat 1..20  --pair auto|forced  --timeout SECONDS  --out NEW_DIR
         --fixtures DIR  --judge /absolute/executable  --judge-env NAME  --save-answers  --dry-run
LABELS: --label PUBLIC_SKILL_ALIAS --model-label ALIAS --suite-label ALIAS (default: undisclosed)

EVAL:   --config FILE  --suite FILE  --models A,B  --confirm  --open  --plan-only  --no-plan

Default compares baseline, auto (available), forced (inline). No result uploads on run.
Plan and run may send provided data to your chosen model provider and incur costs.
Use reviewed inputs and trusted programs only; temp workspaces are not security sandboxes.`;

const agentOpts = ['agent', 'model', 'use-login', 'env', 'timeout', 'out'];
const labels = ['label', 'model-label', 'suite-label'];
const evalOpts = [
  ...agentOpts,
  'models',
  'skill',
  'suite',
  'config',
  'baseline-only',
  'repeat',
  'pair',
  'save-answers',
  'dry-run',
  'fixtures',
  'judge',
  'judge-env',
  'confirm',
  'open',
  'no-plan',
  'plan-only',
];
const spec = {
  demo: ['out'],
  init: [...evalOpts.filter((key) => !['suite', 'skill', 'save-answers', 'dry-run', 'confirm', 'open', 'no-plan', 'plan-only'].includes(key))],
  eval: evalOpts,
  guide: [],
  inspect: [],
  plan: agentOpts,
  check: [],
  preview: labels,
  publish: labels,
  board: [],
  runs: ['config'],
  latest: ['config'],
  show: ['config'],
  open: ['config'],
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
const booleans = [
  'use-login',
  'baseline-only',
  'save-answers',
  'dry-run',
  'confirm',
  'open',
  'no-plan',
  'plan-only',
];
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
  const arity = {
    guide: [0, 0],
    demo: [0, 0],
    board: [0, 0],
    runs: [0, 0],
    latest: [0, 0],
    init: [0, 1],
    eval: [0, 1],
    show: [0, 1],
    open: [0, 1],
  }[cmd] ?? [1, 1];
  if (positionals.length < arity[0] || positionals.length > arity[1])
    throw Error(`Wrong arguments for ${cmd}; see skillpair --help`);
  if (!['eval', 'init'].includes(cmd) && o.agent !== 'custom' && (split >= 0 || o.env))
    throw Error('Only --agent custom accepts --env and -- COMMAND');
  if (['eval', 'init'].includes(cmd) && o.agent && o.agent !== 'custom' && (split >= 0 || o.env))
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

function configValue(o, config, cliKey, configKey = cliKey) {
  if (o[cliKey] !== undefined) return o[cliKey];
  return config?.[configKey];
}

function configPathValue(value, base) {
  return value ? resolveConfigPath(value, base) : undefined;
}

function splitModels(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (Array.isArray(value)) return value.length ? value : undefined;
  const models = String(value).split(',').map((model) => model.trim()).filter(Boolean);
  return models.length ? models : undefined;
}

function resolveCommand(argv, base) {
  return argv.map((part, index) => {
    if (index === 0 && !part.includes('/') && !part.includes('\\')) return part;
    if (isAbsolute(part) || part.startsWith('-')) return part;
    if (part.startsWith('./') || part.startsWith('../') || part.includes('/') || /\.[a-z0-9]{1,8}$/i.test(part))
      return resolve(base, part);
    return part;
  });
}

function evalSettings(arg, o, argv) {
  if (o.model !== undefined && o.models !== undefined) throw Error('Use --model or --models, not both');
  const project = loadProjectConfig(o.config);
  const config = project?.data ?? {};
  const base = project?.base ?? process.cwd();
  const positionalSkill = arg ? resolve(arg) : undefined;
  const configuredSkill = configPathValue(configValue(o, config, 'skill'), base);
  if (positionalSkill && configuredSkill && positionalSkill !== configuredSkill)
    throw Error('Skill was provided twice; use either SKILL_DIR or --skill/configuration');
  const skillPath = positionalSkill ?? configuredSkill;
  const baselineOnly = o['baseline-only'] ?? config.baselineOnly ?? false;
  const models = o.model !== undefined
    ? undefined
    : splitModels(configValue(o, config, 'models'));
  const configuredModel = configValue(o, config, 'model');
  const model = o.model ?? (configuredModel && configuredModel !== 'YOUR_MODEL' ? configuredModel : models?.[0]);
  const agent = configValue(o, config, 'agent');
  const command = resolveCommand(argv.length ? argv : config.command ?? [], base);
  const suitePath = configPathValue(
    configValue(o, config, 'suite') ?? (skillPath ? `./.skillpair/suites/${bundle(skillPath).name}.json` : undefined),
    base,
  );
  const runRoot = configPathValue(configValue(o, config, 'out') ?? './.skillpair/runs', base);
  const out = o.out ? resolve(o.out) : join(runRoot, `run-${Date.now()}`);
  const raw = {
    agent,
    model: model ?? (models?.[0] ?? ''),
    'use-login': o['use-login'] ?? config.useLogin,
    env: configValue(o, config, 'env') ?? [],
    timeout: String(configValue(o, config, 'timeout') ?? 180),
    repeat: String(configValue(o, config, 'repeat') ?? 1),
    pair: configValue(o, config, 'pair'),
    fixtures: configPathValue(configValue(o, config, 'fixtures'), base),
    judge: configPathValue(configValue(o, config, 'judge'), base),
    'judge-env': configValue(o, config, 'judgeEnv') ?? [],
    'save-answers': o['save-answers'] ?? config.saveAnswers,
    'baseline-only': baselineOnly,
    'dry-run': !!o['dry-run'],
  };
  if (!agent) throw Error('Set agent in .skillpair/config.json or pass --agent codex|claude|custom');
  return {
    project,
    config,
    base,
    skillPath,
    suitePath,
    runRoot,
    out,
    models,
    command,
    raw,
    noPlan: !!o['no-plan'] || config.autoPlan === false,
    planOnly: !!o['plan-only'],
    confirm: !!o.confirm,
    open: !!o.open,
  };
}

function forwardedArgs(settings, command, dryRun = false) {
  const { raw } = settings;
  const args = [command, settings.suitePath];
  if (raw['baseline-only']) args.push('--baseline-only');
  else args.push('--skill', settings.skillPath);
  args.push('--agent', raw.agent);
  if (settings.models?.length) args.push('--models', settings.models.join(','));
  else args.push('--model', raw.model);
  if (raw['use-login']) args.push('--use-login');
  for (const name of raw.env ?? []) args.push('--env', name);
  for (const name of raw['judge-env'] ?? []) args.push('--judge-env', name);
  for (const [key, value] of [
    ['timeout', raw.timeout],
    ['repeat', raw.repeat],
    ['pair', raw.pair],
    ['fixtures', raw.fixtures],
    ['judge', raw.judge],
    ['out', settings.out],
  ]) {
    if (value !== undefined && value !== null && value !== '') args.push(`--${key}`, String(value));
  }
  if (raw['save-answers']) args.push('--save-answers');
  if (dryRun) args.push('--dry-run');
  if (settings.command.length) args.push('--', ...settings.command);
  return args;
}

function reportPaths(result) {
  if (result?.report) return [result.report];
  return (result?.results ?? [])
    .filter((entry) => entry.status === 'completed')
    .map((entry) => join(entry.out, 'report.html'));
}

function openLocal(path) {
  const [command, args] = process.platform === 'darwin'
    ? ['open', [path]]
    : process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', path]]
      : ['xdg-open', [path]];
  return new Promise((resolveOpen, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolveOpen(true);
    });
  });
}

async function confirmEval(dryRun, suitePath) {
  const calls = dryRun?.calls ?? dryRun?.runs?.reduce((sum, item) => sum + (item.calls ?? 0), 0) ?? 0;
  const question = `\nSuite: ${suitePath}\nPlanned model calls: ${calls}. Type RUN to start, or press Enter to cancel: `;
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await input.question(question);
    return answer.trim().toUpperCase() === 'RUN';
  } finally {
    input.close();
  }
}

function usableSettings(settings) {
  if (settings.raw.model === 'YOUR_MODEL')
    throw Error('Set a real model in .skillpair/config.json or pass --model MODEL');
  if (settings.raw.agent === 'custom' && !settings.command.length)
    throw Error('Custom Agent needs command in config or after --, for example: -- node agent.mjs');
}

async function initProject(arg, o, argv) {
  const baselineOnly = !!o['baseline-only'];
  if (baselineOnly && arg) throw Error('--baseline-only does not take SKILL_DIR');
  if (baselineOnly && o.pair) throw Error('--baseline-only cannot use --pair');
  const skillPath = (arg || !baselineOnly) ? resolve(arg ?? '.') : undefined;
  const skill = skillPath ? bundle(skillPath) : null;
  const configPath = resolve(o.config ?? join(process.cwd(), '.skillpair/config.json'));
  if (skillPath) outside(skillPath, configPath);
  // The default config lives at <project>/.skillpair/config.json. If the user
  // supplied another filename, use its parent as the project base instead.
  const projectBase = configPath.endsWith('.skillpair/config.json') ? dirname(dirname(configPath)) : dirname(configPath);
  const generated = defaultConfig(skillPath, skill?.name ?? 'agent', projectBase);
  generated.agent = o.agent ?? generated.agent;
  generated.model = o.model ?? generated.model;
  generated.models = splitModels(o.models) ?? generated.models;
  generated.command = resolveCommand(argv.length ? argv : generated.command, projectBase);
  generated.env = o.env ?? generated.env;
  generated.repeat = o.repeat ? number(o.repeat, 20) : generated.repeat;
  generated.timeout = o.timeout ? number(o.timeout, 3600) : generated.timeout;
  if (o.pair !== undefined) generated.pair = o.pair;
  generated.out = o.out ?? generated.out;
  generated.useLogin = !!o['use-login'];
  generated.baselineOnly = baselineOnly;
  if (skillPath) {
    outside(skillPath, resolve(projectBase, generated.suite));
    outside(skillPath, resolve(projectBase, generated.out));
  }
  if (generated.agent !== 'custom' && generated.command.length)
    throw Error('Only custom Agent configs may include a command');
  if (generated.agent === 'custom' && o['use-login']) throw Error('--use-login is only for native adapters');
  const absoluteConfig = writeProjectConfig(configPath, generated);
  const base = projectBase;
  mkdirSync(join(base, '.skillpair/suites'), { recursive: true, mode: 0o700 });
  mkdirSync(resolve(base, generated.out), { recursive: true, mode: 0o700 });
  return {
    config: absoluteConfig,
    skill: skillPath ?? null,
    suite: resolve(base, generated.suite),
    runs: resolve(base, generated.out),
    next: 'Review .skillpair/config.json, then run: skillpair eval',
  };
}

async function evalProject(arg, o, argv) {
  const settings = evalSettings(arg, o, argv);
  usableSettings(settings);
  const skill = settings.skillPath ? bundle(settings.skillPath) : null;
  if (!skill && !settings.raw['baseline-only']) throw Error('Choose a skill path or set baselineOnly in config');
  if (skill) outside(settings.skillPath, settings.suitePath);
  if (skill) outside(settings.skillPath, settings.out);
  if (!settings.suitePath) throw Error('Set suite in config or provide a skill so eval can create a suite');
  const cfg = configuration(settings.raw, settings.command);
  let planned = false;
  if (!existsSync(settings.suitePath)) {
    if (!skill || settings.noPlan) throw Error(`Suite not found: ${settings.suitePath}; run init or provide --suite`);
    if (o['dry-run']) {
      return {
        planned: false,
        suite: settings.suitePath,
        needsPlan: true,
        next: `Run skillpair eval to create and review ${settings.suitePath}; dry-run never launches a planner.`,
      };
    }
    const draft = await plan(skill, cfg);
    const draftText = json(draft);
    if (Buffer.byteLength(draftText) > 4 * MB) throw Error('Suite too large');
    mkdirSync(dirname(settings.suitePath), { recursive: true, mode: 0o700 });
    save(settings.suitePath, draftText);
    planned = true;
  }
  const coverage = validate(JSON.parse(readText(settings.suitePath)));
  if (settings.planOnly || planned && !settings.confirm && !o['dry-run']) {
    return {
      planned,
      suite: settings.suitePath,
      coverage,
      needsReview: planned,
      next: planned ? `Review ${settings.suitePath}, then run skillpair eval --confirm` : undefined,
    };
  }
  const dry = await main(forwardedArgs(settings, settings.models?.length ? 'batch' : 'run', true));
  if (o['dry-run']) return { ...dry, planned, suite: settings.suitePath, coverage };
  let confirmed = settings.confirm;
  if (!confirmed && process.stdin.isTTY && process.stdout.isTTY) confirmed = await confirmEval(dry, settings.suitePath);
  if (!confirmed)
    return {
      ...dry,
      planned,
      suite: settings.suitePath,
      coverage,
      needsConfirmation: true,
      next: 'Review the matrix, then rerun with --confirm to start model calls.',
    };
  const result = await main(forwardedArgs(settings, settings.models?.length ? 'batch' : 'run'));
  const reports = reportPaths(result);
  if (settings.open && reports[0]) await openLocal(reports[0]);
  return {
    ...result,
    planned,
    suite: settings.suitePath,
    coverage,
    report: reports[0],
    reports,
    opened: settings.open && !!reports[0],
  };
}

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
  if (cmd === 'init') return initProject(arg, o, argv);
  if (cmd === 'eval') return evalProject(arg, o, argv);
  if (cmd === 'inspect') return inventory(arg);
  if (cmd === 'check') return validate(JSON.parse(readText(arg)));
  if (cmd === 'board') return board();
  if (['runs', 'latest', 'show', 'open'].includes(cmd)) {
    const project = loadProjectConfig(o.config);
    if (cmd === 'runs') {
      const listing = listRuns(project);
      return { root: listing.root, runs: listing.runs.map(reportSummary) };
    }
    const run = arg ? readRun(arg) : findLatestRun(project);
    if (!run) throw Error('No local SkillPair runs found; run skillpair eval first');
    if (cmd === 'show' || cmd === 'latest') return reportSummary(run);
    const path = reportHtmlPath(run.path);
    await openLocal(path);
    return { opened: true, path };
  }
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
    const result = {
      out,
      demo: false,
      calls: report.calls,
      coverage,
      scores: report.scores,
      byCapability: report.byCapability,
      byScenario: report.byScenario,
      stability: report.stability,
    };
    if (!o['dry-run']) {
      result.report = join(out, 'report.html');
      result.json = join(out, 'report.json');
    }
    return result;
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
    return {
      out,
      ...manifest,
      reports: results.filter((entry) => entry.status === 'completed').map((entry) => join(entry.out, 'report.html')),
      comparison,
    };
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
