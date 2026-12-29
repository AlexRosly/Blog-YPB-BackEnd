const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./mongo.cjs');
const { readPublic, dashboard, edit, runDesk, validateCopy } = require('../../travel-news/desk.js');
const copy = require('./fixtures/news-copy.cjs');
const now = new Date('2026-12-27T13:00:00Z');
const fresh = { publisher: 'pit', title: 'New nonstop service to Sample Bay starts in May', date: '2026-12-26',
  url: 'https://blueskypit.com/season/', category: 'Flights', checkedAt: now.toISOString() };
const ready = async () => ({ copy, reason: '' });

const readPublished = async (store, at) => (await readPublic(store, at)).published;
async function feed(store, items = [fresh], date = now) {
  const generatedAt = (await store.head()) ? new Date(+date + 1).toISOString() : date.toISOString();
  await store.saveSnapshot({ version: 1, generatedAt, items: items.map(item =>
    item.checkedAt === date.toISOString() ? { ...item, checkedAt: generatedAt } : item), sources: [{ id: 'pit' }] });
}

async function setup(t, items) {
  const { store, db } = await fixture(t);
  await feed(store, items);
  process.env.TRAVEL_NEWS_OPENAI_KEY = 'fixture-private';
  process.env.TRAVEL_NEWS_MODEL = 'fixture';
  const view = () => dashboard(store, new Date(+now + 2));
  const change = async command => edit({ revision: (await view()).revision, ...command }, store, new Date(+now + 2));
  return { store, db, view, change, run: writer => runDesk(writer, store, () => new Date(+now + 2)) };
}

test('manual is inert, only trusted notices are eligible, and withdrawal survives subsequent scans', async t => {
  const { store, view, change, run } = await setup(t, [fresh, fresh,
    { ...fresh, title: 'Untrusted', url: 'https://example.org/untrusted' },
    { ...fresh, title: 'Retained', checkedAt: '2026-12-27T12:55:00Z', url: fresh.url + 'old' },
    { ...fresh, title: 'Syndication', publisher: 'downeaster',
      url: 'https://www.nnepra.com/amtrak-downeaster-celebrates-25-years-of-service/' }]);
  let calls = 0;
  await run(async () => { calls++; });
  const d = await view();
  assert.equal(d.mode, 'manual');
  assert.equal(d.notices.length, 1);
  const id = d.notices[0].id;
  await change({ action: 'create', id });
  await assert.rejects(change({ action: 'publish', id }), /Save/);
  await change({ action: 'save', id, copy: { ...copy, source: 'override', status: 'published' } });
  assert.deepEqual(await readPublished(store, now), []);
  await change({ action: 'publish', id });
  const [entry] = await readPublished(store, now);
  assert.equal(entry.story.published, '2026-12-27');
  assert.equal(entry.story.through, '2027-01-08');
  assert.equal(entry.story.source.href, fresh.url);
  assert.equal(entry.story.links[0].href, '/live-flights-map');
  assert.equal(entry.story.aiDrafted, false);
  assert.equal(entry.story.autoPublished, false);
  await assert.rejects(change({ action: 'save', id, copy }), /Withdraw/);
  await change({ action: 'withdraw', id });
  await change({ action: 'mode', mode: 'auto' });
  await run(async () => { calls++; });
  assert.equal(calls, 0);
  assert.equal((await view()).items[0].status, 'withdrawn');
  assert.deepEqual(await readPublished(store, now), []);
  assert.deepEqual(await store.publicationCounts((await view()).revision, '2026-12-27'),
    { day: 0, month: 0, cycle: 0 });
});

test('auto mode publishes once and exposes neither evidence nor protected state', async t => {
  const { store, db, view, change, run } = await setup(t);
  await change({ action: 'mode', mode: 'auto' });
  await run(ready);
  await run(ready);
  const d = await view();
  assert.equal(d.items.length, 1);
  assert.equal(d.events[0].action, 'auto publish');
  assert.deepEqual(await store.publicationCounts(d.revision, '2026-12-27'),
    { day: 1, month: 1, cycle: 1 });
  assert.equal((await readPublished(store, now))[0].story.autoPublished, true);
  assert.equal((await readPublished(store, now))[0].story.aiDrafted, true);
  assert.doesNotMatch(JSON.stringify(await readPublished(store, now)), /fixture-private|attempt|reason|checkedAt|revision/);
  assert.equal((await readPublished(store, new Date('2027-03-01'))).length, 1);
  await db.collection('TravelNews').updateOne({ _id: d.revision }, { $set: { 'item.notice.href': 'https://example.org/wrong/' } });
  assert.deepEqual(await readPublished(store, now), []);
});

test('publication requires explicit success, active auto mode, the same scan and an untouched draft', async t => {
  for (const scenario of ['held', 'rejected', 'manual', 'draft', 'withdraw', 'changed', 'error', 'unknown', 'invalid']) {
    const { store, change, run, view } = await setup(t);
    await change({ action: 'mode', mode: scenario === 'draft' ? 'draft' : 'auto' });
    await run(async () => {
      if (scenario === 'held') return { copy, reason: 'Conflicting dates' };
      if (scenario === 'rejected') return { copy: null, reason: '' };
      if (scenario === 'manual') await change({ action: 'mode', mode: 'manual' });
      if (scenario === 'withdraw') await change({ action: 'withdraw', id: (await view()).items[0].id });
      if (scenario === 'changed') await feed(store, []);
      if (scenario === 'error') throw new Error('fixture-private');
      if (scenario === 'unknown') return { copy };
      if (scenario === 'invalid') return { copy: { ...copy, title: 'Bad' }, reason: '' };
      return ready();
    });
    assert.deepEqual(await readPublished(store, now), [], scenario);
    const state = await view();
    assert.doesNotMatch(JSON.stringify(state), /fixture-private/);
    assert.equal(state.items[0].status, scenario === 'withdraw' ? 'withdrawn' : 'draft');
    assert.deepEqual(await store.publicationCounts(state.revision, '2026-12-27'),
      { day: 0, month: 0, cycle: 0 }, scenario);
    if (scenario === 'changed') await assert.rejects(change({ action: 'publish', id: state.items[0].id }), /confirm/);
  }
});

test('draft mode skips high-risk and old notices, processes each eligible notice once and spends no quota', async t => {
  const notices = Array.from({ length: 8 }, (_, i) => ({ ...fresh, title: fresh.title + i, url: fresh.url + i }));
  const { run, view, change, store } = await setup(t, [
    { ...fresh, title: 'Storm warning' }, { ...fresh, title: 'Old', date: '2026-12-18', url: fresh.url + 'old' }, ...notices]);
  await change({ action: 'mode', mode: 'draft' });
  let calls = 0;
  const writer = async item => {
    calls++;
    assert.match(item.title, /May\d/);
    return ready();
  };
  for (let i = 0; i < 5; i++) await run(writer);
  assert.equal(calls, notices.length);
  const desk = await view();
  assert.equal(desk.items.length, notices.length);
  assert.equal(desk.notices.length, 2);
  assert.ok(desk.items.every(item => item.aiDrafted && item.status === 'draft'));
  await change({ action: 'mode', mode: 'auto' });
  await run(writer);
  assert.equal(calls, notices.length);
  assert.deepEqual(await readPublished(store, now), []);
  await change({ action: 'publish', id: desk.items[0].id });
  assert.equal((await readPublished(store, now))[0].story.autoPublished, false);
  assert.deepEqual(await store.publicationCounts((await view()).revision, '2026-12-27'),
    { day: 0, month: 0, cycle: 0 });
});

test('stale revision, missing keys, malformed copy and concurrent writes fail closed', async t => {
  const { store, db, view, change } = await setup(t);
  delete process.env.TRAVEL_NEWS_OPENAI_KEY;
  await assert.rejects(change({ action: 'mode', mode: 'auto' }), /Configure/);
  const id = (await view()).notices[0].id;
  const write = () => edit({ action: 'create', revision: 1, id }, store, now);
  const result = await Promise.allSettled([write(), write()]);
  assert.equal(result.filter(r => r.status === 'fulfilled').length, 1);
  await assert.rejects(write(), { status: 409 });
  assert.equal((await view()).items.length, 1);
  for (const bad of [{ title: '<script>broken</script>' }, { description: 'https://example.org/' + 'a'.repeat(70) },
    { summary: 'too short' }, { sections: [copy.sections[0], copy.sections[0]] }]) {
    assert.throws(() => validateCopy({ ...copy, ...bad }));
  }
  const corruption = { _id: (await view()).revision + 1, settings: { mode: 'unknown' } };
  await db.collection('TravelNews').insertOne(corruption);
  await assert.rejects(change({ action: 'mode', mode: 'manual' }));
  assert.deepEqual(await store.head(), corruption);
});


test('historical corrections require explicit review and never reset the publication date', async t => {
  const { store, view, change } = await setup(t);
  const id = (await view()).notices[0].id;
  await change({ action: 'create', id });
  const title = Object.values(require('../../travel-news/travelNewsSources.json'))[0].title;
  await change({ action: 'save', id, copy: { ...copy, title } });
  await assert.rejects(change({ action: 'publish', id }), /headline/);
  await change({ action: 'save', id, copy });
  await change({ action: 'publish', id });
  await change({ action: 'withdraw', id });
  await change({ action: 'save', id, copy });
  await assert.rejects(change({ action: 'discard', id }), /unpublished/);
  const later = new Date('2027-02-01');
  const command = { revision: (await view()).revision, action: 'publish', id };
  await assert.rejects(edit(command, store, later), /scan/);
  await edit({ ...command, reviewed: true }, store, later);
  const [entry] = await readPublished(store, later);
  assert.equal(entry.story.published, '2026-12-27');
  assert.ok(entry.story.through < '2027-02-01');
});

test('a discarded draft stays out of the automatic queue, a corrected source can be considered', async t => {
  const { store, view, run, change } = await setup(t);
  await change({ action: 'mode', mode: 'draft' });
  await run(ready);
  const { id } = (await view()).items[0];
  await change({ action: 'discard', id });
  await run(ready);
  assert.equal((await view()).items.length, 0);
  await feed(store, [{ ...fresh, title: fresh.title + ' with a schedule change' }]);
  await run(ready);
  assert.notEqual((await view()).items[0].id, id);
});
