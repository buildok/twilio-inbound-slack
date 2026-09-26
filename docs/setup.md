# Running it against the real systems

The library, the tests and the simulator need nothing. This is what the n8n
workflow needs to run against a Twilio number, a GoHighLevel location and a
Slack workspace - and what happened when it did.

## Import

`n8n/workflow.json` is one workflow with five entrances: the Twilio SMS
webhook, the Twilio call-status webhook, the Slack button, the Slack slash
command, and a one-minute schedule. They share one state, which is why they are
one workflow. Build it with your table and credential IDs filled in:

```bash
TABLES='{"inbound_config":"...","inbound_seen":"...","inbound_threads":"..."}' \
CRED_GHL='{"id":"...","name":"..."}' CRED_SLACK='{"id":"...","name":"..."}' \
node n8n/build-workflows.mjs
```

## Data tables

| Table | Columns (all string) | Holds |
|---|---|---|
| `inbound_config` | `key`, `value` | settings and the two signing secrets |
| `inbound_seen` | `sid`, `at` | every webhook already handled |
| `inbound_threads` | `key`, `kind`, `data` | one row per contact still waiting, one per unknown number |

A thread that has been answered is written as `null`, not deleted.

Settings live in `inbound_config` rather than in environment variables. n8n
runs Code nodes in a separate task runner that does not see the n8n container's
environment, and a table can be changed without a restart.

| `inbound_config` key | What |
|---|---|
| `PUBLIC_BASE_URL` | the origin Twilio calls, exactly as configured in Twilio. The signature is computed over it |
| `TWILIO_AUTH_TOKEN` | Twilio console, account home |
| `SLACK_SIGNING_SECRET` | Slack app, Basic Information |
| `SLACK_INBOUND_CHANNEL_ID`, `SLACK_TRIAGE_CHANNEL_ID` | channel IDs, not names: `chat.update` needs the ID |
| `GHL_LOCATION_ID` | the sub-account |
| `SLA_MINUTES` | how long a message waits before Slack hears about it |
| `DEFAULT_COUNTRY` | calling code for numbers stored without one |

⚠️ Data tables have no unique constraint. Two deliveries of the same webhook
arriving within the same few milliseconds could both pass the `Seen?` check.
The webhooks answer immediately, before any slow work, so Twilio has no reason
to redeliver; if you need the window closed entirely, keep `inbound_seen` in
Postgres with a unique index on `sid`.

The GoHighLevel private integration token and the Slack bot token are n8n
Header Auth credentials (`Authorization: Bearer ...`), not table rows.

## Twilio

A paid number: **Messaging → A message comes in** →
`POST {PUBLIC_BASE_URL}/webhook/twilio-sms`. For calls, a TwiML `<Dial>` with
`action="{PUBLIC_BASE_URL}/webhook/twilio-call-status"`.

A trial account cannot buy a number, but its shared trial number accepts
inbound SMS from verified phones and forwards them to your webhook: **Try out
SMS → Inbound → Auto-Reply settings → Custom**. Those requests carry
`X-Twilio-Signature` like any other.

## GoHighLevel

A private integration token with contacts read, and conversations and
conversation messages read and write.

**Replies are found by reading the conversation, not by a webhook.** Every
minute the workflow reads the latest messages of each contact still waiting;
an outbound message newer than the unanswered ones answers them. This needs no
Marketplace app (the `OutboundMessage` webhook does), and a reply cannot be
missed because a webhook was.

## Slack

A Slack app with bot scopes `chat:write` and `commands`, **Interactivity**
pointing at `{PUBLIC_BASE_URL}/webhook/slack-interactive`, a slash command
`/inbound` at `{PUBLIC_BASE_URL}/webhook/slack-command`, and the bot invited to
both channels.

## What was run live

On 26.09.2026, against a Twilio trial number, a GoHighLevel sub-account and a
Slack workspace:

| | Result |
|---|---|
| an SMS from a real phone | signature from Twilio verified; the number, stored in the contact as `066 ...`, found it; the text landed on the contact's GoHighLevel conversation |
| two minutes without an answer | a post in the Slack channel with *Take it* |
| a second SMS while escalated | the same post updated to "2 unanswered messages", no second post |
| *Take it* | the post shows who took it |
| a reply typed in GoHighLevel | within a minute the post changed to "answered ... Nothing to do." |
| `/inbound` after that | signature verified, answered "Nothing waiting." |

Three things only the live run showed:

- GoHighLevel contact search does not see a contact created a second earlier.
  A text from a client added moments before went to triage as an unknown
  number; a minute later the same number matched. It fails the safe way -
  nothing is attached to the wrong contact or lost - but a contact created by
  an import and texted straight away will land in triage once.

- n8n's Code node sandbox has no `URLSearchParams`, which the Slack payload
  parsing used and Node has. The first button press failed on it; the form is
  now parsed by hand.
- The reply in GoHighLevel was an email that GoHighLevel refused to send
  (email is blocked on sandbox agencies). It still answered the thread: what
  counts is that someone replied in the conversation.

Not run live: missed calls (the trial documentation covers SMS only). Twilio logs warning `12300` because n8n answers the
webhook with JSON; delivery is not affected.
