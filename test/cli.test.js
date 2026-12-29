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
      ['a', 75, 100],
      ['b', 75, 100],
    ],
  );
  for (const change of [
    { profile: 'login' },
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
});
