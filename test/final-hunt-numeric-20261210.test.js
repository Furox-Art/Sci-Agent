import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { matrix_ops } from '../packages/core/src/science/sci-data.js';
import { unit_convert, math_eval } from '../packages/core/src/science/sci-extra.js';
import { auditCausalModels } from '../packages/core/src/science/causal-audit.js';
import { experimentDesign } from '../packages/core/src/science/causal-design.js';
import { reproduceEvidence } from '../packages/core/src/science/uncertainty-replay.js';
import { semanticConflicts } from '../packages/core/src/science/semantic-check.js';
import { read_file } from '../packages/core/src/tools/fs-tools.js';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const det = async (a) => Number((await matrix_ops.execute({ op: 'det', a })).split(' = ')[1]);

test('determinant handles extreme-scale diagonal products', async () => {
  assert.ok(Math.abs(await det([[1e200, 0, 0, 0], [0, 1e200, 0, 0], [0, 0, 1e-200, 0], [0, 0, 0, 1e-200]]) - 1) < 1e-9);
  assert.ok(Math.abs(await det([[1e-200, 0, 0, 0], [0, 1e-200, 0, 0], [0, 0, 1e200, 0], [0, 0, 0, 1e200]]) - 1) < 1e-9);
});

test('multiply handles representable results with overflowing terms', async () => {
  // 1e308*1 + 2*(-1e308) = -1e308 (representable); naive summation
  // hits -Inf on the second term before the sum.
  const out = await matrix_ops.execute({ op: 'multiply', a: [[1e308, 2]], b: [[1], [-1e308]] });
  const m = out.match(/matrix = \[\[([^\]]+)\]\]/);
  assert.ok(m, out);
  assert.ok(Math.abs(Number(m[1]) + 1e308) / 1e308 < 1e-12, m[1]);
});

test('unit_convert converts 1e308 km without intermediate overflow', async () => {
  const out = await unit_convert.execute({ value: 1e308, from: 'km', to: 'mi' });
  assert.match(out, /6\.2/);
});

test('math_eval rejects out-of-range number literals', async () => {
  await assert.rejects(math_eval.execute({ expression: 'ln(1e999)' }), /out of range/);
  await assert.rejects(math_eval.execute({ expression: '1/(1e999)' }), /out of range/);
});

test('causal audit is scale-invariant at extreme magnitudes', () => {
  const mk = (scale) => {
    const data = [];
    for (let i = 0; i < 30; i++) {
      const x = ((i * 37) % 11) - 5;
      const z = 2 * x + (((i * 13) % 7) - 3);
      const y = 3 * z + (((i * 7) % 5) - 2);
      data.push({ x: x * scale, z: z * scale, y: y * scale });
    }
    return data;
  };
  const input = (scale) => ({
    nodes: ['x', 'z', 'y'], observed: ['x', 'z', 'y'], treatment: 'x', outcome: 'y',
    models: [{ id: 'chain', edges: [['x', 'z'], ['z', 'y']] }], data: mk(scale),
  });
  const base = auditCausalModels(input(1));
  const big = auditCausalModels(input(1e200));
  assert.equal(base.testedCount > 0, true);
  assert.equal(big.testedCount, base.testedCount);
});

test('experiment design never plans zero participants per arm', () => {
  const d = experimentDesign({
    arms: ['a', 'b'], participants: ['p1', 'p2'], seed: 's', outcome: 'o',
    hypothesis: 'h', controls: 'c', analysisPlan: 'a', standardizedEffect: 1e200,
  });
  assert.equal(d.planning.perArm, 1);
  assert.equal(d.planning.total, 2);
});

test('replay determinant overflow is unsupported, not mismatch', async () => {
  const a = [[1e200, 1e200, 0], [1e200, 1e200, 1], [0, 1, 1]];
  const out = await matrix_ops.execute({ op: 'det', a });
  const verdict = reproduceEvidence({ id: 'E1', tool: 'matrix_ops', args: { op: 'det', a }, output: out, sha256: createHash('sha256').update(out).digest('hex') });
  assert.equal(verdict.status, 'unsupported');
});

test('semantic conflicts catch negated duplicates and disjoint equalities', () => {
  const research = { evidence: () => true };
  const base = { subject: 'drug', object: 'marker', context: 'dose', evidenceId: 'E1', quote: 'q' };
  const neg = semanticConflicts([
    { ...base, id: 'a', relation: 'increase', negated: false, quantity: { min: 1, max: 2, unit: 'g' } },
    { ...base, id: 'b', relation: 'increase', negated: true, quantity: { min: 1, max: 2, unit: 'g' } },
  ], research);
  assert.equal(neg.conflicts.length, 1);
  const disj = semanticConflicts([
    { ...base, id: 'a', relation: 'equals', negated: false, quantity: { min: 1, max: 1, unit: 'g' } },
    { ...base, id: 'b', relation: 'is', negated: false, quantity: { min: 2, max: 2, unit: 'g' } },
  ], research);
  assert.equal(disj.conflicts.length, 1);
});

test('read_file bool maxBytes falls back to the default limit', async (t) => {
  const ws = await mkdtemp(path.join(tmpdir(), 'sci-agent-hunt-'));
  t.after(() => rm(ws, { recursive: true, force: true }));
  await writeFile(path.join(ws, 'small.txt'), 'abcdef');
  const out = await read_file.execute({ path: 'small.txt', maxBytes: true }, { workspaceRoot: ws });
  assert.equal(out, 'abcdef');
});
