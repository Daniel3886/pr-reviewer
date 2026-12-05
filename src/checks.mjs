// Runs the repo's tests / linters / type checks on the PR head and records the
// results for the reviewer. This executes PR code, so in GitHub Actions it runs
// in a separate job that has no secrets and a read-only token.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const NO_TEST = /no test specified/;

export function planChecks(dir, checksConfig, { changedFiles = [], tools = {} } = {}) {
  const toolCommands = planTools(changedFiles, tools);
  return { ...planCommands(dir, checksConfig), tools: toolCommands };
}

function planCommands(dir, checksConfig) {
  if (checksConfig === false) return { source: 'disabled', setup: [], commands: [] };
  const timeoutMinutes = checksConfig?.timeout_minutes ?? 10;
  if (checksConfig && typeof checksConfig === 'object' && Array.isArray(checksConfig.commands)) {
    return {
      source: 'config',
      setup: (checksConfig.setup || []).map(String),
      commands: checksConfig.commands.filter((c) => c?.run).map((c, i) => ({ name: String(c.name || `check ${i + 1}`), run: String(c.run) })),
      timeoutMinutes,
    };
  }
  return { source: 'auto', ...detectChecks(dir), timeoutMinutes };
}

export function detectChecks(dir) {
  const has = (f) => existsSync(join(dir, f));
  const read = (f) => { try { return readFileSync(join(dir, f), 'utf8'); } catch { return ''; } };
  const setup = [];
  const commands = [];

  if (has('package.json')) {
    let pkg = {};
    try { pkg = JSON.parse(read('package.json')); } catch { /* broken package.json is itself a finding */ }
    const scripts = pkg.scripts || {};
    const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lock') || has('bun.lockb') ? 'bun' : 'npm';
    const install = {
      npm: has('package-lock.json') || has('npm-shrinkwrap.json') ? 'npm ci --no-audit --no-fund' : 'npm install --no-audit --no-fund',
      pnpm: 'corepack enable && pnpm install --frozen-lockfile',
      yarn: 'corepack enable && yarn install',
      bun: '(command -v bun >/dev/null || { [ -n "$GITHUB_ACTIONS" ] && npm install -g bun; }) && bun install --frozen-lockfile',
    }[pm];
    const runScript = (s) => (pm === 'npm' ? `npm run ${s}` : `${pm} run ${s}`);
    if (Object.keys(scripts).length) setup.push(install);
    for (const s of ['lint', 'typecheck', 'type-check', 'check-types', 'tsc']) {
      if (scripts[s]) commands.push({ name: s === 'lint' ? 'lint' : 'typecheck', run: runScript(s) });
    }
    if (scripts.test && !NO_TEST.test(scripts.test)) commands.push({ name: 'tests', run: pm === 'npm' ? 'npm test' : `${pm} test` });
  }

  if (has('pyproject.toml') || has('requirements.txt') || has('setup.py')) {
    const pyproject = read('pyproject.toml');
    if (has('ruff.toml') || has('.ruff.toml') || pyproject.includes('[tool.ruff')) {
      commands.push({ name: 'ruff', run: 'pipx run ruff check .' });
    }
    const hasPytest = has('pytest.ini') || pyproject.includes('[tool.pytest') || read('setup.cfg').includes('[tool:pytest]') || has('tests') || has('conftest.py');
    if (hasPytest) {
      if (has('requirements-dev.txt')) setup.push('pip install -q -r requirements-dev.txt');
      else if (has('requirements.txt')) setup.push('pip install -q -r requirements.txt');
      if (pyproject) setup.push('pip install -q -e . || true');
      setup.push('pip install -q pytest');
      commands.push({ name: 'pytest', run: 'python -m pytest -q -x --no-header -rfE' });
    }
  }

  if (has('go.mod')) {
    commands.push({ name: 'go vet', run: 'go vet ./...' });
    commands.push({ name: 'go test', run: 'go test ./...' });
  }

  if (has('pom.xml')) {
    commands.push({ name: 'maven verify', label: 'mvn -B -ntp verify', run: jvmCommand('maven', javaVersion(read('pom.xml'))) });
  } else if (has('build.gradle') || has('build.gradle.kts')) {
    const build = read('build.gradle') + read('build.gradle.kts');
    commands.push({ name: 'gradle check', label: 'gradle check', run: jvmCommand('gradle', javaVersion(build)) });
  }

  if (has('Cargo.toml')) {
    commands.push({ name: 'clippy', run: 'cargo clippy --all-targets --quiet' });
    commands.push({ name: 'cargo test', run: 'cargo test --quiet' });
  }

  return { setup, commands };
}

export async function runChecks(plan, dir, { maxOutput = 12_000, env = scrubEnv(process.env), log = () => {} } = {}) {
  const timeoutMs = (plan.timeoutMinutes ?? 10) * 60_000;
  const results = [];

  // Linters and scanners first, before setup installs dependencies into the tree.
  for (const t of plan.tools || []) {
    log(`tool: ${t.name}`);
    const r = await runCommand(t.run, dir, { timeoutMs, maxOutput, env });
    if (r.output.includes(SKIP_MARK)) {
      results.push({ phase: 'tool', name: t.name, run: t.label, skipped: true, exitCode: null, output: r.output.replace(SKIP_MARK, '').trim() });
    } else {
      results.push({ phase: 'tool', name: t.name, run: t.label, ...r });
    }
  }
  let setupFailed = false;

  for (const run of plan.setup) {
    log(`setup: ${run}`);
    const r = await runCommand(run, dir, { timeoutMs, maxOutput: 4_000, env });
    if (r.exitCode !== 0) {
      setupFailed = true;
      results.push({ phase: 'setup', name: 'setup', run, ...r });
      break;
    }
  }
  for (const c of plan.commands) {
    if (setupFailed) {
      results.push({ phase: 'check', name: c.name, run: c.run, skipped: true, exitCode: null, output: 'Skipped: setup failed.' });
      continue;
    }
    log(`check: ${c.name}: ${c.label || c.run}`);
    const r = await runCommand(c.run, dir, { timeoutMs, maxOutput, env });
    const label = c.label || c.run;
    if (r.output.includes(SKIP_MARK)) {
      results.push({ phase: 'check', name: c.name, run: label, skipped: true, exitCode: null, output: r.output.slice(r.output.indexOf(SKIP_MARK) + SKIP_MARK.length).trim() });
    } else {
      results.push({ phase: 'check', name: c.name, run: label, ...r });
    }
  }

  // Build output is long; JUnit XML says exactly which tests failed and why.
  const report = summarizeJUnitReports(dir);
  if (report) results.push({ phase: 'check', name: 'test report', run: 'JUnit XML reports', exitCode: report.failed ? 1 : 0, durationMs: 0, output: report.text });
  return { source: plan.source, results };
}

const SKIP_MARK = '__PRR_SKIP__';

// Java version a Maven or Gradle build targets, mapped to an LTS image tag.
export function javaVersion(buildFile) {
  const m = String(buildFile).match(/<(?:java\.version|maven\.compiler\.release|maven\.compiler\.target|release)>\s*(?:1\.)?(\d+)/)
    || String(buildFile).match(/(?:languageVersion\s*(?:=|\.set\()\s*JavaLanguageVersion\.of\(|JavaVersion\.VERSION_(?:1_)?)(\d+)/)
    || String(buildFile).match(/sourceCompatibility\s*=\s*['"]?(?:1\.)?(\d+)/);
  const v = m ? Number(m[1]) : 21;
  return v <= 17 ? 17 : v <= 21 ? 21 : 25;
}

// Wrapper script first, then the installed tool (using the runner's matching JDK
// when GitHub provides JAVA_HOME_<v>_X64), then the official Docker image.
export function jvmCommand(tool, java) {
  const args = tool === 'maven' ? '-B -ntp verify' : 'check --no-daemon --console=plain';
  const wrapper = tool === 'maven' ? './mvnw' : './gradlew';
  const bin = tool === 'maven' ? 'mvn' : 'gradle';
  const image = tool === 'maven' ? `maven:3-eclipse-temurin-${java}` : `gradle:jdk${java}`;
  const cache = tool === 'maven' ? '-v pr-reviewer-m2:/root/.m2' : '-v pr-reviewer-gradle:/home/gradle/.gradle';
  const useJdk = `jh=JAVA_HOME_${java}_X64; if [ -n "\${!jh}" ]; then export JAVA_HOME="\${!jh}"; export PATH="$JAVA_HOME/bin:$PATH"; fi`;
  return `${useJdk}; ` +
    `if [ -x ${wrapper} ]; then ${wrapper} ${args}; ` +
    `elif command -v ${bin} >/dev/null 2>&1; then ${bin} ${args}; ` +
    `elif command -v docker >/dev/null 2>&1; then docker pull -q ${image} >/dev/null 2>&1; docker run --rm -v "$PWD:/w" -w /w ${cache} ${image} ${bin} ${args}; ` +
    `else echo "${SKIP_MARK} neither ${wrapper}, ${bin} nor docker is available"; fi`;
}

// Summarises failing tests from surefire/failsafe/gradle JUnit XML reports.
export function summarizeJUnitReports(dir) {
  const roots = ['target/surefire-reports', 'target/failsafe-reports', 'build/test-results'];
  const files = [];
  const walk = (d, depth) => {
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (e.isFile() && /^TEST-.*\.xml$/.test(e.name)) files.push(p);
    }
  };
  for (const r of roots) walk(join(dir, r), 0);
  if (!files.length) return null;

  let tests = 0;
  let skipped = 0;
  const failures = [];
  for (const f of files.slice(0, 500)) {
    const xml = readFileSync(f, 'utf8');
    for (const s of xml.matchAll(/<testsuite\b([^>]*)>/g)) {
      tests += Number(s[1].match(/\btests="(\d+)"/)?.[1] || 0);
      skipped += Number(s[1].match(/\bskipped="(\d+)"/)?.[1] || 0);
    }
    for (const c of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const body = c[2] || '';
      const fail = body.match(/<(failure|error)\b([^>]*)>?([\s\S]*?)(?:<\/\1>|$)/);
      if (!fail) continue;
      const attr = (n) => c[1].match(new RegExp(`\\b${n}="([^"]*)"`))?.[1] || '';
      const msg = decode(fail[2].match(/\bmessage="([^"]*)"/)?.[1] || fail[3].split('\n')[0] || fail[1]);
      const at = decode(fail[3]).split('\n').find((l) => /^\s*at .*\(.*\.(java|kt):\d+\)/.test(l) && !/org\.(junit|opentest4j|assertj)/.test(l))?.trim();
      failures.push(`- ${attr('classname')}.${attr('name')} (${fail[1]}): ${msg.slice(0, 300)}${at ? `\n    ${at}` : ''}`);
    }
  }
  const lines = [`${tests} tests, ${failures.length} failed, ${skipped} skipped (${files.length} report files)`];
  if (failures.length) lines.push(...failures.slice(0, 30), failures.length > 30 ? `…and ${failures.length - 30} more` : '');
  return { failed: failures.length, text: lines.filter(Boolean).join('\n') };
}

function decode(s) {
  return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

// Single-quote a value for bash.
export function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

const DOCKER_GUARD = `command -v docker >/dev/null 2>&1 || { echo "${SKIP_MARK} docker is not available"; exit 0; }`;
// Pull quietly first so download progress does not end up in the output the model reads.
const pull = (image) => `${DOCKER_GUARD}; docker pull -q ${image} >/dev/null 2>&1 || true`;
const CODE_EXT = /\.(js|jsx|mjs|cjs|ts|tsx|py|go|java|kt|kts|rb|php|cs|c|cc|cpp|h|hpp|rs|scala|swift|sh|bash|tf|yaml|yml|json|xml|html|vue|svelte)$/i;
const DOCKERFILE = /(^|\/)(Dockerfile|Containerfile)([.-][^/]*)?$|\.Dockerfile$/i;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const SHELL = /\.(sh|bash)$/;

// Picks tools by which files the PR changes; every tool sees only those files.
export function planTools(changedFiles, tools = {}) {
  const files = changedFiles.filter((f) => typeof f === 'string' && f && !f.includes('\0'));
  const out = [];
  const on = (name) => tools[name] !== false;

  const dockerfiles = files.filter((f) => DOCKERFILE.test(f));
  if (on('hadolint') && dockerfiles.length) {
    out.push({
      name: 'hadolint', label: `hadolint ${dockerfiles.join(' ')}`,
      run: `${pull('hadolint/hadolint')}; rc=0; for f in ${dockerfiles.map(shq).join(' ')}; do echo "== $f"; docker run --rm -i hadolint/hadolint hadolint --no-color - < "$f" || rc=1; done; exit $rc`,
    });
  }
  const workflows = files.filter((f) => WORKFLOW.test(f));
  if (on('actionlint') && workflows.length) {
    out.push({
      name: 'actionlint', label: `actionlint ${workflows.join(' ')}`,
      run: `${pull('rhysd/actionlint:latest')}; docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:latest -no-color ${workflows.map(shq).join(' ')}`,
    });
  }
  const scripts = files.filter((f) => SHELL.test(f));
  if (on('shellcheck') && scripts.length) {
    out.push({
      name: 'shellcheck', label: `shellcheck ${scripts.join(' ')}`,
      run: `command -v shellcheck >/dev/null 2>&1 || { echo "${SKIP_MARK} shellcheck is not installed"; exit 0; }; shellcheck -f gcc ${scripts.map(shq).join(' ')}`,
    });
  }
  if (on('gitleaks') && files.length) {
    // Copy just the changed files so the scan covers the PR, not the whole history.
    out.push({
      name: 'gitleaks', label: `gitleaks on ${files.length} changed file(s)`,
      run: `${pull('zricethezav/gitleaks:latest')}; d=$(mktemp -d); for f in ${files.map(shq).join(' ')}; do [ -f "$f" ] && mkdir -p "$d/$(dirname "$f")" && cp "$f" "$d/$f"; done; ` +
        `docker run --rm -v "$d:/scan" zricethezav/gitleaks:latest dir /scan --no-banner --redact --exit-code 1 -v`,
    });
  }
  const code = files.filter((f) => CODE_EXT.test(f) && !/(^|\/)(package-lock|pnpm-lock|yarn)\b/.test(f));
  if (on('semgrep') && code.length) {
    out.push({
      name: 'semgrep', label: `semgrep p/default on ${code.length} changed file(s)`,
      run: `${pull('semgrep/semgrep')}; docker run --rm -v "$PWD:/src" -w /src semgrep/semgrep semgrep scan --config p/default --metrics=off --error --quiet --disable-version-check ${code.map(shq).join(' ')}`,
    });
  }
  return out;
}

// Removes anything secret-looking before running PR code.
export function scrubEnv(env) {
  const out = { CI: 'true' };
  for (const [k, v] of Object.entries(env)) {
    if (/TOKEN|SECRET|KEY|PASSWORD|^ACTIONS_|^GITHUB_TOKEN$/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export function runCommand(cmd, cwd, { timeoutMs, maxOutput, env }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn('bash', ['-c', cmd], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    const onData = (d) => {
      buf += d;
      if (buf.length > 2_000_000) buf = buf.slice(0, 100_000) + '\n…\n' + buf.slice(-1_000_000);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }, timeoutMs);
    const finish = (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, timedOut, durationMs: Date.now() - started, output: clip(stripAnsi(buf), maxOutput) });
    };
    child.on('error', (e) => { buf += String(e); finish(127); });
    child.on('close', (code) => finish(timedOut ? 124 : code ?? 1));
  });
}

// Keeps the head and the tail; failures usually show at the end, lint lists at the start.
export function clip(s, max) {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.3);
  return `${s.slice(0, head)}\n…(${s.length - max} chars omitted)…\n${s.slice(-(max - head))}`;
}

function stripAnsi(s) {
  return s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
}

// Checks output comes from a job that ran untrusted code: validate shape and size.
export function parseChecksFile(text) {
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  if (!data || !Array.isArray(data.results)) return null;
  return {
    source: String(data.source || 'unknown').slice(0, 20),
    results: data.results.slice(0, 30).map((r) => ({
      phase: ['setup', 'tool'].includes(r.phase) ? r.phase : 'check',
      name: String(r.name ?? '').slice(0, 60),
      run: String(r.run ?? '').slice(0, 300),
      exitCode: Number.isInteger(r.exitCode) ? r.exitCode : null,
      skipped: !!r.skipped,
      timedOut: !!r.timedOut,
      durationMs: Number(r.durationMs) || 0,
      output: String(r.output ?? '').slice(0, 15_000),
    })),
  };
}
