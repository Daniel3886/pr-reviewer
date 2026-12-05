import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectJUnit, detectChecks, javaVersion, parseChecksFile, parseJUnitXml, planChecks, runChecks } from '../src/checks.mjs';
import { resolveMode } from '../src/command.mjs';
import { buildReview, checksSection } from '../src/format.mjs';
import { packTools, resolvePacks } from '../src/packs.mjs';
import { buildUserPrompt, REVIEW_SCHEMA } from '../src/prompt.mjs';
import { parseDiff } from '../src/diff.mjs';

function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'prr-packs-'));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  return dir;
}

const POM = '<project><properties><java.version>17</java.version></properties></project>';

test('detectChecks: maven with wrapper picks the JDK and reads JUnit', () => {
  const { commands } = detectChecks(repo({ 'pom.xml': POM, mvnw: '#!/bin/sh' }));
  assert.equal(commands.length, 1);
  assert.equal(commands[0].name, 'maven verify');
  assert.equal(commands[0].junit, true);
  assert.match(commands[0].run, /JAVA_HOME_17_X64/);
  assert.match(commands[0].run, /bash \.\/mvnw -B -ntp .*verify$/);
});

test('detectChecks: gradle kotlin dsl without wrapper', () => {
  const { commands } = detectChecks(repo({ 'build.gradle.kts': 'java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }' }));
  assert.match(commands[0].run, /JAVA_HOME_21_X64.*gradle check --no-daemon/);
});

test('javaVersion', () => {
  assert.equal(javaVersion('<maven.compiler.release>21</maven.compiler.release>'), 21);
  assert.equal(javaVersion('<maven.compiler.target>1.8</maven.compiler.target>'), 8);
  assert.equal(javaVersion("sourceCompatibility = JavaVersion.VERSION_11"), 11);
  assert.equal(javaVersion("sourceCompatibility = '17'"), 17);
  assert.equal(javaVersion('<project/>'), null);
});

const XML = `<?xml version="1.0"?>
<testsuite name="a.FooTest" tests="4">
  <testcase classname="a.FooTest" name="ok" time="0.1"/>
  <testcase classname="a.FooTest" name="breaks" time="0.1">
    <failure message="expected: &lt;1&gt; but was: &lt;2&gt;" type="AssertionFailedError">stack</failure>
  </testcase>
  <testcase classname="a.FooTest" name="explodes"><error type="java.lang.NullPointerException">java.lang.NullPointerException
	at a.Foo.bar</error></testcase>
  <testcase classname="a.FooTest" name="later"><skipped/></testcase>
</testsuite>`;

test('parseJUnitXml', () => {
  const r = parseJUnitXml(XML);
  assert.deepEqual({ ...r, failed: undefined }, { tests: 4, failures: 1, errors: 1, skipped: 1, failed: undefined });
  assert.deepEqual(r.failed, [
    { test: 'a.FooTest#breaks', kind: 'failure', message: 'expected: <1> but was: <2>' },
    { test: 'a.FooTest#explodes', kind: 'error', message: 'java.lang.NullPointerException' },
  ]);
});

test('collectJUnit ignores reports older than the run and sources named like reports', () => {
  const dir = repo({
    'target/surefire-reports/TEST-a.FooTest.xml': XML,
    'module/build/test-results/test/TEST-b.xml': '<testsuite><testcase classname="b" name="x"/></testsuite>',
    'old/target/surefire-reports/TEST-old.xml': XML,
    'src/test/resources/TEST-fixture.xml': XML,
  });
  const old = join(dir, 'old/target/surefire-reports/TEST-old.xml');
  utimesSync(old, new Date(2000, 0, 1), new Date(2000, 0, 1));
  const r = collectJUnit(dir, Date.now() - 60_000);
  assert.equal(r.tests, 5);
  assert.equal(r.failed.length, 2);
  assert.equal(collectJUnit(repo({ 'README.md': 'x' })), null);
});

test('runChecks attaches JUnit results and skips tools that are missing', async () => {
  const dir = repo({});
  const plan = {
    setup: [],
    commands: [
      { name: 'tests', run: `mkdir -p target/surefire-reports && printf '%s' '${XML.replace(/'/g, '')}' > target/surefire-reports/TEST-x.xml && exit 1`, junit: true },
      { name: 'tool', run: 'echo hi', requires: 'definitely-not-a-command-xyz', pack: 'docker' },
    ],
  };
  const r = await runChecks(plan, dir, { env: { PATH: process.env.PATH } });
  assert.equal(r.results[0].tests.tests, 4);
  assert.equal(r.results[0].tests.failures, 1);
  assert.equal(r.results[1].skipped, true);
  assert.equal(r.results[1].pack, 'docker');
  const round = parseChecksFile(JSON.stringify(r));
  assert.equal(round.results[0].tests.errors, 1);
  assert.equal(round.results[1].pack, 'docker');
  const table = checksSection(round).join('\n');
  assert.match(table, /4 tests, 2 failed, 1 skipped/);
  assert.match(table, /a\.FooTest#breaks/);
  assert.match(table, /<sub>\+docker<\/sub>/);
});

test('resolvePacks and resolveMode', () => {
  assert.deepEqual(resolvePacks(['ci', 'DB'], ['db']), ['db', 'ci']);
  assert.throws(() => resolvePacks(['kubernetes']), /Unknown pack `\+kubernetes`.*\+docker/);
  assert.equal(resolveMode(null), 'standard');
  assert.equal(resolveMode('MENTOR'), 'mentor');
  assert.throws(() => resolveMode('chill'), /Unknown mode/);
});

test('pack tools only run when their files exist, and survive config-defined checks', () => {
  const empty = repo({ 'README.md': '' });
  assert.deepEqual(packTools(['docker', 'ci', 'db', 'prod'], empty), []);
  const dir = repo({ 'Dockerfile': 'FROM x', 'deploy/api.Dockerfile': 'FROM y', '.github/workflows/ci.yml': 'on: push', 'target/Dockerfile': 'FROM z' });
  const tools = packTools(['docker', 'ci'], dir);
  assert.deepEqual(tools.map((t) => [t.name, t.pack]), [['hadolint', 'docker'], ['actionlint', 'ci']]);
  assert.match(tools[0].run, /"Dockerfile" "deploy\/api\.Dockerfile";/);
  assert.doesNotMatch(tools[0].run, /target/);
  const plan = planChecks(dir, { commands: [{ name: 'tests', run: 'make test' }] }, ['ci']);
  assert.deepEqual(plan.commands.map((c) => c.name), ['tests', 'actionlint']);
  assert.deepEqual(planChecks(dir, false, ['ci']).commands, []);
});

test('prompt includes pack checklists and mentor instructions only when asked', () => {
  const base = { pr: { number: 1, title: 't', base: 'main', head: 'x', author: 'a' }, ignored: [], diffText: 'd' };
  const plain = buildUserPrompt(base);
  assert.doesNotMatch(plain, /review packs|Mentor mode/);
  const p = buildUserPrompt({ ...base, packs: ['db'], mode: 'mentor' });
  assert.match(p, /\+db: Database and migrations \(category `database`\)/);
  assert.match(p, /NOT NULL/);
  assert.match(p, /## Mentor mode/);
  assert.ok(REVIEW_SCHEMA.properties.findings.items.properties.category.enum.includes('database'));
});

test('buildReview renders mentor fields and study notes', () => {
  const files = parseDiff(`diff --git a/V2.sql b/V2.sql
--- a/V2.sql
+++ b/V2.sql
@@ -0,0 +1,2 @@
+DELETE FROM t WHERE type IS NULL;
+ALTER TABLE t ALTER COLUMN type SET NOT NULL;
`);
  const review = {
    summary: 'S', test_assessment: 'T',
    findings: [{
      path: 'V2.sql', line: 1, severity: 'major', category: 'database', title: 'Deletes rules', body: 'B',
      concept: 'Backfill vs delete', why_it_matters: 'Data loss.', interview_question: 'How would you migrate?',
    }],
    study_notes: [{ topic: 'Events', path: 'A.java', line: 3, question: 'Why AFTER_COMMIT?', answer: 'Because rollback.' }],
  };
  const r = buildReview({ review, files, modelLabel: 'opus', modelId: 'm', backend: 'claude', headSha: 'abcdef0123', packs: ['db'], mode: 'mentor' });
  assert.match(r.request.body, /PR Reviewer · `opus` `\+db` `mode=mentor`/);
  assert.match(r.request.body, /Interview prep/);
  assert.match(r.request.body, /1\. \*\*Events\*\* · `A\.java:3`: Why AFTER_COMMIT\?/);
  assert.match(r.request.comments[0].body, /MAJOR · Database: Deletes rules/);
  assert.match(r.request.comments[0].body, /🎓 \*\*Backfill vs delete\*\*: Data loss\./);
  assert.match(r.request.comments[0].body, /<summary>Interview question<\/summary>/);

  const standard = buildReview({ review, files, modelLabel: 'opus', modelId: 'm', backend: 'claude', headSha: 'abcdef0123' });
  assert.doesNotMatch(standard.request.body, /Interview prep/);
});
