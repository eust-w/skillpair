import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

export const MB = 1024 * 1024;
const skipped = (name) =>
  name.startsWith('.') || /^(node_modules|__pycache__|id_rsa|id_ed25519)$|\.(key|pem|p12)$/i.test(name);

export function filePath(path) {
  if (
    typeof path !== 'string' ||
    path.length > 512 ||
    /[\\:\x00-\x1f]/.test(path) ||
    path.split('/').some((part) => !part || skipped(part))
  ) {
    throw Error('Expected a safe relative file path without hidden components');
  }
  return path;
}

export function readText(path, limit = 4 * MB) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > limit) throw Error('Expected a regular file within the size limit');
  return readFileSync(path, 'utf8');
}

// Take one immutable input snapshot per experiment. Do not follow links out of a bundle.
export function snapshot(root, limit = 32 * MB, executables) {
  const files = new Map();
  let size = 0;
  function visit(relative) {
    const path = join(root, relative);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw Error('Symbolic links are not allowed in inputs');
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path).sort()) {
        if (!skipped(entry)) visit(filePath(relative ? `${relative}/${entry}` : entry));
      }
    } else {
      if (!stat.isFile() || !relative || stat.nlink > 1)
        throw Error('Expected a directory of regular unlinked files');
      size += stat.size;
      if (size > limit || files.size >= 2000)
        throw Error('Input bundle exceeds size or file count limit');
      files.set(relative, readFileSync(path));
      if (stat.mode & 0o111) executables?.add(relative);
    }
  }
  visit('');
  return files;
}

export function materialize(root, files, executables) {
  for (const [name, data] of files) {
    const path = join(root, filePath(name));
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, data, { flag: 'wx', mode: executables?.has(name) ? 0o700 : 0o600 });
  }
}

export function bundle(dir) {
  const local = resolve(dir);
  const executables = new Set();
  const files = snapshot(local, 32 * MB, executables);
  const bytes = files.get('SKILL.md');
  if (!bytes?.length || bytes.length > 256 * 1024)
    throw Error('Expected SKILL.md (1–262144 bytes) in the skill directory');
  const text = bytes
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .replaceAll('\r\n', '\n');
  const header = text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/)?.[1];
  const name = header?.match(/^name:\s*['"]?([\w-]+)['"]?\s*$/m)?.[1] ?? basename(local);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name))
    throw Error('Invalid skill name; provide a simple name: in SKILL.md');
  return { name, text, files, executables };
}

// Local-only identifiers: do not expose fingerprints of private task/skill content.
export function digest(files, executables) {
  const hash = createHash('sha256');
  for (const [name, data] of files) {
    hash.update(JSON.stringify([name, Buffer.byteLength(data), !!executables?.has(name)])).update(data);
  }
  return hash.digest('hex');
}

export function artifact(root, relative) {
  let path = root;
  try {
    if (!lstatSync(root).isDirectory()) return { invalid: true };
    for (const part of filePath(relative).split('/')) {
      path = join(path, part);
      if (lstatSync(path).isSymbolicLink()) return { invalid: true };
    }
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) return { invalid: true };
    return { path, size: stat.size };
  } catch (e) {
    if (e.code === 'ENOENT') return { missing: true };
    return { invalid: true };
  }
}
