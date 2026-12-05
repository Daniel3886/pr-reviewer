import assert from 'node:assert/strict';
import { test } from 'node:test';
import { annotateDiff, parseDiff, relocate } from '../src/diff.mjs';
import { buildReview } from '../src/format.mjs';

const DIFF = `diff --git a/run.sh b/run.sh
index 1..2 100644
--- a/run.sh
+++ b/run.sh
@@ -10,4 +10,5 @@ main() {
 set -e
-exec java -jar app.jar
+JAR=app.jar
+exec su -c "java -jar $JAR $*"
 echo done
diff --git a/old.txt b/old.txt
deleted file mode 100644
--- a/old.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/a.js b/b.js
similarity index 90%
rename from a.js
rename to b.js
--- a/a.js
+++ b/b.js
@@ -1 +1 @@
-x
+y
`;

test('annotateDiff prefixes new-file line numbers', () => {
  const out = annotateDiff(parseDiff(DIFF));
  assert.match(out, /^## File: run\.sh\n@@ -10,4 \+10,5 @@ main\(\) \{\n   10  set -e\n      -exec java -jar app\.jar\n   11 \+JAR=app\.jar\n   12 \+exec su -c "java -jar \$JAR \$\*"\n   13  echo done/);
  assert.match(out, /## File: old\.txt \(deleted\)\n@@ -1 \+0,0 @@\n      -bye/);
  assert.match(out, /## File: b\.js \(renamed from a\.js\)/);
  assert.doesNotMatch(out, /^index |^--- |^\+\+\+ /m);
});

test('relocate fixes a diff-position line number using anchor_text', () => {
  const files = parseDiff(DIFF);
  const f = { path: 'run.sh', line: 239, anchor_text: 'exec su -c "java -jar $JAR $*"', title: 't' };
  assert.equal(relocate(files, f).line, 12);
  assert.equal(relocate(files, f).relocatedFrom, 239);
  // right line already: unchanged
  const ok = { path: 'run.sh', line: 12, anchor_text: 'exec su -c "java -jar $JAR $*"' };
  assert.equal(relocate(files, ok), ok);
  // in the diff but the wrong line
  assert.equal(relocate(files, { path: 'run.sh', line: 10, anchor_text: '  JAR=app.jar ' }).line, 11);
  // partial match for long snippets
  assert.equal(relocate(files, { path: 'run.sh', line: 1, anchor_text: 'su -c "java -jar' }).line, 12);
  // no anchor, unknown text, or unknown file: unchanged
  for (const g of [{ path: 'run.sh', line: 99 }, { path: 'run.sh', line: 99, anchor_text: 'nowhere to be found' }, { path: 'zzz', line: 1, anchor_text: 'set -e' }]) {
    assert.equal(relocate(files, g), g);
  }
  // range moves with the line when it still fits
  assert.deepEqual(
    [relocate(files, { path: 'run.sh', line: 240, start_line: 239, anchor_text: 'exec su -c "java -jar $JAR $*"' }).start_line],
    [11],
  );
});

test('buildReview turns a mis-numbered finding into an inline comment', () => {
  const built = buildReview({
    files: parseDiff(DIFF), headSha: 'abc1234',
    findings: [{ path: 'run.sh', line: 239, anchor_text: 'exec su -c "java -jar $JAR $*"', severity: 'major', category: 'security', title: 'Args re-parsed by root shell', body: 'b' }],
  });
  assert.equal(built.inlineCount, 1);
  assert.equal(built.request.comments[0].line, 12);
});
