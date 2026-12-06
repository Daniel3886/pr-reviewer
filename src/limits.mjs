// GitHub rejects comment, review and issue bodies over 65,536 characters (422).
// Everything the bot posts is cut to fit before it is sent.

export const GITHUB_BODY_LIMIT = 65_536;
// Room for the mention escaping applied after a body is built.
export const MAX_BODY_CHARS = 65_000;

const NOTE = "\n\n_…cut short: this comment hit GitHub's 65,536-character limit._";

// Start of the hidden `<!-- … -->` markers (and whitespace) at the very end of text.
// Scans backwards one comment at a time, so a marker at the top of the body is not
// mistaken for the start of one long trailing comment.
function trailingMarkersStart(text) {
  let start = text.length;
  for (;;) {
    let end = start;
    while (end > 0 && /\s/.test(text[end - 1])) end--;
    if (!text.endsWith('-->', end) || end < 7) break;
    const open = text.lastIndexOf('<!--', end - 3);
    if (open < 0) break;
    start = open;
    while (start > 0 && /\s/.test(text[start - 1])) start--;
  }
  return start;
}

// The closing lines a cut-off piece of Markdown needs: an open code fence, then
// any <details> blocks left open.
function closers(text) {
  let fence = null;
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (!m) continue;
    if (!fence) fence = m[1];
    else if (m[1][0] === fence[0] && m[1].length >= fence.length && !line.trim().slice(m[1].length).trim()) fence = null;
  }
  const open = (text.match(/<details\b/gi) || []).length - (text.match(/<\/details>/gi) || []).length;
  return (fence ? `\n${fence}` : '') + '\n</details>'.repeat(Math.max(0, open));
}

// Shortens text to at most `max` characters. Hidden markers at the end
// (`<!-- prr:… -->`, the state block) are kept, the cut lands on a line break,
// and an unclosed code fence or <details> block is closed.
export function fitBody(text, max = MAX_BODY_CHARS) {
  if (typeof text !== 'string' || text.length <= max) return text;
  const at = trailingMarkersStart(text);
  const tail = text.length - at < max / 2 ? text.slice(at) : '';
  const head = tail ? text.slice(0, at) : text;
  let room = max - tail.length - NOTE.length;
  for (let i = 0; i < 5 && room > 0; i++) {
    let cut = head.slice(0, room);
    const nl = cut.lastIndexOf('\n');
    if (nl > room / 2) cut = cut.slice(0, nl);
    // One very long line: cut on whitespace so an escaped `@name` is never split in two.
    else if (cut.length === room && room < head.length) {
      const sp = cut.search(/\s\S*$/);
      if (sp > room / 2) cut = cut.slice(0, sp);
    }
    const out = `${cut}${closers(cut)}${NOTE}${tail}`;
    if (out.length <= max) return out;
    room -= out.length - max;
  }
  return `${NOTE.trim()}${tail}`.slice(0, max);
}

// Applies fitBody to every body GitHub limits in a request payload.
export function fitPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const out = { ...payload };
  if (typeof out.body === 'string') out.body = fitBody(out.body);
  if (Array.isArray(out.comments)) {
    out.comments = out.comments.map((c) => (typeof c?.body === 'string' ? { ...c, body: fitBody(c.body) } : c));
  }
  if (out.output && typeof out.output === 'object') {
    out.output = { ...out.output };
    for (const k of ['summary', 'text']) if (typeof out.output[k] === 'string') out.output[k] = fitBody(out.output[k]);
  }
  return out;
}
