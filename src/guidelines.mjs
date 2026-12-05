// Collects CLAUDE.md / AGENTS.md style instruction files that apply to the
// changed files: the repo root plus every ancestor directory of a changed path.
// They are read from the BASE commit, so a PR cannot plant new rules.

export function candidatePaths(changedPaths, names) {
  const dirs = new Set(['']);
  for (const p of changedPaths) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  const out = [];
  for (const dir of [...dirs].sort(byDepth)) {
    for (const name of names) out.push(dir ? `${dir}/${name}` : name);
  }
  if (names.includes('CLAUDE.md')) out.splice(names.length, 0, '.claude/CLAUDE.md');
  return [...new Set(out)];
}

export async function loadGuidelines(gh, repo, baseSha, changedPaths, { names, budget }) {
  if (!names?.length) return [];
  let candidates = candidatePaths(changedPaths, names);

  // One tree call tells us which candidates exist; fall back to probing.
  try {
    const tree = await gh.getTree(repo, baseSha);
    if (!tree.truncated) {
      const existing = new Set(tree.tree.filter((t) => t.type === 'blob').map((t) => t.path));
      candidates = candidates.filter((c) => existing.has(c));
    } else {
      candidates = candidates.slice(0, 60);
    }
  } catch {
    candidates = candidates.slice(0, 60);
  }

  const fetched = await Promise.all(
    candidates.map(async (path) => ({ path, content: await gh.getFileAtRef(repo, path, baseSha).catch(() => null) }))
  );

  const out = [];
  let used = 0;
  for (const f of fetched) {
    if (!f.content?.trim()) continue;
    const room = budget - used;
    if (room <= 200) break;
    const content = f.content.length > room ? f.content.slice(0, room) + '\n…(truncated)' : f.content;
    used += content.length;
    out.push({ path: f.path, content });
  }
  return out;
}

function byDepth(a, b) {
  const da = a ? a.split('/').length : 0;
  const db = b ? b.split('/').length : 0;
  return da - db || a.localeCompare(b);
}
