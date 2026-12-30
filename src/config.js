import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const CONFIG_NAME = 'config.json';
const CONFIG_DIR = '.skillpair';
const CONFIG_FILE = join(CONFIG_DIR, CONFIG_NAME);
const KNOWN_KEYS = new Set([
  '$schema',
  'skill',
  'suite',
  'agent',
  'model',
  'models',
  'command',
  'env',
  'judge',
  'judgeEnv',
  'fixtures',
  'repeat',
  'pair',
  'timeout',
  'out',
  'baselineOnly',
  'saveAnswers',
  'useLogin',
  'autoPlan',
]);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isString = (value) => typeof value === 'string' && value.length > 0;
const isStringList = (value) => Array.isArray(value) && value.every(isString);

function configBase(path) {
  const absolute = resolve(path);
  return absolute.endsWith(join(CONFIG_DIR, CONFIG_NAME)) ? dirname(dirname(absolute)) : dirname(absolute);
}

function parseConfig(path, source = path) {
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw Error(`Configuration file not found: ${path}`);
    if (error instanceof SyntaxError) throw Error(`Invalid JSON in configuration: ${path}`);
    throw error;
  }
  validateConfig(data);
  return { data, path: resolve(path), base: configBase(path), source };
}

export function validateConfig(config) {
  if (!isObject(config)) throw Error('SkillPair configuration must be a JSON object');
  const unknown = Object.keys(config).filter((key) => !KNOWN_KEYS.has(key));
  if (unknown.length) throw Error(`Unknown SkillPair configuration key: ${unknown.join(', ')}`);
  for (const key of ['skill', 'suite', 'model', 'agent', 'judge', 'fixtures', 'out']) {
    if (key in config && config[key] !== null && !isString(config[key]))
      throw Error(`Configuration ${key} must be a string`);
  }
  for (const key of ['models', 'command', 'env', 'judgeEnv']) {
    if (key in config && !isStringList(config[key]))
      throw Error(`Configuration ${key} must be an array of strings`);
  }
  if ('agent' in config && !['codex', 'claude', 'custom'].includes(config.agent))
    throw Error('Configuration agent must be codex, claude or custom');
  if ('pair' in config && !['auto', 'forced'].includes(config.pair))
    throw Error('Configuration pair must be auto or forced');
  if ('models' in config && config.models.length > 20)
    throw Error('Configuration models must contain 0–20 model names');
  for (const key of ['repeat', 'timeout']) {
    if (key in config && (!Number.isInteger(config[key]) || config[key] < 1))
      throw Error(`Configuration ${key} must be a positive integer`);
  }
  for (const key of ['baselineOnly', 'saveAnswers', 'autoPlan']) {
    if (key in config && typeof config[key] !== 'boolean')
      throw Error(`Configuration ${key} must be a boolean`);
  }
  if ('useLogin' in config && typeof config.useLogin !== 'boolean')
    throw Error('Configuration useLogin must be a boolean');
  return config;
}

function parentDirs(start) {
  const dirs = [];
  let current = resolve(start);
  while (true) {
    dirs.push(current);
    const parent = dirname(current);
    if (parent === current) return dirs;
    current = parent;
  }
}

export function loadProjectConfig(explicit, start = process.cwd()) {
  if (explicit) {
    const path = resolve(start, explicit);
    if (path.endsWith('package.json')) {
      const packageData = JSON.parse(readFileSync(path, 'utf8'));
      if (!isObject(packageData.skillpair)) throw Error(`package.json has no skillpair configuration: ${path}`);
      validateConfig(packageData.skillpair);
      return { data: packageData.skillpair, path, base: dirname(path), source: 'package.json' };
    }
    return parseConfig(path);
  }
  for (const dir of parentDirs(start)) {
    const hidden = join(dir, CONFIG_FILE);
    if (existsSync(hidden)) return parseConfig(hidden);
    const named = join(dir, 'skillpair.config.json');
    if (existsSync(named)) return parseConfig(named);
    const packagePath = join(dir, 'package.json');
    if (existsSync(packagePath)) {
      try {
        const packageData = JSON.parse(readFileSync(packagePath, 'utf8'));
        if (isObject(packageData.skillpair)) {
          validateConfig(packageData.skillpair);
          return { data: packageData.skillpair, path: packagePath, base: dir, source: 'package.json' };
        }
      } catch (error) {
        if (error instanceof SyntaxError) throw Error(`Invalid JSON in package.json: ${packagePath}`);
        throw error;
      }
    }
  }
  return null;
}

export function resolveConfigPath(value, base) {
  if (!isString(value)) return undefined;
  return resolve(base, value);
}

export function defaultConfig(skillPath, skillName, base = process.cwd()) {
  const config = {
    $schema: 'https://raw.githubusercontent.com/eust-w/skillpair/main/docs/config.schema.json',
    suite: `./.skillpair/suites/${skillName ?? 'agent'}.json`,
    agent: 'custom',
    model: 'YOUR_MODEL',
    command: [],
    env: [],
    models: [],
    repeat: 3,
    pair: 'auto',
    timeout: 180,
    out: './.skillpair/runs',
    autoPlan: true,
    baselineOnly: false,
    saveAnswers: false,
    useLogin: false,
  };
  if (skillPath) {
    const skill = relative(base, resolve(skillPath)) || '.';
    config.skill = skill.startsWith('.') ? skill : `./${skill}`;
  } else {
    config.baselineOnly = true;
    delete config.pair;
  }
  return config;
}

export function writeProjectConfig(path, config) {
  validateConfig(config);
  const absolute = resolve(path);
  mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 });
  writeFileSync(absolute, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  return absolute;
}

function runRoot(config, start = process.cwd()) {
  const found = config ?? loadProjectConfig(undefined, start);
  if (found) return resolveConfigPath(found.data.out ?? './.skillpair/runs', found.base);
  return resolve(start, '.skillpair/runs');
}

function jsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    return undefined;
  }
}

export function listRuns(config, start = process.cwd()) {
  const root = runRoot(config, start);
  if (!existsSync(root)) return { root, runs: [] };
  const runs = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const path = join(root, entry.name);
    const reportPath = join(path, 'report.json');
    const batchPath = join(path, 'batch.json');
    const failurePath = join(path, 'failure.json');
    const file = existsSync(reportPath) ? reportPath : existsSync(batchPath) ? batchPath : existsSync(failurePath) ? failurePath : null;
    if (!file) continue;
    const data = jsonFile(file);
    if (!data) continue;
    const stat = statSync(path);
    runs.push({
      name: entry.name,
      path,
      kind: file === reportPath ? 'report' : file === batchPath ? 'batch' : 'failure',
      file,
      created: data?.created ?? null,
      updated: stat.mtime.toISOString(),
      data,
    });
  }
  runs.sort((a, b) => {
    const left = Date.parse(a.created ?? a.updated) || 0;
    const right = Date.parse(b.created ?? b.updated) || 0;
    return right - left || b.name.localeCompare(a.name);
  });
  return { root, runs };
}

export function findLatestRun(config, start = process.cwd()) {
  return listRuns(config, start).runs[0] ?? null;
}

function existingRunFile(path) {
  const absolute = resolve(path);
  if (absolute.endsWith('.json') && existsSync(absolute)) return absolute;
  for (const name of ['report.json', 'batch.json', 'failure.json']) {
    const candidate = join(absolute, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function readRun(path) {
  const file = existingRunFile(path);
  if (!file) throw Error(`No SkillPair report found at ${path}`);
  const data = jsonFile(file);
  if (!data) throw Error(`Invalid JSON report: ${file}`);
  return { file, path: dirname(file), data };
}

export function reportSummary(run) {
  const data = run.data;
  if (data.format === 'skillpair/batch/1') {
    return {
      path: run.path,
      file: run.file,
      kind: 'batch',
      suite: data.suite,
      skill: data.skill,
      agent: data.agent,
      requestedModels: data.requestedModels,
      completed: data.completed,
      failed: data.failed,
      results: data.results,
      compare: data.compare,
      created: data.created,
    };
  }
  if (data.format === 'skillpair/failure/1' || data.format === 'skillpair/batch-failure/1') {
    return { path: run.path, file: run.file, kind: 'failure', ...data };
  }
  return {
    path: run.path,
    file: run.file,
    kind: 'report',
    suite: data.suite,
    skill: data.skill,
    agent: data.agent,
    model: data.model,
    calls: data.calls,
    repeats: data.repeats,
    created: data.created,
    scores: data.scores,
    stability: data.stability,
  };
}

export function reportHtmlPath(path) {
  const run = readRun(path);
  if (run.data.format === 'skillpair/report/1' || run.data.rows) {
    const html = join(run.path, 'report.html');
    if (existsSync(html)) return html;
  }
  if (run.data.format === 'skillpair/batch/1') {
    const candidate = run.data.results?.find((x) => x.status === 'completed' && x.out)?.out;
    if (candidate) {
      const html = join(candidate, 'report.html');
      if (existsSync(html)) return html;
    }
  }
  throw Error(`No HTML report found at ${path}`);
}

export const configFileName = CONFIG_FILE;
