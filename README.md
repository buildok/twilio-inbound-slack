# Inbound texts and missed calls that get answered once

A text or a missed call comes in on a Twilio number. It lands on the right
contact in GoHighLevel. If nobody has answered in ten minutes, it goes to Slack,
where one person takes it with a button. When somebody answers - from Slack,
from GoHighLevel, from the GoHighLevel app on their phone, or by calling back -
the Slack post says so and stops asking.

That last sentence is the actual work. An inbox has two opposite failures:

- **silence** - a text at 19:40 that nobody sees until morning
- **two answers** - three people see it, two of them reply, and the client gets
  different information from each

An escalation that only knows about itself fixes the first and causes the
second: it keeps pinging Slack about a message somebody has already answered
somewhere else. So the state here is not "was this escalated" but *which
inbound messages are still unanswered, by anyone, through any channel*.

```
$ node sim/simulate.js answered-in-ghl

=== Escalated to Slack, answered in GoHighLevel, taken off Slack
  after 10 minutes with no answer: #inbound Dana Ruiz: 1 unanswered message - "Is anyone there? The tap is still leaking."
  Sam answers from the GoHighLevel app on their phone - not from Slack
  the Slack post now reads: Dana Ruiz: answered by Sam via GoHighLevel. Nothing to do.
  open escalations half an hour later: 0
```

## What it does about it

**A reply in GoHighLevel is found by reading the conversation.** Every minute
the workflow reads the latest messages of each contact still waiting. No
Marketplace app is needed, and a reply cannot be missed because a webhook was.

**A reply answers what arrived before it, and nothing after.** Webhooks do not
arrive in order: the notice of a 10:05 reply can land after a 10:06 text. The
10:06 text is still unanswered, and it escalates on its own clock.

**A number is not a person.** Twilio sends `+14155550142`; the contact was
typed as `(415) 555-0142`. Both sides are reduced to E.164 before comparing,
and a number that cannot be read with confidence matches nothing rather than
matching the wrong client.

**An unknown number goes to a person, not into the CRM.** Creating a contact for
every unrecognised text fills GoHighLevel with delivery notices and wrong
numbers within a week. Unknown numbers get one post in a triage channel - one
per number, not one per text.

**Two contacts with the same number is its own answer.** The same person
imported twice, or a shared office line. Routing to either one splits the
conversation, so it goes to triage with both names.

**The same webhook delivered twice is handled once.** Twilio redelivers when it
did not get a timely answer. `MessageSid` / `CallSid` is the key, and the
workflow acknowledges Twilio before doing anything slow so that it has no
reason to redeliver.

**First click takes it.** The second person to press *Take it* is told, only to
them, who already has it.

**A missed call is a message; an answered call is an answer.** Calling the
client back and getting through closes the thread just like a text reply.

**Both webhooks check signatures.** The URLs are public. Twilio requests are
checked with the auth token, Slack requests with the signing secret and a
five-minute freshness limit so a captured button press cannot be replayed.

## Run live

It was run end to end on a real phone, a Twilio trial number, a GoHighLevel
sub-account and a Slack workspace: an SMS found its contact, escalated after
two minutes, was taken with the button, and was taken off Slack by a reply
typed in GoHighLevel. What was and was not run, and what the live run found,
is in [`docs/setup.md`](docs/setup.md#what-was-run-live).

## What it looks like

Dana Ruiz is a made-up client with a made-up number, so that no real phone ends
up in a public picture. Her texts went through the same webhook as a real one,
signed with the account's Twilio auth token; the first live run used a real
phone and looked the same.

A text, and nobody answers for two minutes (the SLA is set low for the demo):

![Escalation in Slack](docs/img/slack-1-escalated.png)

Somebody takes it - the post says who, and the next person to press the button
is told it is taken:

![Taken](docs/img/slack-2-taken.png)

The reply is typed in GoHighLevel, not in Slack:

![The conversation in GoHighLevel](docs/img/ghl-conversation.png)

(The email itself was blocked - GoHighLevel does not send email from sandbox
agencies. It still counts: what closes the thread is that someone replied.)

Within a minute the Slack post stops asking:

![Answered](docs/img/slack-3-answered.png)

A number that matches no contact goes to a separate channel, once per number:

![Triage](docs/img/slack-triage.png)

The workflow - five entrances, one check, one decision:

![The n8n workflow](docs/img/n8n-workflow.png)

## Run it

Nothing here needs an account, a credential or a network connection.

```bash
node --test test/          # 25 tests
node sim/simulate.js       # list the scenarios
node sim/simulate.js all   # run them
```

| Scenario | |
|---|---|
| `number-in-another-format` | a text finds a contact whose number was typed differently |
| `unknown-number` | an unknown number goes to a person, not into the CRM |
| `answered-in-ghl` | escalated to Slack, answered in GoHighLevel, taken off Slack |
| `delivered-twice` | the same webhook delivered twice is handled once |
| `two-people-click` | two people press *Take it*; then the call back closes it |

## What is in here

| | |
|---|---|
| `lib/phone.js` | a typed phone number reduced to E.164, or to nothing |
| `lib/contacts.js` | one contact, none, or several - three answers, not two |
| `lib/inbox.js` | what is still unanswered, what to escalate, what to take off Slack |
| `lib/signatures.js` | Twilio and Slack request signatures |
| `sim/` | a stand-in for Twilio, GoHighLevel and Slack, and the five scenarios |
| `n8n/` | the workflow, generated from the library by `build-workflows.mjs`; settings come from an n8n data table |
| `docs/setup.md` | what to configure in Twilio, GoHighLevel, Slack and n8n |

The Code nodes in the workflow are the library files pasted in by the build
script, not a retyped copy, so the tests describe what n8n runs.

## Licence

MIT.
