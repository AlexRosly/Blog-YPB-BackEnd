'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { fixture } = require('./mongo.cjs');
const { dashboard, edit, expiry, readPublic, runDesk } = require('../../travel-news/desk');
const copy = require('./fixtures/news-copy.cjs');

const old = new Date('2026-12-29T13:15:00Z');
const now = new Date('2026-12-29T13:30:00Z');
const later = new Date('2026-12-29T14:30:00Z');
const source = { publisher: 'pit', title: 'New nonstop service to Sample Bay starts in May',
  url: 'https://blueskypit.com/season/', category: 'Flights', date: '2026-12-28' };
const digest = 'a'.repeat(64);
const weak = 'Insufficient evidence or practical value for travelers.';
const unsupported = 'Check unsupported facts, figures or restrictions.';
const ready = { copy, reason: '' };

async function scan(store, at, items = [source], flags = {}) {
  const generatedAt = at.toISOString();
  await store.saveSnapshot({ version: 1, generatedAt, sources: [{ id: 'pit', ...flags }],
    items: items.map(item => ({ checkedAt: generatedAt, ...item })) });
}

// Reproduce the pre-upgrade journal, without calling either writer or using
// the new code to construct the very retry markers under test.
async function legacy(t, reason = unsupported, { noticeData = source, start = true, overrides = {} } = {}) {
  process.env.TRAVEL_NEWS_OPENAI_KEY = 'fixture';
  process.env.TRAVEL_NEWS_MODEL = 'fixture';
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '50';
  const { store } = await fixture(t);
  await scan(store, old, [noticeData]);
  const { notices: [notice] } = await edit({ action: 'mode', mode: 'auto', revision: 1 }, store, old);
  const { id } = notice;
  const at = old.toISOString();
  const draft = { id, notice, status: 'draft', through: expiry(notice), updatedAt: at,
    copy: null, aiDrafted: false, autoPublished: false };
  const { _id, settings } = await store.head();
  settings.budget = { date: '2026-12-29', count: 1 };
  if (start) await store.append(_id, settings, { articleId: id, event: { action: 'start', at, id },
    item: { ...draft, attempt: randomUUID(), reason: 'Writing or interrupted. Automatic publication requires a successful review.' } });
  const item = { ...draft, reason, ...(reason === unsupported ? { copy, aiDrafted: true, sourceDigest: digest } : {}), ...overrides };
  await store.append(_id + Number(start), settings, { articleId: id, item, event: { action: 'draft', at, id } });
  const change = async command => edit({ revision: (await store.head())._id, id, ...command }, store, now);
  return { store, id, change };
}

async function expectIdle(store, date = now) {
  const before = await store.head();
  let calls = 0;
  await runDesk(async () => { calls++; return ready; }, store, () => date);
  assert.equal(calls, 0);
  assert.deepEqual(await store.head(), before);
}

for (const [label, reason] of [['empty source hold', weak], ['saved copy with unsupported facts', unsupported]]) {
  test('a freshly verified legacy ' + label + ' can publish once under its original id', async t => {
    const { store, id } = await legacy(t, reason);
    await expectIdle(store); // Same scan, still less than one hour old.
    await scan(store, now);
    const calls = [];
    await runDesk(async (item, opts) => {
      const view = await dashboard(store, now);
      calls.push({ checkedAt: item.checkedAt, copy: opts.existingCopy, retry: view.items[0].diagnostic.retry,
        duplicate: opts.seenBody(digest), allowed: await opts.beforeModel() });
      return ready;
    }, store, () => now);
    assert.deepEqual(calls, [{ checkedAt: now.toISOString(), copy: reason === unsupported ? copy : null,
      retry: true, duplicate: false, allowed: true }]);
    const view = await dashboard(store, now);
    assert.equal(view.events[0].diagnostic.retry, true);
    assert.equal(view.events[0].diagnostic.code, 'published');
    assert.deepEqual(view.events.slice(0, 4).map(e => e.action), ['auto publish', 'start', 'draft', 'start']);
    assert.deepEqual(await store.publicationCounts(view.revision, '2026-12-29'), { cycle: 1, day: 1, month: 1 });
    const output = await readPublic(store, now);
    assert.deepEqual(output.published.map(({ story }) => [story.id, story.autoPublished]), [[id, true]]);
    assert.doesNotMatch(JSON.stringify(output), /diagnostic|rulesVersion|sourceDigest|attempt|retry/);
    await expectIdle(store);
    await scan(store, later);
    await expectIdle(store, later);
  });
}

test('a failed retry keeps the original copy, reports the precise hold once and costs no publication', async t => {
  const { store, id } = await legacy(t);
  await scan(store, now);
  const rejection = { stage: 'facts', code: 'unsupported_time', reason: 'Check unsupported time 9:30 a.m.' };
  await runDesk(async () => rejection, store, () => now);
  const view = await dashboard(store, now);
  const [held] = view.items;
  assert.equal(held.id, id);
  assert.equal(held.status, 'draft');
  assert.deepEqual(held.copy, copy);
  assert.equal(held.reason, rejection.reason);
  assert.deepEqual(held.diagnostic, { stage: rejection.stage, code: rejection.code, retry: true });
  assert.deepEqual(view.events[0].diagnostic, { ...rejection, retry: true });
  assert.deepEqual(await store.publicationCounts(view.revision, '2026-12-29'), { cycle: 0, day: 0, month: 0 });
  assert.deepEqual((await readPublic(store, now)).published, []);
  await expectIdle(store);
  await scan(store, later);
  await expectIdle(store, later);
});

test('an unchanged legacy reason cannot cause another retry on the next scan', async t => {
  const { store } = await legacy(t, weak);
  await scan(store, now);
  await runDesk(async () => ({ reason: weak }), store, () => now);
  assert.equal((await dashboard(store, now)).items[0].diagnostic.retry, true);
  await scan(store, later);
  await expectIdle(store, later);
});

test('cached, blocked, stale or changed notices never authorize retry', async t => {
  for (const [name, updated, flags, clock] of [
    ['cached', { checkedAt: old.toISOString() }],
    ['forbidden', {}, { httpStatus: 403 }],
    ['unavailable', {}, { unavailable: true }],
    ['skipped', {}, { skipped: true }],
    ['expired scan', {}, {}, later],
    ['changed date', { date: '2026-12-29' }],
    ['changed category', { category: 'Destinations' }],
    ['changed title', { title: 'Seasonal nonstop flights to a different bay' }],
  ]) await t.test(name, async t => {
    const { store } = await legacy(t);
    await scan(store, now, [{ ...source, ...updated }], flags);
    await expectIdle(store, clock);
  });
  const stale = { ...source, date: '2026-12-26' };
  const { store } = await legacy(t, weak, { noticeData: stale });
  await scan(store, now, [stale]);
  await expectIdle(store);
});

test('editor decisions and mode changes prevent retry even after a fresh scan', async t => {
  for (const action of ['save', 'withdraw', 'discard', 'mode']) await t.test(action, async t => {
    const { store, change } = await legacy(t);
    if (action === 'mode') {
      await change({ action, mode: 'manual' });
      await change({ action, mode: 'auto' });
    } else await change({ action, copy });
    await scan(store, now);
    await expectIdle(store);
  });
});

test('a reason alone cannot authorize retry without worker provenance and the matching failure shape', async t => {
  for (const [reason, options] of [
    [unsupported, { start: false }],
    [unsupported, { overrides: { sourceDigest: null } }],
    [weak, { overrides: { sourceDigest: digest } }],
    ['Conflicting dates. Review the source.', {}],
  ]) {
    const { store } = await legacy(t, reason, options);
    await scan(store, now);
    await expectIdle(store);
  }
});

test('a separately covered event blocks the legacy retry before the writer runs', async t => {
  const { store, change } = await legacy(t, weak);
  const peer = { ...source, url: 'https://blueskypit.com/other/', title: 'Starting in May, nonstop flights to Sample Bay' };
  await scan(store, now, [source, peer]);
  const { notices: [{ id }] } = await dashboard(store, now);
  await change({ action: 'create', id });
  await change({ action: 'save', id, copy });
  await change({ action: 'publish', id });
  await expectIdle(store);
  assert.deepEqual((await readPublic(store, now)).published.map(p => p.story.id), [id]);
});

test('an edit during retry cancels model permission and wins over a late writer response', async t => {
  const { store, change } = await legacy(t);
  await scan(store, now);
  const revision = { ...copy, title: 'A different headline saved by the travel editor' };
  const checks = [];
  await runDesk(async (_, opts) => {
    checks.push(await opts.beforeModel());
    await change({ action: 'save', copy: revision });
    checks.push(await opts.beforeModel());
    return ready;
  }, store, () => now);
  assert.deepEqual(checks, [true, false]);
  const view = await dashboard(store, now);
  assert.deepEqual(view.items[0].copy, revision);
  assert.equal(view.events[0].action, 'save');
  assert.deepEqual((await readPublic(store, now)).published, []);
  await scan(store, later);
  await expectIdle(store, later);
});
