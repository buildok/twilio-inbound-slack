import test from 'node:test';
import assert from 'node:assert/strict';
import { twilioSignature, verifyTwilio, slackSignature, verifySlack } from '../lib/signatures.js';

const URL = 'https://example.test/webhook/twilio-sms';
const params = { MessageSid: 'SM1', From: '+14155550142', To: '+14155550100', Body: 'hi' };

test('a Twilio request signed with the right token passes', () => {
  const sig = twilioSignature('token', URL, params);
  assert.equal(verifyTwilio('token', URL, params, sig), true);
});

test('a Twilio request with a changed field, a wrong token, or another URL fails', () => {
  const sig = twilioSignature('token', URL, params);
  assert.equal(verifyTwilio('token', URL, { ...params, Body: 'hi!' }, sig), false);
  assert.equal(verifyTwilio('other', URL, params, sig), false);
  assert.equal(verifyTwilio('token', URL.replace('https', 'http'), params, sig), false);
  assert.equal(verifyTwilio('token', URL, params, undefined), false);
});

test('parameter order in the request does not matter to Twilio signing', () => {
  const reordered = { Body: 'hi', To: '+14155550100', From: '+14155550142', MessageSid: 'SM1' };
  assert.equal(twilioSignature('token', URL, params), twilioSignature('token', URL, reordered));
});

test('a Slack request passes only when signed and fresh', () => {
  const body = 'payload=%7B%7D';
  const now = 1_700_000_000;
  const sig = slackSignature('secret', now, body);
  assert.equal(verifySlack('secret', now, body, sig, now + 10), true);
  assert.equal(verifySlack('secret', now, body + 'x', sig, now + 10), false);
  assert.equal(verifySlack('secret', now, body, sig, now + 301), false);
});
