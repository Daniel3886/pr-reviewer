import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GITHUB_BODY_LIMIT, MAX_BODY_CHARS, fitBody, fitPayload } from '../src/limits.mjs';
import { STATE_BUDGET, WALKTHROUGH_BUDGET, WALKTHROUGH_MARKER, embedState, parseState } from '../src/state.mjs';
import { scrubMentions } from '../src/format.mjs';

const filler = (n) => Array.from({ length: n }, (_, i) => `line ${i} with some words in it`).join('\n');

test('fitBody leaves short text alone', () => {
  assert.equal(fitBody('hello'), 'hello');
  assert.equal(fitBody(undefined), undefined);
  const exact = 'x'.repeat(MAX_BODY_CHARS);
  assert.equal(fitBody(exact), exact);
});

test('fitBody cuts long text on a line break and says so', () => {
  const out = fitBody(filler(5000), 1000);
  assert.ok(out.length <= 1000);
  assert.match(out, /cut short/);
  assert.match(out, /line \d+ with some words in it\n\n_…cut short/);
});

test('fitBody keeps trailing hidden markers, even with a marker at the top', () => {
  const body = `${WALKTHROUGH_MARKER}\n${filler(5000)}\n\n<!-- prr:abc123 -->\n<!-- pr-reviewer-state:eyJhIjoxfQ== -->\n`;
  const out = fitBody(body, 2000);
  assert.ok(out.length <= 2000);
  assert.ok(out.startsWith(WALKTHROUGH_MARKER));
  assert.ok(out.includes('<!-- prr:abc123 -->'));
  assert.ok(out.trimEnd().endsWith('<!-- pr-reviewer-state:eyJhIjoxfQ== -->'));
  assert.deepEqual(parseState(out), { ...parseState(''), a: 1 });
});

test('fitBody closes an open code fence and <details> block', () => {
  const out = fitBody(`intro\n<details><summary>s</summary>\n\n\`\`\`js\n${filler(5000)}\n\`\`\`\n</details>`, 1500);
  assert.ok(out.length <= 1500);
  assert.equal((out.match(/^```/gm) || []).length % 2, 0);
  assert.equal((out.match(/<details>/g) || []).length, (out.match(/<\/details>/g) || []).length);
  assert.ok(out.indexOf('```\n</details>') < out.indexOf('cut short'));
});

test('fitPayload caps the body, review comments and check output', () => {
  const big = filler(10000);
  const out = fitPayload({ body: big, event: 'COMMENT', comments: [{ path: 'a', line: 1, body: big }, { path: 'b', line: 2, body: 'ok' }], output: { title: 't', summary: big, text: big } });
  assert.ok(out.body.length <= MAX_BODY_CHARS);
  assert.ok(out.comments[0].body.length <= MAX_BODY_CHARS);
  assert.equal(out.comments[1].body, 'ok');
  assert.equal(out.comments[0].path, 'a');
  assert.ok(out.output.summary.length <= MAX_BODY_CHARS && out.output.text.length <= MAX_BODY_CHARS);
  assert.equal(out.event, 'COMMENT');
  assert.equal(fitPayload(null), null);
});

test('embedState keeps a huge walkthrough under the limit and prefers open findings', () => {
  const findings = Array.from({ length: 200 }, (_, i) => ({
    id: `f${i}`, path: `src/file${i}.ts`, line: i, title: `Finding ${i}: null check`,
    severity: 'major', category: 'correctness', status: i % 2 ? 'open' : 'resolved', commentId: 1_000_000 + i, sha: 'abc1234',
  }));
  const state = { version: 1, reviewedSha: 'abc', runs: 3, paused: false, findings };
  const body = `${WALKTHROUGH_MARKER}\n## Walkthrough\n${filler(6000)} @someone`;
  const out = embedState(body, state);
  assert.ok(out.length <= WALKTHROUGH_BUDGET, `${out.length}`);
  assert.ok(JSON.stringify(scrubMentions({ body: out })).length < GITHUB_BODY_LIMIT);
  assert.ok(out.startsWith(WALKTHROUGH_MARKER));
  const parsed = parseState(out);
  assert.equal(parsed.reviewedSha, 'abc');
  assert.equal(parsed.runs, 3);
  assert.ok(parsed.findings.length > 0 && parsed.findings.length < 200);
  // Resolved findings go first, so every open one survives here.
  assert.equal(parsed.findings.filter((f) => f.status === 'open').length, 100);
  assert.ok(out.match(/<!-- pr-reviewer-state:[^ ]+ -->/)[0].length <= STATE_BUDGET);
  // The caller's state is not changed, and a re-embed still has one state block.
  assert.equal(state.findings.length, 200);
  assert.equal(embedState(out, parsed).match(/pr-reviewer-state/g).length, 1);
});

test('embedState drops the oldest open findings once only open ones are left', () => {
  const findings = Array.from({ length: 200 }, (_, i) => ({ id: `f${i}`, title: 'x'.repeat(300), status: 'open' }));
  const parsed = parseState(embedState('body', { version: 1, findings }));
  assert.ok(parsed.findings.length < 200);
  assert.equal(parsed.findings.at(-1).id, 'f199');
});

test('embedState gives the state more room when the visible text is short', () => {
  const findings = Array.from({ length: 200 }, (_, i) => ({ id: `f${i}`, title: 'x'.repeat(150), status: 'open' }));
  const short = parseState(embedState('short body', { version: 1, findings })).findings.length;
  const long = parseState(embedState(filler(6000), { version: 1, findings })).findings.length;
  assert.ok(short > long, `${short} vs ${long}`);
  assert.ok(embedState('short body', { version: 1, findings }).length <= WALKTHROUGH_BUDGET);
});

test('fitBody never splits an escaped mention on a single long line', () => {
  const words = Array.from({ length: 4000 }, (_, i) => (i % 7 ? 'word' : '`@someone`')).join(' ');
  const out = fitBody(words, 5000);
  assert.ok(out.length <= 5000);
  const kept = out.split('\n')[0];
  assert.equal((kept.match(/`/g) || []).length % 2, 0);
});
