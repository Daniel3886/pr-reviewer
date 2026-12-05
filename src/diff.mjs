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
