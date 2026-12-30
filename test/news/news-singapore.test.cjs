'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sources, parseFeed, verifyPage, classify } = require('../../travel-news/travel-news-sources.cjs');
const { extractArticle } = require('../../travel-news/newsSourceText');
const { collect } = require('../../travel-news/collect-travel-news.cjs');

const publisher = id => sources.find(s => s.id === id);
const date = '2026-12-30';
const prose = 'Travelers can use the designated entrance and continue by rail from the station to the waterfront. '.repeat(7);
const url = (source, slug) => new URL(slug, source.url).href;
const body = '<p>' + prose + '</p><p>The return ticket is sold separately.</p>';

function check(id, feed, page, path, title, category) {
  const source = publisher(id);
  const rows = parseFeed(source, feed);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.deepEqual([row.url, row.title, row.date], [url(source, path), title, date]);
  assert.equal(classify(source, title), category);
  const response = { url: row.url, body: page };
  assert.equal(verifyPage(source, row, response), true);
  assert.equal(verifyPage(source, { ...row, date: '2026-12-29' }, response), false);
  assert.equal(verifyPage(source, { ...row, title: title + ' elsewhere' }, response), false);
  const result = extractArticle(page, title, id);
  assert.match(result.body, /The return ticket is sold separately/);
  assert.doesNotMatch(result.body, /Unrelated/);
  return row;
}

for (const [id, title, category] of [
  ['sgstb', 'Cruise line announces new seasonal deployment in Singapore', 'Destinations'],
  ['sgcaas', 'New aviation levy for passengers on departing flights', 'Flights'],
]) {
  test(id + ' verifies a dated government release, rejects conflicting or off-site cards and retains changed conditions', () => {
    const path = url(publisher(id), 'test-release/');
    const card = (href, second) => '<a href="' + href + '"><p>30 December 2026</p><div><p>' + second +
      ' December 2026</p><h2>' + title + '</h2></div></a>';
    const feed = '<main>' + card(path, 30) + card(path, 29) + card('https://unrelated.example/bad', 30) + '</main>';
    const page = '<main><h1>' + title + '</h1><p class="prose-label-sm-medium">30 December 2026</p>' +
      '<div class="overflow-x-auto overflow-y-hidden">' + body +
      '<p>About the Singapore Tourism Board</p><p>Tickets must be used on the travel date.</p><p>Terms apply.</p></div>' +
      '<p>Unrelated</p></main>';
    check(id, feed, page, path, title, category);
    assert.match(extractArticle(page, title, id).body, /Tickets must/);
  });
}

test('LTA matches ISO and displayed dates and selects only newsroom releases, preserving line breaks and terms', () => {
  const title = 'Rail extension to open for passenger service';
  const path = '/content/ltagov/en/newsroom/2026/12/news-releases/rail-extension.html';
  const card = '<li class="item"><div class="News-Releases"></div><h5 class="title"><a href="' + path + '">' + title +
    '</a></h5><span class="date">2026-12-30</span><small>30 Dec 2026</small></li>';
  const feed = '<ul>' + card + card.replace('30 Dec', '29 Dec') + card.replace('news-releases', 'media-replies') + '</ul>';
  const page = '<main><h2 class="page-title">' + title + '</h2><div class="pressroomTag"><span class="header-date-tag">30 Dec 2026</span></div>' +
    '<div class="main-content-col"><div class="parsys">' + body + '</div><p>Unrelated</p></div></main>';
  check('sglta', feed, page, path, title, 'Destinations');
});

test('SBS Transit reads the month from its own group and leaves changes in operating hours for editorial review', () => {
  const title = 'Changes in operational hours for selected bus services';
  const path = '/news/new-years-eve';
  const feed = '<div class="main-content"><div class="panel"><div class="panel-heading"><h4 class="panel-title">December 2026</h4></div>' +
    '<div class="panel-body"><a href="' + path + '"><span class="number">30</span><span class="text">' + title + '</span></a></div></div></div>';
  const page = '<div class="main-content"><h1 class="title-1">' + title + '</h1>' +
    '<div class="document"><p><strong>30&nbsp;December 2026</strong> – Services change</p>' + body + '</div><p>Unrelated</p></div>';
  check('sgsbs', feed, page, path, title, 'Travel Alerts');
});

test('SMRT reads only service announcements and does not bypass short-copy or complex timetable holds', () => {
  const title = 'Introduction of Bus Service 968';
  const path = '/news-publications/newsroom/service-announcements/new-bus/';
  const link = '<a href="' + path + '"><div class="latestNewsCardDate">30 Dec 2026</div><div class="latestNewsCardTitle">' + title + '</div></a>';
  const page = '<div class="newsroom-container"><p>30 December 2026</p><h3>' + title + '</h3>' +
    '<div class="fr-view">' + body + '</div><p class="unrelated"></p></div><footer>Unrelated</footer>';
  const article = page.replace('<p class="unrelated"></p>', '');
  check('sgsmrt', link + link.replace('service-announcements', 'media-releases'), article, path, title, 'Destinations');
  assert.equal(extractArticle(article.replace(body, 'See annex'), title, 'sgsmrt').code, 'source_short');
  assert.equal(extractArticle(article.replace(body, body + '<table></table>'), title, 'sgsmrt').code, 'source_table');
});

const airport = () => {
  const source = publisher('sgchangi');
  const path = '/en/corporate/our-media-hub/newsroom/2026/new-service.html';
  const link = url(source, path);
  const title = 'Airline plans new Singapore to Sydney service';
  const news = { '@type':'NewsArticle', headline:title, datePublished:'2026-12-30T00:00:00+08:00',
    url:link, mainEntityOfPage:{ '@id':link } };
  const script = data => '<script type="application/ld+json">' + JSON.stringify(data) + '</script>';
  const feed = script({ '@type':'WebPage', mainEntity:{ '@type':'ItemList', itemListElement:[{ item:news }] } });
  const article = (markup, overrides) => {
    const props = { type:'mediarelease', detailView:true, detail:{ title, publishdate:'2026-12-30T00:00:00.000Z',
      newsTiles:[{ text:markup.replaceAll('<','&lt;').replaceAll('>', '&gt;') }], ...overrides } };
    return '<link rel="canonical" href="' + link + '">' + script(news) +
      '<div data-component="news-details" data-props="' + JSON.stringify(props).replaceAll('&','&amp;').replaceAll('"','&quot;') +
      '"></div><p>Unrelated</p>';
  };
  return { source, path, link, title, feed, article };
};

test('Changi reads the posted Singapore day and inert JSON release tiles, rejecting mismatched dates and active markup', () => {
  const { source, path, link, title, feed, article } = airport();
  const row = check('sgchangi', feed, article(body), path, title, 'Flights');
  for (const text of [article(body, { publishdate:'2026-12-29T00:00:00.000Z' }), article(body, { title:'Other news' }),
    article(body + '<script>location.href="bad"</script>'), article(body + '<iframe></iframe>'),
    article(body).replace(link, 'https://unrelated.example/'), article(body) + '<article data-sg-release></article>']) {
    assert.equal(verifyPage(source, row, { url:link, body:text }), false);
  }
});

test('the collector checks Changi releases without inferring categories from corporate announcements', async () => {
  const { source, link, title, feed, article } = airport();
  const result = await collect({ feeds: [source], now: new Date('2026-12-30T12:00:00Z'), makeReader: () => async href =>
    ({ url:href, body:href === source.url ? feed : href === link ? article(body) : '' }) });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].title, title);
  assert.equal(result.items[0].date, date);
  assert.equal(classify(source, 'Changi Airport operating indicators for the quarter'), null);
  assert.equal(classify(publisher('sgstb'), 'Tourism research partnership announced'), null);
});

test('empty Changi schema falls back to visible first-party news cards and still requires independent article verification', () => {
  const { source, link, title, article } = airport();
  const empty = '<script type="application/ld+json">{"@type":"WebPage","mainEntity":{"@type":"ItemList","itemListElement":[]}}</script>';
  const good = { title, publishdate:'30 Dec 2026', detailPageUrl:'2026/new-service', hideNews:false, openInNewWindow:false };
  const listing = data => empty + '<div data-component="news-listing" data-props="' +
    JSON.stringify({ type:'mediarelease', detailView:false, detailPageLink:source.url, data }).replaceAll('"','&quot;') + '"></div>';
  const invalid = [{ ...good, hideNews:true }, { ...good, openInNewWindow:true }, { ...good, detailPageUrl:'2025/new-service' },
    { ...good, detailPageUrl:'2026/../foreign' }, { ...good, detailPageUrl:'https://unrelated.example/missing' },
    { ...good, publishdate:'32 Dec 2026' }];
  const rows = parseFeed(source, listing([...invalid, good]));
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].title, rows[0].date, rows[0].url], [title, date, link]);
  assert.equal(verifyPage(source, rows[0], { url:link, body:article(body) }), true);
  assert.throws(() => parseFeed(source, listing(invalid)), /No releases found/);
  assert.throws(() => parseFeed(source, empty), /No releases found/);
});
