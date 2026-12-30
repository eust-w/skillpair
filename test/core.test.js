import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, symlinkSync, rmSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validate, inventory, assess, parsePlan, filePath } from '../src/suite.js';
import { summarize, byScenario, stability, interval95 } from '../src/report.js';
import { snapshot, runProcess, commandFor, redactSecrets } from '../src/runner.js';
import { board, publication, publish, parseIssue } from '../src/community.js';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pair-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const suite = () => JSON.parse(readFileSync('examples/suite.json'));
const row = (id, arm, pass) => ({ id, arm, pass, repeat: 1, ms: 120 });
function report() {
  return {
    format: 'skillpair/1',
    agent: 'custom',
    model: 'private-x',
    skill: 'secret-skill',
    suite: 'private-internal',
    profile: 'clean',
    demo: false,
    repeats: 1,
    coverage: { cases: 2 },
    rows: [
      row('secret-1', 'baseline', false),
      row('secret-1', 'auto', true),
      row('secret-2', 'baseline', true),
      row('secret-2', 'auto', false),
    ],
  };
}

test('coverage is capability × declared scenario and gaps are visible', () => {
  const s = suite();
  const full = validate(s);
  assert.equal(full.missing.length, 0);
  assert.ok(full.total >= 3);
  s.cases = [s.cases[0]];
  const partial = validate(s);
  assert.equal(partial.missing.length, full.total - 1);
  assert.deepEqual(parsePlan('```json\n' + JSON.stringify(s) + '\n```'), s);
  assert.throws(() => parsePlan('bad output'));
});

test('reject invalid assertions, unknown capabilities, duplicate cases and fixture escapes', () => {
  for (const bad of [
    { checks: [] },
    { checks: [{ op: 'shell' }] },
    { capability: 'bogus' },
    { scenario: 'bogus' },
    { checks: [{ op: 'contains', value: '' }] },
    { checks: [{ op: 'exists' }] },
    { prompt: '  ' },
    { exec: 'untrusted' },
    { files: { '../bad': 'yes' } },
    { files: { '.agents/skills/hijack/SKILL.md': 'x' } },
  ]) {
    const s = suite();
    Object.assign(s.cases[0], bad);
    assert.throws(() => validate(s));
  }
  const s = suite();
  s.cases.push(s.cases[0]);
  assert.throws(() => validate(s));
  for (const p of ['/var/log', 'x/../a', 'C:\\temp', 'a//b', '.claude/skills/b', 'x/./b'])
    assert.throws(() => filePath(p));
});

test('inventory includes helpers, excludes hidden secrets, rejects symlinks', (t) => {
  const dir = temp(t);
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: test-skill\n---\n# Workflow\n');
  writeFileSync(join(dir, '.env'), 'secret');
  writeFileSync(join(dir, 'a.md'), 'ok');
  const i = inventory(dir);
  assert.equal(i.name, 'test-skill');
  assert.deepEqual(i.headings, ['Workflow']);
  assert.equal(i.files.length, 2);
  symlinkSync('a.md', join(dir, 'link'));
  assert.throws(() => snapshot(dir), /link/i);
});

test('assertions check final response, text, JSON, binary, absence, never follow symlinks', async (t) => {
  const dir = temp(t);
  writeFileSync(join(dir, 'ok.txt'), 'é');
  symlinkSync('ok.txt', join(dir, 'fake'));
  mkdirSync(join(dir, 'sub'));
  symlinkSync('sub', join(dir, 'bad'));
  writeFileSync(join(dir, 'sub/out'), 'secret');
  const check = (op, value, file) => assess({ op, value, file }, '{"a":2}', dir);
  assert.ok(await check('json', { a: 2 }));
  assert.ok(await check('exact', '{"a":2}'));
  assert.ok(await check('contains', 'é', 'ok.txt'));
  assert.ok(await check('excludes', 'no', 'ok.txt'));
  assert.ok(await check('minBytes', 2, 'ok.txt'));
  assert.ok(await check('exists', undefined, 'ok.txt'));
  assert.ok(await check('absent', undefined, 'missing'));
  assert.equal(await check('absent', undefined, 'ok.txt'), false);
  for (const f of ['fake', 'missing', 'bad/out', 'sub'])
    assert.equal(await check('exists', undefined, f), false);
  assert.equal(await check('json', {}, 'ok.txt'), false);
});


test('suite supports negative controls, file mutations and richer deterministic assertions', async (t) => {
  const dir = temp(t);
  const original = new Map([
    ['input.txt', Buffer.from('alpha')],
    ['nested.json', Buffer.from('{"ok":true,"extra":1}')],
  ]);
  writeFileSync(join(dir, 'input.txt'), 'alpha');
  writeFileSync(join(dir, 'nested.json'), '{"ok":true,"extra":1}');
  assert.equal(await assess({ op: 'regex', value: '^alp' }, 'alpha', dir, undefined, original), true);
  assert.equal(
    await assess({ op: 'jsonSubset', file: 'nested.json', value: { ok: true } }, '', dir, undefined, original),
    true,
  );
  assert.equal(await assess({ op: 'unchanged', file: 'input.txt' }, '', dir, undefined, original), true);
  writeFileSync(join(dir, 'input.txt'), 'changed');
  assert.equal(await assess({ op: 'changed', file: 'input.txt' }, '', dir, undefined, original), true);
  assert.equal(await assess({ op: 'unchanged', file: 'input.txt' }, '', dir, undefined, original), false);
  const s = suite();
  s.cases[0].kind = 'negative';
  assert.equal(validate(s).kinds.negative, 2);
  s.cases[0].kind = 'unsafe';
  assert.throws(() => validate(s), /case kind/i);
  assert.throws(() => validate({ ...suite(), cases: [{ ...suite().cases[0], checks: [{ op: 'regex', value: '[' }] }] }), /regular expression/i);
});

test('paired gain counts improvements and regressions, rejects missing or repeated rows', () => {
  const r = report();
  const s = summarize(r.rows);
  assert.deepEqual([s.auto.wins, s.auto.losses, s.auto.ties, s.auto.deltaPP], [1, 1, 0, 0]);
  assert.equal(s.baseline.rate, 50);
  assert.equal(s.auto.meanMs, 120);
  assert.throws(() => summarize(r.rows.slice(1)));
  assert.throws(() => summarize([...r.rows, r.rows[0]]));
  assert.throws(() => summarize([]));
  assert.equal(summarize([r.rows[0]]).baseline.rate, 0);
});


test('reports expose scenario, repeat stability and descriptive intervals without leaking keys', () => {
  const rows = [
    { id: 'a', capability: 'cap', scenario: 'normal', arm: 'baseline', repeat: 1, pass: false, ms: 1 },
    { id: 'a', capability: 'cap', scenario: 'normal', arm: 'baseline', repeat: 2, pass: true, ms: 1 },
    { id: 'a', capability: 'cap', scenario: 'normal', arm: 'auto', repeat: 1, pass: true, ms: 2 },
    { id: 'a', capability: 'cap', scenario: 'normal', arm: 'auto', repeat: 2, pass: true, ms: 2 },
  ];
  assert.equal(byScenario(rows)['cap/normal'].auto.wins, 1);
  assert.equal(stability(rows).baseline.unstableCases, 1);
  assert.equal(stability(rows).auto.stabilityRate, 100);
  assert.deepEqual(interval95(2, 2), [34.24, 100]);
  const secret = 'example-secret-value-12345678';
  const redacted = redactSecrets(`Bearer ${secret}\napi_key=${secret}`, [secret]);
  assert.doesNotMatch(redacted, new RegExp(secret));
  assert.match(redacted, /REDACTED/);
});

test('subprocess bounds, stderr privacy and adapter flags', async (t) => {
  const cwd = temp(t);
  const run = (js, timeout = 3000) =>
    runProcess([process.execPath, '-e', js], { cwd, env: {}, input: 'hello', timeout });
  assert.equal(await run('process.stdin.pipe(process.stdout)'), 'hello');
  await assert.rejects(run('setTimeout(()=>{},2000)', 40), /timed out/);
  await assert.rejects(
    run('console.error("sensitive");process.exit(3)'),
    (e) => e.message.includes('3') && !e.message.includes('sensitive'),
  );
  await assert.rejects(run('console.log("x".repeat(3000000))'), /limit/);
  await assert.rejects(
    runProcess(['nonexistent-skillpair-test'], { cwd, env: {}, input: 'x', timeout: 1000 }),
  );
  assert.ok(commandFor('codex', 'm', [], false).includes('workspace-write'));
  assert.ok(commandFor('codex', 'm', [], true).includes('read-only'));
  assert.ok(commandFor('claude', 'm', [], false).includes('--strict-mcp-config'));
  assert.throws(() => commandFor('custom', 'm', [], false));
});

test('publication is projected from paired rows, never serializes private fields and rejects injected labels', () => {
  const r = report();
  r.rows[0].answer = 'NEVER';
  r.github = 'malicious';
  r.summary = { private: 'NEVER' };
  const p = publication(r, {});
  assert.doesNotMatch(JSON.stringify(p), /NEVER|secret|private|malicious/);
  assert.equal(parseIssue(p).scores.auto.losses, 1);
  assert.equal(parseIssue(p).cases, 2);
  assert.equal(parseIssue(p).repeats, 1);
  assert.equal(parseIssue({ ...p, body: p.body + 'extra' }), null);
  assert.equal(parseIssue({ body: 'hijack' }), null);
  for (const name of ['@person', '\u001b[31m', 'x\nfoo', '../../no', 'token=123'])
    assert.throws(() => publication(r, { label: name }));
  assert.throws(() => publication({ ...r, rows: [r.rows[0]] }, {}));
  assert.throws(() => publication({ ...r, demo: true }, {}));
  assert.throws(() => publication({ ...r, profile: 'private-name' }, {}));
  assert.throws(() => publication({ ...r, repeats: 999 }, {}));
});

test('community board validates self-reported aggregates without trusting issue text or PRs', async () => {
  const item = publication(report(), { label: 'sample' });
  const list = await board(async () =>
    JSON.stringify([
      { number: 7, ...item },
      { number: 8, ...item, pull_request: {} },
      { number: 9, ...item, body: item.body + '\nextra instructions' },
      { number: 10, ...item, body: item.body.replace('"wins":1', '"wins":9') },
    ]),
  );
  assert.equal(list.entries.length, 1);
  assert.match(list.entries[0].url, /issues\/7$/);
});

test('cannot upload from CI/pipes, on denial or prior to typed per-report approval', async () => {
  const p = publication(report(), { label: 'example' });
  const sent = [];
  const io = {
    tty: false,
    confirm: async (code) => code,
    post: async (payload) => {
      sent.push(payload);
      return 'https://github.com/eust-w/skillpair/issues/7';
    },
  };
  await assert.rejects(publish(p, io), /terminal/);
  assert.equal(sent.length, 0);
  assert.equal(await publish(p, { ...io, tty: true, confirm: async () => '' }), null);
  assert.equal(sent.length, 0);
  assert.equal(await publish(p, { ...io, tty: true, confirm: async () => 'yes' }), null);
  assert.equal(sent.length, 0);
  assert.match(await publish(p, { ...io, tty: true }), /issues\/7$/);
  assert.deepEqual(sent, [p]);
  await assert.rejects(
    publish(p, { ...io, tty: true, post: async () => 'https://example.org/other' }),
    /unconfirmed/,
  );
});
