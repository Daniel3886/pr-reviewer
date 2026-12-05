#!/usr/bin/env bash
# Enable the AI reviewer on a repo you own or administer.
#
#   ./scripts/install.sh owner/repo [action-repo]
#
# - Opens a PR on owner/repo that adds .github/workflows/ai-review.yml
# - Sets CLAUDE_CODE_OAUTH_TOKEN / OPENROUTER_API_KEY repo secrets from your
#   environment if they are set (nothing is printed or written to disk).
#
# action-repo defaults to <your-gh-login>/ai-pr-reviewer.
set -euo pipefail

TARGET="${1:?usage: install.sh owner/repo [action-repo]}"
ACTION_REPO="${2:-$(gh api user --jq .login)/ai-pr-reviewer}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
BRANCH="ai-review-setup"
PATH_IN_REPO=".github/workflows/ai-review.yml"

content="$(sed "s#__ACTION_REPO__#${ACTION_REPO}#" "$HERE/examples/ai-review.yml")"

default_branch="$(gh api "repos/$TARGET" --jq .default_branch)"
base_sha="$(gh api "repos/$TARGET/git/ref/heads/$default_branch" --jq .object.sha)"

if gh api "repos/$TARGET/contents/$PATH_IN_REPO?ref=$default_branch" >/dev/null 2>&1; then
  echo "$TARGET already has $PATH_IN_REPO on $default_branch; leaving it alone."
else
  gh api -X POST "repos/$TARGET/git/refs" -f ref="refs/heads/$BRANCH" -f sha="$base_sha" >/dev/null 2>&1 || true
  existing_sha="$(gh api "repos/$TARGET/contents/$PATH_IN_REPO?ref=$BRANCH" --jq .sha 2>/dev/null || true)"
  args=(-X PUT "repos/$TARGET/contents/$PATH_IN_REPO"
        -f message="Add AI PR review workflow"
        -f content="$(printf '%s\n' "$content" | base64 | tr -d '\n')"
        -f branch="$BRANCH")
  [[ -n "$existing_sha" ]] && args+=(-f sha="$existing_sha")
  gh api "${args[@]}" >/dev/null
  gh pr create -R "$TARGET" --base "$default_branch" --head "$BRANCH" \
    --title "Add AI PR review workflow" \
    --body "Adds \`/review\` PR comments powered by [$ACTION_REPO](https://github.com/$ACTION_REPO). Comment \`/review model=opus\` on any PR to run it." \
    || echo "(PR may already exist)"
fi

if [[ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]]; then
  gh secret set CLAUDE_CODE_OAUTH_TOKEN -R "$TARGET" --body "$CLAUDE_CODE_OAUTH_TOKEN"
else
  echo "CLAUDE_CODE_OAUTH_TOKEN not in env: run 'gh secret set CLAUDE_CODE_OAUTH_TOKEN -R $TARGET' (value from 'claude setup-token')."
fi
if [[ -n "${OPENROUTER_API_KEY:-}" ]]; then
  gh secret set OPENROUTER_API_KEY -R "$TARGET" --body "$OPENROUTER_API_KEY"
fi
echo "Done: $TARGET"
