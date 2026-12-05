import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAICompatProvider, ResearchState, githubSkillUrl, parseSkillMd, scanClaims } from '@sci/core';

// Regression tests for the js/polynomial-redos rewrites. Each input below is the
// ambiguous shape that used to backtrack super-linearly; the rewritten matchers must
// still accept and reject exactly the same text, with the same captured values.

test('scanClaims strips trailing punctuation from literature snippets', () => {
  const claims = scanClaims('see doi 10.1234/abc.def.,; for details');
  const doi = claims.find(c => c.kind === 'literature');
  assert.equal(doi.snippet, '10.1234/abc.def');
  assert.equal(scanClaims('see doi 10.1234/abc.def for details')[0].snippet, '10.1234/abc.def');
});

test('declared CLAIM lines keep the same passage, offsets and evidence-tag stripping', () => {
  const text = 'CLAIM:    the model predicts cooling   [E1]\nCLAIM: bare passage [E2]\nCLAIM: [E3]';
  const claims = scanClaims(text).filter(c => c.kind === 'declared');
  assert.deepEqual(claims.map(c => c.snippet), ['the model predicts cooling', 'bare passage']);
  assert.equal(text.slice(claims[0].start, claims[0].end), 'the model predicts cooling');
  assert.equal(text.slice(claims[1].start, claims[1].end), 'bare passage');
});

test('parseSkillMd trims padded and whitespace-only frontmatter values', () => {
  const md = '---\nname:   quantum-reasoning   \ndescription:\tmulti-hypothesis protocol\t\n---\n\nBody text.';
  const s = parseSkillMd(md, 'github:x/y');
  assert.equal(s.name, 'quantum-reasoning');
  assert.equal(s.description, 'multi-hypothesis protocol');
  assert.equal(s.body, 'Body text.');
  const blank = parseSkillMd('---\nname: x\ndescription: \n---\n\nBody.', 'github:x/y');
  assert.equal(blank.description, '', 'a whitespace-only value trims to an empty string');
});

test('githubSkillUrl and OpenAICompatProvider drop every trailing slash', () => {
  assert.equal(githubSkillUrl('github:Furox-Art/eq-layer/'), 'https://raw.githubusercontent.com/Furox-Art/eq-layer/HEAD/SKILL.md');
  assert.equal(githubSkillUrl('github:Furox-Art/eq-layer/skills/eq-layer///'), 'https://raw.githubusercontent.com/Furox-Art/eq-layer/HEAD/skills/eq-layer/SKILL.md');
  assert.equal(githubSkillUrl('github:Furox-Art/eq-layer'), 'https://raw.githubusercontent.com/Furox-Art/eq-layer/HEAD/SKILL.md');
  assert.equal(new OpenAICompatProvider({ baseUrl: 'http://x/v1///', model: 'm', stream: false }).baseUrl, 'http://x/v1');
  assert.equal(new OpenAICompatProvider({ baseUrl: 'http://x/v1', model: 'm', stream: false }).baseUrl, 'http://x/v1');
});

test('research_causal_audit evidence keeps exactly the accepted test lines', () => {
  const state = new ResearchState();
  const accepted = 'Test 1: a -> b; partialCorrelation = 0.05; p = 0.01; adjustedP = 0.02';
  const withTail = 'Test 2: a -> c; partialCorrelation = 0.11; p = 0.03; adjustedP = 0.04 rejected';
  const repeated = 'Test 3: a -> d; partialCorrelation = 0.21; p = 0.05; adjustedP = 0.06; partialCorrelation = 0.31; p = 0.07; adjustedP = 0.08';
  const withCarriageReturn = 'Test 4: a -> e; partialCorrelation = 0.41; p = 0.09; adjustedP = 0.10\r';
  const output = ['testedCount = 4', accepted, withTail, repeated, withCarriageReturn].join('\n');
  assert.equal(state.record('E1', 'research_causal_audit', {}, { ok: true, output }), 'E1');
  assert.ok(state.evidence('E1', 'testedCount = 4'));
  assert.ok(state.evidence('E1', 'partialCorrelation = 0.05'));
  assert.ok(state.evidence('E1', 'partialCorrelation = 0.11'));
  assert.ok(state.evidence('E1', 'partialCorrelation = 0.31'));
  assert.equal(state.evidence('E1', 'partialCorrelation = 0.41'), null, 'a line ending in a carriage return is not evidence');
});
