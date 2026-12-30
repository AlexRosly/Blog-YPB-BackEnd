'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sources, parseFeed, classify, verifyPage, publication } = require('../../travel-news/travel-news-sources.cjs');
const { checkFacts } = require('../../travel-news/newsFacts');
const { extractArticle } = require('../../travel-news/newsSourceText');
const { publicationOrder } = require('../../travel-news/newsPriority');
const { maxItems, maxPerSource } = require('../../travel-news/newsCapacity');
const { fixture } = require('./mongo.cjs');
const { dashboard, edit, readPublic } = require('../../travel-news/desk');
const { tick } = require('../../travel-news/worker');

test('all regional adapters have one approved issuer, one HTTPS origin and the unchanged per-source cap', () => {
  const extra = sources.filter(p => p.country);
  assert.deepEqual(Object.keys(require('../../travel-news/regionalFeeds')).sort(), extra.map(p => p.id).sort());
  assert.equal(extra.length, 20);
  for (const [region, count] of [['Singapore',6],['Indonesia',2],['Malaysia',2],['Thailand',1]]) {
    assert.equal(extra.filter(p => p.country === region).length, count);
  }
  assert.equal(maxPerSource, 5);
  assert.equal(maxItems, 300);
  assert.deepEqual(publication('7 December 2026'), {date:'2026-12-07'});
  assert.equal(publication('31 November 2026'), null);
  assert.equal(publication('31 Novemb 2026'), null);
});

test('five additional newsrooms require matching headline, date and article, omitting unrelated listings', () => {
  const body = Array.from({ length: 10 }, (_, i) => '<p>Visitors traveling on the new route must check the specific departure location on day ' + i + '.</p>').join('');
  for (const [id, heading, wrapper, category] of [
    ['klm','KLM expands European network with additional capacity', '<article class="div_text_companyprofile">TEXT</article>', 'Flights'],
    ['swiss','SWISS adds new destinations from Geneva', '<article class="div_text_companyprofile">TEXT</article>', 'Flights'],
    ['bne','Refreshed international terminal in time for Christmas', '<article class="div_text_companyprofile">TEXT</article>', 'Flights'],
    ['brussels','Brussels Airlines adds Lisbon to its network', '<article><div class="ContentRenderer_renderer__a"><section class="prezly-slate-document">TEXT</section></div></article>', 'Flights'],
    ['torontocity','City of Toronto begins opening outdoor ice rinks', '<div id="page-content"><div class="pagecontent">TEXT</div></div>', 'Destinations'],
  ]) {
    const source = sources.find(s => s.id === id);
    const [item] = parseFeed(source, '<rss><channel><item><title>' + heading +
      '</title><link>/news/update/</link><pubDate>Tue, 29 Dec 2026 16:00:00 +0000</pubDate></item></channel></rss>');
    assert.equal(classify(source, heading),category);
    const release = '<meta property="article:published_time" content="2026-12-29T16:00:00Z"><h1>' +
      heading + '</h1><p>Unrelated</p>' + wrapper.replace('TEXT',body);
    assert.equal(verifyPage(source, item, { url:item.url, body:release }),true);
    assert.equal(verifyPage(source, item, { url:item.url, body:release.replace('16:00','16:03') }),false);
    assert.equal(verifyPage(source, item, { url:item.url, body:release.replace(heading,'Misleading headline') }),false);
    const result = extractArticle(release, heading, id);
    assert.ok(result.body.length > 300, id);
    assert.doesNotMatch(result.body,/Unrelated/);
  }
  assert.equal(classify(sources.find(s => s.id === 'klm'), 'KLM opens new flight simulator building'), null);
  assert.equal(classify(sources.find(s => s.id === 'torontocity'), 'City of Toronto opens a residential building'), null);
});

test('regional fare units survive spelling changes without conflating currencies or outbound and return fares', () => {
  for (const [amount, variant] of [['S$12','SGD 12'],['RM 24','24 ringgit'],['฿150','150 baht'],['Rp 40000','40000 rupiah']]) {
    assert.equal(checkFacts('One-way fare is ' + amount, 'One-way fare is ' + variant), null);
    for (const unsupported of ['USD ' + amount.replace(/\D/g, ''), '$' + amount.replace(/\D/g, ''), 'round-trip fare is ' + variant]) {
      assert.equal(checkFacts('One-way fare is ' + amount, unsupported)?.code, 'fact_mismatch', unsupported);
    }
  }
});

test('Singapore wins ties, while newer items and urgent offers elsewhere retain priority', () => {
  const n = { publisherId:'pit', title:'New destinations in France', date:'2026-12-30' };
  const sg = { ...n, publisherId:'sgstb', title:'Cruise deployment on the waterfront' };
  assert.ok(publicationOrder(sg,n) < 0);
  assert.ok(publicationOrder({ ...n, title:'New flights to Singapore' },n) < 0);
  assert.equal(publicationOrder({ ...n,title:'Singapore Airlines welcomes flights to London' },n), 0);
  assert.ok(publicationOrder({ ...sg,date:'2026-12-29' },n) > 0);
  assert.ok(publicationOrder(sg,{ ...n,title:'Last train this weekend' }) > 0);
});

test('300 notices reach the desk and a Singapore item can publish once from the final slot', async t => {
  const { store } = await fixture(t);
  const oldEnv = process.env;
  process.env = { TRAVEL_NEWS_OPENAI_KEY:'fixture', TRAVEL_NEWS_MODEL:'offline', TRAVEL_NEWS_DAILY_LIMIT:'50' };
  t.after(() => { process.env = oldEnv; });
  const at = new Date('2026-12-30T14:00:00Z');
  await edit({ action:'mode', mode:'auto', revision:0 }, store, at);
  const ordered = sources.filter(p => p.id !== 'sgstb').concat(sources.find(p => p.id === 'sgstb'));
  const items = ordered.flatMap(p => Array.from({ length:5 }, (_,i)=>({
    publisher:p.id, category:'Destinations', title:'Visitor information ' + p.id + ' ' + i, date:'2026-12-22',
    url:new URL('/fixture/' + p.id + '/' + i + '/',p.url).href, checkedAt:at.toISOString(),
  })));
  Object.assign(items.at(-1),{ title:'Singapore waterfront festival returns with new dates',date:'2026-12-30' });
  const snapshot = { version:1,generatedAt:at.toISOString(),items,
    sources:ordered.map(p => ({ id:p.id,received:5,verified:5,checked:5,unchecked:0 })) };
  const previous = new Date(+at - 1000).toISOString();
  await store.saveSnapshot({ ...snapshot, generatedAt: previous,
    items: items.map(item => ({ ...item, checkedAt: previous })) });
  assert.equal((await dashboard(store, at)).notices.length,300);
  let starts = 0;
  const first = require('./fixtures/news-copy.cjs');
  await tick(store,{ clock:()=>at, run:async()=>snapshot,
    writer:async input => {
      starts++;
      assert.equal(input.publisher,'sgstb');
      return { copy:{ ...first, title:'Singapore visitors can plan around waterfront festival dates',country:'Singapore' }, reason:'' };
    },
  });
  const visible = await readPublic(store,at);
  assert.equal(starts,1);
  assert.equal(visible.published.length,1);
  assert.equal(visible.published[0].story.source.name,'Singapore Tourism Board');
  assert.equal(visible.published[0].story.autoPublished,true);
  assert.equal(visible.snapshot.items.length,300);
  assert.equal((await store.usage(await store.head(),'2026-12-30')).day.used,1);
  assert.equal((await store.diagnostics(await store.head())).cycles[0].found,300);
});
