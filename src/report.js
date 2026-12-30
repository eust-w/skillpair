export const ARMS = ['baseline', 'auto', 'forced'];
export const percent = (n, total) => Number(((n * 100) / total).toFixed(2));
const signed = (n) => `${n > 0 ? '+' : ''}${n}`;
const round = (n) => Number(n.toFixed(2));

// Wilson intervals are descriptive only. Repeated trials are not independent cases;
// the report also exposes paired wins/losses and repeat stability for that reason.
export function interval95(passed, n) {
  if (!Number.isSafeInteger(n) || n < 1 || !Number.isSafeInteger(passed) || passed < 0 || passed > n)
    throw Error('Invalid interval input');
  const z = 1.96;
  const p = passed / n;
  const denominator = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denominator;
  const spread = (z / denominator) * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [round(100 * Math.max(0, center - spread)), round(100 * Math.min(1, center + spread))];
}

function pairedInterval(wins, losses, n) {
  const difference = (wins - losses) / n;
  const variance = Math.max(0, (wins + losses) / n - difference * difference);
  const spread = 1.96 * Math.sqrt(variance / n);
  return [round(100 * Math.max(-1, difference - spread)), round(100 * Math.min(1, difference + spread))];
}

export function summarize(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 30000)
    throw Error('Expected 1–30000 trial rows');
  const groups = new Map();
  for (const row of rows) {
    if (
      !ARMS.includes(row.arm) ||
      typeof row.pass !== 'boolean' ||
      typeof row.id !== 'string' ||
      !Number.isSafeInteger(row.repeat) ||
      row.repeat < 1 ||
      !Number.isSafeInteger(row.ms) ||
      row.ms < 0
    ) {
      throw Error('Invalid trial row');
    }
    const key = JSON.stringify([row.id, row.repeat]);
    if (!groups.has(row.arm)) groups.set(row.arm, new Map());
    const arm = groups.get(row.arm);
    if (arm.has(key)) throw Error('Duplicate trial');
    arm.set(key, row);
  }
  const base = groups.get('baseline');
  if (!base) throw Error('No baseline');
  const scores = {};
  for (const name of ARMS) {
    const group = groups.get(name);
    if (!group) continue;
    const n = group.size;
    if (n !== base.size) throw Error('Unpaired observations');
    let passed = 0,
      wins = 0,
      losses = 0,
      time = 0;
    for (const [key, row] of group) {
      const before = base.get(key);
      if (!before) throw Error('Unpaired observations');
      passed += Number(row.pass);
      wins += Number(row.pass && !before.pass);
      losses += Number(!row.pass && before.pass);
      time += row.ms;
    }
    scores[name] = {
      n,
      passed,
      rate: percent(passed, n),
      ci95: interval95(passed, n),
      meanMs: Math.round(time / n),
    };
    if (name !== 'baseline')
      Object.assign(scores[name], {
        wins,
        losses,
        ties: n - wins - losses,
        deltaPP: percent(wins - losses, n),
        deltaCI95: pairedInterval(wins, losses, n),
      });
  }
  return scores;
}

export function byCapability(rows) {
  return Object.fromEntries(
    [...new Set(rows.map((r) => r.capability))].map((key) => [
      key,
      summarize(rows.filter((r) => r.capability === key)),
    ]),
  );
}

export function byScenario(rows) {
  return Object.fromEntries(
    [...new Set(rows.map((r) => `${r.capability}/${r.scenario}`))].map((key) => [
      key,
      summarize(rows.filter((r) => `${r.capability}/${r.scenario}` === key)),
    ]),
  );
}

export function byCase(rows) {
  return Object.fromEntries(
    [...new Set(rows.map((r) => r.id))].map((key) => [key, summarize(rows.filter((r) => r.id === key))]),
  );
}

export function stability(rows) {
  if (!Array.isArray(rows) || !rows.length) throw Error('Expected trial rows');
  const repeats = Math.max(...rows.map((row) => row.repeat));
  const arms = {};
  for (const arm of ARMS) {
    const cases = new Map();
    for (const row of rows) {
      if (row.arm !== arm) continue;
      if (!cases.has(row.id)) cases.set(row.id, []);
      cases.get(row.id).push(row.pass);
    }
    if (!cases.size) continue;
    let stableCases = 0;
    let passRateSum = 0;
    for (const values of cases.values()) {
      if (values.every((value) => value === values[0])) stableCases++;
      passRateSum += values.filter(Boolean).length / values.length;
    }
    arms[arm] = {
      cases: cases.size,
      repeats,
      stableCases,
      unstableCases: cases.size - stableCases,
      stabilityRate: percent(stableCases, cases.size),
      meanCaseRate: percent(passRateSum, cases.size),
    };
  }
  return arms;
}

// Do not silently treat repeated attempts as additional, independent cases.
export function totals(report) {
  const { profile, repeats, rows } = report;
  const cases = report.coverage?.cases;
  if (
    report.format !== 'skillpair/1' ||
    !['clean', 'login'].includes(profile) ||
    !Number.isSafeInteger(cases) ||
    cases < 1 ||
    cases > 500 ||
    !Number.isSafeInteger(repeats) ||
    repeats < 1 ||
    repeats > 20
  )
    throw Error('Invalid SkillPair report');
  const scores = summarize(rows);
  const ids = new Set(rows.map((x) => x.id));
  if (
    ids.size !== cases ||
    rows.some((x) => x.repeat > repeats) ||
    scores.baseline.n !== cases * repeats
  ) {
    throw Error('Incomplete or inconsistent trial matrix');
  }
  return { profile, cases, repeats, scores };
}

// Only compare like-for-like tasks; never join trials by their array position.
export function compare(reports) {
  if (!Array.isArray(reports) || reports.length < 2 || reports.length > 20)
    throw Error('Compare 2–20 reports');
  const first = reports[0];
  let signature;
  const runs = reports.map((r) => {
    const { profile, cases, repeats, scores } = totals(r);
    const { suite, skill } = r.fingerprints ?? {};
    const hash = (x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
    if (!hash(suite) || (scores.auto || scores.forced ? !hash(skill) : skill !== null))
      throw Error('Missing input fingerprints');
    const baseline = r.rows
      .filter((x) => x.arm === 'baseline' && x.repeat === 1)
      .map((x) => [x.id, x.capability, x.scenario])
      .sort();
    const current = JSON.stringify([
      suite,
      skill,
      r.agent,
      r.skill,
      profile,
      cases,
      repeats,
      r.timeoutMs,
      r.demo,
      Object.keys(scores),
      baseline,
    ]);
    if (signature && signature !== current)
      throw Error(
        'Incompatible runs: match suite, fixtures, skill, conditions, profile, repeats and timeout',
      );
    signature = current;
    return {
      agent: r.agent,
      model: r.model,
      scores,
      byCapability: byCapability(r.rows),
      byScenario: byScenario(r.rows),
      stability: r.stability ?? stability(r.rows),
    };
  });
  return {
    format: 'skillpair/compare/1',
    suite: first.suite,
    skill: first.skill,
    profile: first.profile,
    cases: first.coverage.cases,
    repeats: first.repeats,
    demo: first.demo,
    runs,
  };
}

const escape = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (x) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[x],
  );
const variation = (x) =>
  x.deltaPP === undefined
    ? 'Reference'
    : `<b class="${x.deltaPP < 0 ? 'down' : 'up'}">${signed(x.deltaPP)} pp</b>`;
const ci = (x, key = 'ci95') =>
  x?.[key] ? `<small>95% CI ${x[key][0]}–${x[key][1]}${key === 'deltaCI95' ? ' pp' : '%'}</small>` : '';

// The scorecard is self-contained. Never embed prompts or agent-generated answers here.
export function render(r) {
  const arms = Object.keys(r.scores);
  const display = { baseline: 'Agent alone', auto: 'Skill available', forced: 'Skill in prompt' };
  const cards = arms
    .map((a) => {
      const x = r.scores[a];
      return `<section class="${a}"><label>${display[a]}</label><strong>${x.rate}%</strong>
      <div class="meter"><div style="width:${x.rate}%"></div></div>
      <p>${x.passed}/${x.n} passed · ${x.meanMs} ms avg</p>${ci(x)}<div>${variation(x)}</div>
      ${a === 'baseline' ? '<small>Same tasks, no target skill</small>' : `<small>${x.wins} improved · ${x.losses} regressed · ${x.ties} tied</small> ${ci(x, 'deltaCI95')}`}</section>`;
    })
    .join('');
  const capabilityData = r.byCapability ?? byCapability(r.rows);
  const scenarioData = r.byScenario ?? byScenario(r.rows);
  const caps = Object.entries(capabilityData)
    .map(
      ([id, s]) =>
        `<tr><th>${escape(id)}</th>${arms
          .map(
            (a) =>
              `<td>${s[a].passed}/${s[a].n} &nbsp; ${a === 'baseline' ? `${s[a].rate}%` : variation(s[a])}</td>`,
          )
          .join('')}</tr>`,
    )
    .join('');
  const scenarios = Object.entries(scenarioData)
    .map(
      ([id, s]) =>
        `<tr><th>${escape(id)}</th>${arms
          .map(
            (a) =>
              `<td>${s[a].passed}/${s[a].n} &nbsp; ${a === 'baseline' ? `${s[a].rate}%` : variation(s[a])}</td>`,
          )
          .join('')}</tr>`,
    )
    .join('');
  const rows = new Map();
  for (const trial of r.rows) {
    const key = `${trial.id} · ${trial.repeat}`;
    if (!rows.has(key)) rows.set(key, {});
    rows.get(key)[trial.arm] = trial;
  }
  const detail = Array.from(
    rows,
    ([key, t]) =>
      `<tr><th>${escape(key)}</th>${arms
        .map((a) => {
          const x = t[a];
          const failed = x.checks.flatMap((ok, i) => (ok ? [] : [i + 1]));
          return `<td class="${x.pass ? 'up' : 'down'}">${x.pass ? 'Pass' : `Fail · check ${failed.join(', ')}`} <small>${x.ms} ms</small></td>`;
        })
        .join('')}</tr>`,
  ).join('');
  const stabilityData = r.stability ?? stability(r.rows);
  const stabilityRows = arms
    .filter((a) => stabilityData[a])
    .map((a) => {
      const x = stabilityData[a];
      return `<tr><th>${display[a]}</th><td>${x.stabilityRate}%</td><td>${x.stableCases}/${x.cases}</td><td>${x.meanCaseRate}%</td></tr>`;
    })
    .join('');
  const table = (name, body) =>
    `<div class="scroll"><table><thead><tr><th>${name}</th>${arms.map((a) => `<th>${display[a]}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>SkillPair · ${escape(r.suite)}</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f5f6f2;color:#142c30;font:15px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums}main{width:min(1040px,92%);margin:auto;padding:34px 0 64px}
header{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #cad5ce;padding-bottom:16px}header b{font-size:21px;letter-spacing:-.7px}header b span{color:#00775f}label,header small{text-transform:uppercase;letter-spacing:1.25px;font:bold 12px monospace}h1{font-size:clamp(30px,5vw,52px);letter-spacing:-.04em;line-height:1.1;margin:38px 0 12px;overflow-wrap:anywhere}p,small{color:#516568}small{font-size:13px}aside{padding:12px 16px;margin-top:20px;background:#fff1cf;color:#704918}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,258px),1fr));gap:16px;margin:28px 0 40px}section{padding:24px;border-radius:14px;border:1px solid #dbe1da;background:white}strong{display:block;font-size:44px;letter-spacing:-2px;margin:8px 0}.meter{background:#e9efeb;border-radius:5px;overflow:hidden}.meter>div{height:8px;background:#008669}.baseline .meter>div{background:#52656b}.forced .meter>div{background:#5063b1}.up{color:#006c54}.down{color:#b23920}h2{font-size:20px;margin:30px 0 10px;letter-spacing:-.5px}.scroll{overflow:auto}table{border-collapse:collapse;width:100%;text-align:left;white-space:nowrap}th,td{padding:13px 16px;border-bottom:1px solid #d8e0d9}thead{background:#e6ece6}td small{margin-left:6px}footer{margin-top:36px;font-size:13px;color:#516568}details{margin-top:24px}summary{cursor:pointer;font-weight:700;margin-bottom:14px}
</style></head><body><main><header><b>Skill<span>Pair</span></b><small>Local report</small></header>
${r.demo ? '<aside>Offline protocol demo · deterministic routing client, not model performance.</aside>' : ''}
<h1>${escape(r.skill ?? r.suite)}</h1><p style="overflow-wrap:anywhere">${escape(r.agent)} / ${escape(r.model)} · ${escape(r.suite)} · ${r.coverage.cases} case${r.coverage.cases === 1 ? '' : 's'} × ${r.repeats} repeat${r.repeats === 1 ? '' : 's'} · ${r.calls} call${r.calls === 1 ? '' : 's'}</p>
<div class="grid">${cards}</div><h2>Capability breakdown</h2><p>${r.coverage.covered}/${r.coverage.total} declared scenarios covered. Pass requires every check. Deltas are percentage points vs. agent alone.</p>
${table('Capability', caps)}<h2>Scenario breakdown</h2>${table('Capability / scenario', scenarios)}<h2>Repeat stability</h2><p>Stability is the share of cases whose pass/fail outcome stayed the same across repeats; one repeat is trivially stable.</p><div class="scroll"><table><thead><tr><th>Condition</th><th>Stable cases</th><th>Stable</th><th>Mean per-case pass rate</th></tr></thead><tbody>${stabilityRows}</tbody></table></div>
<details open><summary>Trials by case and repetition</summary>${table('Case · repeat', detail)}</details>
<footer>Skill available measures access, not proof of invocation. Results describe this suite only. Small samples are not conclusive. Confidence intervals are descriptive and do not turn repeats into independent cases.<br>Agent wall time excludes grading. Answers are never included in HTML. ${escape(r.created)} · ${escape(r.profile)} profile</footer></main></body></html>`;
}
