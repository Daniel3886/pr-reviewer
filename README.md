# pr-reviewer

Pull request review in the style of CodeRabbit. You pick the model.

![PR Reviewer on a pull request: the walkthrough, an inline finding with a suggested fix, a reply in the thread, and the thread closing after a fix is pushed](docs/demo.gif)

**Automatic:** every non-draft PR is reviewed when it opens, when it is marked ready for review, and on every push. After the first review, only the new commits are reviewed.

**On demand**, by commenting on the PR:

```
/review                                   # review new commits now (default model from config)
/review model=opus                        # Claude Opus, billed to your Claude subscription
/review model=haiku                       # quick, cheap pass
/review model=openai/gpt-5                # any OpenRouter model
/review model=opus focus on the auth flow # extra instructions for this run
/review full                              # review the whole PR again, not just new commits
/review pause                             # stop automatic reviews on this PR
/review resume                            # turn them back on
/review help                              # list commands
/review resolve                           # resolve all of the bot's open threads
/ask why is this cache keyed by user?     # ask about the PR
/learn Use Instant, never Date            # teach a convention (this PR now, every PR once committed)
/fix                                      # commit fixes for all open findings (/fix in a thread: just that one)
```

**Chat:** reply in any thread the bot started, for example "this can't be null, see init()". The bot re-reads the code and answers in the same thread. It withdraws the point if you're right and explains why if you're not. Starting a new review comment with `/ask` on any line works too.

The bot adds an eyes reaction to the trigger and posts two things:

1. **A walkthrough comment**, pinned to the top of the PR conversation. It is edited in place on every run rather than posted again. It shows:
   - a status line ("Review in progress", then "✅ Reviewed `abc1234`")
   - a summary and a **Changes** table that groups the files into cohorts
   - optionally, a Mermaid **sequence diagram** of the main runtime flow (off by default; set `walkthrough.sequence_diagram` to `true`)
   - an **estimated review effort** score from 1 to 5
   - whether each **linked issue** (`#123` in the description) is addressed
   - a **Tests** assessment and the **Checks** table (tests, linters, type checks)
   - suggested labels, picked from the repo's existing labels
2. **A review** with `Actionable comments posted: N`. Inline comments sit on the changed lines, each tagged with a category (Bug, Security, Performance, Tests, Lint, Guidelines, Docs, Maintainability). Where the fix is exact, the comment includes a one-click `suggestion`. Findings outside the diff are listed in the review body.

The walkthrough also stores the bot's memory for the PR as a hidden state block. The bot only trusts a walkthrough it wrote itself, so pasting the marker into a comment does nothing.

## Automatic and incremental reviews

- **Triggers:** `pull_request` events `opened`, `reopened`, `ready_for_review` and `synchronize`.
- **Who:** only PRs whose author is `OWNER`, `MEMBER` or `COLLABORATOR` (the gate's `allowed_associations`) are reviewed automatically. For anyone else, a maintainer comments `/review`.
- **Skipped:** drafts (unless `auto_review.drafts` is true), PRs from forks (their workflows get no secrets, so a maintainer comments `/review`), authors in `auto_review.ignore_authors` (Dependabot and Renovate by default), titles containing `[skip review]` or `[no review]`, commits already reviewed, and PRs paused with `/review pause`.
- **Incremental:** the walkthrough remembers the last reviewed commit. Later runs send the model only the diff since that commit and keep only findings that touch lines added in it, so old findings are not repeated. The summary and walkthrough still cover the whole PR. After a force-push that rewrites history, the next run reviews the whole PR. `/review full` does that on demand.

## No repeats, automatic resolving

Each finding gets a stable id, and the walkthrough remembers it along with its review thread. On every later run:

- Threads you resolved by hand close their findings.
- The model is shown the findings that are still open, and told not to report them again. As a backstop, a new finding in the same file, within 5 lines of an open one, with a similar title, is dropped.
- The model lists which open findings the new code fixes. The bot replies `✅ Addressed in abc1234: …` in each of those threads and resolves it.
- The walkthrough shows `Open across all runs: N · ✅ M resolved`.

In chat, if the bot re-checks the code and agrees the point is fixed or wrong, it resolves the thread itself. A developer simply disagreeing isn't enough. `/review resolve` closes every open thread the bot started.

GitHub only lets a token with `contents: write` resolve a thread, so the `threads` job in the [example workflow](examples/pr-review.yml) does the resolving for the review and chat jobs. A workflow copied before that job existed leaves those threads open even though the walkthrough counts them as resolved. Copy the example again to fix it.

If the bot notices a new problem while answering in chat, it tracks it as a finding rather than leaving it in the reply text. See [New problems found in chat](#new-problems-found-in-chat).

## Pre-merge checks

Every review publishes a GitHub check named **PR Reviewer**. In branch protection, make it required to block merging. The model evaluates each check against the whole PR, and the results are shown in the walkthrough and in the check run.

```json
"pre_merge_checks": {
  "description": "warning",
  "linked_issues": "off",
  "custom": [
    { "name": "No new TODOs", "instructions": "The PR adds no TODO or FIXME comments.", "mode": "error" },
    { "name": "Migrations are reversible", "instructions": "Every new Flyway migration can be rolled back without data loss.", "mode": "warning" }
  ],
  "block_on_severity": "major"
}
```

| Mode | When the check fails |
|---|---|
| `off` | Not evaluated |
| `warning` | ⚠️ in the walkthrough, and the check run is **neutral** (doesn't block) |
| `error` | ❌, and the check run **fails** |

`block_on_severity` (`none`, `critical`, `major` or `minor`) also fails the check while open findings of that severity or worse remain. Fixing them, or resolving their threads, clears the check on the next run.

## Security architecture review

Besides line-level findings, the model gives a design-level security view of the whole PR. It appears in the walkthrough as a collapsible **Security architecture risk: 🟠 High** section with:
- a summary of the trust boundaries the PR touches
- concerns, each marked _observed_ (seen in the code) or _inferred_ (reasoning about deployment or use)
- the blast radius
- concrete hardening steps

`"security_review"` controls it:

| Value | Behaviour |
|---|---|
| `auto` (default) | Shown only when the PR touches a trust boundary |
| `always` | Always shown |
| `off` | Never shown |

## Linters and scanners

The checks job runs these on the PR's **changed files only**, before installing dependencies:

| Tool | Runs on | Catches |
|---|---|---|
| hadolint | `Dockerfile`, `*.Dockerfile`, `Containerfile` | unpinned base images and packages, apt cache left behind, bad `ADD` usage |
| actionlint | `.github/workflows/*.yml` | workflow syntax errors and script injection through `${{ github.event… }}` |
| shellcheck | `*.sh`, `*.bash` | quoting bugs, `rm -rf $DIR/*` and similar |
| gitleaks | every changed file | committed secrets (redacted in the output) |
| semgrep (`p/default`) | changed code and config files | common security bugs (`eval`, injection, weak crypto, …) |

The tools run as Docker images on the runner. A tool that isn't available is shown as skipped, not failed. The model reports problems on changed lines (as Lint, or Security for gitleaks and semgrep), groups repeats and drops false positives. Turn tools off one by one with `"tools": { "semgrep": false }`.

## `/fix`

`/fix` in the PR conversation fixes every open finding. `/fix f1a2b3c4 f5d6e7f8` fixes only those finding ids, and `/fix` as a reply inside a finding's thread fixes just that one. Claude edits the PR branch, then the bot commits as `github-actions[bot]` and pushes. It then:

- replies `✅ Addressed in <sha>` in each fixed thread and resolves it
- posts a summary of what was fixed and what was skipped, with reasons (a wrong finding, or one that needs a human decision)

Limits and safety:
- **Tools:** Claude only has Read, Grep, Glob, Edit and Write, with no shell and no network. It can't run tests, so review the commit.
- **Git is out of reach:** `.git` is moved out of the working tree while Claude runs, so it can't plant hooks or change git config. Git then runs with hooks and fsmonitor disabled.
- **The push token** is never in Claude's environment.
- **Workflows:** changes under `.github/workflows/` are always dropped.
- **Same-repo PRs only.** The bot can't push to a fork.
- **CI:** GitHub doesn't start workflows for commits pushed by GitHub Actions. Push again to run CI, and comment `/review` to review the fix.
- **Turning it off:** set `"fix": { "enabled": false }`.

## Learnings

The bot remembers your team's conventions and applies them to later reviews and chat. It never opens an issue or pushes a commit for them:

- **`/learn <rule>`** in a PR comment: the bot replies with the rule, and it applies to the rest of that PR straight away.
- **From chat:** if your reply states a lasting convention ("we never use field injection here"), the bot adds the same note to its answer.
- **Keeping a rule:** each note gives the exact line to add to `.github/pr-review-learnings.md`. Once that file is on the base branch, its rules apply to every PR. Edit or delete lines there to change them. The file goes through normal review like any other change.
- **Where the PR's rules come from:** a hidden marker in the bot's own reply. Markers in anyone else's comments are ignored, and the bot strips markers from model-written text, so a PR can't plant one.
- **Upgrading:** older versions kept rules in a **PR Reviewer learnings** issue. An open one opened by the bot is still read, but nothing writes to it any more. Move its rules into the file, then close it and delete the `pr-reviewer-learnings` label.
- **In the review:** the model must not flag code that follows a learning, and flags changed code that breaks one under the Guidelines category. The walkthrough shows `Applied N learnings`.
- **Turning it off:** set `learnings.enabled` to `false`.

## Chat

| Where | Trigger | Reply |
|---|---|---|
| PR conversation | `/ask [model=<name>] <question>` | A PR comment quoting the question |
| Review thread started by the bot | Any reply | In the same thread |
| Any line in the diff | A new review comment starting with `/ask` | In that thread |

On PRs from forks, only `/ask` in the PR conversation works. GitHub gives workflows no secrets for review-comment events on fork PRs, so the bot ignores replies in its threads and `/ask` review comments there.

The model sees the thread, the diff hunk, the PR diff, its own earlier walkthrough summary and the findings that are still open. With Claude models it can also open any file in the repo. Chat uses `chat_model` from the config if set, otherwise `default_model`. Replies run in their own job, so they don't wait behind a running review.

### New problems found in chat

While re-reading the code to answer a reply or an `/ask` question, the bot sometimes spots a separate problem. It doesn't leave that only in the reply text, where nothing would count it. For each one (at most 3 per answer):

- It posts a new inline review comment on that line, marked *Raised while answering this discussion*, with a link back.
- The reply ends with `Tracked N new finding(s): …`, linking each new thread.
- The walkthrough's `Open across all runs` count goes up straight away, and a **Raised in discussion** list shows each one with its thread and status.
- From then on it's an ordinary finding: the next push can resolve it automatically, `/fix` can fix it, resolving its thread by hand closes it, and `block_on_severity` counts it. The **PR Reviewer** check picks it up on the next review, since the chat job can't publish checks.

Problems that repeat an open finding are dropped, the same way reviews drop them.

## What the reviewer checks

| Area | How |
|---|---|
| Bugs, security, performance | Reads the diff, then explores the repo for callers and context |
| Tests | Looks for tests covering each changed behaviour and checks that the new tests actually assert it. Runs the test suite and works out which failures this PR causes and which were already there |
| Linters and type checks | Runs them on the PR head, then reports problems in the changed lines and groups repeats |
| `CLAUDE.md` / `AGENTS.md` | Loads these files from the base branch, at the repo root and in every directory with a changed file. Flags code that breaks a rule, quoting the rule. Also flags PRs that leave one of these files stale |

## How it runs

A run is three jobs:

```
gate ──> checks ──> review
reacts    runs PR code      calls the model,
          no secrets,       posts the review
          read-only token
```

- **checks** auto-detects commands for npm, pnpm, yarn, bun, Python (ruff, pytest), Go, Rust, **Maven** (`mvn -B -ntp verify`) and **Gradle** (`gradle check`). For Java it uses `./mvnw` or `./gradlew` when present, otherwise `mvn` or `gradle` with the runner's JDK matching the project's Java version, and falls back to the official Maven or Gradle Docker image. Failing tests are summarised from the JUnit XML reports (test, message and first app stack frame), so the model gets them without reading the whole build log. You can override them in the config. This job runs the PR's own code, so it gets no secrets and only a read-only token.
- **review** receives the check results as an artifact and runs the model you chose:

| Model | Backend | Billing | What the model can see |
|---|---|---|---|
| `opus`, `sonnet`, `haiku`, `fable`, `claude-*` | Claude Code CLI, headless | Your Pro/Max plan (`CLAUDE_CODE_OAUTH_TOKEN`) or `ANTHROPIC_API_KEY` | Agentic: the diff, check results and guidelines, plus read-only access to the whole repo |
| `vendor/model` (e.g. `google/gemini-2.5-pro`) | OpenRouter chat API | Your OpenRouter key | Single pass: the diff, the changed files, check results and guidelines |

## Setup

You use the published action, `Daniel3886/pr-reviewer@v1`, straight from your workflow. There is nothing to host. The installer adds the workflow to your repo and stores your keys as repo secrets.

**Before you start**

- The GitHub CLI, logged in: `gh auth login`. You need admin rights on the repo you want reviewed, to set its secrets.
- For Claude models, one of:
  - a Claude Pro/Max plan and [Claude Code](https://docs.anthropic.com/en/docs/claude-code) installed, for `claude setup-token`, or
  - an Anthropic API key (pay per token).
- Optional: an [OpenRouter](https://openrouter.ai) key, for non-Claude models.

**Steps.** Run all of these in **one terminal window**:

1. Clone this repo, which has the installer and the example workflow:
   ```bash
   git clone https://github.com/Daniel3886/pr-reviewer.git
   cd pr-reviewer
   ```
2. Get a Claude token. This prints a long-lived token. Copy it:
   ```bash
   claude setup-token
   ```
3. Put your keys in this shell's environment. Use the OAuth token **or** an API key:
   ```bash
   export CLAUDE_CODE_OAUTH_TOKEN=...   # the token from step 2
   # or: export ANTHROPIC_API_KEY=sk-ant-...
   export OPENROUTER_API_KEY=...        # optional
   ```
   `export` only reaches commands started from the same terminal session. If you run the installer from another window, a new tab or a fresh shell, it can't see the token and won't set the secret.
4. Run the installer, with the repo you want reviewed:
   ```bash
   ./scripts/install.sh owner/repo
   ```
   It opens a PR on `owner/repo` that adds `.github/workflows/pr-review.yml`, and sets `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` and `OPENROUTER_API_KEY` as repo secrets for each one that is set in your shell. If no Claude secret was set, it says so and prints the command to add one.
5. Check that the secrets exist (values are never shown):
   ```bash
   gh secret list -R owner/repo
   ```
6. Merge the PR it opened. New PRs are reviewed automatically, and you can comment `/review` on any PR.

**Setting the secret by hand.** If you'd rather not export anything, `gh secret set` prompts for the value and stores it directly:

```bash
gh secret set CLAUDE_CODE_OAUTH_TOKEN -R owner/repo   # or ANTHROPIC_API_KEY
gh secret set OPENROUTER_API_KEY -R owner/repo        # optional
```

You can also skip the installer: copy [`examples/pr-review.yml`](examples/pr-review.yml) to `.github/workflows/pr-review.yml` in your repo and set the secrets as above. Only the secrets you set are used. The workflow passes both Claude secrets, and an empty one is ignored.

**Running your own copy (optional).** To pin to code you control, fork or copy this repo and point the workflow at it: `./scripts/install.sh owner/repo you/pr-reviewer` uses your copy's `main` branch, and `you/pr-reviewer@v2` uses a tag or branch you name. A private copy only works for repos in the same account, after you allow it under *Settings → Actions → General → Access*.

### Action inputs

The example workflow already wires these up. Change them only if you need to.

| Action | Input | Default | What it does |
|---|---|---|---|
| `pr-reviewer` | `claude_code_oauth_token` | | Token from `claude setup-token` (your Pro/Max plan) |
| `pr-reviewer` | `anthropic_api_key` | | Alternative to the OAuth token, billed per token |
| `pr-reviewer` | `openrouter_api_key` | | Needed only for non-Claude models |
| `pr-reviewer` | `github_token` | `github.token` | Token used to read the PR and post the review |
| `pr-reviewer` | `claude_code_version` | `latest` | npm version of `@anthropic-ai/claude-code` to install if it isn't already on the runner |
| `pr-reviewer/gate` | `trigger` | `/review` | Comment prefix for review commands. A custom value replaces `/review` in `/review`, `/review pause` and the rest. `/ask`, `/learn` and `/fix` keep their names. The bot's help text still shows `/review` |
| `pr-reviewer/gate` | `allowed_associations` | `OWNER,MEMBER,COLLABORATOR` | Who can run commands and whose PRs get automatic reviews |
| `pr-reviewer/gate` | `github_token` | `github.token` | Token used to read config and state, react, and edit the walkthrough |
| `pr-reviewer/checks` | `pr_number` | | The PR to run checks on |
| `pr-reviewer/checks` | `github_token` | `github.token` | Read-only token, used only before any PR code runs |

The rest of the inputs (`action`, `pr_number`, `model`, `focus`, `full`, `comment_id`, `review_comment_id`) carry the gate's outputs.

## Per-repo config (optional)

Add `.github/pr-review.json` on the repo's **default branch** ([full example](examples/pr-review.json)):

```json
{
  "default_model": "sonnet",
  "models": { "deep": "opus", "gpt": "openai/gpt-5" },
  "ignore": ["docs/**"],
  "instructions": "House rules the reviewer should apply.",
  "guideline_files": ["CLAUDE.md", "AGENTS.md"],
  "auto_review": { "enabled": true, "drafts": false, "incremental": true, "base_branches": [], "ignore_authors": ["dependabot[bot]"] },
  "walkthrough": { "changed_files": true, "sequence_diagram": false, "effort": true, "linked_issues": true, "suggested_labels": true, "auto_apply_labels": false },
  "pre_merge_checks": { "description": "warning", "block_on_severity": "major" },
  "security_review": "auto",
  "tools": { "semgrep": false },
  "learnings": { "enabled": true },
  "fix": { "enabled": true, "model": "opus" },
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

- Config and guideline files are read from the **base** branch, so a PR can't change its own review rules.
- Lockfiles, build output, minified files and images are always skipped.

Every key is optional:

| Key | Default | What it does |
|---|---|---|
| `default_model` | `"sonnet"` | Model for reviews when the comment doesn't name one |
| `chat_model` | `default_model` | Model for `/ask` and thread replies |
| `models` | `{}` | Aliases, e.g. `"deep": "opus"`, usable as `/review model=deep` |
| `ignore` | `[]` | Glob patterns of files to leave out of the review |
| `instructions` | `""` | House rules added to every review |
| `guideline_files` | `["CLAUDE.md", "AGENTS.md"]` | Agent instruction files to load. `[]` turns this off |
| `max_turns` | `40` | Most agent turns a Claude review may take. Chat uses at most 25, `/fix` at least 50 |
| `max_diff_chars` | `300000` | The diff is cut at this many characters |
| `max_context_chars` | `200000` | How much changed-file content OpenRouter models get |
| `max_guidelines_chars` | `40000` | Total size of the guideline files passed in |
| `checks` | `true` | `true` auto-detects commands, `false` turns checks off, an object sets the exact commands |
| `auto_review` | see above | `enabled`, `drafts`, `incremental`, `base_branches` (globs, empty means all), `ignore_authors` |
| `walkthrough` | see above | Sections: `changed_files` (the Changes table), `sequence_diagram`, `effort`, `linked_issues`, `suggested_labels`, and `auto_apply_labels` to apply the suggested labels |
| `pre_merge_checks` | see [Pre-merge checks](#pre-merge-checks) | `description`, `linked_issues`, `custom`, `block_on_severity` |
| `security_review` | `"auto"` | `auto`, `always` or `off` (see [Security architecture review](#security-architecture-review)) |
| `tools` | all `true` | Turn off `hadolint`, `actionlint`, `shellcheck`, `gitleaks` or `semgrep` one by one |
| `learnings` | `{ "enabled": true, "max_chars": 8000 }` | Learned rules, and how many characters of them each review gets |
| `fix` | `{ "enabled": true }` | `/fix`. `"model"` picks its model when the comment doesn't name one (otherwise `default_model`). Only `"enabled": false` turns it off |

## Try it locally

```bash
node src/main.mjs local owner/repo#123 --model haiku                 # dry run, prints the review
node src/main.mjs local owner/repo#123 --model haiku --run-checks    # also runs tests/linters
node src/main.mjs local https://github.com/o/r/pull/123 --model opus --post
```

This uses your `gh` login and your local `claude` login. `--run-checks` runs the PR's code on your machine (in a temp clone, with secret-looking env vars removed), so use it only on PRs you trust.

## Security model

- Only commenters who are `OWNER`, `MEMBER` or `COLLABORATOR` can run commands or chat, and only PRs by them are reviewed automatically. Set this with `allowed_associations` on the gate action.
- Two jobs hold `contents: write`. The `fix` job needs it to push; see [`/fix`](#fix) for how it is locked down. The `threads` job needs it because GitHub won't let a token without it resolve a review thread. That job runs no model and checks out no code, and it only resolves threads the bot started. The review and chat jobs hand it the threads they couldn't resolve.
- The gate job needs `pull-requests: write` to answer `/learn` and `/review help`, because GitHub won't let `issues: write` alone comment on a pull request.
- PR code runs **only** in the `checks` job. That job has no secrets and a read-only token, and the environment of the command step is scrubbed. Its output reaches the review job only as size-limited data.
- In the review job, Claude Code has read-only tools only (`Read`, `Grep`, `Glob`). The PR's `.claude/settings*.json`, `.mcp.json` and auto-loaded `CLAUDE.md` are ignored (`--setting-sources user --strict-mcp-config`). The base-branch copies of the guideline files are passed in explicitly instead.
- The GitHub token is not passed to the model process. Secret values are redacted from the review text before it is posted.
- PR content is still untrusted input to the model. A malicious PR can try to sway the review itself, so read reviews of untrusted PRs with that in mind.

## Development

```bash
npm test
```

No dependencies. Needs Node 20+.

The GIF at the top of this README is built from `docs/demo/demo.html`. After changing that page, run `./scripts/render-demo.sh` to rebuild `docs/demo.gif`. It needs Google Chrome and ffmpeg.

## Releases

Every PR merged into `main` publishes a release (`.github/workflows/release.yml`). The PR title picks the version bump: `feat:` is a minor release, `feat!:` or `BREAKING CHANGE` is a major one, and anything else is a patch. The first paragraph of the PR description becomes the release notes.

The major tag (`v1`) always points at the latest `v1.x.y`. The example workflow and the installer use `Daniel3886/pr-reviewer@v1` (and `/gate@v1`, `/checks@v1`), so you get fixes without picking up a future breaking release. Pin a full version such as `@v1.0.1` to stop updates altogether.
