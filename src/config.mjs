export const CONFIG_PATH = '.github/pr-review.json';

export const DEFAULT_IGNORE = [
  '*.lock', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock', 'go.sum', 'poetry.lock',
  '*.min.js', '*.min.css', '*.map', '*.snap', 'dist/**', 'build/**', 'vendor/**', 'node_modules/**',
  '*.png', '*.jpg', '*.jpeg', '*.gif', '*.ico', '*.pdf', '*.woff', '*.woff2',
];

export const DEFAULTS = {
  default_model: 'sonnet',
  models: {},
  ignore: [],
  instructions: '',
  max_turns: 40,
  max_diff_chars: 300_000,
  max_context_chars: 200_000,
  // Agent instruction files read from the base branch, at the repo root and in
  // every directory that contains a changed file.
  guideline_files: ['CLAUDE.md', 'AGENTS.md'],
  max_guidelines_chars: 40_000,
  // true = auto-detect test/lint commands, false = off, or
  // { "setup": ["npm ci"], "commands": [{ "name": "tests", "run": "npm test" }], "timeout_minutes": 10 }
  checks: true,
  // Automatic reviews on pull_request events (opened, reopened, ready_for_review, synchronize).
  auto_review: {
    enabled: true,
    drafts: false,
    // Review only the commits pushed since the last review.
    incremental: true,
    // Glob patterns; empty means every base branch.
    base_branches: [],
    ignore_authors: ['dependabot[bot]', 'renovate[bot]'],
  },
  // Rules learned from feedback (/learn, or chat), applied to reviews and chat.
  learnings: { enabled: true, max_chars: 8000 },
  // Published as the "PR Reviewer" check run. Modes: off | warning | error.
  // warning failures give a neutral check, error failures a failing one.
  pre_merge_checks: {
    description: 'warning',
    linked_issues: 'off',
    // [{ "name": "No new TODOs", "instructions": "...", "mode": "error" }]
    custom: [],
    // Fail the check while findings of this severity or worse are open: none | critical | major | minor.
    block_on_severity: 'none',
  },
  // Linters and scanners run in the checks job on the PR's changed files (Docker images on the runner).
  tools: { hadolint: true, actionlint: true, shellcheck: true, gitleaks: true, semgrep: true },
  // /fix: let the bot commit fixes for its findings to same-repo PR branches.
  fix: { enabled: true },
  // Security architecture section in the walkthrough: auto (only when the PR touches a trust
  // boundary), always, or off.
  security_review: 'auto',
  // Sections of the sticky walkthrough comment.
  walkthrough: {
    changed_files: true,
    // Mermaid diagram of the main runtime flow. Off by default: opt in with true.
    sequence_diagram: false,
    effort: true,
    linked_issues: true,
    suggested_labels: true,
    auto_apply_labels: false,
  },
};

// Config always comes from the BASE branch, so a PR cannot change its own review rules.
export async function loadConfig(gh, repo, ref) {
  const raw = await gh.getFileAtRef(repo, CONFIG_PATH, ref);
  if (!raw) return { ...DEFAULTS };
  try {
    const user = JSON.parse(raw);
    return { ...DEFAULTS, ...user, walkthrough: { ...DEFAULTS.walkthrough, ...(user.walkthrough || {}) },
      auto_review: { ...DEFAULTS.auto_review, ...(user.auto_review || {}) },
      learnings: { ...DEFAULTS.learnings, ...(user.learnings || {}) },
      pre_merge_checks: { ...DEFAULTS.pre_merge_checks, ...(user.pre_merge_checks || {}) },
      tools: { ...DEFAULTS.tools, ...(user.tools || {}) },
    };
  } catch (e) {
    throw new Error(`Could not parse ${CONFIG_PATH}: ${e.message}`);
  }
}
