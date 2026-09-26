// The inbox has two failure modes, and they point in opposite directions.
//
// Silence: a text arrives at 19:40, nobody sees it until morning.
// Duplicates: three people see it at once, and the client gets two different
//   answers from two different people.
//
// An escalation that only knows about itself cures the first and causes the
// second: it keeps pinging Slack about a message somebody already answered
// from GoHighLevel or from their phone. So the state here is not "was this
// escalated" but "which inbound messages are still unanswered, by anyone,
// through any channel".
//
// Everything is a pure function over a plain JSON state, so the same code runs
// in the tests, in the simulator and inside an n8n Code node.

import { matchContact } from './contacts.js';

export const SLA_MS = 10 * 60 * 1000;
export const SEEN_KEEP_MS = 48 * 60 * 60 * 1000;

// A call that reached a person is an answer. One that did not is a message
// that needs one.
const MISSED = new Set(['no-answer', 'busy', 'failed', 'canceled']);

export function emptyState() {
  return { seen: {}, threads: {}, triage: {} };
}

function preview(text) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > 140 ? t.slice(0, 137) + '...' : t;
}

// Twilio delivers a webhook again when the first delivery did not get a
// timely answer, so the same SMS can arrive twice. MessageSid / CallSid is the
// one thing that stays the same across a redelivery.
function firstTime(state, sid, at) {
  if (!sid) return true;
  if (state.seen[sid]) return false;
  state.seen[sid] = at;
  return true;
}

function escalationText(thread) {
  const n = thread.pending.length;
  return `${thread.name}: ${n} unanswered ${n === 1 ? 'message' : 'messages'} - "${thread.lastPreview}"`;
}

function onInbound(state, event, opts) {
  const actions = [];
  const isCall = event.kind === 'call';

  if (isCall && !MISSED.has(event.status)) {
    // Answered call: whoever picked up has answered everything before it.
    const match = matchContact(event.from, opts.contacts || [], opts);
    if (match.kind !== 'one') return actions;
    return onReply(state, {
      kind: 'reply', contactId: match.contact.id, channel: 'phone call', by: event.answeredBy || 'someone', at: event.at,
    });
  }

  const body = isCall ? `Missed call (${event.status})` : event.body;
  const match = matchContact(event.from, opts.contacts || [], opts);

  if (match.kind !== 'one') {
    const key = 'phone:' + (match.phone || String(event.from));
    const existing = state.triage[key];
    if (existing) {
      // One Slack post per unknown number, not one per text.
      existing.count += 1;
      existing.lastPreview = preview(body);
      actions.push({ type: 'slack.update', key, ts: existing.ts, text: triageText(existing) });
      return actions;
    }
    const item = state.triage[key] = {
      phone: match.phone || String(event.from),
      firstAt: event.at,
      count: 1,
      lastPreview: preview(body),
      candidates: (match.candidates || []).map((c) => ({ id: c.id, name: c.name })),
      ts: null,
    };
    actions.push({ type: 'slack.triage', key, text: triageText(item), candidates: item.candidates });
    return actions;
  }

  const contact = match.contact;
  actions.push({ type: 'ghl.inbound', contactId: contact.id, channel: isCall ? 'call' : 'sms', body });

  const thread = state.threads[contact.id] ??= {
    contactId: contact.id, name: contact.name || match.phone, pending: [], escalation: null, lastPreview: '',
  };
  thread.pending.push(event.at);
  thread.lastPreview = preview(body);

  if (thread.escalation) {
    actions.push({ type: 'slack.update', key: contact.id, ts: thread.escalation.ts, text: escalationText(thread) + claimSuffix(thread) });
  }
  return actions;
}

function triageText(item) {
  const who = item.candidates.length
    ? `matches ${item.candidates.length} contacts (${item.candidates.map((c) => c.name).join(', ')}) - pick one`
    : 'no contact with this number';
  const n = item.count === 1 ? '' : ` (${item.count} messages)`;
  return `${item.phone}: ${who}${n} - "${item.lastPreview}"`;
}

function claimSuffix(thread) {
  return thread.escalation?.claimedBy ? ` - taken by ${thread.escalation.claimedBy}` : '';
}

function onReply(state, event) {
  const actions = [];
  const thread = state.threads[event.contactId];
  if (!thread) return actions;

  // A reply answers what arrived before it, not what arrived after. Events
  // come in out of order: the GoHighLevel outbound webhook for a 10:05 reply
  // can land after a 10:06 text, and that text is still unanswered.
  thread.pending = thread.pending.filter((t) => t > event.at);

  if (thread.pending.length > 0) {
    if (thread.escalation) {
      actions.push({ type: 'slack.update', key: thread.contactId, ts: thread.escalation.ts, text: escalationText(thread) + claimSuffix(thread) });
    }
    return actions;
  }

  if (thread.escalation) {
    actions.push({
      type: 'slack.update',
      key: thread.contactId,
      ts: thread.escalation.ts,
      text: `${thread.name}: answered by ${event.by} via ${event.channel}. Nothing to do.`,
      done: true,
    });
  }
  delete state.threads[event.contactId];
  return actions;
}

function onTick(state, event, opts) {
  const actions = [];
  const sla = opts.slaMs ?? SLA_MS;

  for (const thread of Object.values(state.threads)) {
    if (thread.escalation || thread.pending.length === 0) continue;
    const waitingSince = Math.min(...thread.pending);
    if (event.at - waitingSince < sla) continue;
    thread.escalation = { at: event.at, ts: null, claimedBy: null };
    actions.push({ type: 'slack.escalate', key: thread.contactId, text: escalationText(thread) });
  }

  for (const [sid, at] of Object.entries(state.seen)) {
    if (event.at - at > SEEN_KEEP_MS) delete state.seen[sid];
  }
  return actions;
}

function onClaim(state, event) {
  const thread = state.threads[event.key];
  if (!thread || !thread.escalation) {
    return [{ type: 'slack.ephemeral', user: event.user, text: 'Already answered - nothing to do.' }];
  }
  const e = thread.escalation;
  if (e.claimedBy && e.claimedBy !== event.user) {
    // First click wins. The second person is told who has it rather than
    // being allowed to start a parallel answer.
    return [{ type: 'slack.ephemeral', user: event.user, text: `${e.claimedBy} already has this one.` }];
  }
  e.claimedBy = event.user;
  return [{ type: 'slack.update', key: thread.contactId, ts: e.ts, text: escalationText(thread) + claimSuffix(thread) }];
}

// A person sorted out an unknown number in GoHighLevel: linked it to a
// contact, created one, or decided it was noise. Only a person does this.
function onTriaged(state, event) {
  const item = state.triage[event.key];
  if (!item) return [];
  delete state.triage[event.key];
  return [{ type: 'slack.update', key: event.key, ts: item.ts, text: `${item.phone}: sorted by ${event.user}.`, done: true }];
}

export function handle(state, event, opts = {}) {
  if (event.sid && !firstTime(state, event.sid, event.at)) return [];

  switch (event.kind) {
    case 'sms':
    case 'call': return onInbound(state, event, opts);
    case 'reply': return onReply(state, event);
    case 'tick': return onTick(state, event, opts);
    case 'claim': return onClaim(state, event);
    case 'triaged': return onTriaged(state, event);
    default: return [];
  }
}

// chat.postMessage returns the message ts, and chat.update needs it. The ts
// comes back after the action runs, so it is recorded as a separate step.
export function recordPosted(state, key, ts) {
  if (state.threads[key]?.escalation) state.threads[key].escalation.ts = ts;
  else if (state.triage[key]) state.triage[key].ts = ts;
}

// What /inbound in Slack prints: everything still waiting, oldest first.
export function waitingSummary(state, now) {
  const rows = Object.values(state.threads)
    .filter((t) => t.pending.length)
    .map((t) => ({ t, since: Math.min(...t.pending) }))
    .sort((a, b) => a.since - b.since)
    .map(({ t, since }) => {
      const mins = Math.floor((now - since) / 60000);
      return `- ${t.name}: ${t.pending.length} waiting, oldest ${mins} min${claimSuffix(t)}`;
    });
  const triage = Object.values(state.triage).length;
  if (!rows.length && !triage) return 'Nothing waiting.';
  return [...rows, triage ? `- ${triage} unknown ${triage === 1 ? 'number' : 'numbers'} in triage` : null].filter(Boolean).join('\n');
}
