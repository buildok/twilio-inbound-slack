// The workflow JSON is generated so the Code nodes run the library itself, not
// a retyped copy of it. Run: node n8n/build-workflows.mjs
//
// An n8n Code node has no module resolution, so each library file is pasted
// in with its import and export keywords removed.
import { readFileSync, writeFileSync } from 'node:fs';

const GHL = 'https://services.leadconnectorhq.com';
const SLACK = 'https://slack.com/api';

function lib(...files) {
  return files.map((f) => readFileSync(new URL(`../lib/${f}`, import.meta.url), 'utf8')
    .replace(/^import \{ createHmac, timingSafeEqual \} from 'node:crypto';$/m, "const { createHmac, timingSafeEqual } = require('crypto');")
    .replace(/^import .*$/gm, '')
    .replace(/^export /gm, '')).join('\n');
}

let x = 0;
function node(name, type, params, typeVersion, extra = {}) {
  x += 1;
  return {
    parameters: params,
    id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    name,
    type,
    typeVersion,
    position: extra.position ?? [x * 220, 300],
    ...(extra.rest || {}),
  };
}

const table = (name) => ({ __rl: true, value: `REPLACE_WITH_${name.toUpperCase()}_TABLE_ID`, mode: 'id', cachedResultName: name });

const webhook = (name, path, pos, { raw = false, respond = 'responseNode' } = {}) => node(name, 'n8n-nodes-base.webhook', {
  httpMethod: 'POST', path, responseMode: respond, options: raw ? { rawBody: true } : {},
}, 2, { position: pos, rest: { webhookId: path } });

const code = (name, jsCode, pos) => node(name, 'n8n-nodes-base.code', { jsCode }, 2, { position: pos });

const respond = (name, pos, { status = 200, body = '', type = 'text/plain' } = {}) => node(name, 'n8n-nodes-base.respondToWebhook', {
  respondWith: 'text',
  responseBody: body,
  options: { responseCode: status, responseHeaders: { entries: [{ name: 'Content-Type', value: type }] } },
}, 1.1, { position: pos });

const ifTrue = (name, expr, pos) => node(name, 'n8n-nodes-base.if', {
  conditions: {
    options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' },
    conditions: [{ id: name, leftValue: expr, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
    combinator: 'and',
  },
  options: {},
}, 2.2, { position: pos });

const http = (name, method, url, body, pos, auth = 'httpHeaderAuth', headers = []) => node(name, 'n8n-nodes-base.httpRequest', {
  method,
  url,
  authentication: 'genericCredentialType',
  genericAuthType: auth,
  sendHeaders: headers.length > 0,
  headerParameters: { parameters: headers },
  sendBody: body != null,
  specifyBody: 'json',
  jsonBody: body ?? '',
  options: {},
}, 4.2, { position: pos });

const THREAD_SCHEMA = ['key', 'kind', 'data'].map((id) => ({
  id, displayName: id, required: false, defaultMatch: false, display: true, type: 'string', readOnly: false, removed: false,
}));

// ---------------------------------------------------------------- Code nodes

const VERIFY_TWILIO = `${lib('signatures.js')}

// Twilio signs the public URL it called. PUBLIC_BASE_URL is that URL's origin
// as Twilio sees it, which behind a tunnel or proxy is not what n8n sees.
const path = $('Twilio SMS').isExecuted ? 'twilio-sms' : 'twilio-call-status';
const url = $env.PUBLIC_BASE_URL.replace(/\\/$/, '') + '/webhook/' + path;
const req = $input.first().json;
const p = req.body || {};
const ok = verifyTwilio($env.TWILIO_AUTH_TOKEN, url, p, req.headers['x-twilio-signature']);

// The client is the other party: From on an inbound call or text, To when
// someone here called them back.
const outbound = String(p.Direction || '').startsWith('outbound');
const other = outbound ? p.To : p.From;

const event = path === 'twilio-sms'
  ? { kind: 'sms', sid: p.MessageSid, from: other, body: p.Body || '', at: Date.now() }
  : { kind: 'call', sid: p.CallSid, from: other, status: p.DialCallStatus || p.CallStatus, answeredBy: outbound ? 'a call back' : 'someone', at: Date.now() };

return [{ json: { ok, event } }];`;

const VERIFY_SLACK = (what) => `${lib('signatures.js')}

// Slack signs the raw body. n8n keeps it only with the webhook's Raw Body
// option on; the parsed form fields are not enough to recompute the signature.
const req = $input.first().json;
const raw = Buffer.from($input.first().binary.data.data, 'base64').toString('utf8');
const ok = verifySlack($env.SLACK_SIGNING_SECRET, req.headers['x-slack-request-timestamp'], raw, req.headers['x-slack-signature'], Math.floor(Date.now() / 1000));
${what === 'button' ? `
const payload = JSON.parse(new URLSearchParams(raw).get('payload') || '{}');
const action = (payload.actions || [])[0] || {};
const event = { kind: action.action_id === 'triaged' ? 'triaged' : 'claim', sid: 'slack:' + payload.trigger_id, key: action.value, user: payload.user?.name || payload.user?.id, responseUrl: payload.response_url, at: Date.now() };
return [{ json: { ok, event } }];` : `
return [{ json: { ok } }];`}`;

const GHL_REPLY = `// GoHighLevel OutboundMessage webhook: somebody answered, from the web app,
// the mobile app, or a workflow. Which one does not matter; that it happened
// does.
const b = $input.first().json.body || {};
if (b.type !== 'OutboundMessage' || !b.contactId) return [];
return [{ json: { event: {
  kind: 'reply',
  sid: 'ghl:' + b.messageId,
  contactId: b.contactId,
  channel: 'GoHighLevel',
  by: b.userId || 'a workflow',
  at: b.dateAdded ? Date.parse(b.dateAdded) : Date.now(),
} } }];`;

const FIRST_DELIVERY = `// The redelivered webhook stops here. Twilio redelivers when it did not get a
// timely answer, which is why the Respond node acknowledges before any of the
// slow work below.
const e = $('Event').first().json.event;
const seen = $input.all().some((i) => i.json.sid === e.sid);
return seen ? [] : [{ json: { sid: e.sid, at: String(e.at) } }];`;

const STATE_IO = `
function loadState(rows) {
  const state = { seen: {}, threads: {}, triage: {} };
  for (const r of rows) {
    if (!r.key || !r.data || r.data === 'null') continue;
    (r.kind === 'triage' ? state.triage : state.threads)[r.key] = JSON.parse(r.data);
  }
  return state;
}

// A closed thread is written as "null" rather than deleted, so every change
// is one upsert by key.
function changedRows(before, state) {
  const out = [];
  const keys = new Set([...Object.keys(before.threads), ...Object.keys(before.triage), ...Object.keys(state.threads), ...Object.keys(state.triage)]);
  for (const key of keys) {
    const kind = key.startsWith('phone:') ? 'triage' : 'thread';
    const now = (kind === 'triage' ? state.triage : state.threads)[key] ?? null;
    const was = (kind === 'triage' ? before.triage : before.threads)[key] ?? null;
    if (JSON.stringify(now) !== JSON.stringify(was)) out.push({ type: 'row', key, kind, data: JSON.stringify(now) });
  }
  return out;
}

function withRow(state, a) {
  const kind = a.key?.startsWith('phone:') ? 'triage' : 'thread';
  const data = a.key ? (kind === 'triage' ? state.triage : state.threads)[a.key] : undefined;
  return data ? { ...a, row: { key: a.key, kind, data } } : a;
}

const opts = { slaMs: Number($env.SLA_MINUTES || 10) * 60000, defaultCountry: $env.DEFAULT_COUNTRY || '1' };
`;

const DECIDE = `${lib('phone.js', 'contacts.js', 'inbox.js')}
${STATE_IO}
const e = $('Event').first().json.event;
const rows = $input.all().map((i) => i.json);
const state = loadState(rows);
const before = JSON.parse(JSON.stringify(state));

let contacts = [];
try {
  contacts = ($('GHL: contacts by number').first().json.contacts || []).map((c) => ({
    id: c.id,
    name: [c.firstName, c.lastName].filter(Boolean).join(' ') || c.contactName || c.phone,
    phone: c.phone,
    additionalPhones: c.additionalPhones,
  }));
} catch (err) { /* reply and claim events do not search contacts */ }

// sid dedupe already happened against the data table, upstream.
const actions = handle(state, { ...e, sid: undefined }, { ...opts, contacts });
const out = [...changedRows(before, state), ...actions.map((a) => ({ ...withRow(state, a), responseUrl: e.responseUrl }))];
return out.map((json) => ({ json }));`;

const SWEEP = `${lib('phone.js', 'contacts.js', 'inbox.js')}
${STATE_IO}
const state = loadState($input.all().map((i) => i.json));
const before = JSON.parse(JSON.stringify(state));
const actions = handle(state, { kind: 'tick', at: Date.now() }, opts);
return [...changedRows(before, state), ...actions.map((a) => withRow(state, a))].map((json) => ({ json }));`;

const SUMMARY = `${lib('phone.js', 'contacts.js', 'inbox.js')}
${STATE_IO}
const state = loadState($input.all().map((i) => i.json));
return [{ json: { text: waitingSummary(state, Date.now()) } }];`;

const REMEMBER_TS = `// chat.postMessage answered with the ts that every later chat.update needs.
return $input.all().map((item, i) => {
  const a = $('Route').itemMatching(i)?.json;
  if (!a?.row || !item.json.ok) return null;
  const data = { ...a.row.data };
  if (a.row.kind === 'triage') data.ts = item.json.ts;
  else data.escalation = { ...data.escalation, ts: item.json.ts };
  return { json: { type: 'row', key: a.row.key, kind: a.row.kind, data: JSON.stringify(data) } };
}).filter(Boolean);`;

const SLACK_POST_BODY = `={{ JSON.stringify({
  channel: $json.type === 'slack.triage' ? $env.SLACK_TRIAGE_CHANNEL_ID : $env.SLACK_INBOUND_CHANNEL_ID,
  text: $json.text,
  blocks: [
    { type: 'section', text: { type: 'mrkdwn', text: $json.text } },
    { type: 'actions', elements: [ $json.type === 'slack.triage'
      ? { type: 'button', text: { type: 'plain_text', text: 'Sorted' }, action_id: 'triaged', value: $json.key }
      : { type: 'button', text: { type: 'plain_text', text: 'Take it' }, action_id: 'claim', value: $json.key, style: 'primary' } ] }
  ]
}) }}`;

const SLACK_UPDATE_BODY = `={{ JSON.stringify({
  channel: $json.key.startsWith('phone:') ? $env.SLACK_TRIAGE_CHANNEL_ID : $env.SLACK_INBOUND_CHANNEL_ID,
  ts: $json.ts,
  text: $json.text,
  blocks: $json.done
    ? [ { type: 'section', text: { type: 'mrkdwn', text: ':white_check_mark: ' + $json.text } } ]
    : [ { type: 'section', text: { type: 'mrkdwn', text: $json.text } },
        { type: 'actions', elements: [ { type: 'button', text: { type: 'plain_text', text: 'Take it' }, action_id: 'claim', value: $json.key } ] } ]
}) }}`;

// ---------------------------------------------------------------- the graph

const routeRule = (key, value) => ({
  conditions: {
    options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' },
    conditions: [{ id: key, leftValue: '={{ $json.type }}', rightValue: value, operator: { type: 'string', operation: 'equals' } }],
    combinator: 'and',
  },
  renameOutput: true,
  outputKey: key,
});

const nodes = [
  webhook('Twilio SMS', 'twilio-sms', [0, 0]),
  webhook('Twilio call status', 'twilio-call-status', [0, 160]),
  code('Verify Twilio', VERIFY_TWILIO, [220, 80]),
  ifTrue('Signed by Twilio?', '={{ $json.ok }}', [440, 80]),
  respond('TwiML ack', [660, 0], { body: '<Response/>', type: 'text/xml' }),
  respond('Reject', [660, 160], { status: 403 }),

  webhook('GHL outbound message', 'ghl-outbound', [0, 320], { respond: 'onReceived' }),
  code('Reply event', GHL_REPLY, [220, 320]),

  webhook('Slack button', 'slack-interactive', [0, 480], { raw: true }),
  code('Verify Slack button', VERIFY_SLACK('button'), [220, 480]),
  ifTrue('Signed by Slack?', '={{ $json.ok }}', [440, 480]),
  respond('Slack ack', [660, 440]),
  respond('Slack reject', [660, 540], { status: 401 }),

  code('Event', 'return $input.all().map((i) => ({ json: { event: i.json.event } }));', [880, 300]),
  node('Seen?', 'n8n-nodes-base.dataTable', {
    operation: 'get', dataTableId: table('inbound_seen'),
    filters: { conditions: [{ keyName: 'sid', keyValue: '={{ $json.event.sid }}' }] }, returnAll: true,
  }, 1.1, { position: [1100, 300], rest: { alwaysOutputData: true, executeOnce: true } }),
  code('First delivery?', FIRST_DELIVERY, [1320, 300]),
  node('Mark seen', 'n8n-nodes-base.dataTable', {
    operation: 'insert', dataTableId: table('inbound_seen'),
    columns: { mappingMode: 'autoMapInputData', value: {}, matchingColumns: [], schema: [], attemptToConvertTypes: false, convertFieldsToString: true },
    options: {},
  }, 1.1, { position: [1540, 300] }),
  ifTrue('Needs a contact?', "={{ ['sms', 'call'].includes($('Event').first().json.event.kind) }}", [1760, 300]),
  http('GHL: contacts by number', 'POST', `${GHL}/contacts/search`,
    "={{ JSON.stringify({ locationId: $env.GHL_LOCATION_ID, pageLimit: 20, query: String($('Event').first().json.event.from || '').replace(/\\D/g, '').slice(-10) }) }}",
    [1980, 220], 'httpHeaderAuth', [{ name: 'Version', value: '2021-07-28' }]),
  code('Thread key', `${lib('phone.js', 'contacts.js')}
const e = $('Event').first().json.event;
if (e.kind === 'sms' || e.kind === 'call') {
  const contacts = ($input.first().json.contacts || []).map((c) => ({ id: c.id, phone: c.phone, additionalPhones: c.additionalPhones }));
  const m = matchContact(e.from, contacts, { defaultCountry: $env.DEFAULT_COUNTRY || '1' });
  return [{ json: { key: m.kind === 'one' ? m.contact.id : 'phone:' + (m.phone || e.from) } }];
}
return [{ json: { key: e.contactId || e.key } }];`, [2200, 300]),
  node('Thread', 'n8n-nodes-base.dataTable', {
    operation: 'get', dataTableId: table('inbound_threads'),
    filters: { conditions: [{ keyName: 'key', keyValue: '={{ $json.key }}' }] }, returnAll: true,
  }, 1.1, { position: [2420, 300], rest: { alwaysOutputData: true, executeOnce: true } }),
  code('Decide', DECIDE, [2640, 300]),

  node('Every minute', 'n8n-nodes-base.scheduleTrigger', { rule: { interval: [{ field: 'minutes', minutesInterval: 1 }] } }, 1.2, { position: [2200, 620] }),
  node('All threads', 'n8n-nodes-base.dataTable', { operation: 'get', dataTableId: table('inbound_threads'), returnAll: true }, 1.1,
    { position: [2420, 620], rest: { alwaysOutputData: true, executeOnce: true } }),
  code('Sweep', SWEEP, [2640, 620]),

  webhook('Slack /inbound', 'slack-command', [0, 780], { raw: true }),
  code('Verify Slack command', VERIFY_SLACK('command'), [220, 780]),
  ifTrue('Command signed?', '={{ $json.ok }}', [440, 780]),
  node('All threads (command)', 'n8n-nodes-base.dataTable', { operation: 'get', dataTableId: table('inbound_threads'), returnAll: true }, 1.1,
    { position: [660, 740], rest: { alwaysOutputData: true, executeOnce: true } }),
  code('Summary', SUMMARY, [880, 740]),
  node('Reply to command', 'n8n-nodes-base.respondToWebhook', {
    respondWith: 'json', responseBody: '={{ JSON.stringify({ response_type: "ephemeral", text: $json.text }) }}', options: {},
  }, 1.1, { position: [1100, 740] }),
  respond('Command reject', [660, 860], { status: 401 }),

  node('Route', 'n8n-nodes-base.switch', {
    rules: { values: [
      routeRule('row', 'row'),
      routeRule('ghl', 'ghl.inbound'),
      routeRule('escalate', 'slack.escalate'),
      routeRule('triage', 'slack.triage'),
      routeRule('update', 'slack.update'),
      routeRule('private', 'slack.ephemeral'),
    ] },
    options: {},
  }, 3.2, { position: [2860, 460] }),
  node('Save thread', 'n8n-nodes-base.dataTable', {
    operation: 'upsert', dataTableId: table('inbound_threads'),
    filters: { conditions: [{ keyName: 'key', keyValue: '={{ $json.key }}' }] },
    columns: { mappingMode: 'defineBelow', value: { key: '={{ $json.key }}', kind: '={{ $json.kind }}', data: '={{ $json.data }}' }, matchingColumns: [], schema: THREAD_SCHEMA, attemptToConvertTypes: false, convertFieldsToString: false },
    options: {},
  }, 1.1, { position: [3300, 300] }),
  http('GHL: add inbound message', 'POST', `${GHL}/conversations/messages/inbound`,
    '={{ JSON.stringify({ type: "SMS", contactId: $json.contactId, message: $json.body, conversationProviderId: $env.GHL_CONVERSATION_PROVIDER_ID }) }}',
    [3080, 380], 'httpHeaderAuth', [{ name: 'Version', value: '2021-04-15' }]),
  http('Slack: post', 'POST', `${SLACK}/chat.postMessage`, SLACK_POST_BODY, [3080, 480]),
  code('Remember ts', REMEMBER_TS, [3300, 480]),
  http('Slack: update', 'POST', `${SLACK}/chat.update`, SLACK_UPDATE_BODY, [3080, 580]),
  node('Slack: tell privately', 'n8n-nodes-base.httpRequest', {
    method: 'POST', url: '={{ $json.responseUrl }}', sendBody: true, specifyBody: 'json',
    jsonBody: '={{ JSON.stringify({ response_type: "ephemeral", replace_original: false, text: $json.text }) }}', options: {},
  }, 4.2, { position: [3080, 680] }),
];

const to = (n, index = 0) => ({ node: n, type: 'main', index });
const connections = {
  'Twilio SMS': { main: [[to('Verify Twilio')]] },
  'Twilio call status': { main: [[to('Verify Twilio')]] },
  'Verify Twilio': { main: [[to('Signed by Twilio?')]] },
  'Signed by Twilio?': { main: [[to('TwiML ack')], [to('Reject')]] },
  'TwiML ack': { main: [[to('Event')]] },
  'GHL outbound message': { main: [[to('Reply event')]] },
  'Reply event': { main: [[to('Event')]] },
  'Slack button': { main: [[to('Verify Slack button')]] },
  'Verify Slack button': { main: [[to('Signed by Slack?')]] },
  'Signed by Slack?': { main: [[to('Slack ack')], [to('Slack reject')]] },
  'Slack ack': { main: [[to('Event')]] },
  Event: { main: [[to('Seen?')]] },
  'Seen?': { main: [[to('First delivery?')]] },
  'First delivery?': { main: [[to('Mark seen')]] },
  'Mark seen': { main: [[to('Needs a contact?')]] },
  'Needs a contact?': { main: [[to('GHL: contacts by number')], [to('Thread key')]] },
  'GHL: contacts by number': { main: [[to('Thread key')]] },
  'Thread key': { main: [[to('Thread')]] },
  Thread: { main: [[to('Decide')]] },
  Decide: { main: [[to('Route')]] },
  'Every minute': { main: [[to('All threads')]] },
  'All threads': { main: [[to('Sweep')]] },
  Sweep: { main: [[to('Route')]] },
  'Slack /inbound': { main: [[to('Verify Slack command')]] },
  'Verify Slack command': { main: [[to('Command signed?')]] },
  'Command signed?': { main: [[to('All threads (command)')], [to('Command reject')]] },
  'All threads (command)': { main: [[to('Summary')]] },
  Summary: { main: [[to('Reply to command')]] },
  Route: { main: [
    [to('Save thread')],
    [to('GHL: add inbound message')],
    [to('Slack: post')],
    [to('Slack: post')],
    [to('Slack: update')],
    [to('Slack: tell privately')],
  ] },
  'Slack: post': { main: [[to('Remember ts')]] },
  'Remember ts': { main: [[to('Save thread')]] },
};

const workflow = { name: 'Twilio inbound to GoHighLevel, escalated to Slack', nodes, connections, settings: { executionOrder: 'v1' } };

// The Event node must accept items from three different triggers; n8n allows
// that, and the rest of the graph reads the event through $('Event').
for (const n of nodes) if (!n.position) throw new Error(n.name);

writeFileSync(new URL('./workflow.json', import.meta.url), JSON.stringify(workflow, null, 2) + '\n');
console.log(`wrote n8n/workflow.json (${nodes.length} nodes)`);
