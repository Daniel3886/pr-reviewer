import test from 'node:test';
import assert from 'node:assert/strict';
import { noMentions, scrubMentions } from '../src/format.mjs';

test('noMentions wraps bare mentions in backticks', () => {
  assert.equal(noMentions('pin @v1 instead of @main'), 'pin `@v1` instead of `@main`');
  assert.equal(noMentions('@Transactional on save()'), '`@Transactional` on save()');
  assert.equal(noMentions('team @org/reviewers, pkg @anthropic-ai/claude-code'), 'team `@org/reviewers`, pkg `@anthropic-ai/claude-code`');
  assert.equal(noMentions('(@someone)'), '(`@someone`)');
});

test('noMentions leaves code, emails and text without @ alone', () => {
  assert.equal(noMentions('keep `@main` and `x @y`'), 'keep `@main` and `x @y`');
  assert.equal(noMentions('mail a@b.com'), 'mail a@b.com');
  const fenced = 'see\n```suggestion\n    @Transactional\n```\nthen @bob';
  assert.equal(noMentions(fenced), 'see\n```suggestion\n    @Transactional\n```\nthen `@bob`');
  assert.equal(noMentions('no mentions here'), 'no mentions here');
});

test('scrubMentions rewrites rendered text fields only', () => {
  const out = scrubMentions({
    body: 'hi @alice', event: 'COMMENT', commit_id: 'abc',
    comments: [{ path: 'a@b/x.js', body: 'use @Version' }],
    output: { title: 'PR Reviewer', summary: 'by @bob', text: 'ok' },
  });
  assert.equal(out.body, 'hi `@alice`');
  assert.equal(out.comments[0].path, 'a@b/x.js');
  assert.equal(out.comments[0].body, 'use `@Version`');
  assert.equal(out.output.summary, 'by `@bob`');
  assert.equal(out.event, 'COMMENT');
});
