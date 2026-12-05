import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { clip, detectChecks, parseChecksFile, planChecks, runChecks, runCommand, scrubEnv } from '../src/checks.mjs';
import { checksSection } from '../src/format.mjs';
import { candidatePaths, loadGuidelines } from '../src/guidelines.mjs';
import { buildUserPrompt } from '../src/prompt.mjs';

function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'prr-test-'));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  return dir;
}

test('detectChecks: npm project', () => {
  const dir = repo({
    'package.json': JSON.stringify({ scripts: { lint: 'eslint .', typecheck: 'tsc', test: 'vitest run' } }),
    'package-lock.json': '{}',
  });
  const { setup, commands } = detectChecks(dir);
  assert.deepEqual(setup, ['npm ci --no-audit --no-fund']);
  assert.deepEqual(commands.map((c) => c.run), ['npm run lint', 'npm run typecheck', 'npm test']);
});

test('detectChecks: pnpm, default npm test stub ignored, go and python', () => {
  const pnpm = detectChecks(repo({ 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }), 'pnpm-lock.yaml': '' }));
  assert.deepEqual(pnpm.commands, []);
  assert.match(pnpm.setup[0], /pnpm install/);
  assert.deepEqual(detectChecks(repo({ 'go.mod': 'module x' })).commands.map((c) => c.name), ['go vet', 'go test']);
  const py = detectChecks(repo({ 'pyproject.toml': '[tool.ruff]\n[tool.pytest.ini_options]\n' }));
  assert.deepEqual(py.commands.map((c) => c.name), ['ruff', 'pytest']);
  assert.deepEqual(detectChecks(repo({ 'README.md': 'hi' })), { setup: [], commands: [] });
});

test('planChecks honours config', () => {
  assert.equal(planChecks('/nowhere', false).commands.length, 0);
  const p = planChecks('/nowhere', { setup: ['make deps'], commands: [{ name: 'unit', run: 'make test' }, { name: 'bad' }], timeout_minutes: 3 });
  assert.equal(p.source, 'config');
  assert.deepEqual(p.commands, [{ name: 'unit', run: 'make test' }]);
  assert.equal(p.timeoutMinutes, 3);
});

test('runChecks records pass/fail, skips after failed setup, kills on timeout', async () => {
  const dir = repo({});
  const ok = await runChecks({ source: 'config', setup: [], commands: [{ name: 'pass', run: 'echo hi' }, { name: 'fail', run: 'echo boom >&2; exit 3' }] }, dir);
  assert.equal(ok.results[0].exitCode, 0);
  assert.match(ok.results[0].output, /hi/);
  assert.equal(ok.results[1].exitCode, 3);
  assert.match(ok.results[1].output, /boom/);

  const bad = await runChecks({ source: 'config', setup: ['exit 1'], commands: [{ name: 't', run: 'echo never' }] }, dir);
  assert.equal(bad.results[0].phase, 'setup');
  assert.ok(bad.results[1].skipped);

  const slow = await runCommand('sleep 5', dir, { timeoutMs: 200, maxOutput: 100, env: process.env });
  assert.ok(slow.timedOut);
  assert.equal(slow.exitCode, 124);
});

test('scrubEnv drops secrets', () => {
  const env = scrubEnv({ PATH: '/bin', GITHUB_TOKEN: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'y', OPENROUTER_API_KEY: 'z', ACTIONS_RUNTIME_TOKEN: 'w', HOME: '/h' });
  assert.deepEqual(env, { CI: 'true', PATH: '/bin', HOME: '/h' });
});

test('clip keeps head and tail', () => {
  const s = 'A'.repeat(50) + 'B'.repeat(50);
  const c = clip(s, 20);
  assert.ok(c.startsWith('AAAAAA') && c.endsWith('BBBBBBBBBBBBBB'));
  assert.match(c, /omitted/);
});

test('parseChecksFile validates untrusted artifact', () => {
  assert.equal(parseChecksFile('nope'), null);
  assert.equal(parseChecksFile('{"results": 5}'), null);
  const r = parseChecksFile(JSON.stringify({ source: 'auto', results: [{ name: 'x'.repeat(100), run: 'npm test', exitCode: '1', output: 'o'.repeat(20000) }] }));
  assert.equal(r.results[0].name.length, 60);
  assert.equal(r.results[0].exitCode, null);
  assert.equal(r.results[0].output.length, 15000);
});

test('checksSection renders a table', () => {
  const lines = checksSection({ results: [
    { phase: 'check', name: 'tests', run: 'npm test', exitCode: 1, durationMs: 4200 },
    { phase: 'check', name: 'lint', run: 'a | b', exitCode: 0, durationMs: 0 },
  ] }).join('\n');
  assert.match(lines, /❌ \| tests \| `npm test` \| exit 1 \| 4s/);
  assert.match(lines, /✅ \| lint \| `a \\| b` \| passed/);
  assert.deepEqual(checksSection(null), []);
});

test('candidatePaths covers root and ancestor dirs', () => {
  assert.deepEqual(candidatePaths(['src/api/users.ts', 'README.md'], ['CLAUDE.md', 'AGENTS.md']), [
    'CLAUDE.md', 'AGENTS.md', '.claude/CLAUDE.md', 'src/CLAUDE.md', 'src/AGENTS.md', 'src/api/CLAUDE.md', 'src/api/AGENTS.md',
  ]);
});

test('loadGuidelines reads existing files from base and respects budget', async () => {
  const files = { 'CLAUDE.md': 'Use pnpm.', 'src/AGENTS.md': 'No default exports.', 'other/AGENTS.md': 'irrelevant' };
  const gh = {
    getTree: async () => ({ truncated: false, tree: Object.keys(files).map((path) => ({ path, type: 'blob' })) }),
    getFileAtRef: async (_r, p, ref) => { assert.equal(ref, 'basesha'); return files[p] ?? null; },
  };
  const g = await loadGuidelines(gh, 'o/r', 'basesha', ['src/a.ts'], { names: ['CLAUDE.md', 'AGENTS.md'], budget: 10_000 });
  assert.deepEqual(g.map((x) => x.path), ['CLAUDE.md', 'src/AGENTS.md']);
  assert.deepEqual(await loadGuidelines(gh, 'o/r', 'basesha', ['src/a.ts'], { names: [], budget: 10 }), []);
});

test('prompt includes guidelines and check results', () => {
  const p = buildUserPrompt({
    pr: { number: 1, title: 't', base: 'main', head: 'x', author: 'a', body: '' },
    ignored: [], diffText: 'diff', guidelines: [{ path: 'AGENTS.md', content: 'Rule 1' }],
    checks: { results: [{ phase: 'check', name: 'tests', run: 'npm test', exitCode: 1, output: 'FAIL src/a.test.ts' }] },
  });
  assert.match(p, /<guideline_file path="AGENTS.md">\nRule 1/);
  assert.match(p, /### tests: FAILED \(exit 1\)/);
  assert.match(p, /FAIL src\/a\.test\.ts/);
  const none = buildUserPrompt({ pr: { number: 1, title: 't', base: 'm', head: 'x', author: 'a' }, ignored: [], diffText: 'd' });
  assert.match(none, /were not run/);
  assert.match(none, /No CLAUDE\.md or AGENTS\.md/);
});
