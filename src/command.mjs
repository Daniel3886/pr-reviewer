// Parses a PR comment like:
//   /review
//   /review model=opus
//   /review model=openai/gpt-5 focus on the auth changes
// Returns null when the comment is not a review command.

const COMMAND_RE = /^\s*\/review(?:\s+|$)(.*)$/m;

export function parseCommand(body, trigger = '/review') {
  if (typeof body !== 'string') return null;
  const re = trigger === '/review'
    ? COMMAND_RE
    : new RegExp(`^\\s*${escapeRe(trigger)}(?:\\s+|$)(.*)$`, 'm');
  const m = body.match(re);
  if (!m) return null;

  let rest = (m[1] || '').trim();
  let model = null;
  const modelMatch = rest.match(/^model=(\S+)\s*/);
  if (modelMatch) {
    model = modelMatch[1];
    rest = rest.slice(modelMatch[0].length);
  }
  return { model, focus: rest.trim() || null };
}

const CLAUDE_ALIASES = {
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
  fable: 'claude-fable-5-2',
};

// Resolves a user-facing model name into { backend, model, label }.
//   - config aliases are applied first (e.g. "gpt" -> "openrouter:openai/gpt-...")
//   - opus / sonnet / haiku / fable / claude-*  -> Claude Code (your subscription)
//   - "openrouter:<slug>" or any "<vendor>/<model>" slug -> OpenRouter
export function resolveModel(name, aliases = {}) {
  if (!name) throw new Error('No model given and no default_model configured.');
  const seen = new Set();
  let current = name.trim();
  while (aliases[current] && !seen.has(current)) {
    seen.add(current);
    current = String(aliases[current]).trim();
  }

  const lower = current.toLowerCase();
  if (lower.startsWith('claude:')) {
    const m = current.slice('claude:'.length);
    return { backend: 'claude', model: CLAUDE_ALIASES[m] || m, label: name };
  }
  if (CLAUDE_ALIASES[lower]) {
    return { backend: 'claude', model: CLAUDE_ALIASES[lower], label: name };
  }
  if (lower.startsWith('claude-')) {
    return { backend: 'claude', model: current, label: name };
  }
  if (lower.startsWith('openrouter:')) {
    return { backend: 'openrouter', model: current.slice('openrouter:'.length), label: name };
  }
  if (/^[\w.-]+\/[\w.:-]+$/.test(current)) {
    return { backend: 'openrouter', model: current, label: name };
  }
  const known = [...Object.keys(CLAUDE_ALIASES), ...Object.keys(aliases)].join(', ');
  throw new Error(
    `Unknown model \`${name}\`. Use one of: ${known}, a claude-* model id, ` +
    'or an OpenRouter slug like `vendor/model-name`.'
  );
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
