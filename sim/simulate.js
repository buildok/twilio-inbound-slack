// Five scenarios, each one a way an inbound inbox goes wrong when it is
// written the obvious way. Run them: node sim/simulate.js all
//
// Nothing here needs an account, a credential or a network connection.

import { createWorld, MIN } from './world.js';

const open = (w) => w.world.slack.posts.filter((p) => p.open);

const scenarios = {
  'number-in-another-format': {
    title: 'A text finds a contact whose number was typed differently',
    run(print) {
      const w = createWorld();
      print('Dana is stored in GoHighLevel as "(415) 555-0142"; Twilio sends +14155550142');
      w.sms('SM1', '+14155550142', 'Hi, can we move Thursday to 3pm?');
      const m = w.world.ghl.messages[0];
      print(`message lands on contact ${m.contactId} (Dana Ruiz): "${m.body}"`);
      print(`contacts in GoHighLevel: ${w.world.ghl.contacts.length} - nothing created`);
    },
  },

  'unknown-number': {
    title: 'An unknown number goes to a person, not into the CRM',
    run(print) {
      const w = createWorld();
      w.sms('SM1', '+14155550000', 'Is this the plumber?');
      w.advance(2 * MIN);
      w.sms('SM2', '415-555-0000', 'hello??');
      print(`contacts in GoHighLevel: ${w.world.ghl.contacts.length} - unchanged`);
      print(`triage posts in Slack: ${w.world.slack.posts.length}, not one per text:`);
      print(`  ${w.world.slack.posts[0].channel} ${w.world.slack.posts[0].text}`);
    },
  },

  'answered-in-ghl': {
    title: 'Escalated to Slack, answered in GoHighLevel, taken off Slack',
    run(print) {
      const w = createWorld();
      w.sms('SM1', '+14155550142', 'Is anyone there? The tap is still leaking.');
      w.advance(10 * MIN);
      w.tick();
      print(`after 10 minutes with no answer: ${open(w).map((p) => `${p.channel} ${p.text}`).join('')}`);
      w.advance(3 * MIN);
      w.reply('c1', 'GoHighLevel', 'Sam');
      print('Sam answers from the GoHighLevel app on their phone - not from Slack');
      print(`the Slack post now reads: ${w.world.slack.posts[0].text}`);
      w.advance(30 * MIN);
      w.tick();
      print(`open escalations half an hour later: ${open(w).length}`);
    },
  },

  'delivered-twice': {
    title: 'The same webhook delivered twice is handled once',
    run(print) {
      const w = createWorld();
      w.sms('SM1', '+14155550142', 'Running 10 minutes late');
      w.advance(15 * 1000);
      print('Twilio redelivers SM1 fifteen seconds later');
      const second = w.sms('SM1', '+14155550142', 'Running 10 minutes late');
      print(`actions for the redelivery: ${second.length}`);
      print(`messages on Dana's contact: ${w.world.ghl.messages.length}`);
      w.advance(10 * MIN);
      w.tick();
      print(`Slack posts after the SLA: ${w.world.slack.posts.length}`);
    },
  },

  'two-people-click': {
    title: 'Two people press "Take it" at the same time',
    run(print) {
      const w = createWorld();
      w.call('CA1', '+14155550199', 'no-answer');
      w.advance(10 * MIN);
      w.tick();
      print(`missed call escalated: ${w.world.slack.posts[0].text}`);
      w.claim('c2', 'Sam');
      w.claim('c2', 'Alex');
      print(`the post: ${w.world.slack.posts[0].text}`);
      print(`Alex sees, privately: ${w.world.slack.ephemeral[0].text}`);
      w.advance(4 * MIN);
      w.call('CA2', '+14155550199', 'completed', 'Sam');
      print(`Sam calls back and gets through; the post: ${w.world.slack.posts[0].text}`);
    },
  },
};

const name = process.argv[2];
const list = name === 'all' ? Object.keys(scenarios) : [name];
if (!name || !list.every((n) => scenarios[n])) {
  console.log('Scenarios:');
  for (const [k, v] of Object.entries(scenarios)) console.log(`  ${k.padEnd(26)} ${v.title}`);
  console.log('\nnode sim/simulate.js <name> | all');
  process.exit(name ? 1 : 0);
}
for (const n of list) {
  console.log(`\n=== ${scenarios[n].title}`);
  scenarios[n].run((line) => console.log('  ' + line));
}
