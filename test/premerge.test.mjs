import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseChecksFile, planTools, runChecks, shq } from '../src/checks.mjs';
import { checksSection } from '../src/format.mjs';
import { checksToEvaluate, evaluate, premergeSection, publishCheck } from '../src/premerge.mjs';
import { buildUserPrompt } from '../src/prompt.mjs';

test('checksToEvaluate: defaults, modes and custom checks', () => {
  assert.deepEqual(checksToEvaluate({}).map((c) => [c.name, c.mode]), [['description', 'warning']]);
  const list = checksToEvaluate({
    description: 'off', linked_issues: 'error',
    custom: [{ name: 'No TODOs', instructions: 'No new TODO comments', mode: 'error' }, { name: 'x' }, { name: 'Off', instructions: 'i', mode: 'off' }, { name: 'Bad mode', instructions: 'i', mode: 'loud' }],
  });
  assert.deepEqual(list.map((c) => [c.name, c.mode]), [['linked_issues', 'error'], ['No TODOs', 'error'], ['Bad mode', 'warning']]);
});

test('evaluate: conclusions and severity gate', () => {
  const checks = [{ name: 'a', mode: 'warning' }, { name: 'b', mode: 'error' }];
  assert.equal(evaluate({ checks, verdicts: [{ name: 'a', status: 'pass' }, { name: 'b', status: 'pass' }] }).conclusion, 'success');
  assert.equal(evaluate({ checks, verdicts: [{ name: 'a', status: 'fail' }, { name: 'b', status: 'pass' }] }).conclusion, 'neutral');
  assert.equal(evaluate({ checks, verdicts: [{ name: 'a', status: 'pass' }, { name: 'b', status: 'fail' }] }).conclusion, 'failure');
  const missing = evaluate({ checks, verdicts: [] });
  assert.equal(missing.conclusion, 'success');
  assert.equal(missing.rows[0].status, 'inconclusive');

  const open = [{ severity: 'minor', title: 'm' }, { severity: 'major', title: 'Null deref' }];
  const gated = evaluate({ checks: [], openFindings: open, blockOn: 'major' });
  assert.equal(gated.conclusion, 'failure');
  assert.match(gated.rows[0].explanation, /1 open: Null deref/);
  assert.equal(evaluate({ checks: [], openFindings: open, blockOn: 'critical' }).conclusion, 'success');
  assert.equal(evaluate({ checks: [], openFindings: open, blockOn: 'none' }).rows.length, 0);
});

test('premergeSection marks failed warnings as Warning', () => {
  const s = premergeSection(evaluate({ checks: [{ name: 'description', mode: 'warning' }], verdicts: [{ name: 'description', status: 'fail', explanation: 'Empty | body' }] })).join('\n');
  assert.match(s, /\| Warning \| description \| warning \| Empty \\\| body \|/);
});

test('publishCheck falls back to a commit status for personal tokens', async () => {
  const result = evaluate({ checks: [{ name: 'b', mode: 'error' }], verdicts: [{ name: 'b', status: 'fail' }] });
  const log = [];
  const app = { createCheckRun: async (_r, body) => log.push(['run', body]) };
  assert.equal(await publishCheck(app, 'o/r', 'sha', result, 'https://wt'), 'check-run');
  assert.equal(log[0][1].conclusion, 'failure');
  assert.equal(log[0][1].name, 'PR Reviewer');

  const user = {
    createCheckRun: async () => { const e = new Error('nope'); e.status = 403; throw e; },
    createStatus: async (_r, sha, body) => log.push(['status', sha, body]),
  };
  assert.equal(await publishCheck(user, 'o/r', 'sha', result), 'status');
  assert.equal(log[1][2].state, 'failure');
  assert.equal(log[1][2].context, 'PR Reviewer');
});

test('prompt lists pre-merge checks', () => {
  const p = buildUserPrompt({ pr: { number: 1, title: 't', base: 'm', head: 'h', author: 'a' }, ignored: [], diffText: 'd', preMergeChecks: [{ name: 'No TODOs', instructions: 'No new TODO comments' }] });
  assert.match(p, /## Pre-merge checks[\s\S]*- \*\*No TODOs\*\*: No new TODO comments/);
});

test('planTools picks tools by changed files', () => {
  const names = (files, cfg = {}) => planTools(files, cfg).map((t) => t.name);
  assert.deepEqual(names(['README.md']), ['gitleaks']);
  assert.deepEqual(names(['docker/api.Dockerfile', 'Dockerfile.prod', 'src/Main.java']), ['hadolint', 'gitleaks', 'semgrep']);
  assert.deepEqual(names(['.github/workflows/ci.yml', 'scripts/run.sh']), ['actionlint', 'shellcheck', 'gitleaks', 'semgrep']);
  assert.deepEqual(names(['src/a.ts'], { semgrep: false, gitleaks: false }), []);
  assert.deepEqual(names([]), []);
  assert.equal(shq("it's"), `'it'\\''s'`);
});

test('tools skip cleanly when their binary is missing', async () => {
  const plan = { tools: [{ name: 'fake', label: 'fake', run: 'echo "__PRR_SKIP__ fake is not installed"; exit 0' }], setup: [], commands: [] };
  const r = await runChecks(plan, process.cwd());
  assert.deepEqual([r.results[0].phase, r.results[0].skipped, r.results[0].output], ['tool', true, 'fake is not installed']);
  assert.equal(parseChecksFile(JSON.stringify(r)).results[0].phase, 'tool');
  assert.match(checksSection(r).join('\n'), /\| fake \(tool\) \|.*\| skipped/);
});
