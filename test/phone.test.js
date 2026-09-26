import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePhone } from '../lib/phone.js';
import { matchContact } from '../lib/contacts.js';

test('the formats people actually type reduce to the same number', () => {
  for (const raw of ['(415) 555-0142', '415.555.0142', '1-415-555-0142', '+1 415 555 0142', '00 1 415 555 0142', '415-555-0142 ext. 12']) {
    assert.equal(normalizePhone(raw), '+14155550142', raw);
  }
});

test('a national number outside North America drops its trunk zero', () => {
  assert.equal(normalizePhone('020 7946 0018', { defaultCountry: '44' }), '+442079460018');
  assert.equal(normalizePhone('+44 (0)20 7946 0018'), '+442079460018');
});

test('what cannot be read with confidence is null, and null matches nothing', () => {
  assert.equal(normalizePhone('555-0142'), null);
  assert.equal(normalizePhone(''), null);
  assert.equal(normalizePhone('call me'), null);
  assert.equal(matchContact('555-0142', [{ id: 'c1', phone: '555-0142' }]).kind, 'none');
});

test('a contact stored in a different format is still found', () => {
  const contacts = [{ id: 'c1', name: 'Dana', phone: '(415) 555-0142' }, { id: 'c2', name: 'Lee', phone: '+14155550199' }];
  const m = matchContact('+14155550142', contacts);
  assert.equal(m.kind, 'one');
  assert.equal(m.contact.id, 'c1');
});

test('a second phone on the contact counts', () => {
  const contacts = [{ id: 'c1', name: 'Dana', phone: '+14155550100', additionalPhones: [{ phone: '415 555 0142' }] }];
  assert.equal(matchContact('+14155550142', contacts).contact.id, 'c1');
});

test('two contacts with the same number is an answer of its own, not a coin toss', () => {
  const contacts = [{ id: 'c1', name: 'Dana', phone: '4155550142' }, { id: 'c2', name: 'Dana K', phone: '+1 (415) 555-0142' }];
  const m = matchContact('+14155550142', contacts);
  assert.equal(m.kind, 'many');
  assert.deepEqual(m.candidates.map((c) => c.id), ['c1', 'c2']);
});
