// The workflow JSON is generated so the Code nodes run the library itself, not
// a retyped copy of it. Run: node n8n/build-workflows.mjs
//
// An n8n Code node has no module resolution, so each library file is pasted
// in with its import and export keywords removed.
//
// Settings and secrets are read from a data table (inbound_config), not from
// environment variables: Code nodes run in a task runner that does not see the
// n8n container's environment, and a table can be edited without a restart.
import { readFileSync, writeFileSync } from 'node:fs';

const GHL = 'https://services.leadconnectorhq.com';
const SLACK = 'https://slack.com/api';

// Table IDs differ per n8n instance. Pass them as TABLES='{"inbound_config":"...",...}'
// to build a workflow ready to import; without it the IDs are placeholders.
const TABLES = JSON.parse(process.env.TABLES || '{}');

function lib(...files) {
  return files.map((f) => readFileSync(new URL(`../lib/${f}`, import.meta.url), 'utf8')
    .replace(/^import \{ createHmac, timingSafeEqual \} from 'node:crypto';$/m, "const { createHmac, timingSafeEqual } = require('crypto');")
    .replace(/^import .*$/gm, '')
    .replace(/^export /gm, '')).join('\n');
}

function node(name, type, params, typeVersion, position, rest = {}) {
  return { parameters: params, id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), name, type, typeVersion, position, ...rest };
}

const table = (name) => ({ __rl: true, value: TABLES[name] || `REPLACE_WITH_${name.toUpperCase()}_TABLE_ID`, mode: 'id', cachedResultName: name });

const webhook = (name, path, pos, { raw = false, respond = 'onReceived' } = {}) => node(name, 'n8n-nodes-base.webhook', {
  httpMethod: 'POST', path, responseMode: respond, ...(respond === 'lastNode' ? { responseData: 'firstEntryJson' } : {}), options: raw ? { rawBody: true } : {},
}, 2, pos, { webhookId: path });

const code = (name, jsCode, pos) => node(name, 'n8n-nodes-base.code', { jsCode }, 2, pos);

const ifTrue = (name, expr, pos) => node(name, 'n8n-nodes-base.if', {
  conditions: {
    options: { caseSensitive: true, leftValue: '', typeValidation: 'loose' },
    conditions: [{ id: name, leftValue: expr, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
    combinator: 'and',
  },
  options: {},
}, 2.2, pos);

const getRows = (name, tableName, pos, filter) => node(name, 'n8n-nodes-base.dataTable', {
  operation: 'get', dataTableId: table(tableName),
  ...(filter ? { filters: { conditions: [{ keyName: filter[0], keyValue: filter[1] }] } } : {}),
  returnAll: true,
}, 1.1, pos, { alwaysOutputData: true, executeOnce: true });

// GoHighLevel and Slack tokens live in n8n credentials, attached after import.
const http = (name, method, url, body, pos, { headers = [], query = [], credential } = {}) => node(name, 'n8n-nodes-base.httpRequest', {
  method,
  url,
  authentication: 'genericCredentialType',
  genericAuthType: 'httpHeaderAuth',
  sendQuery: query.length > 0,
  queryParameters: { parameters: query },
  sendHeaders: headers.length > 0,
  headerParameters: { parameters: headers },
  sendBody: body != null,
  ...(body != null ? { specifyBody: 'json', jsonBody: body } : {}),
  options: { response: { response: { neverError: true } } },
}, 4.2, pos, credential ? { credentials: { httpHeaderAuth: credential } } : {});

const CRED_GHL = process.env.CRED_GHL ? JSON.parse(process.env.CRED_GHL) : undefined;
const CRED_SLACK = process.env.CRED_SLACK ? JSON.parse(process.env.CRED_SLACK) : undefined;


// ---------------------------------------------------------------- Code nodes

const REQUEST = `// Every entrance funnels through here, so that one Config lookup and one
// check serve all of them. Which trigger fired is the source.
const sources = [['Twilio SMS', 'twilio-sms'], ['Twilio call status', 'twilio-call-status'], ['Slack button', 'slack-button'], ['Every minute', 'tick']];
const hit = sources.find(([n]) => { try { return $(n).isExecuted; } catch (e) { return false; } });
const source = hit ? hit[1] : 'unknown';
const item = $input.first();
const raw = item.binary?.data?.data ? Buffer.from(item.binary.data.data, 'base64').toString('utf8') : '';
return [{ json: { source, headers: item.json.headers || {}, body: item.json.body || {}, raw } }];`;

const CHECK = `${lib('signatures.js')}

const cfg = Object.fromEntries($('Config').all().map((i) => [i.json.key, i.json.value]));
const req = $('Request').first().json;
const now = Date.now();

function out(ok, reason, event) {
  return [{ json: { ok, reason, event, settings: {
    inboundChannel: cfg.SLACK_INBOUND_CHANNEL_ID, triageChannel: cfg.SLACK_TRIAGE_CHANNEL_ID, locationId: cfg.GHL_LOCATION_ID,
  } } }];
}

if (req.source === 'tick') return out(true, '', { kind: 'tick', at: now });

if (req.source === 'twilio-sms' || req.source === 'twilio-call-status') {
  // Twilio signs the public URL it called, which behind the tunnel is not the
  // URL n8n sees. PUBLIC_BASE_URL is the one configured in Twilio.
  const url = String(cfg.PUBLIC_BASE_URL || '').replace(/\\/$/, '') + '/webhook/' + req.source;
  const p = req.body;
  const signature = req.headers['x-twilio-signature'];
  if (!signature) return out(false, 'no X-Twilio-Signature header', null);
  if (!verifyTwilio(cfg.TWILIO_AUTH_TOKEN, url, p, signature)) return out(false, 'Twilio signature does not match', null);
  // The client is the other party: From on an inbound call or text, To when
  // someone here called them back.
  const outbound = String(p.Direction || '').startsWith('outbound');
  const other = outbound ? p.To : p.From;
  const event = req.source === 'twilio-sms'
    ? { kind: 'sms', sid: p.MessageSid, from: other, body: p.Body || '', at: now }
    : { kind: 'call', sid: p.CallSid, from: other, status: p.DialCallStatus || p.CallStatus, answeredBy: outbound ? 'a call back' : 'someone', at: now };
  return out(true, '', event);
}

if (req.source === 'slack-button') {
  const ok = verifySlack(cfg.SLACK_SIGNING_SECRET, req.headers['x-slack-request-timestamp'], req.raw, req.headers['x-slack-signature'], Math.floor(now / 1000));
  if (!ok) return out(false, 'Slack signature does not match or request is stale', null);
  // The Code node sandbox has no URLSearchParams; the form body is parsed by hand.
  const field = (body, name) => {
    const pair = String(body).split('&').map((kv) => kv.split('=')).find(([k]) => k === name);
    return pair ? decodeURIComponent(String(pair[1] || '').replace(/\\+/g, ' ')) : '';
  };
  const payload = JSON.parse(field(req.raw, 'payload') || '{}');
  const action = (payload.actions || [])[0] || {};
  return out(true, '', {
    kind: action.action_id === 'triaged' ? 'triaged' : 'claim',
    sid: 'slack:' + payload.trigger_id,
    key: action.value,
    user: payload.user?.name || payload.user?.username || payload.user?.id,
    responseUrl: payload.response_url,
    at: now,
  });
}

return out(false, 'unknown source ' + req.source, null);`;

const FIRST_DELIVERY = `// The redelivered webhook stops here: its sid is already in inbound_seen.
const e = $('Check').first().json.event;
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

const settings = $('Check').first().json.settings;
const cfgRows = Object.fromEntries($('Config').all().map((i) => [i.json.key, i.json.value]));
const opts = { slaMs: Number(cfgRows.SLA_MINUTES || 10) * 60000, defaultCountry: String(cfgRows.DEFAULT_COUNTRY || '1') };
const channelFor = (a) => (String(a.key || '').startsWith('phone:') ? settings.triageChannel : settings.inboundChannel);
const finish = (a) => ({ ...a, channel: channelFor(a) });
`;

const DECIDE = `${lib('phone.js', 'contacts.js', 'inbox.js')}
${STATE_IO}
const e = $('Check').first().json.event;
const state = loadState($input.all().map((i) => i.json));
const before = JSON.parse(JSON.stringify(state));

let contacts = [];
try {
  contacts = ($('GHL: contacts by number').first().json.contacts || []).map((c) => ({
    id: c.id,
    name: [c.firstName, c.lastName].filter(Boolean).join(' ') || c.contactName || c.phone,
    phone: c.phone,
    additionalPhones: c.additionalPhones,
  }));
} catch (err) { /* claim and triage events do not search contacts */ }

// sid dedupe already happened against the data table, upstream.
const actions = handle(state, { ...e, sid: undefined }, { ...opts, contacts });
return [...changedRows(before, state), ...actions.map((a) => finish({ ...withRow(state, a), responseUrl: e.responseUrl }))].map((json) => ({ json }));`;

const WAITING = `// Threads still waiting for an answer. Each one is checked against its
// GoHighLevel conversation below: a reply sent from the GoHighLevel app is
// found by reading the conversation, not by waiting for a webhook.
const rows = $input.all().map((i) => i.json).filter((r) => r.kind === 'thread' && r.data && r.data !== 'null');
return rows.map((r) => ({ json: { contactId: r.key } }));`;

const SWEEP = `${lib('phone.js', 'contacts.js', 'inbox.js')}
${STATE_IO}
const state = loadState($('All threads').all().map((i) => i.json));
const before = JSON.parse(JSON.stringify(state));
const now = Date.now();
const actions = [];

// Latest outbound message on each waiting contact's conversation. A reply
// answers what arrived before it; the library works out which.
const waiting = $('Waiting threads').all().map((i) => i.json.contactId);
const messages = $input.all();
waiting.forEach((contactId, i) => {
  const list = messages[i]?.json?.messages?.messages || [];
  const outbound = list.filter((m) => m.direction === 'outbound').map((m) => ({ at: Date.parse(m.dateAdded), by: m.userId }));
  if (!outbound.length) return;
  const last = outbound.sort((a, b) => b.at - a.at)[0];
  actions.push(...handle(state, { kind: 'reply', contactId, channel: 'GoHighLevel', by: last.by ? 'a GoHighLevel user' : 'GoHighLevel', at: last.at }, opts));
});

actions.push(...handle(state, { kind: 'tick', at: now }, opts));
return [...changedRows(before, state), ...actions.map((a) => finish(withRow(state, a)))].map((json) => ({ json }));`;

const SUMMARY = `${lib('signatures.js', 'phone.js', 'contacts.js', 'inbox.js')}
const cfg = Object.fromEntries($('Config (command)').all().map((i) => [i.json.key, i.json.value]));
const req = $('Slack /inbound').first();
const raw = req.binary?.data?.data ? Buffer.from(req.binary.data.data, 'base64').toString('utf8') : '';
const h = req.json.headers || {};
if (!verifySlack(cfg.SLACK_SIGNING_SECRET, h['x-slack-request-timestamp'], raw, h['x-slack-signature'], Math.floor(Date.now() / 1000))) {
  return [{ json: { response_type: 'ephemeral', text: 'Request not signed by Slack.' } }];
}
const state = { seen: {}, threads: {}, triage: {} };
for (const r of $input.all().map((i) => i.json)) {
  if (!r.key || !r.data || r.data === 'null') continue;
  (r.kind === 'triage' ? state.triage : state.threads)[r.key] = JSON.parse(r.data);
}
return [{ json: { response_type: 'ephemeral', text: waitingSummary(state, Date.now()) } }];`;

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
  channel: $json.channel,
  text: $json.text,
  blocks: [
    { type: 'section', text: { type: 'mrkdwn', text: $json.text } },
    { type: 'actions', elements: [ $json.type === 'slack.triage'
      ? { type: 'button', text: { type: 'plain_text', text: 'Sorted' }, action_id: 'triaged', value: $json.key }
      : { type: 'button', text: { type: 'plain_text', text: 'Take it' }, action_id: 'claim', value: $json.key, style: 'primary' } ] }
  ]
}) }}`;

const SLACK_UPDATE_BODY = `={{ JSON.stringify({
  channel: $json.channel,
  ts: $json.ts,
  text: $json.text,
  blocks: $json.done
    ? [ { type: 'section', text: { type: 'mrkdwn', text: ':white_check_mark: ' + $json.text } } ]
    : [ { type: 'section', text: { type: 'mrkdwn', text: $json.text } },
        { type: 'actions', elements: [ $json.key.startsWith('phone:')
          ? { type: 'button', text: { type: 'plain_text', text: 'Sorted' }, action_id: 'triaged', value: $json.key }
          : { type: 'button', text: { type: 'plain_text', text: 'Take it' }, action_id: 'claim', value: $json.key } ] } ]
}) }}`;

const routeRule = (key, value) => ({
  conditions: {
    options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' },
    conditions: [{ id: key, leftValue: '={{ $json.type }}', rightValue: value, operator: { type: 'string', operation: 'equals' } }],
    combinator: 'and',
  },
  renameOutput: true,
  outputKey: key,
});

const THREAD_SCHEMA = ['key', 'kind', 'data'].map((id) => ({
  id, displayName: id, required: false, defaultMatch: false, display: true, type: 'string', readOnly: false, removed: false,
}));

// ---------------------------------------------------------------- the graph

const nodes = [
  webhook('Twilio SMS', 'twilio-sms', [0, 0]),
  webhook('Twilio call status', 'twilio-call-status', [0, 160]),
  webhook('Slack button', 'slack-interactive', [0, 320], { raw: true }),
  node('Every minute', 'n8n-nodes-base.scheduleTrigger', { rule: { interval: [{ field: 'minutes', minutesInterval: 1 }] } }, 1.2, [0, 480]),

  code('Request', REQUEST, [240, 240]),
  getRows('Config', 'inbound_config', [460, 240]),
  code('Check', CHECK, [680, 240]),
  ifTrue('Accepted?', '={{ $json.ok }}', [900, 240]),
  node('Rejected', 'n8n-nodes-base.noOp', {}, 1, [1120, 400]),
  ifTrue('Sweep?', "={{ $json.event.kind === 'tick' }}", [1120, 240]),

  getRows('Seen?', 'inbound_seen', [1340, 120], ['sid', "={{ $('Check').first().json.event.sid }}"]),
  code('First delivery?', FIRST_DELIVERY, [1560, 120]),
  node('Mark seen', 'n8n-nodes-base.dataTable', {
    operation: 'insert', dataTableId: table('inbound_seen'),
    columns: { mappingMode: 'defineBelow', value: { sid: '={{ $json.sid }}', at: '={{ $json.at }}' }, matchingColumns: [], schema: ['sid', 'at'].map((id) => ({ id, displayName: id, required: false, defaultMatch: false, display: true, type: 'string', readOnly: false, removed: false })), attemptToConvertTypes: false, convertFieldsToString: true },
    options: {},
  }, 1.1, [1780, 120]),
  ifTrue('Needs a contact?', "={{ ['sms', 'call'].includes($('Check').first().json.event.kind) }}", [2000, 120]),
  http('GHL: contacts by number', 'POST', `${GHL}/contacts/search`,
    "={{ JSON.stringify({ locationId: $('Check').first().json.settings.locationId, pageLimit: 20, query: String($('Check').first().json.event.from || '').replace(/\\D/g, '').slice(-10) }) }}",
    [2220, 40], { headers: [{ name: 'Version', value: '2021-07-28' }], credential: CRED_GHL }),
  code('Thread key', `${lib('phone.js', 'contacts.js')}
const e = $('Check').first().json.event;
const country = String(Object.fromEntries($('Config').all().map((i) => [i.json.key, i.json.value])).DEFAULT_COUNTRY || '1');
if (e.kind === 'sms' || e.kind === 'call') {
  const contacts = ($input.first().json.contacts || []).map((c) => ({ id: c.id, phone: c.phone, additionalPhones: c.additionalPhones }));
  const m = matchContact(e.from, contacts, { defaultCountry: country });
  return [{ json: { key: m.kind === 'one' ? m.contact.id : 'phone:' + (m.phone || e.from) } }];
}
return [{ json: { key: e.contactId || e.key } }];`, [2440, 120]),
  getRows('Thread', 'inbound_threads', [2660, 120], ['key', '={{ $json.key }}']),
  code('Decide', DECIDE, [2880, 120]),

  getRows('All threads', 'inbound_threads', [1340, 360]),
  code('Waiting threads', WAITING, [1560, 360]),
  http('GHL: conversation', 'GET', `${GHL}/conversations/search`, null, [1780, 360], {
    headers: [{ name: 'Version', value: '2021-04-15' }],
    query: [{ name: 'locationId', value: "={{ $('Check').first().json.settings.locationId }}" }, { name: 'contactId', value: '={{ $json.contactId }}' }],
    credential: CRED_GHL,
  }),
  http('GHL: messages', 'GET', `=${GHL}/conversations/{{ $json.conversations?.[0]?.id || 'none' }}/messages`, null, [2000, 360], {
    headers: [{ name: 'Version', value: '2021-04-15' }],
    query: [{ name: 'limit', value: '20' }],
    credential: CRED_GHL,
  }),
  code('Sweep', SWEEP, [2220, 360]),

  webhook('Slack /inbound', 'slack-command', [0, 720], { raw: true, respond: 'lastNode' }),
  getRows('Config (command)', 'inbound_config', [240, 720]),
  getRows('All threads (command)', 'inbound_threads', [460, 720]),
  code('Summary', SUMMARY, [680, 720]),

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
  }, 3.2, [3100, 240]),
  node('Save thread', 'n8n-nodes-base.dataTable', {
    operation: 'upsert', dataTableId: table('inbound_threads'),
    filters: { conditions: [{ keyName: 'key', keyValue: '={{ $json.key }}' }] },
    columns: { mappingMode: 'defineBelow', value: { key: '={{ $json.key }}', kind: '={{ $json.kind }}', data: '={{ $json.data }}' }, matchingColumns: [], schema: THREAD_SCHEMA, attemptToConvertTypes: false, convertFieldsToString: false },
    options: {},
  }, 1.1, [3540, 40]),
  http('GHL: add inbound message', 'POST', `${GHL}/conversations/messages/inbound`,
    '={{ JSON.stringify({ type: "SMS", contactId: $json.contactId, message: $json.body }) }}',
    [3320, 140], { headers: [{ name: 'Version', value: '2021-04-15' }], credential: CRED_GHL }),
  http('Slack: post', 'POST', `${SLACK}/chat.postMessage`, SLACK_POST_BODY, [3320, 260], { credential: CRED_SLACK }),
  code('Remember ts', REMEMBER_TS, [3540, 260]),
  ifTrue('Has ts?', '={{ !!$json.ts }}', [3320, 380]),
  http('Slack: update', 'POST', `${SLACK}/chat.update`, SLACK_UPDATE_BODY, [3540, 380], { credential: CRED_SLACK }),
  node('Slack: tell privately', 'n8n-nodes-base.httpRequest', {
    method: 'POST', url: '={{ $json.responseUrl }}', sendBody: true, specifyBody: 'json',
    jsonBody: '={{ JSON.stringify({ response_type: "ephemeral", replace_original: false, text: $json.text }) }}', options: {},
  }, 4.2, [3320, 500]),
];

const to = (n, index = 0) => ({ node: n, type: 'main', index });
const connections = {
  'Twilio SMS': { main: [[to('Request')]] },
  'Twilio call status': { main: [[to('Request')]] },
  'Slack button': { main: [[to('Request')]] },
  'Every minute': { main: [[to('Request')]] },
  Request: { main: [[to('Config')]] },
  Config: { main: [[to('Check')]] },
  Check: { main: [[to('Accepted?')]] },
  'Accepted?': { main: [[to('Sweep?')], [to('Rejected')]] },
  'Sweep?': { main: [[to('All threads')], [to('Seen?')]] },
  'Seen?': { main: [[to('First delivery?')]] },
  'First delivery?': { main: [[to('Mark seen')]] },
  'Mark seen': { main: [[to('Needs a contact?')]] },
  'Needs a contact?': { main: [[to('GHL: contacts by number')], [to('Thread key')]] },
  'GHL: contacts by number': { main: [[to('Thread key')]] },
  'Thread key': { main: [[to('Thread')]] },
  Thread: { main: [[to('Decide')]] },
  Decide: { main: [[to('Route')]] },
  'All threads': { main: [[to('Waiting threads')]] },
  'Waiting threads': { main: [[to('GHL: conversation')]] },
  'GHL: conversation': { main: [[to('GHL: messages')]] },
  'GHL: messages': { main: [[to('Sweep')]] },
  Sweep: { main: [[to('Route')]] },
  'Slack /inbound': { main: [[to('Config (command)')]] },
  'Config (command)': { main: [[to('All threads (command)')]] },
  'All threads (command)': { main: [[to('Summary')]] },
  Route: { main: [
    [to('Save thread')],
    [to('GHL: add inbound message')],
    [to('Slack: post')],
    [to('Slack: post')],
    [to('Has ts?')],
    [to('Slack: tell privately')],
  ] },
  'Slack: post': { main: [[to('Remember ts')]] },
  'Remember ts': { main: [[to('Save thread')]] },
  'Has ts?': { main: [[to('Slack: update')]] },
};

const workflow = { name: 'Twilio inbound to GoHighLevel, escalated to Slack', nodes, connections, settings: { executionOrder: 'v1' } };

const outFile = process.env.OUT || new URL('./workflow.json', import.meta.url);
writeFileSync(outFile, JSON.stringify(workflow, null, 2) + '\n');
console.log(`wrote ${outFile} (${nodes.length} nodes)`);
