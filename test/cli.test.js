import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { main } from '../src/cli.js';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pair-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const suite = 'examples/suite.json';
const args = ['run', suite, '--skill', 'examples/dispatch', '--model', 'demo', '--agent', 'custom'];
const exec = ['--', process.execPath, resolve('examples/agent.js')];

test('offline demo CLI creates local scorecard only, validates stdout JSON', (t) => {
  const out = join(temp(t), 'demo');
  const call = spawnSync(process.execPath, ['bin/skillpair.js', 'demo', '--out', out], {
    encoding: 'utf8',
  });
  assert.equal(call.status, 0, call.stderr);
  const r = JSON.parse(call.stdout);
  assert.equal(r.demo, true);
  assert.ok(r.scores.auto.wins > 0);
  assert.equal(r.scores.auto.losses, 0);
  assert.match(readFileSync(join(out, 'report.html'), 'utf8'), /SkillPair/);
  assert.ok(!existsSync(join(out, 'answers')));
  assert.ok(JSON.parse(readFileSync(join(out, 'report.json'))).rows.every((row) => !('answer' in row)));
  const blocked = spawnSync(
    process.execPath,
    ['bin/skillpair.js', 'publish', join(out, 'report.json'), '--yes'],
    { input: 'yes\n' },
  );
  assert.notEqual(blocked.status, 0);
});

test('run with repeats, paired cases, saved answers, single-agent mode and dry run', async (t) => {
  const d = temp(t);
  const out = join(d, 'out');
  const info = await main(['inspect', 'examples/dispatch']);
  assert.equal(info.name, 'dispatch');
  const check = await main(['check', suite]);
  assert.deepEqual(check.missing, []);
  const dry = await main([...args, '--repeat', '2', '--dry-run', ...exec]);
  assert.equal(dry.calls, check.cases * 6);
  const r = await main([...args, '--out', out, '--repeat', '2', '--save-answers', ...exec]);
  assert.equal(r.scores.baseline.n, 2 * check.cases);
  assert.equal(r.scores.forced.rate, 100);
  assert.equal(r.scores.auto.wins + r.scores.auto.ties, r.scores.auto.n);
  const path = join(out, 'report.json');
  const local = JSON.parse(readFileSync(path));
  assert.equal(local.rows.length, dry.calls);
  assert.ok(local.rows[0].answer);
  const p = await main(['preview', path, '--label', 'dispatcher']);
  assert.match(p.title, /dispatcher/);
  const pipe = spawnSync(process.execPath, ['bin/skillpair.js', 'publish', path], { input: 'yes\n' });
  assert.equal(pipe.status, 1);
  assert.match(pipe.stderr.toString(), /terminal/);
  await assert.rejects(main([...args, '--out', out, ...exec]), /exist/i);
  const solo = await main([
    'run',
    suite,
    '--agent',
    'custom',
    '--model',
    'demo',
    '--baseline-only',
    '--out',
    join(d, 'solo'),
    ...exec,
  ]);
  assert.deepEqual(Object.keys(solo.scores), ['baseline']);
  assert.equal(solo.scores.baseline.rate, r.scores.baseline.rate);
});


test('saved answers redact forwarded credential values', async (t) => {
  const d = temp(t);
  const suitePath = join(d, 'suite.json');
  writeFileSync(
    suitePath,
    JSON.stringify({
      version: 1,
      id: 'redact',
      capabilities: [{ id: 'answer', description: 'answer', scenarios: ['normal'] }],
      cases: [{ id: 'one', capability: 'answer', scenario: 'normal', prompt: 'answer', checks: [{ op: 'exact', value: 'safe' }] }],
    }),
  );
  const adapter = join(d, 'secret.mjs');
  writeFileSync(adapter, "process.stdout.write(process.env.TEST_API_KEY)");
  const secret = 'example-forwarded-credential-123456';
  const previous = process.env.TEST_API_KEY;
  process.env.TEST_API_KEY = secret;
  try {
    const out = join(d, 'out');
    await main([
      'run', suitePath, '--baseline-only', '--agent', 'custom', '--model', 'redact', '--env', 'TEST_API_KEY', '--save-answers', '--out', out, '--', process.execPath, adapter,
    ]);
    const report = JSON.parse(readFileSync(join(out, 'report.json')));
    assert.doesNotMatch(report.rows[0].answer, new RegExp(secret));
    assert.match(report.rows[0].answer, /REDACTED/);
  } finally {
    if (previous === undefined) delete process.env.TEST_API_KEY;
    else process.env.TEST_API_KEY = previous;
  }
});

test('agent guide is bundled and requires human-only publication', async () => {
  const guide = await main(['guide']);
  assert.match(guide, /name: skillpair/);
  assert.match(guide, /never run `skillpair publish`/i);
});

test('cross-model comparison re-scores matched runs and rejects changed inputs', async (t) => {
  const dir = temp(t);
  const first = join(dir, 'a', 'report.json');
  const second = join(dir, 'b', 'report.json');
  for (const model of ['a', 'b'])
    await main([
      ...args.slice(0, 4),
      '--model',
      model,
      '--agent',
      'custom',
      '--out',
      join(dir, model),
      ...exec,
    ]);
  const r = JSON.parse(readFileSync(second));
  r.scores.auto.rate = 0;
  writeFileSync(second, JSON.stringify(r));
  const summary = await main(['compare', first, second]);
  assert.deepEqual(
    summary.runs.map((x) => [x.model, x.scores.auto.deltaPP, x.scores.auto.rate]),
    [
      ['a', 60, 100],
      ['b', 60, 100],
    ],
  );
  for (const change of [
    { profile: 'login' },
    { agent: 'codex' },
    { fingerprints: { ...r.fingerprints, skill: '0'.repeat(64) } },
    { fingerprints: { ...r.fingerprints, suite: 'f'.repeat(64) } },
    { timeoutMs: 9999 },
    { rows: r.rows.filter((row) => row.arm !== 'auto') },
  ]) {
    writeFileSync(second, JSON.stringify({ ...r, ...change }));
    await assert.rejects(main(['compare', first, second]));
  }
  await assert.rejects(main(['compare', first]));
});

test('clean native adapters mount only the target and preserve executable skill helpers', async (t) => {
  const dir = temp(t);
  const skill = join(dir, 'tool');
  mkdirSync(skill);
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: tool\n---\n# Check a local file');
  writeFileSync(join(skill, 'check'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const fixtures = join(dir, 'fixtures');
  mkdirSync(join(fixtures, 'sample'), { recursive: true });
  writeFileSync(join(fixtures, 'sample', 'file.bin'), Buffer.from([0, 255]));
  const s = join(dir, 'suite.json');
  writeFileSync(
    s,
    JSON.stringify({
      version: 1,
      id: 'example',
      capabilities: [{ id: 'read', description: 'read input', scenarios: ['basic'] }],
      cases: [
        {
          id: 'sample',
          capability: 'read',
          scenario: 'basic',
          prompt: 'task',
          checks: [{ op: 'exact', value: 'ok' }],
        },
      ],
    }),
  );
  for (const agent of ['claude', 'codex']) {
    const key = agent === 'claude' ? 'ANTHROPIC_API_KEY' : 'CODEX_API_KEY';
    const config = agent === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
    const folder = agent === 'claude' ? '.claude' : '.agents';
    const fake = join(dir, agent);
    writeFileSync(
      fake,
      `#!/usr/bin/env node
      const fs=require('node:fs');const env=process.env;
      const input=fs.readFileSync(0,'utf8');
      if(env.${key}!=='fixture' || !env.${config}.startsWith(env.HOME+'/') || env.GH_TOKEN || !process.argv.includes('sample-model')) process.exit(5);
      if(!fs.readFileSync('file.bin').equals(Buffer.from([0,255]))) process.exit(6);
      if(!fs.existsSync('${folder}/skills/tool/check')) console.log('missing');
      else {
        fs.accessSync('${folder}/skills/tool/check',fs.constants.X_OK);
        if(input!=='task'&&!input.includes('# Check a local file')) process.exit(7);
        console.log('ok');
      }`,
      { mode: 0o700 },
    );
    const result = spawnSync(
      process.execPath,
      [
        'bin/skillpair.js',
        'run',
        s,
        '--fixtures',
        fixtures,
        '--skill',
        skill,
        '--agent',
        agent,
        '--model',
        'sample-model',
        '--out',
        join(dir, agent + '-result'),
      ],
      {
        encoding: 'utf8',
        env: { PATH: dir + ':' + process.env.PATH, [key]: 'fixture', GH_TOKEN: 'must-not-be-forwarded' },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const { scores } = JSON.parse(result.stdout);
    assert.deepEqual([scores.baseline.rate, scores.auto.rate, scores.forced.rate], [0, 100, 100]);
  }
});

test('planner uses own executable; neither baseline nor auto gets answers, labels or prior files', async (t) => {
  const d = temp(t);
  const s = join(d, 'suite.json');
  const agent = join(d, 'local.cjs');
  const plan = {
    version: 1,
    id: 'private-suite',
    capabilities: [{ id: 'cap', description: 'do it', scenarios: ['edge'] }],
    cases: [
      {
        id: 'cid',
        capability: 'cap',
        scenario: 'edge',
        prompt: 'read data.txt',
        files: { 'data.txt': 'alpha' },
        checks: [
          { op: 'exact', value: 'ok' },
          { op: 'json', file: 'answer.json', value: { ok: true } },
          { op: 'judge', file: 'answer.json', value: 'valid JSON' },
        ],
      },
    ],
  };
  writeFileSync(
    agent,
    `const fs=require('node:fs'); const input=fs.readFileSync(0,'utf8');
    if(input.includes('SkillPair planner')) {console.log(JSON.stringify(${JSON.stringify(plan)}));process.exit(0)}
    if(fs.existsSync('answer.json')||process.env.GH_TOKEN||input.includes('valid JSON')||input.includes('cid')||fs.readFileSync('data.txt','utf8')!=='alpha') process.exit(5);
    fs.writeFileSync('answer.json','{"ok":true}');console.log('ok')`,
  );
  const judge = join(d, 'judge');
  writeFileSync(
    judge,
    `#!/usr/bin/env node\nconst fs=require('fs'); const r=JSON.parse(fs.readFileSync(0,'utf8'));console.log(JSON.stringify({pass:!r.arm && r.rubric==='valid JSON' && fs.existsSync(r.file) && !fs.existsSync('.agents')}))`,
    { mode: 0o700 },
  );
  const custom = ['--agent', 'custom', '--model', 'm', '--', process.execPath, agent];
  await main(['plan', 'examples/dispatch', '--out', s, ...custom]);
  assert.deepEqual(JSON.parse(readFileSync(s)), plan);
  const run = ['run', s, '--skill', 'examples/dispatch', '--out', join(d, 'out'), '--pair', 'auto'];
  await assert.rejects(main([...run, ...custom]), /judge/);
  const r = await main([...run, '--judge', judge, ...custom]);
  assert.equal(r.scores.auto.rate, 100);
  assert.equal(r.scores.baseline.rate, 100);
});


test('batch runs models sequentially, writes compare.json, and retains failed models', async (t) => {
  const d = temp(t);
  const out = join(d, 'batch');
  const dry = await main([
    'batch',
    suite,
    '--skill',
    'examples/dispatch',
    '--agent',
    'custom',
    '--models',
    'alpha,beta',
    '--dry-run',
    '--',
    process.execPath,
    resolve('examples/agent.js'),
  ]);
  assert.deepEqual(dry.models, ['alpha', 'beta']);
  assert.equal(dry.runs[0].calls, 15);
  const result = await main([
    'batch',
    suite,
    '--skill',
    'examples/dispatch',
    '--agent',
    'custom',
    '--models',
    'alpha,beta',
    '--out',
    out,
    '--',
    process.execPath,
    resolve('examples/agent.js'),
  ]);
  assert.equal(result.completed, 2);
  assert.equal(result.failed, 0);
  assert.ok(existsSync(join(out, 'compare.json')));
  assert.ok(existsSync(join(out, '01-alpha', 'report.json')));
  assert.equal(result.comparison.runs.length, 2);
  const local = JSON.parse(readFileSync(join(out, '01-alpha', 'report.json')));
  assert.ok(local.byScenario['topic/normal']);
  assert.equal(local.stability.auto.stableCases, 5);

  const adapter = join(d, 'sometimes-fails.mjs');
  writeFileSync(adapter, "if (process.env.SKILLPAIR_MODEL === 'broken') process.exit(7); process.stdout.write('inbox');");
  const partial = await main([
    'batch',
    suite,
    '--skill',
    'examples/dispatch',
    '--agent',
    'custom',
    '--models',
    'good,broken',
    '--out',
    join(d, 'partial'),
    '--',
    process.execPath,
    adapter,
  ]);
  assert.equal(partial.completed, 1);
  assert.equal(partial.failed, 1);
  assert.equal(JSON.parse(readFileSync(join(d, 'partial', '02-broken', 'failure.json'))).model, 'broken');
  assert.match(readFileSync(join(d, 'partial', '02-broken', 'failure.json'), 'utf8'), /check CLI version/);
  assert.ok(!existsSync(join(d, 'partial', 'compare.json')));
});

test('bad options, missing arms and malformed suites fail closed before running', async (t) => {
  const dir = temp(t);
  const path = join(dir, 'bad.json');
  const s = JSON.parse(readFileSync(suite));
  s.cases.pop();
  s.cases = [s.cases[0]];
  writeFileSync(path, JSON.stringify(s));
  for (const cmd of [
    ['run', suite],
    [...args, '--pair', 'oops', ...exec],
    [...args, '--repeat', '0', ...exec],
    [...args, '--baseline-only', ...exec],
    ['run', path, ...args.slice(2), ...exec],
    ['publish', 'missing', '--yes'],
    ['invalid'],
  ]) {
    await assert.rejects(main(cmd));
  }

  const invalidBatchOut = join(dir, 'invalid-batch');
  await assert.rejects(
    main([
      'batch',
      suite,
      '--skill',
      'examples/dispatch',
      '--agent',
      'custom',
      '--models',
      'one,two',
      '--timeout',
      '0',
      '--out',
      invalidBatchOut,
      ...exec,
    ]),
    /positive integer/i,
  );
  assert.equal(existsSync(invalidBatchOut), false);

  const existing = join(dir, 'already-there');
  mkdirSync(existing);
  const dryBatch = await main([
    'batch',
    suite,
    '--skill',
    'examples/dispatch',
    '--agent',
    'custom',
    '--models',
    'one,two',
    '--out',
    existing,
    '--dry-run',
    ...exec,
  ]);
  assert.deepEqual(dryBatch.models, ['one', 'two']);
  assert.equal(existsSync(join(existing, 'batch.json')), false);
});

test('init and eval provide a config-first workflow with local run navigation', async (t) => {
  const d = temp(t);
  const configPath = join(d, '.skillpair', 'config.json');
  const initialized = await main([
    'init',
    resolve('examples/dispatch'),
    '--config',
    configPath,
    '--agent',
    'custom',
    '--model',
    'demo',
    '--repeat',
    '1',
    '--',
    process.execPath,
    resolve('examples/agent.js'),
  ]);
  assert.equal(initialized.config, configPath);
  assert.ok(existsSync(configPath));
  const configured = JSON.parse(readFileSync(configPath));
  assert.equal(configured.agent, 'custom');
  assert.equal(configured.model, 'demo');
  assert.deepEqual(configured.command, [process.execPath, resolve('examples/agent.js')]);
  assert.ok(existsSync(join(d, '.skillpair', 'suites')));
  assert.ok(existsSync(join(d, '.skillpair', 'runs')));

  const waiting = await main([
    'eval',
    '--config',
    configPath,
    '--suite',
    resolve(suite),
  ]);
  assert.equal(waiting.needsConfirmation, true);
  assert.equal(existsSync(waiting.out), false);

  const result = await main([
    'eval',
    '--config',
    configPath,
    '--suite',
    resolve(suite),
    '--confirm',
  ]);
  assert.equal(result.scores.auto.rate, 100);
  assert.ok(existsSync(result.report));
  assert.ok(existsSync(result.json));

  const runs = await main(['runs', '--config', configPath]);
  assert.equal(runs.runs.length, 1);
  assert.equal(runs.runs[0].kind, 'report');
  const latest = await main(['latest', '--config', configPath]);
  assert.equal(latest.kind, 'report');
  assert.equal(latest.model, 'demo');
  const shown = await main(['show', result.out]);
  assert.equal(shown.path, result.out);
  await assert.rejects(main(['init', resolve('examples/dispatch'), '--config', configPath]), /exist/i);

  const baselineConfig = join(d, 'baseline', '.skillpair', 'config.json');
  await main([
    'init',
    '--baseline-only',
    '--config',
    baselineConfig,
    '--agent',
    'custom',
    '--model',
    'demo',
    '--',
    process.execPath,
    resolve('examples/agent.js'),
  ]);
  const baseline = await main(['eval', '--config', baselineConfig, '--suite', resolve(suite), '--dry-run']);
  assert.equal(baseline.calls, 3 * 5);
});

test('eval creates a suite draft once when auto planning is enabled', async (t) => {
  const d = temp(t);
  const skill = join(d, 'skill');
  mkdirSync(skill);
  writeFileSync(
    join(skill, 'SKILL.md'),
    '---\nname: planner\ndescription: planner\n---\n# Planner\nReturn a short answer.\n',
  );
  const plan = {
    version: 1,
    id: 'planner-v1',
    capabilities: [{ id: 'answer', description: 'answer', scenarios: ['normal'] }],
    cases: [{ id: 'one', capability: 'answer', scenario: 'normal', prompt: 'answer', checks: [{ op: 'exact', value: 'ok' }] }],
  };
  const agent = join(d, 'planner.mjs');
  writeFileSync(
    agent,
    `import fs from 'node:fs'; const input=fs.readFileSync(0,'utf8'); if (input.includes('SkillPair planner')) process.stdout.write(${JSON.stringify(JSON.stringify(plan))}); else process.stdout.write('ok');`,
  );
  const configPath = join(d, '.skillpair', 'config.json');
  await main([
    'init',
    skill,
    '--config',
    configPath,
    '--agent',
    'custom',
    '--model',
    'draft-model',
    '--',
    process.execPath,
    agent,
  ]);
  const beforePlan = await main(['eval', '--config', configPath, '--dry-run']);
  assert.equal(beforePlan.needsPlan, true);
  const first = await main(['eval', '--config', configPath]);
  assert.equal(first.planned, true);
  assert.equal(first.needsReview, true);
  assert.ok(existsSync(first.suite));
  const second = await main(['eval', '--config', configPath, '--dry-run']);
  assert.equal(second.planned, false);
  assert.equal(second.calls, 6);
});
