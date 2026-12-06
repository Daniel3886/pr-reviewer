#!/usr/bin/env bash
# Enable the PR reviewer on a repo you own or administer.
#
#   ./scripts/install.sh owner/repo [action-repo[@ref]]
#
# - Opens a PR on owner/repo that adds .github/workflows/pr-review.yml
# - Sets the CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY and OPENROUTER_API_KEY
#   repo secrets from this shell's environment if they are set (nothing is
#   printed or written to disk). Export them in the same terminal first.
#
# action-repo defaults to Daniel3886/pr-reviewer at v1. Pass your own copy to run
# that instead: you/pr-reviewer uses its main branch, you/pr-reviewer@v2 a ref.
# Needs the GitHub CLI, logged in (gh auth login).
set -euo pipefail

TARGET="${1:?usage: install.sh owner/repo [action-repo[@ref]]}"
ACTION="${2:-Daniel3886/pr-reviewer}"
ACTION_REPO="${ACTION%@*}"
# The published action is pinned to v1; your own copy defaults to main, which it always has.
if [[ "$ACTION" == *@* ]]; then ACTION_REF="${ACTION##*@}"
elif [[ "$ACTION_REPO" == "Daniel3886/pr-reviewer" ]]; then ACTION_REF="v1"
else ACTION_REF="main"; fi
HERE="$(cd "$(dirname "$0")/.." && pwd)"
BRANCH="pr-review-setup"
PATH_IN_REPO=".github/workflows/pr-review.yml"

# The example uses Daniel3886/pr-reviewer@v1; older copies used __ACTION_REPO__@main.
content="$(sed -e "s#Daniel3886/pr-reviewer\([^@]*\)@v1#${ACTION_REPO}\1@${ACTION_REF}#" \
               -e "s#__ACTION_REPO__\([^@]*\)@main#${ACTION_REPO}\1@${ACTION_REF}#" \
               "$HERE/examples/pr-review.yml")"

default_branch="$(gh api "repos/$TARGET" --jq .default_branch)"
base_sha="$(gh api "repos/$TARGET/git/ref/heads/$default_branch" --jq .object.sha)"

if gh api "repos/$TARGET/contents/$PATH_IN_REPO?ref=$default_branch" >/dev/null 2>&1; then
  echo "$TARGET already has $PATH_IN_REPO on $default_branch; leaving it alone."
else
  gh api -X POST "repos/$TARGET/git/refs" -f ref="refs/heads/$BRANCH" -f sha="$base_sha" >/dev/null 2>&1 || true
  existing_sha="$(gh api "repos/$TARGET/contents/$PATH_IN_REPO?ref=$BRANCH" --jq .sha 2>/dev/null || true)"
  args=(-X PUT "repos/$TARGET/contents/$PATH_IN_REPO"
        -f message="Add PR review workflow"
        -f content="$(printf '%s\n' "$content" | base64 | tr -d '\n')"
        -f branch="$BRANCH")
  [[ -n "$existing_sha" ]] && args+=(-f sha="$existing_sha")
  gh api "${args[@]}" >/dev/null
  gh pr create -R "$TARGET" --base "$default_branch" --head "$BRANCH" \
    --title "Add PR review workflow" \
    --body "Adds automatic PR reviews and \`/review\` commands powered by [$ACTION_REPO](https://github.com/$ACTION_REPO) (\`$ACTION_REF\`). Comment \`/review help\` on any PR for the commands." \
    || echo "(PR may already exist)"
fi

# Secrets go to gh on stdin, so they never appear in the process list.
set_secret() {
  local name="$1"
  if [[ -n "${!name:-}" ]]; then
    if ! printf '%s' "${!name}" | gh secret set "$name" -R "$TARGET"; then
      echo "Failed to set the $name secret on $TARGET (you need admin access to the repo)." >&2
      exit 1
    fi
    return 0
  fi
  return 1
}

claude_ok=0
set_secret CLAUDE_CODE_OAUTH_TOKEN && claude_ok=1
set_secret ANTHROPIC_API_KEY && claude_ok=1
set_secret OPENROUTER_API_KEY || true

if [[ "$claude_ok" == 0 ]]; then
  cat <<EOF

Neither CLAUDE_CODE_OAUTH_TOKEN nor ANTHROPIC_API_KEY is set in this shell, so no
Claude secret was added. Claude models won't work until you add one:

  gh secret set CLAUDE_CODE_OAUTH_TOKEN -R $TARGET   # paste the token from 'claude setup-token'
  # or
  gh secret set ANTHROPIC_API_KEY -R $TARGET

(An export only reaches commands run in the same terminal session.)
EOF
fi
echo "Done: $TARGET. Check the secrets with: gh secret list -R $TARGET"
