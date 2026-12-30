'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fixture } = require('./mongo.cjs');
const { createStore } = require('../../travel-news/store');
const { coverage } = require('../../travel-news/newsCoverage');
const { runDesk, edit, dashboard, readPublic } = require('../../travel-news/desk');
const publishers = require('../../travel-news/newsPublishers.json');
const copy = require('./fixtures/news-copy.cjs');

process.env.TRAVEL_NEWS_MODEL = 'fixture';
process.env.TRAVEL_NEWS_OPENAI_KEY = 'offline';
process.env.TRAVEL_NEWS_DAILY_LIMIT = '50';
const now = new Date('2026-12-29T14:00:00Z');
const clock = () => now;
const checkedAt = now.toISOString();
const notice = (publisher, title, i) => ({
  publisher, title, date: '2026-12-29', category: 'Flights', checkedAt,
  url: new URL('/fixture/' + i, publishers.find(p => p.id === publisher).url).href,
});

async function setup(t, items) {
  const { db, store } = await fixture(t);
  await store.saveSnapshot({ version: 1, generatedAt: checkedAt, items, sources: [] });
  const change = async command => edit({ ...command, revision: (await store.head())._id }, store, now);
  await change({ action: 'mode', mode: 'auto' });
  return { db, store, change };
}

async function checkUsage(store, attempts, used) {
  const usage = await store.usage(await store.head(), '2026-12-29');
  assert.equal(usage.day.attempts, attempts);
  assert.equal(usage.day.used, used);
}

const same = [
  ['delta', 'Delta launches nonstop flights from Boston to Miami'],
  ['mia', 'Miami welcomes new Delta service from Boston'],
  ['pit', 'Delta adds Boston–Miami flights'],
  ['tpa', 'Direct service between Miami and Boston on Delta'],
  ['bna', 'Boston to Miami nonstop flights announced by Delta'],
  ['msy', 'Delta Air Lines introduces Miami to Boston service'],
  ['ict', 'Delta starts a new Boston Miami route'],
  ['reno', 'New Delta non-stop service from Miami to Boston'],
  ['avelo', 'Delta announces direct flights from Boston to Miami'],
  ['schiphol', 'Delta begins flying nonstop between Boston and Miami'],
].map(([publisher, title], i) => notice(publisher, title, i));

test('ten publishers, one event, one attempt and one automated story even after restart', async t => {
  const { db, store } = await setup(t, same);
  let calls = 0;
  const writer = async () => { calls++; return { copy, reason: '' }; };
  await runDesk(writer, store, clock);
  await runDesk(writer, createStore(db), clock);
  assert.equal(calls, 1);
  await checkUsage(store, 1, 1);
  assert.equal((await readPublic(store, now)).published.length, 1);
  assert.equal((await dashboard(store, now)).notices.length, 9); // Available for human comparison.
});

test('fixed editorial stories participate without spending a slot; updates and other routes remain candidates', async t => {
  const { store } = await setup(t, [
    notice('pit', 'New 2027 Delta flights from Singapore to Seattle', 1),
    notice('delta', 'Delta launches Seattle to Singapore nonstop flights in 2028', 2),
    notice('delta', 'Delta launches new Seattle to Sydney flights in 2027', 3),
    notice('bna', 'United adds nonstop Seattle–Singapore flights in 2027', 4),
  ]);
  const jobs = [];
  await runDesk(async item => { jobs.push(item.url.slice(-1)); return { reason: 'Offline' }; }, store, clock);
  // Story 1 was already covered. The distinct 2028 and United Singapore
  // stories precede the equally urgent Sydney story, without losing it.
  assert.deepEqual(jobs, ['2', '4', '3']);
  await checkUsage(store, 3, 0);
});

test('changes to effective dates, amounts, routes and status are distinct; only public context is shared', () => {
  const row = { notice: { title: 'New flights from Boston to Miami in May', date: '2026-12-25', category: 'Flights' },
    status: 'published', published: '2026-12-26', copy, reason: 'not for release' };
  const records = Array.from({ length: 8 }, (_, i) => ({ ...row, id: String(i),
    copy: { ...copy, title: 'Boston and Miami news item ' + i, summary: 'A'.repeat(300) } }));
  const recent = coverage([...records, { ...row, id: 'staff', status: 'draft',
    copy: { ...copy, title: 'Boston and Miami private draft' } }], now);
  assert.ok(recent.matches('Miami to Boston new direct service in May', 'Flights'));
  assert.ok(!recent.matches('Miami to Boston new direct service in June', 'Flights'));
  assert.ok(!recent.matches('Miami to Boston service resumes in May', 'Flights'));
  assert.ok(!recent.matches('New flights between Boston and Dallas in May', 'Flights'));
  const rate = coverage([{ ...row, id: 'price', notice: { ...row.notice,
    title: 'New flights from Miami to Boston for $50' } }], now);
  assert.ok(!rate.matches('New flights from Miami to Boston for $80', 'Flights'));
  const matches = recent.related('Boston flights to Miami', 'Public announcement');
  assert.equal(matches.length, 6);
  for (const match of matches) {
    assert.ok(match.summary.length <= 220);
    assert.deepEqual(Object.keys(match).sort(), ['date', 'summary', 'title']);
  }
  assert.doesNotMatch(JSON.stringify(matches), /private draft|not for release/);
  assert.ok(!coverage(records, new Date('2027-03-01')).matches(row.notice.title, 'Flights'));
});

test('recheck the latest edition after a competing publication during review', async t => {
  const { store, change } = await setup(t, same.slice(0, 2));
  await runDesk(async () => {
    const [{ id }] = (await dashboard(store, now)).notices;
    await change({ action: 'create', id });
    await change({ action: 'save', id, copy });
    await change({ action: 'publish', id });
    return { reason: '', copy: { ...copy, title: 'A direct connection is coming to two cities',
      summary: 'The first direct connection will give passengers another way to plan an upcoming business trip or weekend visit. Travelers can compare departure times and choose a convenient return leg before paying for a ticket.',
      sections: copy.sections.map(s => ({ ...s, paragraphs: s.paragraphs.map(p => 'Updated text. ' + p) })) } };
  }, store, clock);
  const state = await store.read();
  assert.match(state.items.find(i => i.status === 'draft').reason, /repeat/);
  assert.equal((await readPublic(store, now)).published.length, 1);
  await checkUsage(store, 1, 0);
});

test('changing only the generated title or the intro cannot recycle a previously published report', async t => {
  const { store } = await setup(t, [same[0], notice('bna', 'New flights from Portland to Phoenix', 20),
    notice('mia', 'New flights from Baltimore to Atlanta', 21)]);
  let calls = 0;
  await runDesk(async () => {
    calls++;
    if (calls === 1) return { copy, reason: '' };
    return { copy: { ...copy, title: 'An airline offers another seasonal trip ' + calls,
      summary: calls === 2 ? 'Latest update. ' + copy.summary : 'A different overview about a flight schedule with a new departure time for passengers booking a holiday. Before making plans travelers should check both the timetable and connection times with the operator providing transportation.',
      sections: calls === 2 ? copy.sections.map(s => ({ ...s, paragraphs: s.paragraphs.map(p => 'Another change. ' + p) })) : copy.sections },
    reason: '' };
  }, store, clock);
  assert.equal(calls, 3);
  assert.equal((await readPublic(store, now)).published.length, 1);
  assert.equal((await store.read()).items.filter(i => i.reason.includes('repeat')).length, 2);
  await checkUsage(store, 3, 1);
});

test('a publisher blocked before reading the source does not claim the event for other publishers', async t => {
  const { store } = await setup(t, same.slice(0, 3));
  const jobs = [], blocked = [];
  await runDesk(async item => {
    jobs.push(item.publisher);
    if (item.publisher === 'delta') return { copy: null, reason: 'Source denied access', sourceDenied: true };
    return { copy, reason: '' };
  }, store, clock, async () => {}, async id => { blocked.push(id); });
  assert.deepEqual(jobs, ['delta', 'mia']);
  assert.deepEqual(blocked, ['delta']);
  const { published } = await readPublic(store, now);
  assert.equal(published.length, 1);
  assert.equal(published[0].story.source.href, same[1].url);
  await checkUsage(store, 2, 1);
});
