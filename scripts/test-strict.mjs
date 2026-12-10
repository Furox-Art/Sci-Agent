import { spawnSync } from 'node:child_process';
import { readdirSync, existsSync } from 'node:fs';
import path from 'node:path';

// Preserve all test output and reject missing/partial/skipped test summaries.
const result = spawnSync(
  process.execPath,
  ['--test', '--test-reporter=tap', '--experimental-test-coverage', 'test/**/*.test.js'],
  {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, SCI_AGENT_REQUIRE_SANDBOX_TESTS: '1' },
  },
);
process.stdout.write(result.stdout ?? '');
process.stderr.write(result.stderr ?? '');
if (result.error) {
  console.error(result.error);
  process.exit(1);
}
const counts = {};
for (const match of (result.stdout ?? '').matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)\r?$/gm)) {
  counts[match[1]] = Number(match[2]);
}
if (
  result.status !== 0 ||
  !(counts.tests > 0) ||
  counts.pass !== counts.tests ||
  counts.fail !== 0 ||
  counts.cancelled !== 0 ||
  counts.skipped !== 0 ||
  counts.todo !== 0
) {
  console.error('Strict test gate failed: every discovered test must pass; no skips, cancellations or TODOs.');
  process.exit(1);
}

// Every shipped source file must appear in the coverage table at 100.00 lines.
const walk = (dir, out) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(p);
  }
  return out;
};
const expected = [];
for (const pkg of readdirSync('packages', { withFileTypes: true })) {
  if (!pkg.isDirectory()) continue;
  for (const area of ['src', 'bin']) {
    const dir = path.join('packages', pkg.name, area);
    if (existsSync(dir)) walk(dir, expected);
  }
}
const expectedByBase = new Map();
for (const file of expected) {
  const base = path.basename(file);
  expectedByBase.set(base, (expectedByBase.get(base) ?? []).concat(file));
}
const rowsByBase = new Map();
for (const match of (result.stdout ?? '').matchAll(/^#\s+([\w.-]+\.(?:js|mjs))\s+\|\s+([\d.]+)\s+\|/gm)) {
  const base = match[1];
  rowsByBase.set(base, (rowsByBase.get(base) ?? []).concat(Number(match[2])));
}
const problems = [];
if (!rowsByBase.size) problems.push('coverage table missing from the TAP output');
for (const [base, files] of expectedByBase) {
  const rows = rowsByBase.get(base) ?? [];
  if (rows.length !== files.length) {
    problems.push(`${files.join(', ')}: expected ${files.length} coverage row(s), found ${rows.length}`);
    continue;
  }
  for (const pct of rows) if (pct !== 100) problems.push(`${base}: line coverage ${pct}%`);
}
if (problems.length) {
  for (const p of problems) console.error('Coverage gate: ' + p);
  console.error('Strict test gate failed: every shipped source file must reach 100.00% line coverage.');
  process.exit(1);
}
console.log(`Strict test gate passed: all tests executed and passed; ${expected.length} source files at 100.00% line coverage.`);
