import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCommand, resolveModel } from '../src/command.mjs';
import { canComment, filterDiff, isIgnored, parseDiff } from '../src/diff.mjs';
import { buildReview, redactSecrets } from '../src/format.mjs';
import { extractJson } from '../src/backends/openrouter.mjs';

const DIFF = `diff --git a/src/app.js b/src/app.js
index 111..222 100644
--- a/src/app.js
+++ b/src/app.js
@@ -1,4 +1,5 @@
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
 function f() {
   return a + b;
@@ -20,2 +21,3 @@ function g() {
 x();
+y();
 z();
diff --git a/package-lock.json b/package-lock.json
--- a/package-lock.json
+++ b/package-lock.json
@@ -1 +1 @@
-{}
+{"a":1}
diff --git a/old.txt b/old.txt
deleted file mode 100644
--- a/old.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
`;

test('parseCommand', () => {
  const none = { model: null, mode: null, packs: [] };
  assert.deepEqual(parseCommand('/review'), { ...none, focus: null });
  assert.deepEqual(parseCommand('/review model=opus'), { ...none, model: 'opus', focus: null });
  assert.deepEqual(parseCommand('/review model=openai/gpt-5 check auth\nthanks'), { ...none, model: 'openai/gpt-5', focus: 'check auth' });
  assert.deepEqual(parseCommand('/review look at perf'), { ...none, focus: 'look at perf' });
  assert.deepEqual(
    parseCommand('/review +DB model=opus +ci mode=Mentor +db watch the +docker bit'),
    { model: 'opus', mode: 'mentor', packs: ['db', 'ci'], focus: 'watch the +docker bit' },
  );
  assert.equal(parseCommand('please /review'), null);
  assert.equal(parseCommand('/reviewer'), null);
});

test('resolveModel', () => {
  assert.deepEqual(resolveModel('opus'), { backend: 'claude', model: 'claude-opus-5-5', label: 'opus' });
  assert.equal(resolveModel('claude-sonnet-5-5').backend, 'claude');
  assert.deepEqual(resolveModel('google/gemini-2.5-pro'), { backend: 'openrouter', model: 'google/gemini-2.5-pro', label: 'google/gemini-2.5-pro' });
  assert.equal(resolveModel('deep', { deep: 'opus' }).model, 'claude-opus-5-5');
  assert.equal(resolveModel('gpt', { gpt: 'openrouter:openai/gpt-5' }).model, 'openai/gpt-5');
  assert.throws(() => resolveModel('nonsense'), /Unknown model/);
  assert.throws(() => resolveModel('a', { a: 'b', b: 'a' }), /Unknown model/);
});

test('parseDiff line mapping', () => {
  const files = parseDiff(DIFF);
  assert.equal(files.length, 3);
  const app = files[0];
  assert.deepEqual([...app.lines].sort((x, y) => x - y), [1, 2, 3, 4, 5, 21, 22, 23]);
  assert.deepEqual([...app.added].sort((x, y) => x - y), [2, 3, 22]);
  assert.ok(files[2].deleted);
  assert.ok(canComment(files, 'src/app.js', 3));
  assert.ok(canComment(files, 'src/app.js', 3, 2));
  assert.ok(!canComment(files, 'src/app.js', 10));
  assert.ok(!canComment(files, 'src/app.js', 21, 5));
  assert.ok(!canComment(files, 'old.txt', 1));
});

test('ignore globs', () => {
  assert.ok(isIgnored('package-lock.json', ['package-lock.json']));
  assert.ok(isIgnored('web/yarn.lock', ['*.lock']));
  assert.ok(isIgnored('dist/a/b.js', ['dist/**']));
  assert.ok(isIgnored('src/x.generated.ts', ['**/*.generated.ts']));
  assert.ok(!isIgnored('src/dist.js', ['dist/**']));
  const { kept, ignored } = filterDiff(parseDiff(DIFF), ['package-lock.json']);
  assert.deepEqual(kept.map((f) => f.path), ['src/app.js', 'old.txt']);
  assert.deepEqual(ignored.map((f) => f.path), ['package-lock.json']);
});

test('buildReview splits inline vs outside findings', () => {
  const files = parseDiff(DIFF);
  const built = buildReview({
    review: {
      summary: 'Changes b.',
      findings: [
        { path: 'src/app.js', line: 2, severity: 'major', category: 'tests', title: 'b changed', body: 'Why 3?', suggestion: 'const b = 2;' },
        { path: 'src/app.js', line: 50, severity: 'critical', title: 'far away', body: 'Elsewhere.' },
        { path: './src/app.js', line: 3, start_line: 2, severity: 'weird', title: 'range', body: 'r' },
      ],
    },
    files, modelLabel: 'opus', modelId: 'claude-opus-5-5', backend: 'claude', usage: { turns: 3, costUsd: 0.1 }, headSha: 'abcdef1234',
  });
  assert.equal(built.inlineCount, 2);
  assert.equal(built.outsideCount, 1);
  assert.equal(built.request.comments[1].start_line, 2);
  assert.match(built.request.comments[0].body, /```suggestion\nconst b = 2;\n```/);
  assert.match(built.request.body, /far away/);
  assert.match(built.request.body, /🔴 1 critical/);
});

test('extractJson', () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('Here you go: {"a":2} done'), { a: 2 });
  assert.equal(extractJson('nope'), null);
});

test('redactSecrets', () => {
  const req = { body: 'token sk-secret-123456 leaked', comments: [{ body: 'also sk-secret-123456' }] };
  redactSecrets(req, ['sk-secret-123456', undefined, 'short']);
  assert.equal(req.body, 'token [REDACTED] leaked');
  assert.equal(req.comments[0].body, 'also [REDACTED]');
});

test('no-op suggestions are dropped', () => {
  const files = parseDiff(DIFF);
  const built = buildReview({
    review: { summary: 's', findings: [
      { path: 'src/app.js', line: 2, severity: 'minor', category: 'bug', title: 'same', body: 'b', suggestion: 'const b = 3;' },
      { path: 'src/app.js', line: 3, severity: 'minor', category: 'bug', title: 'diff', body: 'b', suggestion: 'const c = 5;' },
    ] },
    files, modelLabel: 'x', modelId: 'x', backend: 'claude', headSha: 'abcdef1',
  });
  assert.doesNotMatch(built.request.comments[0].body, /suggestion/);
  assert.match(built.request.comments[1].body, /```suggestion\nconst c = 5;/);
});
