// Parses a PR comment like:
//   /review
//   /review model=opus
//   /review model=opus +db +ci mode=mentor focus on the migration
// Leading options (any order): model=<name>, mode=<standard|mentor>, +<pack>.
// Everything after the options is free-text focus. Only the first line counts.
// Returns null when the comment is not a review command.

const COMMAND_RE = /^\s*\/review(?:\s+|$)(.*)$/m;

export const MODES = ['standard', 'mentor'];

export function parseCommand(body, trigger = '/review') {
  if (typeof body !== 'string') return null;
  const re = trigger === '/review'
    ? COMMAND_RE
    : new RegExp(`^\\s*${escapeRe(trigger)}(?:\\s+|$)(.*)$`, 'm');
  const m = body.match(re);
  if (!m) return null;

  let rest = (m[1] || '').trim();
  let model = null;
  let mode = null;
  const packs = [];
  for (;;) {
    const opt = rest.match(/^(?:(model|mode)=(\S+)|\+([\w-]+))(?:\s+|$)/);
    if (!opt) break;
    if (opt[1] === 'model') model = opt[2];
    else if (opt[1] === 'mode') mode = opt[2].toLowerCase();
    else if (!packs.includes(opt[3].toLowerCase())) packs.push(opt[3].toLowerCase());
    rest = rest.slice(opt[0].length);
  }
  return { model, mode, packs, focus: rest.trim() || null };
}

export function resolveMode(mode) {
  const m = (mode || 'standard').toLowerCase();
  if (!MODES.includes(m)) throw new Error(`Unknown mode \`${mode}\`. Use one of: ${MODES.join(', ')}.`);
  return m;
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
