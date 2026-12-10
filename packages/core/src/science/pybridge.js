import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Finds the installed Python interpreter (independent of PATH).
 * The SCI_AGENT_PYTHON environment variable has the highest priority.
 * All candidates are absolute paths: bare `python`/`python3` names are
 * resolved through resolveExecutable (PATH entries excluding the cwd),
 * so a workspace-planted interpreter cannot shadow the real one.
 */
let cached = undefined;

/**
 * Resolve a bare executable name to an absolute PATH entry, excluding the
 * current directory. On Windows the loader searches the child cwd before
 * PATH, so a workspace-planted `claude.exe`/`python.exe` would otherwise
 * shadow the official binary whenever a tool spawns by bare name.
 */
export function resolveExecutable(name) {
  if (!name) return null;
  if (path.isAbsolute(name)) return existsSync(name) ? name : null;
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const cwd = path.resolve(process.cwd());
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of dirs) {
    if (path.resolve(dir) === cwd) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function resolvePython() {
  if (cached !== undefined) return cached;
  const candidates = [];
  if (process.env.SCI_AGENT_PYTHON) {
    const fromEnv = resolveExecutable(process.env.SCI_AGENT_PYTHON);
    if (fromEnv) candidates.push(fromEnv);
  }
  if (process.env.LOCALAPPDATA) {
    const base = path.join(process.env.LOCALAPPDATA, 'Programs', 'Python');
    try {
      for (const d of readdirSync(base)) candidates.push(path.join(base, d, 'python.exe'));
    } catch {}
  }
  if (process.env.ProgramFiles) {
    for (const d of readdirSafe(process.env.ProgramFiles)) {
      if (/^Python3\d+$/i.test(d)) candidates.push(path.join(process.env.ProgramFiles, d, 'python.exe'));
    }
  }
  for (const name of ['python', 'python3']) {
    const resolved = resolveExecutable(name);
    if (resolved) candidates.push(resolved);
  }
  for (const c of candidates) {
    if (!existsSync(c)) continue;
    cached = c;
    return c;
  }
  cached = null;
  return null;
}

function readdirSafe(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The interpreter's scripts directory:
 * Windows: <dir>/Scripts (if present)
 * POSIX venv/system: <dir> (when pyExe is Already in .../bin/python3) or <dir>/bin
 */
export function pythonScriptsDir(pyExe) {
  const base = path.dirname(path.resolve(pyExe));
  const scripts = path.join(base, 'Scripts');
  if (existsSync(scripts)) return scripts;
  const bin = path.join(base, 'bin');
  if (existsSync(bin)) return bin;
  return base;
}

/**
 * Resolves a console script installed alongside the Python interpreter
 * across Windows (<name>.exe in Scripts/) and POSIX (<name> in bin/).
 */
export function findPythonScript(pyExe, scriptName) {
  if (!pyExe || !scriptName) return null;
  const dir = pythonScriptsDir(pyExe);
  const candidates =
    process.platform === 'win32'
      ? [path.join(dir, `${scriptName}.exe`), path.join(dir, scriptName)]
      : [path.join(dir, scriptName), path.join(dir, `${scriptName}.exe`)];
  return candidates.find((c) => existsSync(c)) ?? null;
}
