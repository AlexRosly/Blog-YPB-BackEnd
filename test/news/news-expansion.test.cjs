const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./mongo.cjs');
const { createStore } = require('../../travel-news/store');
const { collect, request } = require('../../travel-news/collect-travel-news.cjs');
const { sources, classify, parseFeed, verifyPage } = require('../../travel-news/travel-news-sources.cjs');
const { tick } = require('../../travel-news/worker');
const { dashboard, readPublic } = require('../../travel-news/desk');
const { writeDraft } = require('../../travel-news/draft-travel-news.cjs');

const byId = Object.fromEntries(sources.map(s => [s.id, s]));
const { state, faa, delta } = byId;
const hour = 3600000;
const now = new Date('2026-12-29T13:00:00Z');
const rss = rows => '<rss><channel>' + rows.map(([id, title, date = '2026-12-29']) =>
  '<item><title>' + title + '</title><link>/' + id + '</link><pubDate>' + date + '</pubDate></item>'
).join('') + '</channel></rss>';
const html = title => '<h1>' + title + '</h1><meta property="article:published_time" content="2026-12-29">';

test('60 independent HTTPS publishers, useful changes, no corporate updates or generic guides', () => {
  assert.equal(sources.length, 60);
  for (const makeKey of [s => s.id, s => s.name, s => new URL(s.url).origin]) {
    assert.equal(new Set(sources.map(makeKey)).size, sources.length);
  }
  for (const s of sources) {
    const url = new URL(s.url);
    assert.equal(url.protocol, 'https:');
    assert.equal(url.username + url.password + url.hash, '');
  }
  for (const [id, title, expected] of [
    ['delta', 'New nonstop service to the islands', 'Flights'],
    ['kingcounty', 'Vashon will return to seven-day-a week Water Taxi Service in Spring 2027', 'Destinations'],
    ['amtrak', 'New trains from the airport', 'Destinations'],
    ['septa', 'Modified schedules for winter', 'Travel Alerts'],
    ['hyatt', 'New Hyatt resort opens next month', 'Destinations'],
    ['nebraskaparks', 'Park reopens in spring', 'Destinations'],
    ['halnews', 'New itineraries for the Pacific', 'Destinations'],
    ['disney', 'Festival dates for autumn', 'Destinations'],
    ['vail', 'Night skiing returns to town', 'Destinations'],
    ['whg', 'New hotel wins award', null], ['amtrak', 'Gift Card Flash Sale', null],
    ['chicago', 'Things to do in June', null], ['everglades', 'New terminal partnership', null],
  ]) assert.equal(classify(byId[id], title), expected, title);
});

test('feed and page 403s stop further requests, survive restarts, skip three scans and recover independently', async t => {
  const { db } = await fixture(t);
  const calls = [];
  const healthy = 'New nonstop service to Sample Bay';
  const cycle = h => tick(createStore(db), {
    clock: () => new Date(+now + h * hour),
    run: options => collect({ ...options, feeds: [faa, state, delta], makeReader: s => url =>
      request(s, url, async () => {
        calls.push([h, s.id, url === s.url ? 'feed' : 'page']);
        if (s === faa) return h < 24 ? new Response(null, { status: 403 }) :
          new Response(rss([['notice', 'FAA employee awards']]));
        if (s === state) {
          if (url === state.url) return new Response(rss(['A', 'B'].map(country =>
            [country, country + ' - Level 2: Exercise Increased Caution'])));
          if (h < 24) return new Response(null, { status: 403 });
          return new Response('<h1>' + url.at(-1) + '</h1><div class="travel-level">Level 2: Exercise Increased Caution</div>' +
            '<div class="date-issued">December 29, 2026</div>');
        }
        return new Response(url === s.url ? rss([['route', healthy]]) : html(healthy));
      }) }),
  });
  assert.equal(await cycle(0), true);
  const snapshot = async () => (await createStore(db).read(true)).snapshot;
  const start = await snapshot();
  assert.deepEqual(start.sources.slice(0, 2).map(s => [s.httpStatus, s.stage, s.retryAt]), [
    [403, 'feed', '2026-12-30T13:00:00.000Z'], [403, 'page', '2026-12-30T13:00:00.000Z'],
  ]);
  assert.equal(start.items[0].publisher, 'delta');
  assert.equal(await cycle(1), false);
  for (const h of [6, 12, 18]) {
    assert.equal(await cycle(h), true);
    const result = await snapshot();
    assert.ok(result.sources.slice(0, 2).every(s => s.skipped && !s.checked));
    assert.equal(result.items[0].checkedAt, new Date(+now + h * hour).toISOString());
  }
  assert.equal(calls.filter(c => c[1] === 'state').length, 2);
  assert.equal(calls.filter(c => c[1] === 'faa').length, 1);
  assert.equal(calls.filter(c => c[1] === 'delta').length, 8);
  assert.equal(await cycle(24), true);
  assert.ok((await snapshot()).sources.every(s => !s.error && !s.skipped && !s.retryAt));
  assert.equal((await snapshot()).items.length, 3);
  assert.deepEqual((await db.collection('TravelNews').findOne({ _id: 'scheduler' })).cooldowns, []);
});

test('a full outage preserves the public edition and keeps the blocked origin idle during hourly recovery', async t => {
  const { store } = await fixture(t);
  const initial = { version: 1, items: [], generatedAt: new Date(+now - hour).toISOString(), sources: [{ id: 'delta' }] };
  await store.saveSnapshot(initial);
  const calls = [];
  for (const h of [0, 1, 24]) {
    await assert.rejects(tick(store, { clock: () => new Date(+now + h * hour),
      run: options => collect({ ...options, feeds: [faa, delta], makeReader: s => async () => {
        calls.push(s.id);
        throw Object.assign(new Error('denied'), { status: s === faa ? 403 : 503 });
      } }),
    }), /No source completed/);
    assert.deepEqual((await store.read()).snapshot, initial);
  }
  assert.deepEqual(calls, ['faa', 'delta', 'delta', 'faa', 'delta']);
});

test('an unavailable cache is never fresh even under a frozen clock, and expires in 24 hours', async t => {
  const { store } = await fixture(t);
  const cached = { publisher: 'faa', title: 'New nonstop flights for winter', date: '2026-12-29',
    category: 'Flights', url: 'https://www.faa.gov/newsroom/winter', checkedAt: now.toISOString() };
  const options = { previous: [cached], feeds: [faa], makeReader: () => async () => {
    throw Object.assign(new Error('blocked'), { status: 403 });
  } };
  await store.saveSnapshot(await collect({ ...options, now }));
  assert.deepEqual((await readPublic(store, now)).snapshot.items, [cached]);
  assert.deepEqual((await dashboard(store, now)).notices, []);
  assert.deepEqual((await collect({ ...options, now: new Date(+now + 24 * hour) })).items, []);
  const active = await collect({ now, previous: [cached], feeds: [faa, delta], makeReader: s =>
    async url => {
      if (s === faa) throw new Error('outage');
      return { url, body: url === s.url ? rss([['update', cached.title]]) : html(cached.title) };
    } });
  assert.deepEqual(active.items.map(i => i.publisher), ['delta']);
});

test('new publisher templates require the correct date, title and origin on both checks', () => {
  for (const [id, html] of [
    ['unipress', '<article><h2 class="entry-title">Title</h2></article><meta property="article:published_time" content="2026-12-29">'],
    ['septa', '<article><h1>Title</h1><time class="entry-date published" datetime="2026-12-29"></time></article>'],
    ['vatravel', '<article><h1>Title</h1><time class="entry-time" datetime="2026-12-29"></time></article>'],
    ['hyatt', '<div class="wd_title">Title</div><div class="wd_date">Dec 29, 2026</div>'],
    ['vail', '<div class="wd_title">Title</div><p class="wd_news_body">Vail (Dec. 29, 2026)</p>'],
    ['ridemetrolink', '<div class="blog-article"><h2>Title</h2></div><meta property="article:published_time" content="2026-12-29">'],
  ]) {
    const source = byId[id];
    const [item] = parseFeed(source, rss([['news-item', 'Title']]));
    const verify = body => verifyPage(source, item, { body, url: item.url });
    assert.equal(verify(html), true, id);
    assert.equal(verify(html.replace('Title', 'Other')), false);
    assert.equal(verify(html.replace('2026', '2025')), false);
    assert.equal(verify(html + '<link rel="canonical" href="https://example.com/not-ours">'), false);
  }
  const [item] = parseFeed(delta, rss([['article', 'Title', '2026-12-29T02:00:00Z']]));
  assert.equal(item.date, '2026-12-28');
  const page = { url: item.url, body: '<h1>Title</h1><meta property="article:published_time" content="2026-12-28T21:00:00-05:00">' };
  assert.ok(verifyPage(delta, item, page) && verifyPage(delta, { ...item, time: undefined }, page));
  assert.equal(verifyPage(delta, item, { ...page, body: page.body.replace('21:00', '21:05') }), false);
});

test('only simple King County timetables preserve complete direction/time pairs before writing', async () => {
  const item = { title: 'New service to the islands', date: '2026-12-29', category: 'Destinations',
    publisher: 'kingcounty', checkedAt: now.toISOString(), url: 'https://kingcountymetro.blog/trip/' };
  for (const variant of ['valid', 'merged', 'missing', 'unknown']) {
    const generated = [];
    const table = '<table class="tablepress"><thead><tr><th>To island</th><th>To city</th></tr></thead>' +
      '<tbody><tr><td>9:05 a.m.</td><td>1:30 p.m.</td></tr></tbody></table>';
    const modified = variant === 'merged' ? table.replace('<td>', '<td colspan="2">') :
      variant === 'missing' ? table.replace('1:30 p.m.', '') : variant === 'unknown' ? table.replace('tablepress', 'other') : table;
    const body = html(item.title) + '<main><p>' + 'A new boat connects two ferry terminals this spring. '.repeat(14) + '</p>' + modified + '</main>';
    await writeDraft(item, { now, apiKey: 'fixture', model: 'offline', fetcher: async (url, options) => {
      if (url === item.url) return new Response(body);
      generated.push(JSON.parse(JSON.parse(options.body).input).announcement.body);
      return Response.json({ status: 'incomplete' });
    } });
    assert.equal(generated.length, variant === 'valid' ? 1 : 0);
    if (generated.length) assert.match(generated[0], /To island — 9:05 a\.m\. To city — 1:30 p\.m\./);
  }
});

test('a 403 on the pre-writing recheck pauses that publisher only and never sends its body to a model', async t => {
  const { db, store } = await fixture(t);
  const { edit } = require('../../travel-news/desk');
  const original = process.env;
  process.env = { TRAVEL_NEWS_OPENAI_KEY: 'offline', TRAVEL_NEWS_MODEL: 'fixture', TRAVEL_NEWS_DAILY_LIMIT: '50' };
  t.after(() => { process.env = original; });
  await edit({ action: 'mode', mode: 'auto', revision: 0 }, store, now);
  const items = [delta, delta, byId.avelo].map((s, i) => ({
    publisher: s.id, title: 'New nonstop flights this winter ' + i, url: new URL('/test-' + i, s.url).href,
    category: 'Flights', date: '2026-12-29', checkedAt: now.toISOString(),
  }));
  const jobs = [], urls = [];
  const writer = (item, options) => {
    jobs.push(item.publisher);
    if (item.publisher === 'avelo') return { reason: 'Offline review' };
    return writeDraft(item, { ...options, now, fetcher: async url => {
      urls.push(url);
      return new Response('private message', { status: 403 });
    } });
  };
  const run = async () => ({ version: 1, generatedAt: now.toISOString(), items, sources: [{ id: 'delta' }, { id: 'avelo' }] });
  await tick(store, { run, writer, clock: () => now });
  assert.deepEqual(jobs, ['delta', 'avelo']);
  assert.deepEqual(urls, [items[0].url]);
  const scheduler = await db.collection('TravelNews').findOne({ _id: 'scheduler' });
  assert.deepEqual(scheduler.cooldowns, [{ id: 'delta', stage: 'page', retryAt: '2026-12-30T13:00:00.000Z' }]);
  assert.equal((await readPublic(store, now)).published.length, 0);
  assert.doesNotMatch(JSON.stringify(await store.read()), /private message/);
});
