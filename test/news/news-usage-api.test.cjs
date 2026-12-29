'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const { fixture } = require('./mongo.cjs');
const { travelNewsRouter } = require('../../routes/travelNews');
const { edit } = require('../../travel-news/desk');
const { tick } = require('../../travel-news/worker');
const { eastern } = require('../../travel-news/newsRules');

const usagePath = '/public?view=usage';

async function setup(t) {
  const { store, db } = await fixture(t);
  const app = express();
  app.use('/blog/api/travel-news', travelNewsRouter(() => db));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/blog/api/travel-news';
  async function get(path = usagePath, status = 200) {
    const response = await fetch(base + path);
    assert.equal(response.status, status);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.match(response.headers.get('x-robots-tag'), /noindex/);
    return response.json();
  }
  process.env.TRAVEL_NEWS_OPENAI_KEY = 'test-only-private-key';
  process.env.TRAVEL_NEWS_MODEL = 'test-only-private-model';
  process.env.TRAVEL_NEWS_GATEWAY_SECRET = 'test-only-private-gateway'.repeat(2);
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '50';
  return { get, store, db };
}

function scan(now, items = []) {
  return { version: 1, generatedAt: now.toISOString(), items,
    sources: [{ id: 'pit', failures: 0, unavailable: false, error: false }] };
}

// Check the entire response, so a future projection cannot silently expose
// an article identifier, a reason, a secret or extra fields from the journal.
function check(view, status, cycles = [], starts = []) {
  assert.equal(new Date(view.asOf).toISOString(), view.asOf);
  const date = eastern.format(new Date(view.asOf));
  const month = date.slice(0, 7);
  const yesterday = new Date(Date.parse(date) - 86400000).toISOString().slice(0, 10);
  const lastMonth = new Date(Date.parse(month + '-01') - 86400000).toISOString().slice(0, 7);
  const counts = period => ({
    period, used: starts.filter(at => eastern.format(at).startsWith(period)).length,
  });
  const quota = (period, limit) => {
    const value = counts(period);
    return { ...value, limit: status === 'ready' ? limit : null,
      remaining: status === 'ready' ? limit - value.used : null };
  };
  assert.deepEqual(view, {
    version: 1, asOf: view.asOf, timeZone: 'America/New_York', status,
    day: quota(date, 50), month: quota(month, 1500),
    previousDay: counts(yesterday), previousMonth: counts(lastMonth), cycles,
  });
}

test('anonymous usage is separate from news and the protected desk, including the first zero-start cycle', async t => {
  const { get, store } = await setup(t);
  check(await get(), 'pending');
  assert.deepEqual(await get('/public'), { version: 1, published: [], snapshot: null });
  const now = new Date();
  const old = scan(new Date(+now - 86400000));
  await store.saveSnapshot(old);
  assert.deepEqual((await get('/public')).snapshot, old);
  check(await get(), 'pending');
  const snapshot = scan(now);
  await tick(store, { clock: () => now, run: async () => snapshot });
  // Blog API and worker can have different PM2 environments.
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '17';
  const expected = [{ generatedAt: now.toISOString(), used: 0, limit: 13, remaining: 13 }];
  check(await get(), 'ready', expected);
  assert.deepEqual(await get('/public'), { version: 1, published: [], snapshot });
  await get('/desk?view=usage', 403);
  check(await get(), 'ready', expected);
});

test('a live reservation is visible before the writer returns and remains spent after interruption', async t => {
  const { get, store } = await setup(t);
  const now = new Date();
  await edit({ revision: 0, action: 'mode', mode: 'auto' }, store, now);
  const item = { publisher: 'pit', title: 'New nonstop service to Sample Bay starts in May',
    date: eastern.format(now), url: 'https://blueskypit.com/season/', category: 'Flights',
    checkedAt: now.toISOString(), body: 'private source body' };
  const run = async () => scan(now, [item]);
  check(await get(), 'pending');
  let inFlight;
  let stopping = false;
  const writer = async () => {
    inFlight = await get();
    stopping = true;
    return { reason: 'private review' };
  };
  await assert.rejects(tick(store, { clock: () => now, run, writer, stopping: () => stopping }), /stopping/);
  const expected = [{ generatedAt: now.toISOString(), used: 1, limit: 13, remaining: 12 }];
  check(inFlight, 'ready', expected, [now]);
  const { items, revision } = await store.read();
  assert.equal(items[0].status, 'draft');
  await edit({ action: 'discard', id: items[0].id, revision }, store, now);
  assert.deepEqual((await get('/public')).published, []);
  check(await get(), 'ready', expected, [now]);
});

test('a start plus its automatic publication costs one slot, followed by an idle cycle with a fresh allowance', async t => {
  const { get, store } = await setup(t);
  const now = new Date();
  const first = new Date(+now - 7 * 3600000);
  await edit({ revision: 0, action: 'mode', mode: 'auto' }, store, first);
  const item = { publisher: 'pit', title: 'New nonstop service to Sample Bay starts in May',
    date: eastern.format(first), url: 'https://blueskypit.com/season/', category: 'Flights',
    checkedAt: first.toISOString() };
  const copy = require('./fixtures/news-copy.cjs');
  const writer = async () => ({ copy, reason: '' });
  await tick(store, { clock: () => first, run: async () => scan(first, [item]), writer });
  const previous = { generatedAt: first.toISOString(), used: 1, limit: 13, remaining: 12 };
  check(await get(), 'ready', [previous], [first]);
  assert.equal((await get('/public')).published[0].story.autoPublished, true);
  await tick(store, { clock: () => now, run: async () => scan(now), writer });
  const latest = { generatedAt: now.toISOString(), used: 0, limit: 13, remaining: 13 };
  check(await get(), 'ready', [latest, previous], [first]);
});

test('invalid worker limit is reported without falling back to API configuration or blocking ordinary news', async t => {
  const { get, store } = await setup(t);
  const now = new Date();
  await edit({ revision: 0, action: 'mode', mode: 'draft' }, store, now);
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '51';
  await assert.rejects(tick(store, { clock: () => now, run: async () => scan(now) }), /TRAVEL_NEWS_DAILY_LIMIT/);
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '50';
  check(await get(), 'invalid', [{ generatedAt: now.toISOString(), used: 0, limit: null, remaining: null }]);
  assert.deepEqual((await get('/public')).snapshot, scan(now));
});

test('statistics errors neither zero-fill the counters nor poison the ordinary route or the next read', async t => {
  const { get, store, db } = await setup(t);
  const now = new Date();
  await tick(store, { run: async () => scan(now), clock: () => now });
  const expected = await get('/public');
  const collection = db.collection('TravelNews');
  const doc = { _id: 2, settings: { mode: 'manual' },
    event: { action: 'start', at: 'private-malformed-time', id: 'private-story' } };
  await collection.insertOne(doc);
  const error = await get(usagePath, 503);
  assert.deepEqual(error, { error: 'Travel News unavailable. Refresh before retrying.' });
  assert.deepEqual(await get('/public'), expected);
  // Repair only the test fixture at the same revision to exercise error eviction.
  await collection.updateOne({ _id: 2 }, { $set: { 'event.action': 'discard' } });
  const before = await collection.countDocuments();
  const views = await Promise.all(Array.from({ length: 8 }, () => get()));
  for (const view of views) check(view, 'ready',
    [{ generatedAt: now.toISOString(), used: 0, limit: 13, remaining: 13 }]);
  assert.equal(await collection.countDocuments(), before);
});

for (const midnight of ['2027-01-01T05:00:00Z', '2027-07-01T04:00:00Z']) {
  test('the full 1500-start journal, one cycle straddling NY midnight and period rollover ' + midnight, async t => {
    const { store, db } = await fixture(t);
    const after = new Date(midnight);
    const before = new Date(+after - 1);
    const day = eastern.format(before);
    const month = day.slice(0, 7);
    const start = Date.parse(day) - 29 * 86400000 + 12 * 3600000;
    const settings = (date, count) => ({ mode: 'auto', budget: { date, count } });
    const rows = Array.from({ length: 1499 }, (_, i) => {
      const at = new Date(start + Math.floor(i / 50) * 86400000 + i);
      return { _id: i + 1, settings: settings(eastern.format(at), i % 50 + 1),
        event: { action: 'start', at: at.toISOString(), id: 'private-' + i } };
    });
    await db.collection('TravelNews').insertMany(rows);
    await store.saveSnapshot(scan(before), { dailyLimit: 50, monthlyLimit: 1500, perScan: 13 });
    await store.append(1500, settings(day, 50), { event: { action: 'start', at: before.toISOString() } });
    const top = await store.head();
    const next = eastern.format(after);
    const earlier = await store.usage(top, day);
    assert.deepEqual(earlier.day, { period: day, used: 50, limit: 50, remaining: 0 });
    assert.deepEqual(earlier.month, { period: month, used: 1500, limit: 1500, remaining: 0 });
    assert.equal(earlier.cycles[0].used, 1);
    const rollover = await store.usage(top, next);
    assert.equal(rollover.day.used, 0);
    assert.equal(rollover.month.remaining, 1500);
    await store.append(top._id, settings(next, 1), { event: { action: 'start', at: after.toISOString() } });
    assert.deepEqual(await store.usage(top, day), earlier);
    const report = await store.usage(await store.head(), next);
    assert.deepEqual(report.previousDay, { period: day, used: 50 });
    assert.deepEqual(report.previousMonth, { period: month, used: 1500 });
    assert.deepEqual(report.day, { period: next, used: 1, limit: 50, remaining: 49 });
    assert.deepEqual(report.month, { period: next.slice(0, 7), used: 1, limit: 1500, remaining: 1499 });
    assert.deepEqual(report.cycles, [{ generatedAt: before.toISOString(), used: 2, limit: 13, remaining: 11 }]);
  });
}

test('retains twelve scans independently of daily totals and flags a conflicting legacy budget', async t => {
  const { store } = await fixture(t);
  const now = new Date('2026-12-29T12:00:00Z');
  const day = eastern.format(now);
  for (let i = 0; i < 14; i++) {
    const at = new Date(+now + i * 1000);
    const limits = i < 13 ? { dailyLimit: 17, monthlyLimit: 1500, perScan: 5 }
      : { dailyLimit: 50, monthlyLimit: 1500, perScan: 13 };
    await store.saveSnapshot(scan(at), limits);
    await store.append(2 * i + 1, { mode: 'auto', budget: { date: day, count: i + 1 } },
      { event: { action: 'start', at: at.toISOString() } });
  }
  const report = await store.usage(await store.head(), day);
  assert.equal(report.status, 'ready');
  assert.equal(report.cycles.length, 12);
  assert.equal(report.cycles[0].remaining, 12);
  assert.equal(report.cycles[1].remaining, 4);
  assert.equal(report.cycles.at(-1).generatedAt, new Date(+now + 2000).toISOString());
  assert.equal(report.day.used, 14);
  assert.equal(report.month.used, 14);
  await store.append(28, { mode: 'auto', budget: { date: day, count: 16 } }, {});
  const conflict = await store.usage(await store.head(), day);
  assert.equal(conflict.status, 'inconsistent');
  assert.equal(conflict.day.remaining, null);
});
