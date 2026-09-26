// Which contact a message belongs to. There are three answers, not two.
//
// One contact: route the message to it.
// None: the number is unknown. It goes to a person to sort out. Creating a
//   contact for every unrecognised text fills the CRM with delivery
//   notifications, wrong numbers and one-word replies within a week.
// Several: the same person imported twice, or a shared office line. Picking
//   one splits the conversation across two records, and the next person to
//   open either sees half of it. This also goes to a person.

import { normalizePhone } from './phone.js';

function phonesOf(contact) {
  const extra = (contact.additionalPhones || []).map((p) => (typeof p === 'string' ? p : p?.phone));
  return [contact.phone, ...extra].filter(Boolean);
}

export function matchContact(from, contacts, opts = {}) {
  const phone = normalizePhone(from, opts);
  if (!phone) return { kind: 'none', phone: null };

  const hits = contacts.filter((c) => phonesOf(c).some((p) => normalizePhone(p, opts) === phone));

  if (hits.length === 1) return { kind: 'one', phone, contact: hits[0] };
  if (hits.length === 0) return { kind: 'none', phone };
  return { kind: 'many', phone, candidates: hits };
}
