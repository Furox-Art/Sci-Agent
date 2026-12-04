// Windows fixture-executable preload for the child drivers.
//
// The suites put `#!`-prefixed fixture scripts (xdg-open, copilot, claude, agy,
// ollama, eq-layer) on PATH and let the shipped code spawn them by bare name.
// That works on POSIX because the kernel honours the shebang. Windows does not:
// Node only starts real PE images, and since CVE-2024-27980 `spawn(file, args,
// { shell: false })` refuses `.cmd`/`.bat` shims with EINVAL, so no wrapper
// script can stand in for the fixture either.
//
// This module is injected with `node --import` into the child drivers and
// rewrites a spawn whose command resolves — through the child's own PATH — to a
// regular file inside SCI_AGENT_FIXTURE_ROOT into `node <fixture> <args>`.
// Everything else (missing executables, real host binaries, spawn options such
// as stdio/cwd/env) is passed through untouched, so "binary is not installed"
// scenarios still surface the real ENOENT. It is never loaded on POSIX.
import { createRequire } from 'node:module';
import { statSync } from 'node:fs';
import { promisify } from 'node:util';
import path from 'node:path';

const require = createRequire(import.meta.url);
const cp = require('node:child_process');

const fixtureRoot = process.env.SCI_AGENT_FIXTURE_ROOT;
const realSpawn = cp.spawn;

function fixtureFor(command) {
  if (!fixtureRoot || typeof command !== 'string' || command === '') return null;
  const name = path.basename(command);
  const candidates = path.isAbsolute(command)
    ? [command]
    : (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.resolve(dir, name));
  for (const candidate of candidates) {
    const rel = path.relative(fixtureRoot, candidate);
    // Only files the suite itself created may be reinterpreted.
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

cp.spawn = function spawn(command, args, options) {
  const fixture = fixtureFor(command);
  if (!fixture) return realSpawn.call(this, command, args, options);
  const list = Array.isArray(args) ? args : [];
  const opts = Array.isArray(args) || args === undefined ? options : args;
  return realSpawn.call(this, process.execPath, [fixture, ...list], opts);
};

// execFile resolves its own module-local spawn, so it needs the same treatment
// (promisify(execFile) captures execFile itself through promisify.custom).
const realExecFile = cp.execFile;
function execFile(file, args, options, callback) {
  const fixture = fixtureFor(file);
  if (!fixture) return realExecFile.call(this, file, args, options, callback);
  if (Array.isArray(args) || args === undefined || args === null) {
    return realExecFile.call(this, process.execPath, [fixture, ...(args ?? [])], options, callback);
  }
  // execFile(file, options[, callback])
  return realExecFile.call(this, process.execPath, [fixture], args, typeof options === 'function' ? options : callback);
}
Object.defineProperty(execFile, promisify.custom, {
  enumerable: false,
  value: (...args) => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    promise.child = execFile(...args, (err, stdout, stderr) => {
      if (err !== null) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    });
    return promise;
  },
});
cp.execFile = execFile;

require('node:module').syncBuiltinESMExports();
