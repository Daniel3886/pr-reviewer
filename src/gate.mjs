// Decides what a workflow run should do, from the GitHub event alone plus the
// base-branch config and the walkthrough state. Control commands (pause,
// resume, help) are handled here directly; they need no model.

import { isBotThreadRoot } from './chat.mjs';
import { parseAsk, parseCommand, parseFix, parseLearn } from './command.mjs';
import { addLearning } from './learnings.mjs';
import { loadConfig } from './config.mjs';
import { globToRegExp } from './diff.mjs';
import { embedState, findWalkthrough, statusBlock, upsertWalkthrough, withStatus, WALKTHROUGH_MARKER } from './state.mjs';
import { helpText } from './walkthrough.mjs';

const AUTO_EVENTS = new Set(['opened', 'reopened', 'ready_for_review', 'synchronize']);
const none = (reason) => ({ action: 'none', reason });

export async function decide({ eventName, event, repo, gh, allowed, trigger = '/review', botLogins }) {
  if (eventName === 'issue_comment') {
    if (event.action !== 'created' || !event.issue?.pull_request) return none('not a new comment on a pull request');
    if (event.comment.user?.type === 'Bot') return none('comment by a bot');
    const ask = parseAsk(event.comment.body);
    const learn = ask ? null : parseLearn(event.comment.body);
    const fix = ask || learn ? null : parseFix(event.comment.body);
    const cmd = ask || learn || fix ? null : parseCommand(event.comment.body, trigger);
    if (!ask && !learn && !fix && !cmd) return none('no command in the comment');
    if (!allowed.includes(event.comment.author_association)) {
      return none(`@${event.comment.user?.login} is ${event.comment.author_association}; only ${allowed.join(', ')} may run commands`);
    }
    if (fix) {
      return { action: 'fix', pr: event.issue.number, commentId: event.comment.id, model: fix.model, focus: fix.ids.join(' '), full: false };
    }
    if (learn) {
      if (!learn.rule) return none('/learn without a rule');
      return { action: 'learn', pr: event.issue.number, commentId: event.comment.id, focus: learn.rule, author: event.comment.user?.login };
    }
    if (ask) {
      if (!ask.question) return none('/ask without a question');
      return { action: 'ask', pr: event.issue.number, commentId: event.comment.id, model: ask.model, focus: ask.question, full: false };
    }
    return {
      action: cmd.command, pr: event.issue.number, commentId: event.comment.id,
      model: cmd.model, focus: cmd.focus, full: cmd.full,
    };
  }

  if (eventName === 'pull_request') {
    const pr = event.pull_request;
    if (!AUTO_EVENTS.has(event.action)) return none(`pull_request.${event.action} does not trigger reviews`);
    // Fork PRs get no secrets on pull_request events; a maintainer can still comment /review.
    if (pr.head.repo?.full_name !== repo) return none('PR from a fork: comment /review to review it');
    if (!allowed.includes(pr.author_association)) return none(`PR author is ${pr.author_association}`);
    if (/\[(skip review|no review)\]/i.test(pr.title)) return none('title asks to skip review');

    const { auto_review: auto } = await loadConfig(gh, repo, pr.base.sha);
    if (!auto.enabled) return none('auto_review.enabled is false');
    if (pr.draft && !auto.drafts) return none('draft PR (set auto_review.drafts to review drafts)');
    if (auto.ignore_authors.includes(pr.user?.login)) return none(`author ${pr.user?.login} is ignored`);
    if (auto.base_branches.length && !auto.base_branches.some((b) => globToRegExp(b).test(pr.base.ref))) {
      return none(`base branch ${pr.base.ref} is not in auto_review.base_branches`);
    }
    const { state } = await findWalkthrough(gh, repo, pr.number, botLogins);
    if (state.paused) return none('automatic reviews are paused on this PR');
    if (state.reviewedSha === pr.head.sha) return none('this commit was already reviewed');
    return { action: 'review', pr: pr.number, auto: true };
  }

  if (eventName === 'pull_request_review_comment') {
    const c = event.comment;
    if (event.action !== 'created') return none('not a new review comment');
    if (c.user?.type === 'Bot') return none('comment by a bot');
    if (event.pull_request.head.repo?.full_name !== repo) return none('PR from a fork: review-comment events get no secrets');
    if (!allowed.includes(c.author_association)) return none(`@${c.user?.login} is ${c.author_association}`);
    const ask = parseAsk(c.body);
    // GitHub sets in_reply_to_id to the thread's first comment.
    const root = c.in_reply_to_id ? await gh.getReviewComment(repo, c.in_reply_to_id).catch(() => null) : null;
    const fix = parseFix(c.body);
    if (fix && isBotThreadRoot(root, botLogins)) {
      // /fix inside a finding's thread fixes just that finding.
      const id = root.body.match(/<!-- prr:(f[0-9a-f]{8}) -->/)?.[1];
      return { action: 'fix', pr: event.pull_request.number, reviewCommentId: c.id, model: fix.model, focus: id || '' };
    }
    if (!ask && !isBotThreadRoot(root, botLogins)) return none('not a reply in a PR Reviewer thread, and no /ask');
    return { action: 'chat', pr: event.pull_request.number, reviewCommentId: c.id, model: ask?.model || null };
  }

  return none(`event ${eventName} is not handled`);
}

export async function handleControl({ action, gh, repo, number, commentId, botLogins, text, author }) {
  if (action === 'learn') {
    const { added, issue } = await addLearning(gh, repo, botLogins, text, `#${number}${author ? `, @${author}` : ''}`);
    const where = issue?.html_url ? ` ([all learnings](${issue.html_url}))` : '';
    await gh.comment(repo, number, added ? `📝 Learned: _${text}_${where}` : `📝 Already known: _${text}_${where}`);
  } else if (action === 'help') {
    await gh.comment(repo, number, helpText());
  } else {
    const { comment, state } = await findWalkthrough(gh, repo, number, botLogins);
    state.paused = action === 'pause';
    const status = state.paused
      ? '> ⏸️ Automatic reviews are **paused**. Comment `/review resume` to turn them back on, or `/review` for a one-off review.'
      : '> ▶️ Automatic reviews **resumed**. The next push will be reviewed.';
    const base = comment ? withStatus(comment.body, status) : [WALKTHROUGH_MARKER, '## 🤖 PR Reviewer', '', statusBlock(status)].join('\n');
    await upsertWalkthrough(gh, repo, number, comment, embedState(base, state));
  }
  if (commentId) await gh.react(repo, commentId, '+1');
}
