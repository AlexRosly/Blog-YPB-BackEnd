const assert = require('node:assert/strict');
const test = require('node:test');
const { fixture } = require('./mongo.cjs');
const { collect, request } = require('../../travel-news/collect-travel-news.cjs');
const { sources } = require('../../travel-news/travel-news-sources.cjs');
const { refresh } = require('../../travel-news/worker.js');
const { timely } = require('../../travel-news/newsRules.js');
const now = new Date('2026-12-26T16:00:00Z');
const pit = sources.find(item => item.id === 'pit');
const mia = sources.find(item => item.id === 'mia');
const current = {
  title: 'New flights for winter', checkedAt: now.toISOString(), date: '2026-12-24',
  category: 'Flights', url: 'https://blueskypit.com/winter/', publisher: 'pit',
};
const feed = rows => '<rss><channel>' + rows.map(([title, date, target]) =>
  '<item><title>' + title + '</title><link>' + target + '</link><pubDate>' + date + '</pubDate></item>'
).join('') + '</channel></rss>';
function page(item) {
  return '<h1>' + item.title + '</h1><meta property="article:published_time" content="' + item.date + '">';
}

test('only recent, relevant, verified stories survive, including across syndication and tracking URLs', async () => {
  const seen = [];
  const result = await collect({ now, feeds: [pit, mia], makeReader: source => async url => {
    if (url === source.url) return { body: feed([
      [current.title, current.date, '/winter/?utm_source=test'],
      [current.title, current.date, '/winter/#story'],
      ['New flights in future', '2026-12-27', '/future/'],
      ['New flights too old', '2026-12-05', '/old/'],
      ['New flights to Boston', current.date, '/mismatch/'],
      ['Employee of the year', current.date, '/award/'],
    ]) };
    seen.push(url);
    return { url, body: page(current) };
  } });
  assert.equal(result.items.length, 1);
  assert.deepEqual(result.items[0], current);
  assert.equal(seen.length, 4);
  assert.equal(result.sources.reduce((sum, stats) => sum + stats.duplicates, 0), 3);
  assert.ok(result.sources.every(stats => stats.failures === 1));
});

test('a failed feed can reuse its own last check, a withdrawn or unconfirmed page cannot', async () => {
  const other = { ...current, title: 'Flights at MIA', publisher: 'mia', url: 'https://news.miami-airport.com/test/' };
  const options = {
    previous: [current, other], feeds: [pit, mia],
    makeReader: source => async url => {
      if (source === pit) throw new Error('timeout');
      if (url === source.url) return { body: feed([[other.title, other.date, other.url]]) };
      return { url, body: '<h1>Notice withdrawn</h1>' };
    },
  };
  assert.deepEqual((await collect({ ...options, now })).items, [current]);
  assert.deepEqual((await collect({ ...options, now: new Date('2026-12-27T16:00:00Z') })).items, []);
});

test('the shared snapshot is unchanged on total failure and a valid empty edition clears it', async t => {
  const { store } = await fixture(t);
  const good = { version: 1, generatedAt: now.toISOString(), sources: [{ id: 'pit' }], items: [current] };
  await refresh(store, async () => good);
  await assert.rejects(refresh(store, async ({ previous }) => {
    assert.deepEqual(previous, good.items);
    return { sources: [{ error: 'outage' }], items: [] };
  }), /No source/);
  assert.deepEqual((await store.read()).snapshot, good);
  await refresh(store, async () => ({ ...good, generatedAt: new Date(+now + 60000).toISOString(), items: [] }));
  assert.deepEqual((await store.read()).snapshot.items, []);
  await assert.rejects(refresh(store, async () => good), { status: 409 });
});

test('limits apply to bodies with or without a declared length', async () => {
  for (const headers of [{ 'content-length': '5000000' }, {}]) {
    await assert.rejects(request(pit, pit.url, () => new Response('x'.repeat(2100000), { headers })), /size/);
  }
  await assert.rejects(request(pit, pit.url, () => new Response('unavailable', { status: 503 })), /503/);
});

test('dated status notices, event headlines and regular news have distinct cutoffs', () => {
  for (const [title, last, expired] of [
    ['Ground stop', '2026-12-02', '2026-12-03'],
    ['Special trains to the stadium', '2026-12-07', '2026-12-08'],
    ['New winter service', '2026-12-14', '2026-12-15'],
  ]) {
    const item = { title, date: '2026-12-01' };
    assert.ok(timely(item, last));
    assert.equal(timely(item, expired), false);
  }
});
