'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./mongo.cjs');
const { createStore } = require('../../travel-news/store.js');
const { dashboard, edit, readPublic, runDesk } = require('../../travel-news/desk.js');
const { eastern } = require('../../travel-news/newsRules.js');
const copy = require('./fixtures/news-copy.cjs');
const now = new Date('2026-12-31T16:00:00Z');
process.env.TRAVEL_NEWS_MODEL = 'gpt-6.2-sol';
process.env.TRAVEL_NEWS_OPENAI_KEY = 'test-only';

async function feed(store, at, size = 20) {
  const generatedAt = at.toISOString();
  const date = eastern.format(at);
  const items = Array.from({ length: size }, (_, i) => ({
    publisher: 'pit', title: 'New flight to Sample Bay ' + date + ' route ' + i,
    date, url: 'https://blueskypit.com/season/' + date + '/' + i,
    category: 'Flights', checkedAt: generatedAt,
  }));
  await store.saveSnapshot({ version: 1, generatedAt, items, sources: [{ id: 'pit' }] });
}

async function setup(t, prior = 0, at = now) {
  const { store, db } = await fixture(t);
  delete process.env.TRAVEL_NEWS_DAILY_LIMIT;
  // Older start events may be outside the last 100 displayed entries and
  // need not have a surviving article or a per-event budget after import.
  const month = eastern.format(at).slice(0, 7);
  if (prior) {
    const rows = Array.from({ length: prior }, (_, i) => ({
      _id: i + 1, settings: { mode: 'manual', modeRevision: 0 },
      event: { id: 'seed-' + i, action: 'start',
        at: new Date(Date.parse(month + '-01T12:00:00Z') + Math.floor(i / 50) * 86400000 + i).toISOString() },
    }));
    await db.collection('TravelNews').insertMany(rows);
  }
  await feed(store, at);
  const change = async command => edit({ ...command, revision: (await store.head())._id }, store, at);
  await change({ action: 'mode', mode: 'draft' });
  const count = async () => store.countStarts((await store.head())._id, month);
  return { store, db, change, count };
}

test('failed final slot stays spent after discard, mode change and restart, while manual edits remain possible', async t => {
  const { store, db, change, count } = await setup(t, 1499);
  const calls = [];
  const writer = async () => { calls.push(await count()); throw new Error('offline'); };
  await runDesk(writer, store, () => now);
  assert.deepEqual(calls, [1500]);
  const [item] = (await dashboard(store, now)).items;
  assert.equal(item.status, 'draft');
  await change({ action: 'discard', id: item.id });
  await change({ action: 'mode', mode: 'auto' });
  await runDesk(writer, createStore(db), () => now);
  assert.deepEqual(calls, [1500]);
  assert.equal(await count(), 1500);
  const [notice] = (await dashboard(store, now)).notices;
  await change({ action: 'create', id: notice.id });
  assert.equal(await count(), 1500);
  assert.deepEqual((await readPublic(store, now)).published, []);
});

test('two schedulers racing for reservation 1500 cannot both reach the writer', async t => {
  const { store, db, count } = await setup(t, 1499);
  let calls = 0;
  const writer = async () => { calls++; return { copy, reason: '' }; };
  // Synchronize the two reads to exercise the conflicting revision insert.
  let arrived = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const race = candidate => runDesk(writer, { ...candidate, countStarts: async (...args) => {
    const n = await candidate.countStarts(...args);
    if (++arrived === 2) release();
    await gate;
    return n;
  } }, () => now);
  const outcomes = await Promise.allSettled([race(store), race(createStore(db))]);
  assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(outcomes.find(r => r.status === 'rejected').reason.status, 409);
  assert.equal(calls, 1);
  assert.equal(await count(), 1500);
});

test('a stop between reservation and writing does not give the slot back', async t => {
  const { store, count } = await setup(t, 1499);
  let calls = 0;
  let checks = 0;
  const writer = async () => { calls++; };
  await assert.rejects(runDesk(writer, store, () => now, async () => {
    if (++checks === 2) throw new Error('stop');
  }), /stop/);
  await runDesk(writer, store, () => now);
  assert.equal(calls, 0);
  assert.equal(await count(), 1500);
});

for (const midnight of ['2027-01-01T05:00:00Z', '2027-07-01T04:00:00Z']) {
  test('monthly limit rolls over at New York midnight ' + midnight, async t => {
    const after = new Date(midnight);
    const before = new Date(+after - 1);
    const { store, db, count } = await setup(t, 1499, before);
    let calls = 0;
    const writer = async () => { calls++; return { copy, reason: '' }; };
    await runDesk(writer, store, () => before);
    assert.equal(calls, 1);
    assert.equal(await count(), 1500);
    await feed(store, after);
    await runDesk(writer, createStore(db), () => after);
    assert.equal(calls, 3);
    assert.equal(await count(), 1500);
    assert.equal(await store.countStarts((await store.head())._id, eastern.format(after).slice(0, 7)), 2);
    assert.equal((await store.read()).budget.count, 2);
  });
}

test('daily pace is independent of the shared monthly limit and resets the next day', async t => {
  const { store, count } = await setup(t);
  let calls = 0;
  const writer = async () => { calls++; return { copy, reason: '' }; };
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '1';
  await runDesk(writer, store, () => now);
  await runDesk(writer, store, () => now);
  assert.equal(calls, 1);
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '17';
  for (const expected of [6, 11, 16, 17, 17]) {
    await runDesk(writer, store, () => now);
    assert.equal(calls, expected);
  }
  assert.equal(await count(), 17);
  const next = new Date(+now + 86400000);
  await feed(store, next);
  await runDesk(writer, store, () => next);
  assert.equal(calls, 22);
});

test('invalid daily limit blocks generation, and manual mode remains inert', async t => {
  const { store, change, count } = await setup(t);
  let calls = 0;
  const writer = async () => { calls++; };
  for (const value of ['0', '', '-1', '5.1', '1e1', '51', '500', '050', ' 50', '50 ', 'NaN']) {
    process.env.TRAVEL_NEWS_DAILY_LIMIT = value;
    await assert.rejects(runDesk(writer, store, () => now), /TRAVEL_NEWS_DAILY_LIMIT/);
  }
  await change({ action: 'mode', mode: 'manual' });
  await runDesk(writer, store, () => now);
  assert.equal(calls, 0);
  assert.equal(await count(), 0);
});

test('50/day allows at most 13 per scan, keeps a prior reservation, and resets on the next New York day', async t => {
  const at = new Date('2026-12-29T16:00:00Z');
  const { store, db, count } = await setup(t, 0, at);
  const calls = [];
  const writer = async notice => {
    calls.push(notice.url);
    return { reason: 'Fixture withheld' };
  };
  // One start made under the previous setting must still count after the raise.
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '1';
  await runDesk(writer, store, () => at);
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '50';
  const start = new Date(+at + 1);
  await feed(store, start, 56);
  for (const expected of [14, 27, 40, 50, 50]) {
    await runDesk(writer, createStore(db), () => start);
    assert.equal(calls.length, expected);
    assert.equal(await count(), expected);
  }
  assert.equal(new Set(calls).size, 50);
  const tomorrow = new Date('2026-12-30T05:00:00Z');
  await feed(store, tomorrow);
  await runDesk(writer, store, () => tomorrow);
  assert.equal(calls.length, 63);
  assert.equal((await store.read()).budget.count, 13);
  assert.equal(await count(), 63);
});

test('each valid setting has a fixed month cap and a bounded four-scan pace', () => {
  const { generationLimits } = require('../../travel-news/newsCapacity');
  delete process.env.TRAVEL_NEWS_DAILY_LIMIT;
  assert.equal(generationLimits().dailyLimit, 5);
  for (let dailyLimit = 1; dailyLimit <= 50; dailyLimit++) {
    process.env.TRAVEL_NEWS_DAILY_LIMIT = String(dailyLimit);
    assert.deepEqual(generationLimits(), { dailyLimit, monthlyLimit: 1500, perScan: Math.ceil(dailyLimit / 4) });
  }
});

test('50th reservation may publish, while another new notice cannot start on the same day', async t => {
  const { store, db, change } = await setup(t);
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '50';
  await change({ action: 'mode', mode: 'auto' });
  const at = new Date(+now + 1);
  await feed(store, at, 52);
  let calls = 0;
  const writer = async () => ++calls === 50 ? { copy, reason: '' } : { reason: 'No verified article' };
  for (const expected of [13, 26, 39, 50, 50]) {
    await runDesk(writer, createStore(db), () => at);
    assert.equal(calls, expected);
  }
  const result = await readPublic(store, at);
  assert.equal(result.published.length, 1);
  assert.equal(result.published[0].story.autoPublished, true);
  assert.equal((await store.read()).budget.count, 50);
});
