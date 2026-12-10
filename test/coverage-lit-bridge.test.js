// Coverage for the Python bridge helpers of the literature/science tools.
// A patched child_process.spawn feeds deterministic bridge output; the real
// interpreter is never invoked here. pybridge resolution runs against a fake
// interpreter tree so no system Python is required.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lit_search, lit_verify, lit_quote, lit_fulltext, lit_cite_graph, lit_data_code } from '../packages/core/src/science/sci-lit.js';
import {
  lit_audit, lit_screen, lit_ledger, lit_bib, lit_quote_text, lit_evidence,
  lit_stats_check, lit_doi_normalize, lit_pdf_provenance, lit_bm25_rank,
} from '../packages/core/src/science/sci-lit-extra.js';
import { plan_audit } from '../packages/core/src/science/sci-audit.js';
import { scientific_compute, axiomize_cli, eq_route } from '../packages/core/src/science/sci-agent.js';

const require = createRequire(import.meta.url);
const cp = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');

// Fake interpreter tree: an existing python executable plus console scripts in
// its bin directory. Resolved once by pybridge and reused for every tool below.
const pyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-lit-'));
const fakePython = path.join(pyDir, 'python');
await fs.writeFile(fakePython, '');
await fs.mkdir(path.join(pyDir, 'bin'));
for (const name of ['plan-auditor', 'axiomize', 'eq-layer']) await fs.writeFile(path.join(pyDir, 'bin', name), '');
process.env.SCI_AGENT_PYTHON = fakePython;

function fakeChild({ data = '', code = 0, signal = null, never = false } = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  child.stdin.on('error', () => {});
  child.stdout.on('error', () => {});
  child.stderr.on('error', () => {});
  queueMicrotask(() => {
    if (data) child.stdout.write(data);
    if (!never) child.emit('close', code, signal);
  });
  return child;
}

function patchSpawn(factory) {
  const original = cp.spawn;
  cp.spawn = factory;
  syncBuiltinESMExports();
  return () => {
    cp.spawn = original;
    syncBuiltinESMExports();
  };
}

const ok = (data) => '@@OK@@' + JSON.stringify(data);
const err = (message) => '@@ERR@@' + JSON.stringify({ error: message });
const pdf = (extra = '') => Buffer.from('%PDF-1.4\n' + extra).toString('base64');

test('eq_route returns the steering text and the unavailable notice (fresh eq transport)', async () => {
  const restore = patchSpawn(() => fakeChild({ data: JSON.stringify({ system_instruction: 'Steer the answer.', policy: { name: 'careful' } }) }));
  try {
    const routed = await eq_route.execute({ message: 'hello' });
    assert.match(routed, /^source: portable\n\[eq-layer\] politika: careful\nSteer the answer\.$/);
  } finally {
    restore();
  }
  const prev = process.env.SCI_AGENT_EQ_DISABLE;
  process.env.SCI_AGENT_EQ_DISABLE = '1';
  try {
    assert.equal(await eq_route.execute({ message: 'hello' }), 'eq-layer unavailable (not installed or SCI_AGENT_EQ_DISABLE=1).');
  } finally {
    if (prev === undefined) delete process.env.SCI_AGENT_EQ_DISABLE;
    else process.env.SCI_AGENT_EQ_DISABLE = prev;
  }
});

test('sci-lit spawn throw yields the dedicated Python-start message', async () => {
  const restore = patchSpawn(() => { throw new Error('spawn exploded'); });
  try {
    const out = await lit_search.execute({ query: 'x' });
    assert.match(out, /Python interpreter could not be started \(spawn exploded\)/);
  } finally {
    restore();
  }
});

test('sci-lit bridge timeout resolves with a timeout message and ignores the late close', async (t) => {
  let captured;
  const restore = patchSpawn(() => (captured = fakeChild({ never: true })));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = lit_search.execute({ query: 'timeout me' });
    t.mock.timers.tick(60_000);
    const out = await pending;
    assert.match(out, /could not reach the literature provider.*timeout \(60000 ms\)/);
    captured.emit('close', null, null); // late close after the timeout must be ignored
    captured.stdout.write('late data');
    await new Promise((r) => setImmediate(r));
  } finally {
    restore();
  }
});

test('sci-lit search with zero results reports providers and the caveat', async () => {
  const restore = patchSpawn(() => fakeChild({ data: ok({
    papers: [],
    provider_status: { openalex: { status: 'OK', count: 0 }, crossref: { status: 'ERROR', error: 'quota' } },
  }) }));
  try {
    const out = await lit_search.execute({ query: 'nothing here', max_results: 3 });
    assert.match(out, /^Literature search: "nothing here" \(max 3 per provider\)$/m);
    assert.match(out, /^Provider status: openalex=OK\(0\), crossref=ERROR\(quota\)$/m);
    assert.match(out, /^No results found \(0\)\.$/m);
    assert.match(out, /^Note: the search is not exhaustive/m);
  } finally {
    restore();
  }
});

test('sci-lit verify renders citation and retraction lines; title-only path reports no candidate', async () => {
  const restore = patchSpawn(() => fakeChild({ data: ok({ status: 'MATCH', crossref_title: 'A matched title', updates: [] }) }));
  try {
    const byDoi = await lit_verify.execute({ doi: '10.1000/x', title: 'Claimed title' });
    assert.match(byDoi, /^DOI: 10\.1000\/x$/m);
    assert.match(byDoi, /^Citation match \(bibliographic\): MATCH$/m);
    assert.match(byDoi, /^  Requested title: Claimed title$/m);
    assert.match(byDoi, /^  Crossref title: A matched title$/m);
    assert.match(byDoi, /^Retraction check: MATCH$/m);
    const titleOnly = await lit_verify.execute({ title: 'Some title' });
    assert.match(titleOnly, /^No candidate with a DOI was found; try again with the DOI for exact verification\.$/m);
  } finally {
    restore();
  }
});

test('sci-lit quote renders matched spans, truncation and the raw fallback', async () => {
  const restore = patchSpawn(() => fakeChild({ data: ok({
    status: 'MATCHED',
    matched_spans: [{ span_id: 'p7', section: 'Methods', sha256_text: 'a'.repeat(64) }, { section: '' }],
    retrieval_truncated: true,
  }) }));
  try {
    const out = await lit_quote.execute({ pmcid: 'PMC1', quote: 'verbatim' });
    assert.match(out, /^PMCID: PMC1$/m);
    assert.match(out, /^Status: MATCHED$/m);
    assert.match(out, /^Matched paragraph count: 2$/m);
    assert.match(out, /^  p7 \| Section: Methods \| sha256: aaaaaaaaaaaaaaaa…$/m);
    assert.match(out, /^  \?$/m);
    assert.match(out, /^Caution: full-text retrieval was truncated/m);
  } finally {
    restore();
  }
  const restoreRaw = patchSpawn(() => fakeChild({ data: ok({}) }));
  try {
    const raw = await lit_quote.execute({ pmcid: 'PMC1', quote: 'verbatim' });
    assert.match(raw, /^\{\}$/m, 'empty payload falls back to the raw JSON rendering');
    assert.match(raw, /verbatim text match/);
  } finally {
    restoreRaw();
  }
});

test('sci-lit fulltext renders long content, truncation and the empty-content hint', async () => {
  const long = 'word '.repeat(2600); // > 12000 characters
  const restore = patchSpawn(() => fakeChild({ data: ok({
    pmcid: 'PMC9', title: 'T', status: 'OK', paragraph_count: 4, truncated: true,
    sha256_xml: 'b'.repeat(64), content: long,
  }) }));
  try {
    const out = await lit_fulltext.execute({ pmcid: 'pmc9', max_chars: 13000 });
    assert.match(out, /^Full text \(Europe PMC OA XML\): PMC9$/m);
    assert.match(out, /^Status: OK \| Paragraphs: 4 \| Truncated: yes$/m);
    assert.match(out, /^Source XML sha256: bbbbbbbbbbbbbbbb…$/m);
    assert.match(out, /^\(display truncated; showing first 12000 of \d+ characters\)$/m);
    assert.match(out, /^Caution: retrieval was truncated/m);
  } finally {
    restore();
  }
  const restoreEmpty = patchSpawn(() => fakeChild({ data: ok({ pmcid: 'PMC9', content: '' }) }));
  try {
    const out = await lit_fulltext.execute({ pmcid: 'PMC9' });
    assert.match(out, /^\(no text content returned: max_chars is smaller/m);
  } finally {
    restoreEmpty();
  }
});

test('sci-lit citation graph and data/code renderers include optional sections', async () => {
  const restore = patchSpawn(() => fakeChild({ data: ok({
    status: 'PARTIAL', seed_doi: '10.1/seed', nodes: [{ id: 'W1', year: 2020, doi: '10.1/a', title: 'Node A' }], edges: [],
    requests_used: 2, request_limit: 12, provider_errors: ['openalex: quota'],
  }) }));
  try {
    const graph = await lit_cite_graph.execute({ seed_doi: '10.1/seed' });
    assert.match(graph, /^Provider errors: \["openalex: quota"\]$/m);
    assert.match(graph, /^Caution: the traversal was partial/m);
  } finally {
    restore();
  }
  const restoreData = patchSpawn(() => fakeChild({ data: ok({ doi: '10.1/d', status: 'OK', links: [], relations: { dataset: ['10.1/ds'] } }) }));
  try {
    const data = await lit_data_code.execute({ doi: '10.1/d' });
    assert.match(data, /^No registered links found in Crossref metadata/m);
    assert.match(data, /^Relations \(dataset\/software\/supplement\): \{"dataset":\["10\.1\/ds"\]\}$/m);
  } finally {
    restoreData();
  }
});

test('sci-lit-extra package-missing and unexpected errors keep the gentle wording', async () => {
  const restore = patchSpawn(() => fakeChild({ data: err('ModuleNotFoundError: No module named literature_evidence_mcp') }));
  try {
    const out = await lit_search.execute({ query: 'q' });
    assert.match(out, /^Error: the literature-evidence-mcp Python package was not found\./);
    const extra = await lit_screen.execute({ query: 'q' });
    assert.match(extra, /^Error: the literature-evidence-mcp Python package was not found\./);
  } finally {
    restore();
  }
});

test('lit_audit validation and rendering cover domains, notices and limits', async () => {
  assert.equal(
    await lit_audit.execute({ pmcid: 'PMC1', outcome: 'o', annotations: new Array(101).fill({ domain: 'x', answer: 'unclear' }) }),
    'Error: too many annotations (max 100 per audit).',
  );
  const restore = patchSpawn(() => fakeChild({ data: ok({
    pmcid: 'PMC42', status: 'OK', paragraph_count_read: 6, retrieval_truncated: false,
    xml_sha256: 'c'.repeat(64),
    domains: { sequence_generation: { status: 'traceable', annotations: [{ source_match: true }, { source_match: false }] } },
    source_located_domain_count: 1, untraceable_domain_count: 0, contradictory_domain_count: 0, notice: 'pkg note',
  }) }));
  try {
    const out = await lit_audit.execute({ pmcid: 'PMC42', outcome: 'mortality', study_design: 'randomized_trial', annotations: [{ domain: 'sequence_generation', answer: 'reported_yes' }] });
    assert.match(out, /^Outcome: mortality \| Study design: randomized_trial$/m);
    assert.match(out, /^Domain statuses \(traceability only, no risk-of-bias judgement\):$/m);
    assert.match(out, /^  sequence_generation: traceable \(1\/2 annotations source-matched\)$/m);
    assert.match(out, /^Package notice: pkg note$/m);
  } finally {
    restore();
  }
});

test('lit_screen renders the empty-record flow with the caveat', async () => {
  const restore = patchSpawn(() => fakeChild({ data: ok({
    query: 'q', criteria: [], records: [], identified: 0, screened: 0, included: 0, excluded: 0, pending: 0,
  }) }));
  try {
    const out = await lit_screen.execute({ query: 'q' });
    assert.match(out, /^Flow: identified 0 \| screened 0 \| included 0 \| excluded 0 \| pending 0$/m);
    assert.match(out, /^No records found \(0\)\.$/m);
  } finally {
    restore();
  }
});

test('lit_ledger renders tamper and corruption warnings', async () => {
  const restore = patchSpawn(() => fakeChild({ data: ok({ status: 'TAMPER_DETECTED', path: '/l.jsonl', count: 2, head: 'd'.repeat(64), line: 3 }) }));
  try {
    const out = await lit_ledger.execute({}, { workspaceRoot: '.' });
    assert.match(out, /^WARNING: hash-chain integrity check FAILED/m);
  } finally {
    restore();
  }
  const restoreCorrupt = patchSpawn(() => fakeChild({ data: ok({ status: 'TAMPER_OR_CORRUPTION_DETECTED' }) }));
  try {
    const out = await lit_ledger.execute({}, {});
    assert.match(out, /^WARNING: the ledger file is corrupt or unreadable/m);
  } finally {
    restoreCorrupt();
  }
});

test('lit_bib covers size/shape limits and the no-content export', async () => {
  assert.equal(await lit_bib.execute({ papers: new Array(101).fill({ title: 't' }) }), 'Error: too many papers (max 100 per export).');
  assert.equal(await lit_bib.execute({ papers: [null] }), 'Error: each paper must be a metadata object with at least a title.');
  const restore = patchSpawn(() => fakeChild({ data: ok({ format: 'bibtex', record_count: 1, content: '', records: [{ doi_status: 'INVALID_DOI_OMITTED' }] }) }));
  try {
    const out = await lit_bib.execute({ papers: [{ title: 't' }] }, {});
    assert.match(out, /^Note: 1 record\(s\) had invalid DOIs/m);
    assert.match(out, /^\(no export content returned\)$/m);
  } finally {
    restore();
  }
});

test('lit_quote_text and lit_evidence render local results and enforce payload limits', async () => {
  const restore = patchSpawn(() => fakeChild({ data: ok({ source_id: 'doc', status: 'FOUND', text_match: true, offset_start: 3, offset_end: 9, source_text_sha256: 'e'.repeat(64) }) }));
  try {
    const out = await lit_quote_text.execute({ quote: 'abc', source_text: 'abc def', source_id: 'doc' });
    assert.match(out, /^Match found at characters 3-9\.$/m);
    assert.match(out, /^Source text sha256: eeeeeeeeeeeeeeee…$/m);
    const ev = await lit_evidence.execute({ kind: 'search_receipt', payload: { a: 1 } });
    assert.match(ev, /^Evidence record appended to the hash-chained ledger: FOUND$/m);
  } finally {
    restore();
  }
  const circular = {};
  circular.self = circular;
  assert.equal(await lit_evidence.execute({ kind: 'search_receipt', payload: circular }), 'Error: payload must be JSON-serializable.');
  assert.equal(await lit_evidence.execute({ kind: 'search_receipt', payload: { blob: 'x'.repeat(100_001) } }), 'Error: payload exceeds the 100 KB ledger record limit.');
});

test('lit_stats_check renders per-record flags and covers the record limit', async () => {
  assert.equal(await lit_stats_check.execute({ records: new Array(101).fill({}) }), 'Error: too many records (max 100 per screen).');
  const restore = patchSpawn(() => fakeChild({ data: ok({
    status: 'CHECKED',
    records: [{ index: 0, status: 'flagged', flags: ['P_VALUE_OUT_OF_RANGE'] }, { index: 1, status: 'ok', flags: [] }],
    notice: 'n',
  }) }));
  try {
    const out = await lit_stats_check.execute({ records: [{ label: 'Smith 2020' }, {}] });
    assert.match(out, /^Records checked: 2 \| flagged: 1$/m);
    assert.match(out, /^  Record 0 \(Smith 2020\): flagged \| flags: P_VALUE_OUT_OF_RANGE$/m);
    assert.match(out, /^  Record 1: ok \| flags: none$/m);
  } finally {
    restore();
  }
});

test('lit_doi_normalize maps a generic bridge error through the network wish', async () => {
  const restore = patchSpawn(() => fakeChild({ data: err('boom') }));
  try {
    const out = await lit_doi_normalize.execute({ doi: '10.1/x' });
    assert.match(out, /^Error: could not reach the literature provider.*Details: boom$/);
  } finally {
    restore();
  }
});

test('lit_pdf_provenance validates input, renders provenance and maps page errors', async () => {
  assert.equal(await lit_pdf_provenance.execute({ pdf_base64: pdf(), page_number: 0, quote: 'q' }), 'Error: page_number must be an integer from 1 to 1000.');
  const restore = patchSpawn(() => fakeChild({ data: ok({
    status: 'OK', page_number: 1, page_count: 3, pdf_sha256: 'f'.repeat(64), page_text_sha256: 'g'.repeat(64),
    quote_offset_start: 10, quote_offset_end: 20, matching_text_bounding_boxes: [{}], detected_table_bounding_boxes: [],
    detected_image_bounding_boxes: [], notice: 'n',
  }) }));
  try {
    const out = await lit_pdf_provenance.execute({ pdf_base64: pdf('payload'), page_number: 1, quote: 'q' });
    assert.match(out, /^Page: 1 of 3 \| PDF sha256: ffffffffffffffff…$/m);
    assert.match(out, /^Quote found at characters 10-20\.$/m);
  } finally {
    restore();
  }
  for (const [message, expected] of [
    ['Page not present in PDF', 'Error: page 2 is not present in the PDF (check the reported page count).'],
    ['quote length invalid', 'Error: quote must be 1-2000 characters.'],
    ['page_number bad', 'Error: page_number must be an integer from 1 to 1000.'],
    ['PDF parse failure', 'Error: the PDF could not be parsed (invalid, oversized or unsupported file).'],
  ]) {
    const restoreErr = patchSpawn(() => fakeChild({ data: err(message) }));
    try {
      assert.equal(await lit_pdf_provenance.execute({ pdf_base64: pdf(), page_number: 2, quote: 'q' }), expected);
    } finally {
      restoreErr();
    }
  }
});

test('lit_bm25_rank enforces document limits and renders ranking notices', async () => {
  const doc = { id: 'd1', title: 'Title' };
  assert.equal(await lit_bm25_rank.execute({ query: 'qu', documents: new Array(10_001).fill(doc) }), 'Error: too many documents (max 10000 per ranking).');
  assert.equal(await lit_bm25_rank.execute({ query: 'qu', documents: [null] }), 'Error: document 0 must be an object {id, title?, abstract?}.');
  assert.equal(await lit_bm25_rank.execute({ query: 'qu', documents: [{ id: 'd1', title: 5 }] }), 'Error: document 0 title and abstract must be strings when given.');
  assert.equal(await lit_bm25_rank.execute({ query: 'qu', documents: [{ id: 'd1', title: '   ' }] }), 'Error: document 0 needs a non-empty title or abstract.');
  const big = Array.from({ length: 401 }, (_, i) => ({ id: `d${i}`, abstract: 'a'.repeat(20_000) }));
  assert.equal(await lit_bm25_rank.execute({ query: 'qu', documents: big }), 'Error: total candidate text exceeds the 8 MB limit.');
  const restore = patchSpawn(() => fakeChild({ data: ok({
    status: 'NO_QUERY_TERM_OVERLAP', backend: 'rank_bm25', candidate_count: 1, lexically_matched_candidates: 0,
    returned_count: 0, results: [{ rank: 1, id: 'd1', title: 'T', bm25_score: 1.23456 }], notice: 'n',
  }) }));
  try {
    const out = await lit_bm25_rank.execute({ query: 'qu', documents: [{ id: 'd1', title: 'T' }] });
    assert.match(out, /^  1\. d1: T \| BM25 score: 1\.2346$/m);
    assert.match(out, /^No candidate shares a query term/m);
  } finally {
    restore();
  }
});

test('scientific_compute reports a timeout when the interpreter is killed', async (t) => {
  let captured;
  const restore = patchSpawn(() => (captured = fakeChild({ never: true })));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = scientific_compute.execute({ code: 'print(1)' }, { workspaceRoot: '.' });
    t.mock.timers.tick(120_000);
    captured.emit('close', null, 'SIGTERM');
    const out = await pending;
    assert.match(out, /\(timeout: 120000 ms\)/);
  } finally {
    restore();
  }
});

test('axiomize_cli runs the console script found next to the interpreter', async () => {
  const calls = [];
  const restore = patchSpawn((exe, args) => { calls.push([exe, args]); return fakeChild({ data: 'script output' }); });
  try {
    const out = await axiomize_cli.execute({ args: ['--help'] }, { workspaceRoot: '.' });
    assert.match(out, /^exit code: 0\nscript output$/);
    assert.equal(calls.length, 1);
    assert.ok(calls[0][0].endsWith(path.join('bin', 'axiomize')), calls[0][0]);
    assert.deepEqual(calls[0][1], ['--help']);
  } finally {
    restore();
  }
});

test('cli tools without a console script use the python -m module fallback', async () => {
  const { cds2_cli } = await import('../packages/core/src/science/sci-agent.js');
  const calls = [];
  const restore = patchSpawn((exe, args) => { calls.push([exe, args]); return fakeChild({ data: 'module output' }); });
  try {
    const out = await cds2_cli.execute({ args: ['capabilities'] }, { workspaceRoot: '.' });
    assert.match(out, /^exit code: 0\nmodule output$/);
    assert.equal(calls.length, 1);
    assert.ok(calls[0][1].includes('-I'), JSON.stringify(calls[0][1]));
    assert.ok(calls[0][1].includes('-m'), JSON.stringify(calls[0][1]));
    assert.deepEqual(calls[0][1].slice(-1), ['capabilities']);
  } finally {
    restore();
  }
});

test('plan_audit uses the console script found next to the interpreter', async () => {
  const calls = [];
  const restore = patchSpawn((exe, args) => { calls.push([exe, args]); return fakeChild({ data: 'audit ok' }); });
  try {
    const viaExe = await plan_audit.execute({ args: ['doctor'] }, { workspaceRoot: '.' });
    assert.match(viaExe, /^exit code: 0\naudit ok$/);
    assert.equal(calls.length, 1);
    assert.ok(calls[0][0].endsWith(path.join('bin', 'plan-auditor')), calls[0][0]);
    assert.deepEqual(calls[0][1], ['doctor']);
  } finally {
    restore();
  }
});

test('lit bridge sends the documented op name on stdin', async () => {
  let stdinText = '';
  const restore = patchSpawn(() => {
    const child = fakeChild({ data: ok([{ title: 'T', year: 2024, authors: ['A'], doi: '10.1/x', source: 's' }]) });
    child.stdin.on('data', (c) => { stdinText += c.toString(); });
    return child;
  });
  try {
    await lit_search.execute({ query: 'CRISPR', max_results: 3 }, { workspaceRoot: '.' });
    const sent = JSON.parse(stdinText);
    assert.equal(sent.op, 'search');
    assert.equal(sent.query, 'CRISPR');
  } finally {
    restore();
  }
});

test('plan_audit module fallback reports the missing package (simulated child)', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-auditmod-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const python = path.join(root, 'python');
  await fs.writeFile(python, '');
  const script = `
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const cp = require('node:child_process');
    const { syncBuiltinESMExports } = require('node:module');
    const { EventEmitter } = require('node:events');
    const { PassThrough } = require('node:stream');
    cp.spawn = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => {};
      child.stdin.on('error', () => {});
      queueMicrotask(() => { child.stdout.write('Traceback: No module named supervisor'); child.emit('close', 1); });
      return child;
    };
    syncBuiltinESMExports();
    const mod = await import(${JSON.stringify(new URL('../packages/core/src/science/sci-audit.js', import.meta.url).href)});
    const r = await mod.plan_audit.execute({ args: ['doctor'] }, { workspaceRoot: '.' });
    process.stdout.write(JSON.stringify(String(r)));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, SCI_AGENT_PYTHON: python },
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  const message = JSON.parse(out);
  assert.match(message, /^Error: 'plan-auditor' not found\. Install: pip install plan-auditor\n/);
});

test('plan_audit module fallback returns ordinary output on success (simulated child)', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-auditmod2-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const python = path.join(root, 'python');
  await fs.writeFile(python, '');
  const script = `
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const cp = require('node:child_process');
    const { syncBuiltinESMExports } = require('node:module');
    const { EventEmitter } = require('node:events');
    const { PassThrough } = require('node:stream');
    cp.spawn = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => {};
      child.stdin.on('error', () => {});
      queueMicrotask(() => { child.stdout.write('module report'); child.emit('close', 0); });
      return child;
    };
    syncBuiltinESMExports();
    const mod = await import(${JSON.stringify(new URL('../packages/core/src/science/sci-audit.js', import.meta.url).href)});
    const r = await mod.plan_audit.execute({ args: ['doctor'] }, { workspaceRoot: '.' });
    process.stdout.write(JSON.stringify(String(r)));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, SCI_AGENT_PYTHON: python },
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(JSON.parse(out), 'exit code: 0\nmodule report');
});

test('plan_audit reports a timeout when the audit process hangs', async (t) => {
  const killCalls = [];
  const restore = patchSpawn(() => {
    const child = fakeChild({ never: true });
    child.kill = (sig) => { killCalls.push(sig ?? 'SIGTERM'); };
    return child;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = plan_audit.execute({ args: ['audit', '.'], timeoutMs: 5000 }, { workspaceRoot: '.' });
    t.mock.timers.tick(5000);
    assert.deepEqual(killCalls, ['SIGTERM']);
    // Escalation settles the call even though the fake child never closes.
    t.mock.timers.tick(1000);
    assert.deepEqual(killCalls, ['SIGTERM', 'SIGKILL']);
    const out = await pending;
    assert.match(out, /\(timeout: 5000 ms\)/);
  } finally {
    restore();
  }
});

test('tools report a missing interpreter with a dedicated message (simulated child)', () => {
  const script = `
    const mod = await import(${JSON.stringify(new URL('../packages/core/src/science/sci-audit.js', import.meta.url).href)});
    const r = await mod.plan_audit.execute({ args: ['doctor'] }, { workspaceRoot: '.' });
    process.stdout.write(JSON.stringify(String(r)));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { PATH: '', Path: '', SystemRoot: process.env.SystemRoot, SYSTEMDRIVE: process.env.SYSTEMDRIVE, TEMP: process.env.TEMP, TMP: process.env.TMP },
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  const message = JSON.parse(out);
  assert.match(message, /^Error: Python not found\. Python 3\.10\+ is required for plan-auditor/);
});

// pybridge caches its resolution per module instance, so each environment is
// exercised in a fresh child process (the coverage of child processes is
// merged into the parent's report).
test('pybridge scans installation directories and falls back to bare interpreter names', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sciagent-pybridge-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const localAppData = path.join(root, 'lad');
  await fs.mkdir(path.join(localAppData, 'Programs', 'Python', 'Python312'), { recursive: true });
  const ladPython = path.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe');
  await fs.writeFile(ladPython, '');
  const programFiles = path.join(root, 'pf');
  await fs.mkdir(path.join(programFiles, 'Python311'), { recursive: true });
  const pfPython = path.join(programFiles, 'Python311', 'python.exe');
  await fs.writeFile(pfPython, '');
  await fs.mkdir(path.join(programFiles, 'NotPython'), { recursive: true });
  const probeBin = path.join(root, 'probe-bin');
  await fs.mkdir(probeBin);
  await fs.writeFile(path.join(probeBin, 'python'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const layoutScripts = path.join(root, 'layout-scripts');
  const layoutBin = path.join(root, 'layout-bin');
  const layoutPlain = path.join(root, 'layout-plain');
  await fs.mkdir(path.join(layoutScripts, 'Scripts'), { recursive: true });
  await fs.writeFile(path.join(layoutScripts, 'Scripts', 'eq-layer'), '');
  await fs.writeFile(path.join(layoutScripts, 'python'), '');
  await fs.mkdir(path.join(layoutBin, 'bin'), { recursive: true });
  await fs.writeFile(path.join(layoutBin, 'bin', 'eq-layer'), '');
  await fs.writeFile(path.join(layoutBin, 'python'), '');
  await fs.mkdir(layoutPlain);
  await fs.writeFile(path.join(layoutPlain, 'python'), '');

  const driver = path.join(root, 'pbdriver.mjs');
  await fs.writeFile(driver, `
const { createRequire } = await import('node:module');
const require = createRequire(import.meta.url);
const cp = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const mode = process.argv[2];
if (mode === 'spawn-throws') {
  cp.spawnSync = () => { throw new Error('probe failed'); };
  syncBuiltinESMExports();
}
const pb = await import(process.env.PB_URL);
const res = {};
if (mode === 'lookup') {
  res.scripts = pb.pythonScriptsDir(process.env.CASE_SCRIPTS);
  res.bin = pb.pythonScriptsDir(process.env.CASE_BIN);
  res.plain = pb.pythonScriptsDir(process.env.CASE_PLAIN);
  res.named = pb.findPythonScript(process.env.CASE_SCRIPTS, 'eq-layer');
  res.missing = pb.findPythonScript(process.env.CASE_SCRIPTS, 'no-such-script');
  res.noargs = pb.findPythonScript(null, 'eq-layer');
  res.noname = pb.findPythonScript(process.env.CASE_SCRIPTS, '');
} else {
  res.first = pb.resolvePython();
  res.second = pb.resolvePython();
}
console.log('PBRESULT ' + JSON.stringify(res));
`);
  const baseEnv = { ...process.env };
  for (const key of Object.keys(baseEnv)) {
    const lower = key.toLowerCase();
    if (lower === 'sci_agent_python' || lower === 'localappdata' || lower === 'programfiles' || lower === 'path') {
      delete baseEnv[key];
    }
    // Windows resolves a child ProgramFiles lookup against ProgramW6432 when
    // both spellings are present, so the override only sticks once it is gone.
    if (lower === 'programw6432') delete baseEnv[key];
  }
  const run = (mode, env) => {
    const out = execFileSync(process.execPath, [driver, mode], {
      env: { ...baseEnv, PB_URL: new URL('../packages/core/src/science/pybridge.js', import.meta.url).href, ...env },
      encoding: 'utf8',
    });
    const line = out.split(/\r?\n/).find((l) => l.startsWith('PBRESULT '));
    assert.ok(line, `driver produced no result: ${out}`);
    return JSON.parse(line.slice('PBRESULT '.length));
  };

  const lad = run('lad', { LOCALAPPDATA: localAppData, PATH: '' });
  assert.equal(lad.first, ladPython);
  assert.equal(lad.second, ladPython, 'resolution is cached');

  const pf = run('pf', { ProgramFiles: programFiles, PATH: '' });
  assert.equal(pf.first, pfPython);
  assert.equal(pf.second, pfPython);

  // Unreadable scan directories are ignored; bare interpreter names are
  // resolved to absolute PATH entries (excluding cwd) and probed for real
  // via the fake `python` on PATH.
  const missingLad = run('missing-lad', { LOCALAPPDATA: path.join(root, 'missing-lad'), PATH: probeBin });
  assert.ok(missingLad.first === null || missingLad.first.endsWith(`python${process.platform === 'win32' ? '.exe' : ''}`), String(missingLad.first));
  const missingPf = run('missing-pf', { ProgramFiles: path.join(root, 'missing-pf'), PATH: probeBin });
  assert.ok(missingPf.first === null || missingPf.first.endsWith(`python${process.platform === 'win32' ? '.exe' : ''}`), String(missingPf.first));

  const none = run('none', { PATH: '' });
  assert.equal(none.first, null);
  assert.equal(none.second, null, 'failure is cached');

  const thrown = run('spawn-throws', { PATH: '' });
  assert.equal(thrown.first, null);
  assert.equal(thrown.second, null);

  const lookup = run('lookup', {
    PATH: '',
    CASE_SCRIPTS: path.join(layoutScripts, 'python'),
    CASE_BIN: path.join(layoutBin, 'python'),
    CASE_PLAIN: path.join(layoutPlain, 'python'),
  });
  assert.equal(lookup.scripts, path.join(layoutScripts, 'Scripts'));
  assert.equal(lookup.bin, path.join(layoutBin, 'bin'));
  assert.equal(lookup.plain, layoutPlain);
  assert.equal(lookup.named, path.join(layoutScripts, 'Scripts', 'eq-layer'));
  assert.equal(lookup.missing, null);
  assert.equal(lookup.noargs, null);
  assert.equal(lookup.noname, null);
});

test('sci-lit-extra spawn throw uses the python-start message', async () => {
  const restore = patchSpawn(() => { throw new Error('extra spawn failed'); });
  try {
    const out = await lit_bib.execute({ papers: [{ title: 't' }] });
    assert.match(out, /Python interpreter could not be started \(extra spawn failed\)/);
  } finally {
    restore();
  }
});

test('sci-lit-extra bridge timeout resolves with the timeout note and swallows the late close', async (t) => {
  let captured;
  const restore = patchSpawn(() => (captured = fakeChild({ never: true })));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = lit_bib.execute({ papers: [{ title: 't' }] });
    t.mock.timers.tick(60_000);
    const out = await pending;
    assert.match(out, /could not reach the literature provider.*timeout \(60000 ms\)/);
    captured.emit('close', null, null); // late close after the timeout must be ignored
    await new Promise((r) => setImmediate(r));
  } finally {
    restore();
  }
});

test('lit_audit renders the no-domains branch', async () => {
  const restore = patchSpawn(() => fakeChild({ data: ok({ pmcid: 'PMC7', status: 'OK', paragraph_count_read: 3 }) }));
  try {
    const out = await lit_audit.execute({
      pmcid: 'PMC7', outcome: 'o', study_design: 'observational', annotations: [{ domain: 'confounding', answer: 'unclear' }],
    });
    assert.match(out, /^No domains returned \(no annotations supplied or empty audit\)\.$/m);
  } finally {
    restore();
  }
});

test('lit_pdf_provenance falls back to the gentle provider error for unknown failures', async () => {
  const restore = patchSpawn(() => fakeChild({ data: err('mystery crash') }));
  try {
    const out = await lit_pdf_provenance.execute({ pdf_base64: pdf(), page_number: 2, quote: 'q' });
    assert.match(out, /could not reach the literature provider.*mystery crash/);
  } finally {
    restore();
  }
});
