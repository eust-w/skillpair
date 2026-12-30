import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, extname, isAbsolute, join } from 'node:path';
import { digest, materialize, snapshot, MB } from './files.js';
import { assess, parsePlan, planningPrompt } from './suite.js';
export { snapshot };

// Reports may be shared or committed. Redact common bearer/key shapes and any
// explicitly forwarded credential before an answer is persisted.
export function redactSecrets(value, extra = []) {
  let text = String(value ?? '');
  const secrets = extra
    .filter((x) => typeof x === 'string' && x.length >= 8)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) text = text.split(secret).join('[REDACTED]');
  return text
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/gi, '[REDACTED_API_KEY]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi, '[REDACTED_AUTH]')
    .replace(/\b(?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}["']?/gi, (match) => {
      const prefix = match.match(/^(.*?[:=]\s*["']?)/)?.[1] ?? '';
      return `${prefix}[REDACTED]`;
    });
}

export function commandFor(agent, model, argv, planning) {
  if (agent === 'codex')
    return [
      'codex',
      'exec',
      '--ephemeral',
      '--ignore-user-config',
      '--skip-git-repo-check',
      '--sandbox',
      planning ? 'read-only' : 'workspace-write',
      '--color',
      'never',
      '--model',
      model,
      '-',
    ];
  if (agent === 'claude') {
    const tools = planning ? 'Read,Glob,Grep' : 'Read,Glob,Grep,Write,Edit,Skill';
    return [
      'claude',
      '-p',
      '--no-session-persistence',
      '--strict-mcp-config',
      '--setting-sources',
      'project',
      '--permission-mode',
      'dontAsk',
      '--tools',
      tools,
      '--allowedTools',
      tools,
      '--output-format',
      'text',
      '--model',
      model,
    ];
  }
  if (agent !== 'custom' || !argv[0])
    throw Error('Specify --agent codex|claude or --agent custom ... -- COMMAND [ARGS]');
  return argv;
}

// A clean environment and a fresh cwd reduce leakage; neither constitutes an OS sandbox.
function profile(root, cfg, skillName) {
  const home = join(root, 'home');
  mkdirSync(home, { mode: 0o700 });
  const env = {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    PATH: (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).join(delimiter),
    LANG: 'en_US.UTF-8',
    NO_COLOR: '1',
    SKILLPAIR_MODEL: cfg.model,
  };
  for (const k of ['SystemRoot', 'WINDIR', 'PATHEXT', 'COMSPEC'])
    if (process.env[k]) env[k] = process.env[k];
  if (cfg.agent === 'custom') {
    for (const key of cfg.env ?? []) {
      if (
        !/^[A-Z][A-Z0-9_]*$/.test(key) ||
        key in env ||
        /^(GH_|GITHUB_|NODE_|LD_|DYLD_)/.test(key) ||
        !process.env[key]
      ) {
        throw Error('Invalid, reserved or unset --env name');
      }
      env[key] = process.env[key];
    }
    return env;
  }
  const codex = cfg.agent === 'codex';
  const key = codex ? 'CODEX_API_KEY' : 'ANTHROPIC_API_KEY';
  const config = codex ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR';
  const subdir = codex ? '.codex' : '.claude';
  if (cfg.login) {
    // Never copy credentials. A login profile may contain additional skills: fail on name collisions.
    env.HOME = env.USERPROFILE = homedir();
    env[config] = process.env[config] || join(env.HOME, subdir);
    const roots = [
      join(env[config], 'skills'),
      join(env.HOME, '.agents', 'skills'),
      join(env.HOME, subdir, 'skills'),
    ];
    if (skillName && roots.some((p) => existsSync(join(p, skillName, 'SKILL.md')))) {
      throw Error(
        'Target already in login profile. Use clean API key mode for an uncontaminated baseline.',
      );
    }
  } else {
    if (!process.env[key])
      throw Error(`Set ${key} for a clean profile or explicitly select --use-login`);
    env[config] = join(home, subdir);
    mkdirSync(env[config], { mode: 0o700 });
    env[key] = process.env[key];
  }
  return env;
}

export function runProcess(command, { cwd, env, input, timeout }) {
  return new Promise((resolve, reject) => {
    const group = process.platform !== 'win32';
    const child = spawn(command[0], command.slice(1), {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
      shell: false,
      detached: group,
    });
    let error,
      bytes = 0;
    const chunks = [];
    function stop(message) {
      if (error) return;
      error = Error(message);
      if (child.pid) {
        try {
          group ? process.kill(-child.pid, 'SIGKILL') : child.kill('SIGKILL');
        } catch {
          /* already closed */
        }
      }
    }
    const interrupt = () => stop('Interrupted');
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    const timer = setTimeout(() => stop('Process timed out'), timeout);
    child.on('error', (e) => {
      error = Error(`Could not run executable (${e.code})`);
    });
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > 2 * MB) stop('Process output limit exceeded');
      else chunks.push(chunk);
    });
    child.stdin.on('error', (e) => {
      if (e.code !== 'EPIPE') stop('Could not deliver input');
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
      if (error) reject(error);
      else if (code !== 0)
        reject(
          Error(`Process exited ${code ?? signal}; check CLI version, credentials and permissions`),
        );
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    child.stdin.end(input);
  });
}

async function fresh(cfg, skillName, work, extraEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'skillpair-'));
  try {
    const cwd = join(root, 'task');
    mkdirSync(cwd, { mode: 0o700 });
    const env = { ...profile(root, cfg, skillName), ...extraEnv };
    return await work({ cwd, env, timeout: cfg.timeout });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function plan(skill, cfg) {
  return fresh(cfg, skill.name, async (ctx) => {
    materialize(join(ctx.cwd, 'bundle'), skill.files, skill.executables);
    const raw = await runProcess(commandFor(cfg.agent, cfg.model, cfg.argv, true), {
      ...ctx,
      input: planningPrompt(skill),
    });
    return parsePlan(raw);
  });
}

// The evaluator sees no condition, model, skill path or trial id. It cannot access the
// other arm through its working directory. Only the user may supply this executable.
function judge(cfg, task, answer, rubric, target) {
  return fresh(
    { agent: 'custom', model: 'judge', timeout: cfg.timeout, env: cfg.judgeEnv },
    undefined,
    async (ctx) => {
      let file;
      if (target) {
        const suffix = extname(target.path);
        file = 'artifact' + (/^[.][a-zA-Z0-9]{1,12}$/.test(suffix) ? suffix : '');
        copyFileSync(target.path, join(ctx.cwd, file));
      }
      const input = JSON.stringify({ prompt: task.prompt, answer, rubric, file });
      const raw = await runProcess([cfg.judge], { ...ctx, input });
      let decision;
      try {
        decision = JSON.parse(raw);
      } catch {
        /* invalid data, not a failed task */
      }
      if (typeof decision?.pass !== 'boolean') throw Error('Judge must return JSON with a boolean pass');
      return decision.pass;
    },
  );
}

async function trial(task, files, skill, cfg, arm, repeat) {
  const skillBase = cfg.agent === 'claude' ? '.claude' : '.agents';
  const skillPath = skill ? `${skillBase}/skills/${skill.name}` : '';
  return fresh(cfg, skill?.name, async (ctx) => {
    materialize(ctx.cwd, files);
    let input = task.prompt;
    if (arm !== 'baseline') {
      const path = `${skillBase}/skills/${skill.name}`;
      materialize(join(ctx.cwd, path), skill.files, skill.executables);
      if (arm === 'forced')
        input = `Apply the following skill. Relative resources are in ${path}/.\n\n${skill.text}\n\nUser task:\n${task.prompt}`;
    }
    const command = commandFor(cfg.agent, cfg.model, cfg.argv, false);
    const start = performance.now();
    const answer = await runProcess(command, { ...ctx, input });
    const ms = Math.round(performance.now() - start);
    const checks = [];
    for (const c of task.checks) {
      checks.push(
        await assess(
          c,
          answer,
          ctx.cwd,
          (rubric, target) => judge(cfg, task, answer, rubric, target),
          files,
        ),
      );
    }
    const row = {
      id: task.id,
      capability: task.capability,
      scenario: task.scenario,
      arm,
      repeat,
      ms,
      checks,
      pass: checks.every(Boolean),
    };
    if (cfg.save) {
      const credentialValues = Object.entries(ctx.env)
        .filter(([key]) => /(KEY|TOKEN|SECRET|PASSWORD|AUTH)/i.test(key))
        .map(([, value]) => value);
      row.answer = redactSecrets(answer, credentialValues);
    }
    return row;
  }, {
    ...(skillPath ? { SKILLPAIR_SKILL_PATH: `${skillPath}/SKILL.md` } : {}),
  });
}

function inputs(suite, fixtures) {
  const files = new Map(suite.cases.map((c) => [c.id, new Map(Object.entries(c.files ?? {}))]));
  if (fixtures) {
    for (const [path, data] of snapshot(fixtures, 256 * MB)) {
      const [id, ...parts] = path.split('/');
      const name = parts.join('/');
      if (!files.has(id) || !name || files.get(id).has(name))
        throw Error('Fixtures must be unique <case-id>/<relative-path> files');
      files.get(id).set(name, data);
    }
  }
  return files;
}

export async function experiment(suite, skill, cfg, coverage) {
  if (coverage.missing.length) throw Error(`Missing coverage: ${coverage.missing.join(', ')}`);
  if (coverage.judges && !cfg.judge)
    throw Error('This suite needs an explicit --judge /absolute/executable');
  commandFor(cfg.agent, cfg.model, cfg.argv, false);
  const arms = !skill ? ['baseline'] : ['baseline', ...(cfg.pair ? [cfg.pair] : ['auto', 'forced'])];
  const files = inputs(suite, cfg.fixtures);
  const calls = suite.cases.length * arms.length * cfg.repeat;
  const matrix = {
    agent: cfg.agent,
    model: cfg.model,
    skill: skill?.name ?? null,
    suite: suite.id,
    arms,
    repeats: cfg.repeat,
    coverage,
    calls,
    maxJudgeCalls: coverage.judges * arms.length * cfg.repeat,
  };
  if (cfg.dry) return matrix;
  const rows = [];
  for (let r = 0; r < cfg.repeat; r++) {
    for (const [index, c] of suite.cases.entries()) {
      // Rotate which arm runs first across both cases and repetitions.
      const start = (index + r) % arms.length;
      for (const arm of [...arms.slice(start), ...arms.slice(0, start)]) {
        try {
          rows.push(await trial(c, files.get(c.id), skill, cfg, arm, r + 1));
        } catch (e) {
          throw Error(`${c.id}/${arm} trial ${r + 1} aborted: ${e.message}`);
        }
      }
    }
  }
  const fingerprints = {
    suite: digest([
      ['suite', JSON.stringify(suite)],
      ...Array.from(files, ([id, f]) => [id, digest(f)]),
    ]),
    skill: skill ? digest(skill.files, skill.executables) : null,
  };
  return {
    format: 'skillpair/1',
    ...matrix,
    profile: cfg.login ? 'login' : 'clean',
    timeoutMs: cfg.timeout,
    demo: !!cfg.demo,
    created: new Date().toISOString(),
    fingerprints,
    rows,
  };
}
