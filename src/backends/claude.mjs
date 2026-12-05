import { spawn } from 'node:child_process';

// Runs Claude Code headless.
// Auth: CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`, uses your Pro/Max plan)
// or ANTHROPIC_API_KEY. The GitHub token is never passed to this process.
// write=false: Read/Grep/Glob only. write=true adds Edit/Write (used by /fix); never Bash.
export async function runClaude({ model, system, prompt, schema, repoDir, extraDir, maxTurns = 40, env = process.env, write = false, claudeBin = 'claude' }) {
  const tools = write ? 'Read,Grep,Glob,Edit,Write' : 'Read,Grep,Glob';
  const args = [
    '-p',
    '--model', model,
    '--output-format', 'json',
    '--json-schema', JSON.stringify(schema),
    '--max-turns', String(maxTurns),
    '--append-system-prompt', system,
    '--tools', tools,
    '--allowedTools', tools,
    // Ignore .claude/settings*.json and .mcp.json from the PR so a PR cannot
    // register hooks or MCP servers that would run with your token.
    '--setting-sources', 'user',
    '--strict-mcp-config',
    '--no-session-persistence',
  ];
  if (write) args.push('--permission-mode', 'acceptEdits');
  if (extraDir) args.push('--add-dir', extraDir);

  const childEnv = {};
  for (const k of ['PATH', 'HOME', 'USER', 'TMPDIR', 'LANG', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
    if (env[k]) childEnv[k] = env[k];
  }

  const { code, stdout, stderr } = await run(claudeBin, args, { cwd: repoDir, env: childEnv, input: prompt });
  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    throw new Error(`Claude Code exited with ${code} and no JSON output.\n${tail(stderr || stdout)}`);
  }
  if (result.is_error || !result.structured_output) {
    throw new Error(
      `Claude Code did not return a result (subtype: ${result.subtype}, reason: ${result.terminal_reason}).\n` +
      tail(String(result.result ?? stderr))
    );
  }
  return {
    output: result.structured_output,
    usage: { turns: result.num_turns, costUsd: result.total_cost_usd, durationMs: result.duration_ms },
  };
}

function run(cmd, args, { cwd, env, input }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

function tail(s, n = 2000) {
  return s.length > n ? '…' + s.slice(-n) : s;
}
