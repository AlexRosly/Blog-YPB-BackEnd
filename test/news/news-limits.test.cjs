'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./mongo.cjs');
const { createStore } = require('../../travel-news/store.js');
const { dashboard, edit, readPublic, runDesk } = require('../../travel-news/desk.js');
const { eastern } = require('../../travel-news/newsRules.js');
const { generationLimits } = require('../../travel-news/newsCapacity');
const copy = require('./fixtures/news-copy.cjs');
const now = new Date('2026-12-31T16:00:00Z');
process.env.TRAVEL_NEWS_MODEL = 'gpt-6.2-sol';
process.env.TRAVEL_NEWS_OPENAI_KEY = 'test-only';

async function feed(store, at, size = 4) {
  const generatedAt = at.toISOString();
  const date = eastern.format(at);
  const items = Array.from({ length: size }, (_, i) => ({
    publisher: 'pit', title: 'New flight to Sample Bay route ' + (+at + i),
    date, url: 'https://blueskypit.com/season/' + (+at + i),
    category: 'Flights', checkedAt: generatedAt,
  }));
  await store.saveSnapshot({ version: 1, generatedAt, items, sources: [{ id: 'pit' }] }, generationLimits());
}

// Vary each route, summary and body so the production duplicate check stays enabled.
function approved(notice) {
  const route = notice.url.split('/').pop();
  return { reason: '', copy: {
    ...copy, title: notice.title,
    summary: 'Passengers on route ' + route + ' can check flight ' + route +
      ' and gate ' + route + ' before booking route ' + route + ' this summer. The ' + route +
      ' service leaves from terminal ' + route + ' and connects to train ' + route + ' on the return leg.',
    sections: copy.sections.map(s => ({ ...s, paragraphs: s.paragraphs.map(p => 'Route ' + route + '. ' + p) })),
  } };
}

async function setup(t, prior = 0, at = now, size = 4) {
  const { store, db } = await fixture(t);
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '50';
  const day = eastern.format(at);
  // Legacy events outside dashboard history count even if the article is no longer live.
  // The legacy attempt budget and additional start records do not block a publication.
  if (prior) {
    const settings = { mode: 'auto', modeRevision: 1, budget: { day, count: 50 } };
    const first = Date.parse(day.slice(0, 7) + '-01T12:00:00Z');
    const rows = Array.from({ length: prior }, (_, i) => ({
      _id: i + 1, settings, event: { id: 'old-' + i, action: 'auto publish',
        at: new Date(first + Math.floor(i / 50) * 86400000 + i).toISOString() },
    }));
    for (let i = 0; i < 110; i++) rows.push({
      _id: rows.length + 1, settings, event: { id: 'attempt-' + i, action: 'start', at: at.toISOString() },
    });
    await db.collection('TravelNews').insertMany(rows);
  }
  await feed(store, at, size);
  const change = async command => edit({ ...command, revision: (await store.head())._id }, store, at);
  await change({ action: 'mode', mode: 'auto' });
  const counts = async (time = at) => store.publicationCounts((await store.head())._id, eastern.format(time));
  return { store, db, change, counts };
}

test('rejections, failed calls and fact holds leave the last slot available for a real publication', async t => {
  const { store, db, change, counts } = await setup(t, 1499, now, 6);
  let calls = 0;
  const writer = async notice => {
    if (++calls === 1) return { reason: 'Insufficient evidence.', stage: 'source', code: 'weak' };
    if (calls === 2) throw new Error('offline');
    if (calls === 3) return { copy, reason: 'Unsupported number.', stage: 'facts', code: 'number' };
    return approved(notice);
  };
  await runDesk(writer, store, () => now);
  assert.equal(calls, 4);
  assert.deepEqual(await counts(), { cycle: 1, day: 1, month: 1500 });
  const { items } = await dashboard(store, now);
  assert.equal(items.filter(i => i.status === 'draft').length, 3);
  assert.equal(items.find(i => i.diagnostic?.stage === 'facts').copy.title, copy.title);
  const [{ story }] = (await readPublic(store, now)).published;
  assert.equal(story.autoPublished, true);
  await change({ action: 'withdraw', id: story.id });
  await change({ action: 'discard', id: items.find(i => !i.copy).id });
  await runDesk(writer, createStore(db), () => now);
  assert.equal(calls, 4);
  assert.deepEqual((await readPublic(store, now)).published, []);
  assert.deepEqual(await counts(), { cycle: 1, day: 1, month: 1500 });
  const usage = await store.usage(await store.head(), eastern.format(now));
  assert.equal(usage.month.remaining, 0);
  assert.equal(usage.day.attempts, 114);
  assert.equal(usage.cycles[0].attempts, 4);
  assert.equal(usage.cycles[0].used, 1);
});

test('an exhausted auto quota permits both draft generation and manual publication', async t => {
  const { store, change, counts } = await setup(t, 1500);
  let calls = 0;
  const writer = async notice => { calls++; return approved(notice); };
  await runDesk(writer, store, () => now);
  assert.equal(calls, 0);
  await change({ action: 'mode', mode: 'draft' });
  await runDesk(writer, store, () => now);
  assert.equal(calls, 4);
  const { items } = await dashboard(store, now);
  await change({ action: 'mode', mode: 'manual' });
  await change({ action: 'publish', id: items[0].id });
  const [{ story }] = (await readPublic(store, now)).published;
  assert.equal(story.aiDrafted, true);
  assert.equal(story.autoPublished, false);
  assert.deepEqual(await counts(), { cycle: 0, day: 0, month: 1500 });
});

test('a concurrent publication can close the last slot before the next model call', async t => {
  const { store, db, counts } = await setup(t, 0, now, 2);
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '1';
  const checks = [];
  await runDesk(async (_notice, { beforeModel }) => {
    checks.push(await beforeModel());
    await runDesk(approved, createStore(db), () => now);
    checks.push(await beforeModel());
    return { reason: 'No slot left.' };
  }, store, () => now);
  assert.deepEqual(checks, [true, false]);
  assert.equal((await readPublic(store, now)).published.length, 1);
  assert.deepEqual(await counts(), { cycle: 1, day: 1, month: 1 });
});

test('CAS race for slot 1500 keeps the losing draft without a second call', { timeout: 15000 }, async t => {
  const { store, db, counts } = await setup(t, 1499, now, 2);
  const jobs = [];
  let launchSecond, bothStarted, release;
  const first = new Promise(resolve => { launchSecond = resolve; });
  const ready = new Promise(resolve => { bothStarted = resolve; });
  const commit = new Promise(resolve => { release = resolve; });
  const writer = async notice => {
    jobs.push(notice.url);
    if (jobs.length === 1) launchSecond();
    if (jobs.length === 2) bothStarted();
    await ready;
    return approved(notice);
  };
  // Both finalizers must read the same revision and quota before either may append.
  const revisions = [];
  const race = candidate => runDesk(writer, { ...candidate, publicationCounts: async (revision, day) => {
    const result = await candidate.publicationCounts(revision, day);
    if (jobs.length === 2) {
      revisions.push(revision);
      if (revisions.length === 2) release();
      await commit;
    }
    return result;
  } }, () => now);
  const one = race(store);
  await first;
  await Promise.all([one, race(createStore(db))]);
  assert.equal(jobs.length, 2);
  assert.equal(new Set(jobs).size, 2);
  assert.equal(revisions[0], revisions[1]);
  assert.equal(revisions[2], revisions[0] + 1);
  assert.equal((await readPublic(store, now)).published.length, 1);
  const held = (await dashboard(store, now)).items.find(item => item.status === 'draft');
  assert.ok(held.copy);
  assert.equal(held.diagnostic.code, 'quota');
  assert.match(held.reason, /Monthly/);
  assert.deepEqual(await counts(), { cycle: 1, day: 1, month: 1500 });
});

test('an interrupted start is durable, does not spend a slot and is not resubmitted on restart', async t => {
  const { store, db, counts } = await setup(t, 1499);
  const calls = [];
  let checks = 0;
  const writer = async notice => { calls.push(notice.url); return approved(notice); };
  await assert.rejects(runDesk(writer, store, () => now, async () => {
    if (++checks === 2) throw new Error('stop');
  }), /stop/);
  assert.deepEqual(calls, []);
  assert.deepEqual(await counts(), { cycle: 0, day: 0, month: 1499 });
  const [interrupted] = (await dashboard(store, now)).items;
  await runDesk(writer, createStore(db), () => now);
  assert.equal(calls.length, 1);
  assert.notEqual(calls[0], interrupted.notice.href);
  assert.deepEqual(await counts(), { cycle: 1, day: 1, month: 1500 });
});

for (const midnight of ['2027-01-01T05:00:00Z', '2027-07-01T04:00:00Z']) {
  test('monthly limit rolls over at New York midnight ' + midnight, async t => {
    const after = new Date(midnight);
    const before = new Date(+after - 1);
    const { store, db, counts } = await setup(t, 1499, before, 2);
    let calls = 0;
    const writer = async notice => { calls++; return approved(notice); };
    await runDesk(writer, store, () => before);
    assert.equal(calls, 1);
    assert.equal((await counts()).month, 1500);
    await runDesk(writer, createStore(db), () => after);
    assert.equal(calls, 2);
    assert.equal((await counts()).month, 1500);
    assert.deepEqual(await counts(after), { cycle: 2, month: 1, day: 1 });
  });
}

test('a job spanning midnight is charged on its publication date, not its start date', async t => {
  const after = new Date('2027-01-01T05:00:00Z');
  const before = new Date(+after - 1);
  const { store, counts } = await setup(t, 1499, before, 1);
  let time = before;
  await runDesk(async notice => { time = after; return approved(notice); }, store, () => time);
  assert.equal((await counts()).month, 1499);
  assert.deepEqual(await counts(after), { cycle: 1, month: 1, day: 1 });
  assert.equal((await readPublic(store, after)).published[0].story.published, '2027-01-01');
});

test('invalid daily limit blocks generation, and manual mode remains inert', async t => {
  const { store, change, counts } = await setup(t);
  let calls = 0;
  const writer = async () => { calls++; };
  for (const value of ['0', '', '-1', '5.1', '1e1', '51', '500', '050', ' 50', '50 ', 'NaN']) {
    process.env.TRAVEL_NEWS_DAILY_LIMIT = value;
    await assert.rejects(runDesk(writer, store, () => now), /TRAVEL_NEWS_DAILY_LIMIT/);
  }
  await change({ action: 'mode', mode: 'manual' });
  await runDesk(writer, store, () => now);
  assert.equal(calls, 0);
  assert.deepEqual(await counts(), { cycle: 0, day: 0, month: 0 });
});

test('13 per snapshot and 50 per New York day persist across restarts and a limit change', async t => {
  const at = new Date('2026-12-29T16:00:00Z');
  const { store, db, counts } = await setup(t, 0, at, 14);
  let calls = 0;
  const writer = async notice => { calls++; return approved(notice); };
  const run = time => runDesk(writer, createStore(db), () => time);
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '1';
  await run(at);
  assert.equal(calls, 1);
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '50';
  for (const [i, total] of [13, 26, 39, 50, 50].entries()) {
    const time = new Date(+at + i * 60000);
    if (i) await feed(store, time, 14);
    await run(time);
    await run(time); // A restart cannot create a new cycle.
    assert.equal(calls, total);
    assert.deepEqual(await counts(), { day: total, month: total, cycle: [13, 13, 13, 11, 0][i] });
    assert.equal((await readPublic(store, time)).published.length, total);
  }
  const tomorrow = new Date('2026-12-30T05:00:00Z');
  await feed(store, tomorrow, 14);
  await run(tomorrow);
  assert.equal(calls, 63);
  assert.deepEqual(await counts(tomorrow), { day: 13, month: 63, cycle: 13 });
});

test('each valid setting has a fixed month cap and a bounded four-scan pace', () => {
  delete process.env.TRAVEL_NEWS_DAILY_LIMIT;
  assert.equal(generationLimits().dailyLimit, 5);
  for (let dailyLimit = 1; dailyLimit <= 50; dailyLimit++) {
    process.env.TRAVEL_NEWS_DAILY_LIMIT = String(dailyLimit);
    assert.deepEqual(generationLimits(), { dailyLimit, monthlyLimit: 1500, perScan: Math.ceil(dailyLimit / 4) });
  }
});

test('withheld attempts do not block later stories, repeated technical failures stop the loop', async t => {
  const { store, counts } = await setup(t, 0, now, 21);
  let calls = 0;
  await runDesk(async notice => {
    if (++calls <= 14) return { reason: 'No evidence.' };
    if (calls === 15) return approved(notice);
    throw new Error('offline');
  }, store, () => now);
  assert.equal(calls, 18);
  assert.deepEqual(await counts(), { cycle: 1, day: 1, month: 1 });
  assert.equal((await dashboard(store, now)).notices.length, 3);
});
