import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState, handle, recordPosted, waitingSummary } from '../lib/inbox.js';

const T0 = 1_700_000_000_000;
const MIN = 60 * 1000;
const contacts = [
  { id: 'c1', name: 'Dana', phone: '(415) 555-0142' },
  { id: 'c2', name: 'Lee', phone: '+14155550199' },
];
const opts = { contacts, slaMs: 10 * MIN };
const sms = (sid, from, at, body = 'hi') => ({ kind: 'sms', sid, from, body, at });
const types = (actions) => actions.map((a) => a.type);

test('a known number goes to its contact in GoHighLevel', () => {
  const s = emptyState();
  const a = handle(s, sms('SM1', '+14155550142', T0, 'Can I move Thursday?'), opts);
  assert.deepEqual(a, [{ type: 'ghl.inbound', contactId: 'c1', channel: 'sms', body: 'Can I move Thursday?' }]);
});

test('an unknown number goes to triage and creates no contact', () => {
  const s = emptyState();
  const a = handle(s, sms('SM1', '+14155550000', T0), opts);
  assert.deepEqual(types(a), ['slack.triage']);
  assert.equal(Object.keys(s.threads).length, 0);
  assert.equal(contacts.length, 2);
});

test('a second text from the same unknown number updates the triage post instead of adding one', () => {
  const s = emptyState();
  handle(s, sms('SM1', '+14155550000', T0), opts);
  recordPosted(s, 'phone:+14155550000', 'ts-1');
  const a = handle(s, sms('SM2', '415 555 0000', T0 + MIN, 'hello??'), opts);
  assert.deepEqual(types(a), ['slack.update']);
  assert.equal(a[0].ts, 'ts-1');
  assert.match(a[0].text, /2 messages/);
});

test('the same webhook delivered twice is handled once', () => {
  const s = emptyState();
  assert.equal(handle(s, sms('SM1', '+14155550142', T0), opts).length, 1);
  assert.deepEqual(handle(s, sms('SM1', '+14155550142', T0 + 15_000), opts), []);
  assert.equal(s.threads.c1.pending.length, 1);
});

test('nothing is escalated before the SLA, and it is escalated once after', () => {
  const s = emptyState();
  handle(s, sms('SM1', '+14155550142', T0), opts);
  assert.deepEqual(handle(s, { kind: 'tick', at: T0 + 9 * MIN }, opts), []);
  assert.deepEqual(types(handle(s, { kind: 'tick', at: T0 + 10 * MIN }, opts)), ['slack.escalate']);
  assert.deepEqual(handle(s, { kind: 'tick', at: T0 + 20 * MIN }, opts), []);
});

test('an answer from GoHighLevel takes the escalation off Slack', () => {
  const s = emptyState();
  handle(s, sms('SM1', '+14155550142', T0), opts);
  handle(s, { kind: 'tick', at: T0 + 10 * MIN }, opts);
  recordPosted(s, 'c1', 'ts-9');

  const a = handle(s, { kind: 'reply', contactId: 'c1', channel: 'GoHighLevel', by: 'Sam', at: T0 + 12 * MIN }, opts);
  assert.equal(a.length, 1);
  assert.equal(a[0].ts, 'ts-9');
  assert.equal(a[0].done, true);
  assert.match(a[0].text, /answered by Sam via GoHighLevel/);
  assert.deepEqual(handle(s, { kind: 'tick', at: T0 + 30 * MIN }, opts), []);
});

test('an answer before any escalation just closes the thread quietly', () => {
  const s = emptyState();
  handle(s, sms('SM1', '+14155550142', T0), opts);
  assert.deepEqual(handle(s, { kind: 'reply', contactId: 'c1', channel: 'GoHighLevel', by: 'Sam', at: T0 + 2 * MIN }, opts), []);
  assert.deepEqual(handle(s, { kind: 'tick', at: T0 + 30 * MIN }, opts), []);
});

test('a reply that arrives late answers only what came before it', () => {
  const s = emptyState();
  handle(s, sms('SM1', '+14155550142', T0), opts);
  handle(s, sms('SM2', '+14155550142', T0 + 6 * MIN, 'and one more thing'), opts);
  // The outbound webhook for a 10:05 reply lands after the 10:06 text.
  handle(s, { kind: 'reply', contactId: 'c1', channel: 'GoHighLevel', by: 'Sam', at: T0 + 5 * MIN }, opts);

  assert.deepEqual(s.threads.c1.pending, [T0 + 6 * MIN]);
  assert.deepEqual(handle(s, { kind: 'tick', at: T0 + 15 * MIN }, opts), []);
  assert.deepEqual(types(handle(s, { kind: 'tick', at: T0 + 16 * MIN }, opts)), ['slack.escalate']);
});

test('the first person to take it keeps it; the second is told who has it', () => {
  const s = emptyState();
  handle(s, sms('SM1', '+14155550142', T0), opts);
  handle(s, { kind: 'tick', at: T0 + 10 * MIN }, opts);
  recordPosted(s, 'c1', 'ts-1');

  const first = handle(s, { kind: 'claim', key: 'c1', user: 'Sam', at: T0 + 11 * MIN }, opts);
  assert.match(first[0].text, /taken by Sam/);
  const second = handle(s, { kind: 'claim', key: 'c1', user: 'Alex', at: T0 + 11 * MIN + 2000 }, opts);
  assert.deepEqual(second, [{ type: 'slack.ephemeral', user: 'Alex', text: 'Sam already has this one.' }]);
});

test('pressing the button after someone answered elsewhere says so', () => {
  const s = emptyState();
  handle(s, sms('SM1', '+14155550142', T0), opts);
  handle(s, { kind: 'tick', at: T0 + 10 * MIN }, opts);
  handle(s, { kind: 'reply', contactId: 'c1', channel: 'GoHighLevel', by: 'Sam', at: T0 + 11 * MIN }, opts);
  const a = handle(s, { kind: 'claim', key: 'c1', user: 'Alex', at: T0 + 12 * MIN }, opts);
  assert.equal(a[0].type, 'slack.ephemeral');
  assert.match(a[0].text, /Already answered/);
});

test('a missed call needs an answer; an answered call is one', () => {
  const s = emptyState();
  const missed = handle(s, { kind: 'call', sid: 'CA1', from: '+14155550142', status: 'no-answer', at: T0 }, opts);
  assert.equal(missed[0].body, 'Missed call (no-answer)');
  assert.equal(s.threads.c1.pending.length, 1);

  handle(s, { kind: 'call', sid: 'CA2', from: '+14155550142', status: 'completed', answeredBy: 'Sam', at: T0 + 3 * MIN }, opts);
  assert.equal(s.threads.c1, undefined);
});

test('a text to a contact whose escalation is open updates the same Slack post', () => {
  const s = emptyState();
  handle(s, sms('SM1', '+14155550142', T0), opts);
  handle(s, { kind: 'tick', at: T0 + 10 * MIN }, opts);
  recordPosted(s, 'c1', 'ts-1');
  const a = handle(s, sms('SM2', '+14155550142', T0 + 12 * MIN, 'hello?'), opts);
  assert.deepEqual(types(a), ['ghl.inbound', 'slack.update']);
  assert.match(a[1].text, /2 unanswered messages/);
});

test('a shared number goes to triage with both candidates named', () => {
  const s = emptyState();
  const both = [...contacts, { id: 'c3', name: 'Dana K', phone: '4155550142' }];
  const a = handle(s, sms('SM1', '+14155550142', T0), { ...opts, contacts: both });
  assert.deepEqual(types(a), ['slack.triage']);
  assert.deepEqual(a[0].candidates.map((c) => c.id), ['c1', 'c3']);
});

test('/inbound lists what is still waiting, oldest first', () => {
  const s = emptyState();
  handle(s, sms('SM1', '+14155550199', T0), opts);
  handle(s, sms('SM2', '+14155550142', T0 + 5 * MIN), opts);
  handle(s, sms('SM3', '+14155550000', T0 + 6 * MIN), opts);
  assert.equal(waitingSummary(s, T0 + 20 * MIN), [
    '- Lee: 1 waiting, oldest 20 min',
    '- Dana: 1 waiting, oldest 15 min',
    '- 1 unknown number in triage',
  ].join('\n'));
});

test('message ids are forgotten after two days so the state does not grow forever', () => {
  const s = emptyState();
  handle(s, sms('SM1', '+14155550142', T0), opts);
  handle(s, { kind: 'tick', at: T0 + 49 * 60 * MIN }, opts);
  assert.equal(s.seen.SM1, undefined);
});
