import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRules, search } from './orders.js';

const CALM = 300;
const SHORTENED_LONG_CALM = 600;

function holds(found, { round, calm }) {
  assert.equal(found.broken, undefined, `${found.broken}\n${found.how?.join('\n')}`);
  assert.equal(found.whole, true);
  // In real life a round is a minute.
  assert.ok(found.longest <= calm + 6 * round, `home commands again only after ${found.longest} s`);
}

test('every order of faults around one survival, rounds in which one lost request is nothing', async (t) => {
  const found = search(await loadRules(), { round: 100 });
  t.diagnostic(`${found.worlds} worlds, home commands again after ${found.longest} s at most`);
  holds(found, { round: 100, calm: CALM });
});

test('every order of faults around a second survival, with the list of the first still unread', async (t) => {
  const found = search(await loadRules(), { round: 150, later: true });
  t.diagnostic(`${found.worlds} worlds, home commands again after ${found.longest} s at most`);
  holds(found, { round: 150, calm: SHORTENED_LONG_CALM });
});

test('every order of faults with a stand-in that lies about its list and never stops: [Turn off] brings home back', async (t) => {
  const found = search(await loadRules(), { round: 150, lying: true });
  t.diagnostic(`${found.worlds} worlds, home commands again after ${found.longest} s at most`);
  // Shortened to 450 s here, the last grant is the longest that it can hold on.
  holds(found, { round: 150, calm: 450 });
});

test('the quick copy of the search leads to the same worlds as the real one', async () => {
  const few = { round: 100, later: true, most: 4000 };
  assert.deepEqual(search(await loadRules(), few), search(await loadRules([], { quick: false }), few));
});

/** A search that finds nothing proves something only if it finds what is wrong. */
const WITHOUT = [
  ['a no holds', ['    s.declined = true;\n', ''], /survival after a no/],
  [
    'the question stays open five minutes',
    ['now - s.question_at >= DARK', 'now - s.question_at >= 0'],
    /five minutes were over/
  ],
  [
    'the last grant has to end first',
    ['now >= s.grant.not_after + MARGIN', 'true'],
    /while a grant of the stand-in runs/
  ],
  [
    'a list that was not read stays marked',
    ['if (missing) s.unread.push', 'if (false) s.unread.push'],
    /without the list/
  ],
  ['a mark needs the end of the list', ['list.final && read.up_to', 'read.up_to'], /without the list/],
  ['the judge counts anew after being away', ['if (now - state.time > GAP)', 'if (false)'], /judge itself was away/],
  ['the stand-in has a say', ["if (eye === 'dark') ask", "if (eye !== 'away') ask"], /stand-in hears home/],
  ['the stand-in is told to stop', ['stop: Boolean(open)', 'stop: false'], /never commands again/],
  [
    'closing renews nothing',
    ["s.phase === 'survival' || s.phase === 'return';", "['survival', 'return', 'closing'].includes(s.phase);"],
    /never commands again/,
    true
  ],
  ['the end of the grant is enough', ['handedOver || grantOver(s, now)', 'handedOver'], /never commands again/, true],
  ['the second box waits for the tap', ["share_people: s.kind === 'people' ?", 'share_people: true ?'], /without a tap/]
];

for (const [rule, change, expected, lying = false] of WITHOUT) {
  test(`the search goes red without the rule: ${rule}`, async () => {
    assert.match(search(await loadRules([change]), { round: lying ? 150 : 100, lying }).broken ?? 'nothing', expected);
  });
}
