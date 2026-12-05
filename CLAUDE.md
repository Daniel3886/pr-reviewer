# pr-reviewer

GitHub Action that reviews pull requests with Claude (via Claude Code) or any OpenRouter model.

## Working on this repo

- Run tests with `npm test` (Node's built-in test runner, no dependencies).
- Every change goes through a PR into `main`; merge one PR at a time.
- PR titles use Conventional Commits, because they decide the release version
  (`.github/workflows/release.yml` runs on every merge):
  - `feat: ...` bumps the minor version
  - `fix:`, `docs:`, `ci:`, `chore:`, `refactor:`, `test:` bump the patch version
  - `feat!: ...` or `BREAKING CHANGE` in the description bumps the major version
- The first paragraph of the PR description becomes the release notes, so make it a
  short, plain summary of what changed for users of the action.
- Repos using the action can pin `@v1`; the workflow moves that tag on each release.
- Never @mention anyone: not in PR titles or descriptions, commit messages, release notes,
  tags or anything the bot posts. A bare `@word` notifies a real GitHub account, so write
  annotations, tags and package names in backticks (`@v1`, `@Transactional`). The bot's GitHub
  client and the release workflow both escape stray mentions as a safety net.
