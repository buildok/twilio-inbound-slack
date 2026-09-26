# Running it against the real systems

The library, the tests and the simulator need nothing. This is what the n8n
workflow needs to run against a real Twilio number, a GoHighLevel location and
a Slack workspace.

## Import

`n8n/workflow.json` is one workflow with five entrances: two Twilio webhooks,
the GoHighLevel outbound-message webhook, the Slack button, the Slack slash
command, and a one-minute schedule. They share one state, which is why they are
one workflow.

## Data tables

Create two n8n Data Tables and select them in the nodes marked
`REPLACE_WITH_..._TABLE_ID`:

| Table | Columns | Holds |
|---|---|---|
| `inbound_seen` | `sid`, `at` (string) | every webhook already handled |
| `inbound_threads` | `key`, `kind`, `data` (string) | one row per contact still waiting, one per unknown number |

A thread that has been answered is written as `null`, not deleted.

⚠️ Data tables have no unique constraint. Two deliveries of the same webhook
arriving within the same few milliseconds could both pass the `Seen?` check.
The workflow narrows that window by acknowledging Twilio before doing anything
slow, so Twilio has no reason to redeliver; if you need it closed entirely,
keep `inbound_seen` in Postgres with a unique index on `sid`.

## Environment

| Variable | What |
|---|---|
| `PUBLIC_BASE_URL` | the origin Twilio calls, exactly as configured in Twilio. The signature is computed over it |
| `TWILIO_AUTH_TOKEN` | Twilio console → Account info |
| `SLACK_SIGNING_SECRET` | Slack app → Basic Information |
| `SLACK_INBOUND_CHANNEL_ID`, `SLACK_TRIAGE_CHANNEL_ID` | channel IDs, not names: `chat.update` needs the ID |
| `GHL_LOCATION_ID` | the sub-account |
| `GHL_CONVERSATION_PROVIDER_ID` | the custom SMS provider the inbound messages are logged under |
| `SLA_MINUTES` | how long a message waits before Slack hears about it. Default 10 |
| `DEFAULT_COUNTRY` | calling code for numbers stored without one. Default `1` |

The Code nodes need `require('crypto')` for the signature checks:
`NODE_FUNCTION_ALLOW_BUILTIN=crypto`. They read `$env`, so env access must not
be blocked for Code nodes (`N8N_BLOCK_ENV_ACCESS_IN_NODE=false`).

Credentials are n8n credentials, not variables: a Header Auth credential with
`Authorization: Bearer <GoHighLevel private integration token>` on the two
GoHighLevel nodes, and one with the Slack bot token on the Slack nodes.

## Twilio

On the phone number:

- **Messaging → A message comes in:** `POST {PUBLIC_BASE_URL}/webhook/twilio-sms`
- **Voice:** a TwiML `<Dial>` to your team with
  `action="{PUBLIC_BASE_URL}/webhook/twilio-call-status"`, so the workflow hears
  `DialCallStatus` once the call ends: `completed` is an answer, `no-answer`
  and `busy` are a message waiting for one.

⚠️ If the number is already connected to GoHighLevel natively, GoHighLevel logs
the text itself. Remove the `GHL: add inbound message` node, or every message
appears twice on the contact.

## GoHighLevel

- A private integration token with `contacts.readonly` and
  `conversations/message.write`.
- The `OutboundMessage` webhook pointing at
  `{PUBLIC_BASE_URL}/webhook/ghl-outbound`. This is what takes an escalation
  off Slack when somebody answers from the GoHighLevel web app or phone app.
- Check contact search on your location before relying on it: the workflow
  searches by the last ten digits and decides locally, after normalising, which
  of the candidates is the number. The search only has to find candidates.

## Slack

A Slack app with:

- bot scopes `chat:write` and `commands`
- **Interactivity** request URL `{PUBLIC_BASE_URL}/webhook/slack-interactive`
- a slash command `/inbound` pointing at `{PUBLIC_BASE_URL}/webhook/slack-command`
- the bot invited to both channels

Slack wants an answer to a button press within three seconds. The workflow
acknowledges first and updates the message afterwards.

## What was not run

The workflow is generated from the library and checked for structure, but it
has not been run against a live Twilio number, GoHighLevel location or Slack
workspace. The behaviour is what the tests and the simulator show; the wiring
is where to look first if something does not arrive.
