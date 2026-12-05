// Runs the repo's tests / linters / type checks on the PR head and records the
// results for the reviewer. This executes PR code, so in GitHub Actions it runs
// in a separate job that has no secrets and a read-only token.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const NO_TEST = /no test specified/;

export function planChecks(dir, checksConfig) {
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

  if (has('Cargo.toml')) {
    commands.push({ name: 'clippy', run: 'cargo clippy --all-targets --quiet' });
    commands.push({ name: 'cargo test', run: 'cargo test --quiet' });
  }

  return { setup, commands };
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
    log(`check: ${c.name}: ${c.run}`);
    results.push({ phase: 'check', name: c.name, run: c.run, ...(await runCommand(c.run, dir, { timeoutMs, maxOutput, env })) });
  }
  return { source: plan.source, results };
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
    })),
  };
}
