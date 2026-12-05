import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildUserPrompt, REVIEW_SCHEMA } from '../src/prompt.mjs';
import { securitySection } from '../src/walkthrough.mjs';

const SEC = {
  risk: 'high',
  summary: 'Adds a launcher that runs the service as root.',
  concerns: [{ severity: 'major', basis: 'observed', text: 'Arguments reach the root shell unescaped.' }, { severity: 'minor', basis: 'inferred', text: 'Overrides can\ndiverge.' }],
  blast_radius: 'Root on the device.',
  hardening: ['Drop root after binding port 53.'],
};

test('security section renders by mode and risk', () => {
  const s = securitySection(SEC).join('\n');
  assert.match(s, /Security architecture risk: 🟠 High/);
  assert.match(s, /- 🟠 major · _observed_: Arguments reach the root shell unescaped\./);
  assert.match(s, /- 🟡 minor · _inferred_: Overrides can diverge\./);
  assert.match(s, /\*\*Blast radius:\*\* Root on the device\./);
  assert.match(s, /- Drop root after binding port 53\./);
  const none = { ...SEC, risk: 'none', concerns: [], hardening: [], blast_radius: '' };
  assert.deepEqual(securitySection(none), []);
  assert.match(securitySection(none, 'always').join('\n'), /⚪ None/);
  assert.deepEqual(securitySection(SEC, 'off'), []);
  assert.deepEqual(securitySection(undefined), []);
});

test('security review in the prompt and schema', () => {
  const pr = { number: 1, title: 't', base: 'm', head: 'h', author: 'a' };
  const auto = buildUserPrompt({ pr, ignored: [], diffText: 'd' });
  assert.match(auto, /## Security architecture review[\s\S]*set risk to "none"/);
  assert.match(buildUserPrompt({ pr, ignored: [], diffText: 'd', securityReview: 'always' }), /Always give a real assessment/);
  assert.doesNotMatch(buildUserPrompt({ pr, ignored: [], diffText: 'd', securityReview: 'off' }), /Security architecture review/);
  assert.deepEqual(REVIEW_SCHEMA.properties.security_review.properties.risk.enum, ['none', 'low', 'medium', 'high', 'critical']);
});
