import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { ARMS, percent, totals } from './report.js';
import { runProcess } from './runner.js';

const repo = 'eust-w/skillpair';
const url = `https://github.com/${repo}/issues`;
const agents = ['custom', 'codex', 'claude'];
const alias = (raw) => {
  if (raw === undefined) return 'undisclosed';
  if (
    typeof raw !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/.test(raw) ||
    /^(gh[pousr]_|github_pat_|sk-|AKIA)/i.test(raw)
  ) {
    throw Error(
      'Public labels: use a short, non-sensitive alphanumeric alias with dashes or underscores',
    );
  }
  return raw;
};

function publicScores(scores) {
  return Object.fromEntries(
    Object.entries(scores).map(([arm, s]) => {
      const clean = { n: s.n, passed: s.passed, rate: s.rate, meanMs: s.meanMs };
      if (arm !== 'baseline') Object.assign(clean, { wins: s.wins, losses: s.losses, ties: s.ties, deltaPP: s.deltaPP });
      return [arm, clean];
    }),
  );
}

function issue(data) {
  const { skill, agent, model, suite, scores } = data;
  const title = `[SkillPair v1] ${skill} / ${agent} / ${model}`;
  const lines = Object.entries(scores).map(
    ([arm, s]) =>
      `| ${arm} | ${s.passed}/${s.n} | ${s.rate}% | ${s.deltaPP ?? '—'} | ${arm === 'baseline' ? '—' : `${s.wins}/${s.losses}/${s.ties}`} | ${s.meanMs} |`,
  );
  const body = [
    `Self-reported · suite: ${suite} · unverified`,
    `Cases: ${data.cases} · repeats: ${data.repeats} · profile: ${data.profile}`,
    '',
    '| Condition | Passed | Rate | Δ pp | W/L/T | Mean ms |',
    '|---|---:|---:|---:|---:|---:|',
    ...lines,
    '',
    '```json',
    JSON.stringify(data),
    '```',
  ].join('\n');
  return { title, body };
}

// Construct, never redact: private report strings, user paths, model names and traces
// are not copied. Recompute even if the supplied report has a forged `scores` field.
export function publication(r, opts = {}) {
  if (r.format !== 'skillpair/1' || r.demo !== false || !agents.includes(r.agent))
    throw Error('Need a real SkillPair v1 paired report, not a demo');
  const { scores, profile, cases, repeats } = totals(r);
  if (!scores.auto && !scores.forced) throw Error('A baseline-only run has no comparison to publish');
  if (Object.values(scores).some((s) => s.meanMs > 86400000)) throw Error('Invalid timing');
  return issue({
    version: 1,
    agent: r.agent,
    skill: alias(opts.label),
    model: alias(opts['model-label']),
    suite: alias(opts['suite-label']),
    profile,
    cases,
    repeats,
    scores: publicScores(scores),
  });
}

// Issues are untrusted. Rebuild the exact canonical payload instead of rendering Markdown or author text.
export function parseIssue({ title, body }) {
  try {
    const normalized = body.replaceAll('\r\n', '\n');
    if (normalized.length > 4096) return null;
    const data = JSON.parse(normalized.split('```json\n')[1].split('\n```')[0]);
    if (!agents.includes(data.agent) || data.version !== 1) return null;
    const { profile, cases, repeats } = data;
    if (
      !['clean', 'login'].includes(profile) ||
      !Number.isSafeInteger(cases) ||
      cases < 1 ||
      cases > 500 ||
      !Number.isSafeInteger(repeats) ||
      repeats < 1 ||
      repeats > 20
    )
      return null;
    const scores = {};
    for (const arm of ARMS) {
      if (!Object.hasOwn(data.scores, arm)) continue;
      const { n, passed, meanMs, wins, losses } = data.scores[arm];
      if (
        ![n, passed, meanMs].every(Number.isSafeInteger) ||
        n !== cases * repeats ||
        passed < 0 ||
        passed > n ||
        meanMs < 0 ||
        meanMs > 86400000
      )
        return null;
      scores[arm] = { n, passed, rate: percent(passed, n), meanMs };
      if (arm !== 'baseline') {
        const base = scores.baseline;
        if (
          !base ||
          base.n !== n ||
          ![wins, losses].every(Number.isSafeInteger) ||
          wins < 0 ||
          losses < 0 ||
          wins > n - base.passed ||
          losses > base.passed ||
          base.passed + wins - losses !== passed
        )
          return null;
        Object.assign(scores[arm], {
          wins,
          losses,
          ties: n - wins - losses,
          deltaPP: percent(wins - losses, n),
        });
      }
    }
    if (!scores.baseline || (!scores.auto && !scores.forced)) return null;
    const clean = {
      version: 1,
      agent: data.agent,
      skill: alias(data.skill),
      model: alias(data.model),
      suite: alias(data.suite),
      profile,
      cases,
      repeats,
      scores,
    };
    const expected = issue(clean);
    return title === expected.title && normalized === expected.body ? clean : null;
  } catch {
    return null;
  }
}

function gh(args, input = '') {
  return runProcess(['gh', 'api', '--hostname', 'github.com', ...args], {
    cwd: process.cwd(),
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat' },
    input,
    timeout: 30000,
  });
}

async function post(data) {
  return (
    await gh(
      ['--method', 'POST', `repos/${repo}/issues`, '--input', '-', '--jq', '.html_url'],
      JSON.stringify(data),
    )
  ).trim();
}

async function confirm(code, payload) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(
      `\nPUBLIC destination: ${url}\nYour signed-in GitHub identity, time, and the entire following issue will be public.\n`,
    );
    console.log(`${payload.title}\n\n${payload.body}\n`);
    return await rl.question(`Type ${code} to post this exact issue, or press Enter to cancel: `);
  } finally {
    rl.close();
  }
}

// Only the CLI's explicit publish command reaches this boundary. No stored opt-in or yes flag.
export async function publish(
  payload,
  io = { tty: process.stdin.isTTY && process.stdout.isTTY && !process.env.CI, confirm, post },
) {
  if (!io.tty)
    throw Error('Publishing requires a live interactive terminal outside CI. Use preview instead.');
  const code = `PUBLISH ${randomBytes(3).toString('hex')}`;
  if ((await io.confirm(code, payload)) !== code) return null;
  try {
    const link = await io.post(payload);
    if (!link.startsWith(`${url}/`) || !/^\d+$/.test(link.slice(url.length + 1))) throw Error();
    return link;
  } catch {
    throw Error(
      `Publication unconfirmed. Check ${url} before retrying to avoid duplicates. Check gh auth on github.com.`,
    );
  }
}

export async function board(read = gh) {
  const entries = [];
  const issues = JSON.parse(await read([`repos/${repo}/issues?state=open&per_page=100`]));
  for (const item of issues) {
    if (item.pull_request || !Number.isSafeInteger(item.number)) continue;
    const parsed = parseIssue(item);
    if (parsed) entries.push({ url: `${url}/${item.number}`, ...parsed });
  }
  return {
    source: url,
    scope: 'Self-reported, unverified; latest 100 open issues and PRs. Only compare equivalent suites.',
    entries,
  };
}
