const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./mongo.cjs');
const { plan, importData } = require('../../travel-news/import');
const { runDesk, edit, readPublic } = require('../../travel-news/desk');
const copy = require('./fixtures/news-copy.cjs');

test('private offline import preserves original publication, old drafts and budget and is safely resumable', async t => {
  const now = new Date('2026-12-27T17:00:00Z');
  const { store: source } = await fixture(t);
  const { db, store } = await fixture(t);
  const snapshot = { version: 1, generatedAt: now.toISOString(), sources: [{ id: 'pit' }],
    items: ['season', 'winter'].map(name => ({ publisher: 'pit', title: 'Pittsburgh flights to Sample Bay ' + name,
      checkedAt: now.toISOString(), date: '2026-12-27', category: 'Flights', url: 'https://blueskypit.com/' + name + '/' })) };
  await source.saveSnapshot(snapshot);
  process.env.TRAVEL_NEWS_OPENAI_KEY = 'fixture';
  process.env.TRAVEL_NEWS_MODEL = 'fixture';
  await edit({ revision: 1, action: 'mode', mode: 'auto' }, source, now);
  await runDesk(async () => ({ copy, reason: '' }), source, () => now);
  // The importer reads frozen v1 JSON exports, which predate diagnostics and rule versions.
  const sourceState = await source.read();
  const state = { ...sourceState, version: 1, budget: { date: '2026-12-27', count: 2 },
    items: sourceState.items.map(({ diagnostic, rulesVersion, ...row }) => row),
    events: sourceState.events.map(({ diagnostic, ...event }) => event) };
  assert.equal(state.items.length, 2);
  assert.equal(state.items.filter(i => i.status === 'published').length, 1);
  const rows = plan(state, snapshot, now);
  assert.equal((await importData(db, rows)).existing, 0);
  assert.equal(await store.head(), null);
  await importData(db, rows.slice(0, 2), true);
  await importData(db, rows, true);
  assert.equal((await importData(db, rows, true)).existing, rows.length);
  const current = await store.read();
  assert.equal(current.mode, 'manual');
  assert.deepEqual(current.events, state.events);
  assert.deepEqual(current.budget, state.budget);
  assert.deepEqual(current.items, state.items);
  assert.deepEqual(await store.publicationCounts(current.revision, '2026-12-27'), { cycle: 0, day: 1, month: 1 });
  assert.deepEqual(await readPublic(store, now), await readPublic(source, now));
  await assert.rejects(importData(db, [{ ...rows[0], articleId: 'changed' }, ...rows.slice(1)], true));
  assert.throws(() => plan({ ...state, items: [...state.items, state.items[0]] }, snapshot, now));
  assert.throws(() => plan({ ...state, version: 9 }, snapshot, now));
  assert.throws(() => plan(null, null, now));
  assert.equal(plan(null, snapshot, now).length, 1);
});
