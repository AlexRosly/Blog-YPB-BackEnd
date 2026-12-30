'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseFeed, verifyPage, classify, sources } = require('../../travel-news/travel-news-sources.cjs');
const { extractArticle } = require('../../travel-news/newsSourceText.js');

const source = id => sources.find(row => row.id === id);
const timestamp = 'Wed, 30 Dec 2026 03:26:00 +0000';
const rss = (title, url) => '<rss><channel><item><title>' + title + '</title><link>' + url +
  '</link><pubDate>' + timestamp + '</pubDate></item></channel></rss>';
const article = '<p>' + 'Visitors can take the airport shuttle to the new passenger terminal during the winter season. '.repeat(8) + '</p>';
const dated = (title, url) => '<link rel="canonical" href="' + url + '">' +
  '<meta property="article:published_time" content="2026-12-30T10:26:00+07:00"><h1>' + title + '</h1>';

test('Thailand event calendar preserves individual venue lines and excludes the changing WordPress view counter', () => {
  const tat = source('tat');
  const title = 'Thailand announces its January 2027 calendar';
  const url = 'https://www.tatnews.org/2026/12/sample-calendar/';
  const [row] = parseFeed(tat, rss(title, url));
  assert.equal(classify(tat, row.title), 'Destinations');
  assert.equal(row.date, '2026-12-29');
  const body = dated(title, url) + '<div class="elementor-widget-theme-post-content">' +
    '<h3>Winter Market</h3><p>2–3 January<br>Chiang Mai</p>' + article +
    '<div class="post-views pvc-container" data-pvc-metric="views">44629</div></div><p>Related events</p>';
  assert.ok(verifyPage(tat, row, { body, url }));
  assert.ok(verifyPage(tat, { title, date: row.date }, { body, url }));
  assert.ok(!verifyPage(tat, row, { body: body.replace('10:26', '10:28'), url }));
  const report = extractArticle(body, title, tat.id);
  assert.match(report.body, /Winter Market\n2–3 January\nChiang Mai/);
  assert.doesNotMatch(report.body, /44629|Related events/);
  assert.equal(classify(tat, 'TAT announces twin flagship New Year countdowns'), 'Destinations');
  assert.equal(classify(tat, 'Songkran festival generates economic impact of 7 billion'), null);
  assert.equal(classify(tat, 'Automated border control now available at three airports'), 'Travel Alerts');
  assert.equal(classify(tat, 'New entry requirements for visitors during Songkran'), 'Travel Alerts');
});

test('Kyoto accepts only the English news detail path, matches the dated announcement and excludes old brochure indexes', () => {
  const kyoto = source('kyoto');
  const title = 'Kyoto Winter Special Openings 2027';
  const url = 'https://kyoto.travel/en/news/winter-openings/';
  const result = href => parseFeed(kyoto, '<main><li class="card-link clickable-card"><div>' +
    '<div><time datetime="2026-12-11">11</time><p>Important</p></div><p class="text-black">' + title +
    '</p></div><a href="' + href + '"></a></li></main>')[0];
  const row = result(url);
  assert.equal(row.url, url);
  assert.equal(classify(kyoto, row.title), 'Destinations');
  assert.equal(result('https://example.org/en/news/winter-openings/').url, null);
  assert.equal(result('/en/events/today/').url, null);
  const body = '<main><h1>' + title + '</h1><div class="entry-content-block">' +
    '<time datetime="2026-12-11">DEC</time><div class="article-common-text">' + article + '</div></div></main>';
  assert.ok(verifyPage(kyoto, row, { body, url }));
  assert.ok(!verifyPage(kyoto, row, { body: body.replace('12-11', '12-10'), url }));
  assert.ok(!verifyPage(kyoto, row, { body: body.replace('Winter', 'Autumn'), url }));
  assert.ok(extractArticle(body, title, kyoto.id).body);
  assert.equal(classify(kyoto, 'Newest Events in Kyoto information Jan 4–17, 2027'), null);
  assert.equal(classify(kyoto, 'Kyoto temples closed for year-end holidays'), 'Travel Alerts');
});

test('Hong Kong airport validates calendar dates and plain-text line breaks in official headlines', () => {
  const airport = source('hkia');
  const url = 'https://www.hongkongairport.com/en/media-centre/press-release/2026/pr_1000';
  const title = 'Airport unveils New Terminal 2&lt;BR&gt;Passenger check-in starts';
  const listing = '<div class="resultDataContainerBox"><div class="listingDataBox">' +
    '<div class="data" role="row"><div class="articleData"><a href="' + url + '">' +
    title + '</a></div><div class="dateData">2026/12/03</div></div></div></div>';
  const [row] = parseFeed(airport, listing);
  assert.equal(row.title, 'Airport unveils New Terminal 2 Passenger check-in starts');
  assert.equal(row.date, '2026-12-03');
  assert.equal(row.url, url);
  assert.equal(classify(airport, row.title), 'Flights');
  assert.ok(!parseFeed(airport, listing.replace('12/03', '02/30'))[0].date);
  const body = '<div class="prDetail"><h1 class="componentTitle">' + title + '</h1>' +
    '<h2 class="dateTitle">2026/12/03</h2><div class="prTxt"><div class="html-content">' + article + '</div></div></div>';
  assert.ok(verifyPage(airport, row, { body, url }));
  assert.ok(!verifyPage(airport, row, { body: body.replace('12/03', '12/04'), url }));
  assert.ok(extractArticle(body, row.title, airport.id).body);
  assert.equal(classify(airport, 'HKIA passenger traffic rises as new terminal opens'), null);
});

test('Cathay and Dubai Airports use original articles and exact official times and reject publicity and mismatched canonical URLs', () => {
  for (const [id, origin, block] of [
    ['cathay', 'https://news.cathaypacific.com', '<main><article><section class="Story_storyBody__current">' + article + '</section></article></main>'],
    ['dxb', 'https://media.dubaiairports.ae', '<article class="div_text_companyprofile">' + article + '</article>'],
  ]) {
    const publisher = source(id);
    const title = 'First airport lounge opens at the new terminal';
    const url = origin + '/first-lounge/';
    const [row] = parseFeed(publisher, rss(title, url));
    assert.equal(row.url, url);
    assert.equal(classify(publisher, title), 'Flights');
    const body = dated(title, url) + block;
    assert.ok(verifyPage(publisher, row, { body, url }));
    assert.ok(!verifyPage(publisher, row, { body: body.replace('/first-lounge/', '/another/'), url }));
    assert.ok(extractArticle(body, title, id).body);
    assert.equal(classify(publisher, 'First flight simulator and cargo facilities open'), null);
  }
});
