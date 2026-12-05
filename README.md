# pr-reviewer

On-demand pull request review in the style of CodeRabbit. You pick the model every time.

Comment on any PR:

```
/review                                   # default model from config (sonnet)
/review model=opus                        # Claude Opus, billed to your Claude subscription
/review model=haiku                       # quick, cheap pass
/review model=openai/gpt-5                # any OpenRouter model
/review model=opus focus on the auth flow # extra instructions for this run
/review +db +ci                           # add review packs (extra checklists and tools)
/review model=opus +security mode=mentor  # mentor mode: concepts and interview questions
```

The bot reacts 👀, then posts one GitHub review with:
- a summary, severity counts, and a **Tests** assessment
- a **Checks** table: the repo's tests, linters and type checks, run on the PR head
- inline comments on changed lines, each tagged with a category (Bug, Security, Performance, Tests, Lint, Guidelines, Docs, Maintainability) and a one-click `suggestion` where the fix is exact
- findings that fall outside the diff, listed in the summary

## What the reviewer checks

| Area | How |
|---|---|
| Bugs, security, performance | Reads the diff, then explores the repo for callers and context |
| Tests | Looks for tests covering each changed behaviour and checks that the new tests actually assert it. Runs the test suite and works out which failures this PR causes and which were already there |
| Linters and type checks | Runs them on the PR head, then reports problems in the changed lines and groups repeats |
| `CLAUDE.md` / `AGENTS.md` | Loads these files from the base branch, at the repo root and in every directory with a changed file. Flags code that breaks a rule, quoting the rule. Also flags PRs that leave one of these files stale |

## Review packs

Add any of these to the command (`/review +db +docker`), or turn them on for every run with `"packs"` in the config. Each pack adds a checklist to the prompt. Some also run a tool in the checks job, only when the files it inspects exist, inside a container with no network.

| Pack | Checks | Tool |
|---|---|---|
| `+db` | Edited applied migrations, data loss (deleting instead of backfilling), NOT NULL on populated tables, locking, expand/contract, entity vs schema, N+1, transactions | none |
| `+ci` | Actions pinned to a SHA, least-privilege `permissions:`, `pull_request_target`, script injection, persisted credentials | actionlint |
| `+docker` | Multi-stage, non-root, pinned base, layer caching, `.dockerignore`, secrets in layers, healthcheck, JVM container memory | hadolint |
| `+security` | Injection, authn/authz, input validation, hard-coded secrets, Spring Actuator/CSRF/CORS, risky dependencies, exposed network services | gitleaks |
| `+prod` | Config per environment, timeouts and retries, graceful shutdown, logging and health, backups, least privilege, fail-fast startup | none |

Pack tools run with Docker, which GitHub's Ubuntu runners have. Locally they are skipped when Docker is not running.

## Mentor mode

`/review mode=mentor` (or `"mode": "mentor"` in the config) applies the same bar for findings, but each finding also names the **concept**, explains **why it matters in production**, and gives an **interview question**. The summary gains an *Interview prep* section: questions about the design decisions in the PR, with model answers folded away so you can try first.

## How it runs

A run is three jobs:

```
gate ──▶ checks ──▶ review
 👀       runs PR code      calls the model,
          no secrets,       posts the review
          read-only token
```

- **checks** auto-detects commands for npm, pnpm, yarn, bun, Python (ruff, pytest), Go, Rust, Maven (`mvn verify`, using `mvnw` if present) and Gradle (`gradle check`). For Java it picks the JDK version the build asks for and reads the JUnit XML reports, so the review lists exactly which tests failed. You can override them in the config. This job runs the PR's own code, so it gets no secrets and only a read-only token.
- **review** receives the check results as an artifact and runs the model you chose:

| Model | Backend | Billing | What the model can see |
|---|---|---|---|
| `opus`, `sonnet`, `haiku`, `fable`, `claude-*` | Claude Code CLI, headless | Your Pro/Max plan (`CLAUDE_CODE_OAUTH_TOKEN`) or `ANTHROPIC_API_KEY` | Agentic: the diff, check results and guidelines, plus read-only access to the whole repo |
| `vendor/model` (e.g. `google/gemini-2.5-pro`) | OpenRouter chat API | Your OpenRouter key | Single pass: the diff, the changed files, check results and guidelines |

## Setup

1. **Publish this repo** to GitHub, e.g. `you/pr-reviewer`. A public repo is simplest. A private one only works for repos in the same account, after you allow it under *Settings → Actions → General → Access*.
2. **Get a Claude token:** run `claude setup-token` and copy the token it prints.
3. **Optional:** get an OpenRouter key for non-Claude models.
4. **Enable it on a repo:**
   ```bash
   export CLAUDE_CODE_OAUTH_TOKEN=...   # from step 2
   export OPENROUTER_API_KEY=...        # optional
   ./scripts/install.sh owner/repo you/pr-reviewer
   ```
   This opens a PR that adds `.github/workflows/pr-review.yml` and sets the repo secrets. Merge it, then comment `/review` on any PR.

   To set it up by hand instead, copy [`examples/pr-review.yml`](examples/pr-review.yml), replace `__ACTION_REPO__`, and add the secrets with `gh secret set`.

## Per-repo config (optional)

Add `.github/pr-review.json` on the repo's **default branch** ([full example](examples/pr-review.json)):

```json
{
  "default_model": "sonnet",
  "models": { "deep": "opus", "gpt": "openai/gpt-5" },
  "ignore": ["docs/**"],
  "instructions": "House rules the reviewer should apply.",
  "guideline_files": ["CLAUDE.md", "AGENTS.md"],
  "checks": {
    "setup": ["npm ci"],
    "commands": [
      { "name": "lint", "run": "npm run lint" },
      { "name": "tests", "run": "npm test" }
    ],
    "timeout_minutes": 10
  }
}
```

- `checks`: `true` (the default) auto-detects commands, `false` turns checks off, and an object sets the exact commands.
- `guideline_files`: which agent instruction files to load. `[]` turns this off.
- Config and guideline files are read from the **base** branch, so a PR can't change its own review rules.
- Lockfiles, build output, minified files and images are always skipped.

## Try it locally

```bash
node src/main.mjs local owner/repo#123 --model haiku                 # dry run, prints the review
node src/main.mjs local owner/repo#123 --model haiku --run-checks    # also runs tests/linters
node src/main.mjs local owner/repo#123 --packs db,ci --mode mentor --run-checks
node src/main.mjs local https://github.com/o/r/pull/123 --model opus --post
```

This uses your `gh` login and your local `claude` login. `--run-checks` runs the PR's code on your machine (in a temp clone, with secret-looking env vars removed), so use it only on PRs you trust.

## Security model

- Only commenters who are `OWNER`, `MEMBER` or `COLLABORATOR` can trigger a review. Set this with `allowed_associations` on the gate action.
- PR code runs **only** in the `checks` job. That job has no secrets and a read-only token, and the environment of the command step is scrubbed. Its output reaches the review job only as size-limited data.
- In the review job, Claude Code has read-only tools only (`Read`, `Grep`, `Glob`). The PR's `.claude/settings*.json`, `.mcp.json` and auto-loaded `CLAUDE.md` are ignored (`--setting-sources user --strict-mcp-config`). The base-branch copies of the guideline files are passed in explicitly instead.
- The GitHub token is not passed to the model process. Secret values are redacted from the review text before it is posted.
- PR content is still untrusted input to the model. A malicious PR can try to sway the review itself, so read reviews of untrusted PRs with that in mind.

## Development

```bash
npm test
```

No dependencies. Needs Node 20+.
