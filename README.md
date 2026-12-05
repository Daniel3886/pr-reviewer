# ai-pr-reviewer

On-demand pull request review in the style of CodeRabbit. You pick the model every time.

Comment on any PR:

```
/review                                   # default model from config (sonnet)
/review model=opus                        # Claude Opus, billed to your Claude subscription
/review model=haiku                       # quick, cheap pass
/review model=openai/gpt-5                # any OpenRouter model
/review model=opus focus on the auth flow # extra instructions for this run
```

The bot reacts 👀, reviews the PR, and posts one GitHub review with:
- a summary and severity counts
- inline comments on the changed lines, with one-click `suggestion` blocks where the fix is exact
- findings that fall outside the diff, listed in the summary

## How it works

| Model | Backend | Billing | What the model can see |
|---|---|---|---|
| `opus`, `sonnet`, `haiku`, `fable`, `claude-*` | Claude Code CLI, headless, on the runner | Your Pro/Max plan (`CLAUDE_CODE_OAUTH_TOKEN`) or `ANTHROPIC_API_KEY` | Agentic: reads the diff, then explores the whole repo (Read/Grep/Glob) for callers, tests and context |
| `vendor/model` (e.g. `google/gemini-2.5-pro`) | OpenRouter chat API | Your OpenRouter key | Single pass: the diff plus the full new contents of the changed files |

## Setup

1. **Publish this repo** to GitHub, e.g. `you/ai-pr-reviewer`. It can be private only if the repos using it are in the same account and you allow access under *Settings → Actions → General → Access*. A public repo is simpler.
2. **Get a Claude token:** run `claude setup-token` and copy the token it prints.
3. **Optional:** get an OpenRouter key from openrouter.ai for non-Claude models.
4. **Enable it on a repo:**
   ```bash
   export CLAUDE_CODE_OAUTH_TOKEN=...   # from step 2
   export OPENROUTER_API_KEY=...        # optional
   ./scripts/install.sh owner/repo you/ai-pr-reviewer
   ```
   This opens a PR that adds `.github/workflows/ai-review.yml` and sets the repo secrets. Merge it, then comment `/review` on any PR.

   To do it by hand instead, copy [`examples/ai-review.yml`](examples/ai-review.yml), replace `__ACTION_REPO__`, and add the secrets with `gh secret set`.

## Per-repo config (optional)

Add `.github/ai-review.json` to the repo's **default branch** ([example](examples/ai-review.json)):

```json
{
  "default_model": "sonnet",
  "models": { "deep": "opus", "gpt": "openai/gpt-5" },
  "ignore": ["docs/**", "**/*.generated.ts"],
  "instructions": "House rules the reviewer should apply.",
  "max_turns": 40
}
```

The config is read from the base branch, so a PR can't change its own review rules. Lockfiles, build output, minified files and images are always skipped.

## Try it locally (no posting)

```bash
node src/main.mjs local owner/repo#123 --model haiku           # dry run, prints the review
node src/main.mjs local https://github.com/o/r/pull/123 --model opus --post
```

This uses your `gh` login and your local `claude` login.

## Security model

- Only commenters who are `OWNER`, `MEMBER` or `COLLABORATOR` can trigger a review. Set this with `allowed_associations`.
- PR code is never executed. Claude Code runs with read-only tools (`Read`, `Grep`, `Glob`) only.
- `.claude/settings*.json` and `.mcp.json` from the PR are ignored (`--setting-sources user --strict-mcp-config`), so a PR cannot add hooks or MCP servers that would run with your token.
- The GitHub token is not passed to the model process. Secret values are redacted from the review text before it is posted.
- Checkout uses `persist-credentials: false`.
- PR content is still untrusted input to the model. A malicious PR can try to sway the review itself, so read reviews of untrusted PRs with that in mind.

## Development

```bash
npm test
```

No dependencies. Needs Node 20+.
