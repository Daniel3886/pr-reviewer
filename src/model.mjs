import { execFileSync } from 'node:child_process';
import { runClaude } from './backends/claude.mjs';
import { runOpenRouter } from './backends/openrouter.mjs';

// One entry point for every model call (review, chat, fix).
// Claude models get agentic, tool-using runs inside repoDir; OpenRouter models
// get a single call, so callers must put everything they need in the prompt.
export async function runModel({ resolved, system, prompt, schema, repoDir, extraDir, maxTurns, env, write = false }) {
  if (resolved.backend === 'claude') {
    ensureClaude(env);
    return runClaude({ model: resolved.model, system, prompt, schema, repoDir, extraDir, maxTurns, env, write });
  }
  if (write) throw new Error('Editing code needs a Claude model (OpenRouter models cannot use tools here).');
  return runOpenRouter({ model: resolved.model, system, prompt, schema, apiKey: env.OPENROUTER_API_KEY });
}

export function ensureClaude(env) {
  try {
    execFileSync('claude', ['--version'], { stdio: 'ignore' });
  } catch {
    const version = env.CLAUDE_CODE_VERSION || 'latest';
    console.log(`Installing Claude Code (${version})…`);
    execFileSync('npm', ['install', '-g', `@anthropic-ai/claude-code@${version}`], { stdio: 'inherit' });
  }
  if (!env.CLAUDE_CODE_OAUTH_TOKEN && !env.ANTHROPIC_API_KEY && env.GITHUB_ACTIONS) {
    throw new Error('Claude models need the CLAUDE_CODE_OAUTH_TOKEN secret (run `claude setup-token`) or ANTHROPIC_API_KEY.');
  }
}
