import { parseArgs } from 'node:util';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, realpathSync, rmdirSync, writeFileSync } from 'node:fs';
import { bundle, readText, MB } from './files.js';
import { inventory, validate } from './suite.js';
import { experiment, plan } from './runner.js';
import { render, summarize, byCapability, compare } from './report.js';
import { board, publication, publish } from './community.js';

export const help = `SkillPair · measure your agent with and without a skill (Node ≥22.14)

  skillpair demo [--out NEW_DIR]                       Offline protocol demo
  skillpair inspect SKILL_DIR                          List non-hidden bundle files & headings
  skillpair plan SKILL_DIR --out NEW_SUITE.json AGENT  Ask your agent for a draft; review it!
  skillpair check SUITE.json                           Validate cases and report coverage gaps
  skillpair run SUITE.json (--skill DIR | --baseline-only) AGENT [OPTIONS]
  skillpair compare A.json B.json [...]                Compare matching local reports across models
  skillpair preview REPORT.json [LABELS]               Exact public issue, offline
  skillpair publish REPORT.json [LABELS]               Interactive human approval + gh required
  skillpair board                                     Read self-reports from GitHub via gh
  skillpair guide                                     Print the agent workflow (SKILL.md)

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
  if (!demo && (!!o.skill === !!o['baseline-only'] || (o['baseline-only'] && o.pair))) {
    throw Error('Choose --skill DIR or --baseline-only (without --pair)');
  }
  const cfg = demo
    ? {
        demo: true,
        agent: 'custom',
        model: 'offline-router',
        argv: [process.execPath, join(examples, 'agent.js')],
        timeout: 5000,
        repeat: 1,
      }
    : configuration(o, argv);
  const path = demo ? join(examples, 'suite.json') : arg;
  const target = demo ? join(examples, 'dispatch') : o.skill;
  const out = resolve(o.out ?? join('.skillpair', `run-${Date.now()}`));
  for (const p of [path, cfg.fixtures, out]) outside(target, p);
  const skill = target ? bundle(target) : null;
  const suite = JSON.parse(readText(path));
  const coverage = validate(suite);
  if (cfg.dry) return experiment(suite, skill, cfg, coverage);
  if (existsSync(out)) throw Error('Output already exists; choose a new directory');
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  mkdirSync(out, { mode: 0o700 });
  try {
    const report = await experiment(suite, skill, cfg, coverage);
    report.scores = summarize(report.rows);
    report.byCapability = byCapability(report.rows);
    save(join(out, 'report.json'), json(report));
    save(join(out, 'report.html'), render(report));
    return {
      out,
      demo,
      calls: report.calls,
      coverage,
      scores: report.scores,
      byCapability: report.byCapability,
    };
  } catch (e) {
    try {
      rmdirSync(out);
    } catch {
      /* never delete non-empty directories */
    }
    throw e;
  }
}
