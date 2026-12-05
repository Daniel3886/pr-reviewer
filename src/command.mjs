// Parses PR comment commands.
//   /review                         review (incremental when a previous review exists)
//   /review full                    review the whole PR again
//   /review model=opus check auth   pick a model, add focus text
//   /review pause | resume | help   control automatic reviews
//   /review resolve                 resolve all of the bot's open threads
// Returns null when the comment is not a command.

const SUBCOMMANDS = new Set(['pause', 'resume', 'help', 'resolve']);

export function parseCommand(body, trigger = '/review') {
  if (typeof body !== 'string') return null;
  const re = new RegExp(`^\\s*${escapeRe(trigger)}(?:[ \\t]+|$)(.*)$`, 'm');
  const m = body.match(re);
  if (!m) return null;

  const tokens = (m[1] || '').trim().split(/\s+/).filter(Boolean);
  if (tokens.length && SUBCOMMANDS.has(tokens[0].toLowerCase())) {
    return { command: tokens[0].toLowerCase(), model: null, full: false, focus: null };
  }
  let model = null;
  let full = false;
  while (tokens.length) {
    const t = tokens[0];
    if (/^model=\S+$/.test(t)) model = t.slice(6);
    else if (t.toLowerCase() === 'full') full = true;
    else break;
    tokens.shift();
  }
  return { command: 'review', model, full, focus: tokens.join(' ') || null };
}

// /fix [model=<name>] [finding ids…]
export function parseFix(body) {
  if (typeof body !== 'string') return null;
  const m = body.match(/^\s*\/fix(?:[ \t]+|$)(.*)$/m);
  if (!m) return null;
  const model = m[1].match(/\bmodel=(\S+)/)?.[1] || null;
  return { model, ids: [...m[1].matchAll(/\bf[0-9a-f]{8}\b/g)].map((x) => x[0]) };
}

// /learn <rule>
export function parseLearn(body) {
  if (typeof body !== 'string') return null;
  const m = body.match(/^\s*\/learn(?:[ \t]+|$)([\s\S]*)$/m);
  return m ? { rule: m[1].trim() } : null;
}

// /ask [model=<name>] <question>
export function parseAsk(body) {
  if (typeof body !== 'string') return null;
  const m = body.match(/^\s*\/ask(?:[ \t]+|$)([\s\S]*)$/m);
  if (!m) return null;
  let text = m[1].trim();
  let model = null;
  const mm = text.match(/^model=(\S+)\s*/);
  if (mm) { model = mm[1]; text = text.slice(mm[0].length); }
  return { model, question: text.trim() };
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
  if (CLAUDE_ALIASES[lower]) return { backend: 'claude', model: CLAUDE_ALIASES[lower], label: name };
  if (lower.startsWith('claude-')) return { backend: 'claude', model: current, label: name };
  if (lower.startsWith('openrouter:')) return { backend: 'openrouter', model: current.slice('openrouter:'.length), label: name };
  if (/^[\w.-]+\/[\w.:-]+$/.test(current)) return { backend: 'openrouter', model: current, label: name };
  const known = [...Object.keys(CLAUDE_ALIASES), ...Object.keys(aliases)].join(', ');
  throw new Error(
    `Unknown model \`${name}\`. Use one of: ${known}, a claude-* model id, ` +
    'or an OpenRouter slug like `vendor/model-name`.'
  );
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
