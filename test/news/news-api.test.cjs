const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');
const { fixture } = require('./mongo.cjs');
const { tick } = require('../../travel-news/worker.js');
const { edit, readPublic } = require('../../travel-news/desk.js');
const { travelNewsRouter } = require('../../routes/travelNews.js');
const { eastern } = require('../../travel-news/newsRules.js');
const copy = require('./fixtures/news-copy.cjs');

function data(now) {
  const item = { publisher: 'pit', title: 'New nonstop service to Sample Bay starts in May',
    date: eastern.format(now), url: 'https://blueskypit.com/season/', category: 'Flights',
    checkedAt: now.toISOString(), body: 'never expose the raw body' };
  return { version: 1, generatedAt: now.toISOString(), items: [item],
    sources: [{ id: 'pit', failures: 0, error: 'internal detail' }, { id: 'mia' }] };
}
async function endpoint(t, db) {
  const app = express();
  app.use('/blog/api/travel-news', travelNewsRouter(() => db));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port + '/blog/api/travel-news';
  return async (path, command, secret) => {
    const response = await fetch(origin + path, {
      method: command ? 'POST' : 'GET', body: command && JSON.stringify(command),
      headers: { 'Content-Type': 'application/json', ...(secret && { 'X-Travel-News-Gateway': secret }) },
    });
    assert.match(response.headers.get('cache-control'), /no-store/);
    return { status: response.status, data: await response.json() };
  };
}

test('public API is publication-only, drafts require the gateway, stale commands fail and versions persist', async t => {
  const { store, db } = await fixture(t);
  const request = await endpoint(t, db);
  const secret = 'test-only'.repeat(5);
  const command = body => request('/desk', body, secret);
  const view = async () => (await request('/public')).data;
  delete process.env.TRAVEL_NEWS_GATEWAY_SECRET;
  assert.equal((await command()).status, 503);
  assert.deepEqual(await view(), { version: 1, published: [], snapshot: null });
  process.env.TRAVEL_NEWS_GATEWAY_SECRET = secret;
  await store.saveSnapshot(data(new Date(Date.now() - 1000)));
  assert.equal((await request('/desk')).status, 403);
  assert.equal((await request('/desk', { action: 'mode', mode: 'auto', revision: 1 }, 'bad')).status, 403);
  assert.equal((await command({ size: 'a'.repeat(65536) })).status, 413);
  const { data: desk } = await command();
  assert.equal(desk.revision, 1);
  assert.equal(desk.quotaMetric, 'autoPublished');
  const { id } = desk.notices[0];
  const create = { revision: 1, action: 'create', id };
  assert.equal((await command(create)).status, 200);
  assert.equal((await command(create)).status, 409);
  const saved = await command({ revision: 2, action: 'save', id, copy });
  assert.equal(saved.data.items[0].copy.title, copy.title);
  const privateView = await view();
  assert.equal(privateView.published.length, 0);
  assert.ok(!JSON.stringify(privateView).includes(copy.summary));
  assert.doesNotMatch(JSON.stringify(privateView), /internal detail|raw body|revision|events|reason|attempt|draft/);
  assert.equal((await command({ revision: 3, action: 'publish', id })).status, 200);
  const published = await view();
  assert.equal(published.published[0].story.id, id);
  assert.equal(published.published[0].details.description, copy.description);
  assert.deepEqual(await store.publicationCounts(4, published.published[0].story.published),
    { day: 0, month: 0, cycle: 0 });
  assert.equal((await command({ revision: 4, action: 'withdraw', id })).status, 200);
  assert.equal((await view()).published.length, 0);
  const versions = await db.collection('TravelNews').find({ articleId: id }).sort({ _id: 1 }).toArray();
  assert.deepEqual(versions.map(v => v.item.status), ['draft', 'draft', 'published', 'withdrawn']);
  assert.deepEqual((await db.listCollections().toArray()).map(c => c.name), ['TravelNews']);
});

test('only one scheduler runs across concurrent starts, restarts and a failed source refresh', async t => {
  const { store } = await fixture(t);
  let now = new Date('2026-12-27T12:00:00Z');
  const clock = () => now;
  let scans = 0;
  const run = async () => {
    scans++;
    return { ...data(now), sources: [{ id: 'pit' }] };
  };
  const results = await Promise.all(Array.from({ length: 6 }, () => tick(store, { run, clock })));
  assert.equal(scans, 1);
  assert.equal(results.filter(Boolean).length, 1);
  now = new Date(+now + 5 * 3600000);
  assert.equal(await tick(store, { run, clock }), false);
  now = new Date(+now + 3600000);
  await assert.rejects(tick(store, { run: async () => ({ sources: [{ error: 'broken' }] }), clock }));
  assert.equal((await store.read()).revision, 1);
  assert.equal(await tick(store, { run, clock }), false);
  now = new Date(+now + 3600000);
  assert.equal(await tick(store, { run, clock }), true);
  assert.equal(scans, 2);
});

test('a concurrent editor or a lost lease cancels the pending automatic publish', async t => {
  process.env.TRAVEL_NEWS_OPENAI_KEY = 'test-only';
  process.env.TRAVEL_NEWS_MODEL = 'fixture';
  for (const mode of ['edit', 'expired']) {
    const { store } = await fixture(t);
    let now = new Date('2026-12-27T12:00:00Z');
    await edit({ revision: 0, action: 'mode', mode: 'auto' }, store, now);
    const writer = async () => {
      if (mode === 'expired') now = new Date(+now + 16 * 60000);
      else {
        const { revision, items } = await store.read();
        await edit({ revision, action: 'save', id: items[0].id, copy: { ...copy, title: 'Corrected by an authenticated editor' } }, store, now);
      }
      return { copy, reason: '' };
    };
    const job = tick(store, { run: async () => data(now), clock: () => now, writer });
    if (mode === 'expired') await assert.rejects(job, /lease/);
    else {
      await job;
      assert.match((await store.read()).items[0].copy.title, /authenticated editor/);
    }
    assert.deepEqual((await readPublic(store, now)).published, []);
    const state = await store.read();
    assert.equal(state.events.filter(e => e.action === 'start').length, 1);
    assert.deepEqual(await store.publicationCounts(state.revision, eastern.format(now)),
      { day: 0, month: 0, cycle: 0 });
  }
});

test('a conflicting revision retries only the final save and still respects a late switch to manual', async t => {
  const { store } = await fixture(t);
  const { DeskError } = require('../../travel-news/store');
  const now = new Date('2026-12-27T12:00:00Z');
  process.env.TRAVEL_NEWS_OPENAI_KEY = 'fixture';
  process.env.TRAVEL_NEWS_MODEL = 'fixture';
  await edit({ revision: 0, action: 'mode', mode: 'auto' }, store, now);
  let calls = 0;
  const writer = async () => {
    calls++;
    const change = store.change;
    store.change = async operation => {
      store.change = change;
      await edit({ action: 'mode', revision: (await store.head())._id, mode: 'manual' }, store, now);
      throw new DeskError('Lost revision', 409);
    };
    return { copy, reason: '' };
  };
  await tick(store, { run: async () => data(now), clock: () => now, writer });
  const result = await store.read();
  assert.equal(calls, 1);
  assert.equal(result.items[0].copy.title, copy.title);
  assert.equal(result.items[0].status, 'draft');
  assert.equal(result.mode, 'manual');
  assert.deepEqual(await store.publicationCounts(result.revision, eastern.format(now)),
    { day: 0, month: 0, cycle: 0 });
});

test('a shutdown during model review blocks automatic publishing and further generation', async t => {
  const { store } = await fixture(t);
  const now = new Date('2026-12-27T12:00:00Z');
  process.env.TRAVEL_NEWS_OPENAI_KEY = 'fixture';
  process.env.TRAVEL_NEWS_MODEL = 'fixture';
  await edit({ revision: 0, action: 'mode', mode: 'auto' }, store, now);
  let stop = false;
  const writer = async () => { stop = true; return { copy, reason: '' }; };
  await assert.rejects(tick(store, { run: async () => data(now), clock: () => now, writer, stopping: () => stop }), /stopping/);
  assert.deepEqual((await readPublic(store, now)).published, []);
  const state = await store.read();
  assert.equal(state.events.filter(e => e.action === 'start').length, 1);
  assert.deepEqual(await store.publicationCounts(state.revision, eastern.format(now)),
    { day: 0, month: 0, cycle: 0 });
});
