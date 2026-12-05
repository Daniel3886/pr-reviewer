import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectChecks, javaVersion, jvmCommand, runChecks, summarizeJUnitReports } from '../src/checks.mjs';

function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'prr-jvm-'));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  return dir;
}

test('javaVersion maps build files to an LTS image', () => {
  assert.equal(javaVersion('<properties><java.version>17</java.version></properties>'), 17);
  assert.equal(javaVersion('<maven.compiler.release>21</maven.compiler.release>'), 21);
  assert.equal(javaVersion('<maven.compiler.target>1.8</maven.compiler.target>'), 17);
  assert.equal(javaVersion('java { toolchain { languageVersion = JavaLanguageVersion.of(24) } }'), 25);
  assert.equal(javaVersion('sourceCompatibility = JavaVersion.VERSION_17'), 17);
  assert.equal(javaVersion("sourceCompatibility = '11'"), 17);
  assert.equal(javaVersion('nothing'), 21);
});

test('detectChecks finds Maven and Gradle builds', () => {
  const mvn = detectChecks(repo({ 'pom.xml': '<java.version>17</java.version>' }));
  assert.deepEqual(mvn.commands.map((c) => [c.name, c.label]), [['maven verify', 'mvn -B -ntp verify']]);
  assert.match(mvn.commands[0].run, /maven:3-eclipse-temurin-17/);
  assert.match(mvn.commands[0].run, /JAVA_HOME_17_X64/);
  const gradle = detectChecks(repo({ 'build.gradle.kts': 'java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }' }));
  assert.deepEqual(gradle.commands.map((c) => c.name), ['gradle check']);
  assert.match(gradle.commands[0].run, /\.\/gradlew check --no-daemon/);
  assert.match(gradle.commands[0].run, /gradle:jdk21/);
});

test('jvmCommand prefers the wrapper and skips when nothing is available', async () => {
  const dir = repo({ mvnw: '#!/bin/sh\necho "wrapper ran with $*"\n' });
  const { chmodSync } = await import('node:fs');
  chmodSync(join(dir, 'mvnw'), 0o755);
  const plan = { source: 'auto', setup: [], commands: [{ name: 'maven verify', label: 'mvn -B -ntp verify', run: jvmCommand('maven', 17) }] };
  const r = await runChecks(plan, dir, { env: { PATH: '/usr/bin:/bin' } });
  assert.equal(r.results[0].exitCode, 0);
  assert.match(r.results[0].output, /wrapper ran with -B -ntp verify/);
  assert.equal(r.results[0].run, 'mvn -B -ntp verify');

  const none = await runChecks(plan, repo({}), { env: { PATH: '/usr/bin:/bin' } });
  assert.ok(none.results[0].skipped);
  assert.match(none.results[0].output, /neither \.\/mvnw, mvn nor docker/);
});

test('summarizeJUnitReports lists failing tests with the first app frame', async () => {
  const dir = repo({
    'target/surefire-reports/TEST-com.x.RuleServiceTest.xml': `<?xml version="1.0"?>
<testsuite name="com.x.RuleServiceTest" tests="3" failures="1" errors="1" skipped="1">
  <testcase classname="com.x.RuleServiceTest" name="blocks" time="0.1"/>
  <testcase classname="com.x.RuleServiceTest" name="allowOverridesBlock" time="0.2">
    <failure message="expected: &lt;true&gt; but was: &lt;false&gt;" type="org.opentest4j.AssertionFailedError">org.opentest4j.AssertionFailedError: expected
	at org.junit.jupiter.api.AssertionUtils.fail(AssertionUtils.java:42)
	at com.x.RuleServiceTest.allowOverridesBlock(RuleServiceTest.java:57)
</failure>
  </testcase>
  <testcase classname="com.x.RuleServiceTest" name="deletes" time="0.1"><error message="NPE" type="java.lang.NullPointerException">java.lang.NullPointerException
	at com.x.RuleService.delete(RuleService.java:88)</error></testcase>
  <testcase classname="com.x.RuleServiceTest" name="later"><skipped/></testcase>
</testsuite>`,
    'build/test-results/test/TEST-com.y.OkTest.xml': '<testsuite name="com.y.OkTest" tests="2" failures="0" errors="0" skipped="0"><testcase classname="com.y.OkTest" name="a"/><testcase classname="com.y.OkTest" name="b"/></testsuite>',
  });
  const r = summarizeJUnitReports(dir);
  assert.equal(r.failed, 2);
  assert.match(r.text, /^5 tests, 2 failed, 1 skipped \(2 report files\)/);
  assert.match(r.text, /- com\.x\.RuleServiceTest\.allowOverridesBlock \(failure\): expected: <true> but was: <false>\n    at com\.x\.RuleServiceTest\.allowOverridesBlock\(RuleServiceTest\.java:57\)/);
  assert.match(r.text, /- com\.x\.RuleServiceTest\.deletes \(error\): NPE\n    at com\.x\.RuleService\.delete\(RuleService\.java:88\)/);
  assert.equal(summarizeJUnitReports(repo({})), null);

  const plan = { source: 'auto', setup: [], commands: [] };
  const withReport = await runChecks(plan, dir);
  assert.deepEqual([withReport.results[0].name, withReport.results[0].exitCode], ['test report', 1]);
});
