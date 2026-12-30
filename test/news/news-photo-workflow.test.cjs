'use strict';

const { once } = require('node:events');
const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const { fixture } = require('./mongo.cjs');
const { tick } = require('../../travel-news/worker');
const { edit, runDesk, readPublic, dashboard } = require('../../travel-news/desk');
const { enrichPublished } = require('../../travel-news/newsPhotos');
const { selectPhoto } = require('../../travel-news/newsPhotoSelect');
const { travelNewsRouter } = require('../../routes/travelNews');
const copy = require('./fixtures/news-copy.cjs');
const library = require('../../travel-news/photo-library/verified.json');
const now = new Date('2026-12-29T16:00:00Z');
const clock = () => now;
const day = '2026-12-29';
const target = library[0];
const title = 'Vashon Water Taxi announces more weekend departures';
const snapshot = { version: 1, generatedAt: now.toISOString(), sources: [{ id: 'kingcounty' }],
  items: [{ publisher: 'kingcounty', title, date: day, url: target.article, checkedAt: now.toISOString(), category: 'Destinations' }] };
const options = { clock, fetcher: async () => new Response('', { status: 403 }) };
const writer = async () => ({ copy: { ...copy, title: 'Vashon Water Taxi restores weekend sailings' }, reason: '' });
async function setup(t, mode = 'auto', start = true) {
  const { db, store } = await fixture(t);
  process.env.TRAVEL_NEWS_OPENAI_KEY = 'offline';
  process.env.TRAVEL_NEWS_MODEL = 'offline';
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '50';
  const change = async command => edit({ revision: (await store.head())?._id || 0, ...command }, store, now);
  await change({ action: 'mode', mode });
  if (start) {
    await store.saveSnapshot(snapshot, { dailyLimit: 50, monthlyLimit: 1500, perScan: 13 });
    await runDesk(writer, store, clock);
  }
  return { db, store, change, usage: async () => store.usage(await store.head(), day) };
}

test('photo-only backfill changes neither quota, date, text nor URL and is idempotent across concurrent runs', async t => {
  const { db, store, usage } = await setup(t);
  const before = await readPublic(store, now);
  assert.equal(before.published.length, 1);
  const stats = await usage();
  const baseline = (await store.read()).items[0];
  assert.equal(stats.day.used, 1);
  const results = await Promise.all([enrichPublished(db, options), enrichPublished(db, options)]);
  assert.equal(results.reduce((n, r) => n + r.attached, 0), 1);
  assert.equal((await enrichPublished(db, options)).checked, 0);
  assert.deepEqual(await usage(), stats);
  const current = await readPublic(store, now);
  assert.equal(current.published[0].story.photo.src, '/travel-news/photos/' + target.id + '.webp');
  current.published[0].story.photo = before.published[0].story.photo;
  assert.deepEqual(current, before);
  const { photo, photoEvidence, ...rest } = (await store.read()).items[0];
  assert.deepEqual(rest, baseline);
  assert.equal(photoEvidence.sha256, target.originalSha256);
  assert.equal(photo.credit, target.photo.credit);
  process.env.TRAVEL_NEWS_PHOTOS_ENABLED = 'false';
  try {
    const hidden = await readPublic(store, now);
    assert.deepEqual(hidden, before);
  } finally { delete process.env.TRAVEL_NEWS_PHOTOS_ENABLED; }
  const desk = await dashboard(store, now);
  assert.equal(desk.events.filter(e => e.action === 'photo attached').length, 1);
  assert.doesNotMatch(JSON.stringify(desk), /photoEvidence|originalSha256|upload\.wikimedia/);
});

test('private, withdrawn and human-edited reports do not get a stale automatic photo', async t => {
  const { db, store, change, usage } = await setup(t, 'draft');
  assert.equal((await enrichPublished(db, options)).checked, 0);
  const id = (await store.read()).items[0].id;
  await change({ action: 'publish', id });
  const results = await enrichPublished(db, { ...options, select: async (row, config) => {
    const selected = await selectPhoto(row, config);
    await change({ action: 'withdraw', id });
    await change({ action: 'save', id, copy });
    return selected;
  } });
  assert.equal(results.changed, 1);
  assert.equal((await store.read()).items[0].photo, undefined);
  assert.equal((await readPublic(store, now)).published.length, 0);
  assert.equal((await usage()).day.used, 0);
  assert.equal((await enrichPublished(db, options)).checked, 0);
});

test('a photo outage after publication cannot cause failed collection, a second writer call or changes to the story', async t => {
  const { db, store, usage } = await setup(t, 'auto', false);
  let alreadyPublished = false;
  let calls = 0;
  const result = await tick(store, { run: async () => snapshot, clock,
    writer: async () => { calls++; return writer(); },
    photos: async () => {
      alreadyPublished = (await readPublic(store, now)).published.length === 1;
      throw new Error('offline');
    } });
  assert.ok(alreadyPublished && result);
  assert.equal(calls, 1);
  assert.equal((await readPublic(store, now)).published[0].story.photo.src, '/travel-news/covers/ferry.webp');
  const previous = await usage();
  const failed = await enrichPublished(db, { clock, select: async () => { throw new Error('private'); } });
  assert.equal(failed.failed, 1);
  assert.equal((await enrichPublished(db, options)).checked, 0);
  const later = () => new Date(+now + 7 * 3600000);
  assert.equal((await enrichPublished(db, { clock: later, select: async () => undefined })).noMatch, 1);
  assert.equal((await enrichPublished(db, { ...options, clock: () => new Date(+now + 32 * 3600000) })).attached, 1);
  assert.deepEqual(await usage(), previous);
  assert.doesNotMatch(JSON.stringify(await db.collection('TravelNewsPhotoJobs').find().toArray()), /private/);
});

test('Express serves only validated public variants and invalidates them on withdrawal', async t => {
  const { db, store, change } = await setup(t);
  const app = express();
  app.use('/blog/api/travel-news', travelNewsRouter(() => db));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const root = 'http://127.0.0.1:' + server.address().port + '/blog/api/travel-news/public';
  const image = (id = target.id, width = '1200') => fetch(root + '?view=photo&id=' + id + '&width=' + width);
  assert.equal((await image()).status, 404);
  assert.equal((await enrichPublished(db, options)).attached, 1);
  for (const width of ['768', '1200']) {
    const res = await image(target.id, width);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/webp');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(Buffer.from(await res.arrayBuffer()).toString('ascii', 8, 12), 'WEBP');
  }
  for (const [id, width] of [[target.id, '320'], ['../image'], [target.id + '&id=' + target.id], ['0'.repeat(64)]]) {
    assert.equal((await image(id, width)).status, 404);
  }
  const data = await (await fetch(root)).json();
  assert.doesNotMatch(JSON.stringify(data), /photoEvidence|upload\.wikimedia|private|sha256|photo attached/);
  // The HTTP clock moves, but the fixture was published on a fixed NY day.
  const usage = await (await fetch(root + '?view=usage')).json();
  assert.equal(usage.cycles.find(c => c.generatedAt === snapshot.generatedAt).used, 1);
  assert.equal(usage.day.used, usage.day.period === day ? 1 : 0);
  await change({ action: 'withdraw', id: (await store.read()).items[0].id });
  assert.equal((await image()).status, 404);
});
