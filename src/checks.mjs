// Runs the repo's tests / linters / type checks on the PR head and records the
// results for the reviewer. This executes PR code, so in GitHub Actions it runs
// in a separate job that has no secrets and a read-only token.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { findFiles, packTools } from './packs.mjs';

const NO_TEST = /no test specified/;

// packs: pack names for this run; their tools are appended even when the
// project's own checks are configured by hand (but not when checks are off).
export function planChecks(dir, checksConfig, packs = []) {
  if (checksConfig === false) return { source: 'disabled', setup: [], commands: [] };
  const timeoutMinutes = checksConfig?.timeout_minutes ?? 10;
  const tools = packTools(packs, dir);
  if (checksConfig && typeof checksConfig === 'object' && Array.isArray(checksConfig.commands)) {
    return {
      source: 'config',
      setup: (checksConfig.setup || []).map(String),
      commands: [
        ...checksConfig.commands.filter((c) => c?.run).map((c, i) => ({
          name: String(c.name || `check ${i + 1}`),
          run: String(c.run),
          ...(c.junit ? { junit: true } : {}),
        })),
        ...tools,
      ],
      timeoutMinutes,
    };
  }
  const auto = detectChecks(dir);
  return { source: 'auto', setup: auto.setup, commands: [...auto.commands, ...tools], timeoutMinutes };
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

  // JVM. `verify` / `check` also run Checkstyle, SpotBugs, PMD, JaCoCo rules etc. when the build binds them.
  // `junit: true` makes the runner read the JUnit XML reports the build writes.
  if (has('pom.xml')) {
    const mvn = has('mvnw') ? 'bash ./mvnw' : 'mvn';
    commands.push({ name: 'maven verify', run: `${javaHome(javaVersion(read('pom.xml')))}${mvn} -B -ntp -Dstyle.color=never verify`, junit: true });
  } else if (['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].some(has)) {
    const gradle = has('gradlew') ? 'bash ./gradlew' : 'gradle';
    const build = read('build.gradle') + read('build.gradle.kts');
    commands.push({ name: 'gradle check', run: `${javaHome(javaVersion(build))}${gradle} check --no-daemon --console=plain`, junit: true });
  }

  if (has('go.mod')) {
    commands.push({ name: 'go vet', run: 'go vet ./...' });
    commands.push({ name: 'go test', run: 'go test ./...' });
  }

  if (has('Cargo.toml')) {
    commands.push({ name: 'clippy', run: 'cargo clippy --all-targets --quiet' });
    commands.push({ name: 'cargo test', run: 'cargo test --quiet' });
  }

  return { setup, commands };
}

// Reads the Java version a build asks for, so CI can pick the matching JDK.
export function javaVersion(buildFile) {
  const m = buildFile.match(/<(?:java\.version|maven\.compiler\.release|maven\.compiler\.target|release)>\s*(?:1\.)?(\d+)\s*</)
    || buildFile.match(/JavaLanguageVersion\.of\(\s*(\d+)\s*\)/)
    || buildFile.match(/(?:sourceCompatibility|targetCompatibility)\s*=\s*(?:JavaVersion\.VERSION_|['"]?)(?:1[._])?(\d+)/);
  return m ? Number(m[1]) : null;
}

// GitHub's Ubuntu runners preinstall several JDKs as JAVA_HOME_<v>_X64; on a Mac
// (local runs) /usr/libexec/java_home finds an installed one.
function javaHome(v) {
  if (!v) return '';
  return `if [ -n "\${JAVA_HOME_${v}_X64:-}" ]; then export JAVA_HOME="\$JAVA_HOME_${v}_X64"; ` +
    `elif [ -x /usr/libexec/java_home ] && jh="$(/usr/libexec/java_home -v ${v} 2>/dev/null)"; then export JAVA_HOME="$jh"; fi; `;
}

export async function runChecks(plan, dir, { maxOutput = 12_000, env = scrubEnv(process.env), log = () => {} } = {}) {
  const timeoutMs = (plan.timeoutMinutes ?? 10) * 60_000;
  const results = [];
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
    if (c.requires && !(await hasCommand(c.requires, env))) {
      results.push({ phase: 'check', name: c.name, run: c.run, pack: c.pack, skipped: true, exitCode: null, output: `Skipped: \`${c.requires}\` is not available.` });
      continue;
    }
    log(`check: ${c.name}: ${c.run}`);
    const started = Date.now();
    const r = { phase: 'check', name: c.name, run: c.run, ...(c.pack ? { pack: c.pack } : {}), ...(await runCommand(c.run, dir, { timeoutMs, maxOutput, env })) };
    if (c.junit) {
      const tests = collectJUnit(dir, started);
      if (tests) r.tests = tests;
    }
    results.push(r);
  }
  return { source: plan.source, results };
}

async function hasCommand(name, env) {
  const r = await runCommand(`command -v ${name} >/dev/null && ${name === 'docker' ? 'docker info >/dev/null 2>&1' : 'true'}`, '.', { timeoutMs: 20_000, maxOutput: 200, env });
  return r.exitCode === 0;
}

// ---------- JUnit XML (Maven Surefire/Failsafe, Gradle, and most other runners) ----------

const REPORT_DIR = /(?:^|\/)(?:surefire-reports|failsafe-reports|test-results)(?:\/|$)/;

// Sums every JUnit XML report written since `since` (ms) and lists the failed tests.
export function collectJUnit(dir, since = 0) {
  const files = findFiles(dir, (n) => n.startsWith('TEST-') && n.endsWith('.xml'), 8, ['node_modules', '.git', 'src'])
    .filter((f) => REPORT_DIR.test(f.slice(dir.length)) && statSync(f).mtimeMs >= since - 1000);
  if (!files.length) return null;
  const total = { tests: 0, failures: 0, errors: 0, skipped: 0, failed: [] };
  for (const f of files) {
    const r = parseJUnitXml(readFileSync(f, 'utf8'));
    total.tests += r.tests;
    total.failures += r.failures;
    total.errors += r.errors;
    total.skipped += r.skipped;
    total.failed.push(...r.failed);
  }
  total.failed = total.failed.slice(0, 20);
  return total;
}

export function parseJUnitXml(xml) {
  const out = { tests: 0, failures: 0, errors: 0, skipped: 0, failed: [] };
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    out.tests++;
    const attrs = m[1];
    const inner = m[2] || '';
    const bad = inner.match(/<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/);
    if (bad) {
      out[bad[1] === 'failure' ? 'failures' : 'errors']++;
      const detail = unxml(attr(bad[2], 'message') || (bad[3] || '').trim().split('\n')[0] || attr(bad[2], 'type') || '');
      out.failed.push({
        test: `${unxml(attr(attrs, 'classname') || '')}#${unxml(attr(attrs, 'name') || '')}`.slice(0, 200),
        kind: bad[1],
        message: detail.slice(0, 500),
      });
    } else if (/<skipped\b/.test(inner)) {
      out.skipped++;
    }
  }
  return out;
}

function attr(attrs, name) {
  const m = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? m[1] : null;
}

function unxml(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)).replace(/&amp;/g, '&');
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
      phase: r.phase === 'setup' ? 'setup' : 'check',
      name: String(r.name ?? '').slice(0, 60),
      run: String(r.run ?? '').slice(0, 300),
      exitCode: Number.isInteger(r.exitCode) ? r.exitCode : null,
      skipped: !!r.skipped,
      timedOut: !!r.timedOut,
      durationMs: Number(r.durationMs) || 0,
      output: String(r.output ?? '').slice(0, 15_000),
      ...(r.pack ? { pack: String(r.pack).slice(0, 20) } : {}),
      ...(r.tests && typeof r.tests === 'object' ? { tests: sanitizeTests(r.tests) } : {}),
    })),
  };
}

function sanitizeTests(t) {
  const n = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
  return {
    tests: n(t.tests), failures: n(t.failures), errors: n(t.errors), skipped: n(t.skipped),
    failed: (Array.isArray(t.failed) ? t.failed : []).slice(0, 20).map((f) => ({
      test: String(f?.test ?? '').slice(0, 200),
      kind: f?.kind === 'error' ? 'error' : 'failure',
      message: String(f?.message ?? '').slice(0, 500),
    })),
  };
}
