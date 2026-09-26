// A deterministic stand-in for Twilio, GoHighLevel and Slack. It keeps what
// each side would show a person: messages on contacts, posts in channels.
// The decision code is the library, unchanged; this file only carries out the
// actions it returns.

import { emptyState, handle, recordPosted } from '../lib/inbox.js';

export const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 8, 1, 17, 40);

export function createWorld({ contacts, slaMs = 10 * MIN } = {}) {
  const world = {
    now: T0,
    state: emptyState(),
    ghl: {
      contacts: contacts ?? [
        { id: 'c1', name: 'Dana Ruiz', phone: '(415) 555-0142' },
        { id: 'c2', name: 'Lee Park', phone: '+1 415 555 0199' },
      ],
      messages: [],
    },
    slack: { posts: [], ephemeral: [] },
    log: [],
  };
  let nextTs = 1;

  function run(event) {
    const actions = handle(world.state, { ...event, at: event.at ?? world.now }, { contacts: world.ghl.contacts, slaMs });
    for (const a of actions) {
      if (a.type === 'ghl.inbound') {
        world.ghl.messages.push({ contactId: a.contactId, channel: a.channel, body: a.body });
      } else if (a.type === 'slack.escalate' || a.type === 'slack.triage') {
        const ts = `ts-${nextTs++}`;
        world.slack.posts.push({ ts, channel: a.type === 'slack.triage' ? '#triage' : '#inbound', text: a.text, open: true });
        recordPosted(world.state, a.key, ts);
      } else if (a.type === 'slack.update') {
        const post = world.slack.posts.find((p) => p.ts === a.ts);
        if (post) { post.text = a.text; if (a.done) post.open = false; }
      } else if (a.type === 'slack.ephemeral') {
        world.slack.ephemeral.push({ user: a.user, text: a.text });
      }
    }
    world.log.push({ event, actions });
    return actions;
  }

  return {
    world,
    advance(ms) { world.now += ms; },
    sms(sid, from, body) { return run({ kind: 'sms', sid, from, body }); },
    call(sid, from, status, answeredBy) { return run({ kind: 'call', sid, from, status, answeredBy }); },
    reply(contactId, channel, by, at) { return run({ kind: 'reply', contactId, channel, by, at }); },
    claim(key, user) { return run({ kind: 'claim', key, user }); },
    tick() { return run({ kind: 'tick' }); },
  };
}
