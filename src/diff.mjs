// Unified-diff helpers: which lines can carry an inline review comment,
// and filtering of ignored paths.

export function parseDiff(diffText) {
  const files = [];
  let file = null;
  let newLine = 0;
  let inHunk = false;

  for (const raw of diffText.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const m = raw.match(/^diff --git a\/(.+?) b\/(.+)$/);
      file = { path: m ? m[2] : null, oldPath: m ? m[1] : null, deleted: false, lines: new Set(), added: new Set(), content: new Map(), chunks: [] };
      file.chunks.push(raw);
      files.push(file);
      inHunk = false;
      continue;
    }
    if (!file) continue;
    file.chunks.push(raw);

    if (!inHunk) {
      if (raw.startsWith('+++ ')) {
        const p = raw.slice(4);
        if (p === '/dev/null') file.deleted = true;
        else file.path = p.replace(/^b\//, '');
      }
      if (raw.startsWith('@@')) {
        // fall through to hunk handling below
      } else {
        continue;
      }
    }

    if (raw.startsWith('@@')) {
      const m = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      newLine = m ? Number(m[1]) : 0;
      inHunk = true;
      continue;
    }
    if (raw.startsWith('+')) {
      file.lines.add(newLine);
      file.added.add(newLine);
      file.content.set(newLine, raw.slice(1));
      newLine++;
    } else if (raw.startsWith(' ')) {
      file.lines.add(newLine);
      file.content.set(newLine, raw.slice(1));
      newLine++;
    } else if (raw.startsWith('-') || raw.startsWith('\\')) {
      // removed line or "\ No newline at end of file": no new-side line number
    } else if (raw === '') {
      // trailing empty line from split
    } else {
      inHunk = false;
    }
  }

  for (const f of files) f.text = f.chunks.join('\n');
  return files;
}

export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else { re += '.*'; }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  // A pattern without a slash matches the basename anywhere (like .gitignore).
  return glob.includes('/') ? new RegExp(`^${re}$`) : new RegExp(`(?:^|/)${re}$`);
}

export function isIgnored(path, patterns) {
  return patterns.some((p) => globToRegExp(p).test(path));
}

// Returns { kept, ignored, text } where text is the diff of kept files only.
export function filterDiff(files, patterns) {
  const kept = [];
  const ignored = [];
  for (const f of files) (f.path && isIgnored(f.path, patterns) ? ignored : kept).push(f);
  return { kept, ignored, text: kept.map((f) => f.text).join('\n') };
}

// A finding can be placed inline only when its line (and start_line) are
// on the new side of a hunk in that file.
// The new-side text of lines start..end, or null if any line is not in the diff.
export function linesText(files, path, start, end) {
  const f = files.find((x) => x.path === path);
  if (!f) return null;
  const out = [];
  for (let n = start; n <= end; n++) {
    if (!f.content.has(n)) return null;
    out.push(f.content.get(n));
  }
  return out.join('\n');
}

// True when the line range touches at least one line ADDED in this diff
// (context lines around a change do not count as changed).
export function touchesAdded(files, path, line, startLine) {
  const f = files.find((x) => x.path === path && !x.deleted);
  if (!f || !Number.isInteger(line)) return false;
  for (let n = Number.isInteger(startLine) ? startLine : line; n <= line; n++) if (f.added.has(n)) return true;
  return false;
}

export function canComment(files, path, line, startLine) {
  const f = files.find((x) => x.path === path && !x.deleted);
  if (!f || !Number.isInteger(line) || !f.lines.has(line)) return false;
  if (startLine == null) return true;
  if (!Number.isInteger(startLine) || startLine > line) return false;
  for (let n = startLine; n <= line; n++) if (!f.lines.has(n)) return false;
  return true;
}

// The diff as the model sees it: per-file headers, and every hunk line prefixed
// with its line number in the NEW file (blank for removed lines), so the model
// cites real file line numbers instead of positions inside the diff text.
export function annotateDiff(files) {
  const out = [];
  for (const f of files) {
    const head = f.deleted ? `## File: ${f.oldPath} (deleted)` : f.oldPath && f.oldPath !== f.path ? `## File: ${f.path} (renamed from ${f.oldPath})` : `## File: ${f.path}`;
    out.push(head);
    let n = 0;
    let inHunk = false;
    for (const raw of f.chunks) {
      if (raw.startsWith('@@')) {
        const m = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        n = m ? Number(m[1]) : 0;
        inHunk = true;
        out.push(raw);
        continue;
      }
      if (!inHunk) continue;
      if (raw.startsWith('+') || raw.startsWith(' ')) {
        out.push(`${String(n).padStart(5)} ${raw}`);
        n++;
      } else if (raw.startsWith('-')) {
        out.push(`${' '.repeat(5)} ${raw}`);
      } else if (raw.startsWith('\\')) {
        out.push(`${' '.repeat(5)} ${raw}`);
      } else if (raw === '') {
        // split artefact
      } else {
        inHunk = false;
      }
    }
    out.push('');
  }
  return out.join('\n');
}

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// Moves a finding onto the line whose text the model quoted in anchor_text,
// when its line number is wrong (outside the diff, or a different line).
export function relocate(files, f) {
  const file = files.find((x) => x.path === f.path && !x.deleted);
  const target = norm(f.anchor_text);
  if (!file || target.length < 3) return f;
  const atLine = file.content.get(f.line);
  if (atLine != null && norm(atLine) === target) return f;
  let hits = [...file.content.entries()].filter(([, t]) => norm(t) === target).map(([n]) => n);
  if (!hits.length && target.length >= 8) hits = [...file.content.entries()].filter(([, t]) => norm(t).includes(target)).map(([n]) => n);
  if (!hits.length) return f;
  const line = hits.reduce((best, n) => (Math.abs(n - f.line) < Math.abs(best - f.line) ? n : best), hits[0]);
  const moved = { ...f, line, relocatedFrom: f.line };
  if (Number.isInteger(f.start_line)) {
    const start = f.start_line + (line - f.line);
    moved.start_line = start < line && canComment(files, f.path, line, start) ? start : undefined;
  }
  return moved;
}
