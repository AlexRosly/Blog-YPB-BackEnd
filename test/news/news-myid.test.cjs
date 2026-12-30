'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sources, classify, parseFeed, verifyPage } = require('../../travel-news/travel-news-sources.cjs');
const { extractArticle } = require('../../travel-news/newsSourceText');
const source = id => sources.find(row => row.id === id);
const body = '<p>' + 'Visitors should check the return journey and confirm departure times for the exact travel day. '.repeat(7) + '</p>';

test('Tourism Malaysia verifies the declared year, ordinal date, heading and release body independently', () => {
  const issuer = source('tourismmy');
  const title = 'Langkawi welcomes inaugural flight from Almaty';
  const index = '<span class="media-page__year">Year 2026</span><article><div><span>26th</span><span>of Dec</span></div>' +
    '<h2 class="media-card__title">' + title + '</h2><a href="/media/view/flight">Read more</a></article>';
  const [row] = parseFeed(issuer, index);
  assert.equal(row.date, '2026-12-26');
  assert.equal(row.url, 'https://www.tourism.gov.my/media/view/flight');
  assert.equal(classify(issuer, row.title), 'Flights');
  assert.equal(classify(issuer, 'Tourism Malaysia media familiarisation trip'), null);
  assert.equal(classify(issuer, 'Hotel promotions to elevate New Year festival experience'), 'Travel Deals');
  const page = '<article><div class="article-detail__header"><div><div><span>Dec 26, 2026</span></div></div>' +
    '<header><h1 class="article-detail__title">' + title + '</h1></header></div><div class="article-detail__content">' +
    body + '<p>-END-</p><p>About Tourism Malaysia</p><p>Malaysia Tourism Promotion Board, also known as Tourism Malaysia, restrictions apply.</p></div>' +
    '<p>UNRELATED_CARD</p></article>';
  assert.ok(verifyPage(issuer, row, { url: row.url, body: page }));
  assert.ok(!verifyPage(issuer, row, { url: row.url, body: page.replace('Dec 26', 'Dec 24') }));
  const text = extractArticle(page, title, issuer.id).body;
  assert.match(text, /restrictions apply/);
  assert.doesNotMatch(text, /UNRELATED_CARD/);
  assert.equal(parseFeed(issuer, index.replace('/media/view/flight','https://other.example/media/view/flight'))[0].url, null);
  assert.equal(parseFeed(issuer, index.replace('26th','32nd'))[0].date, undefined);
  assert.throws(() => parseFeed(issuer, index.replace('Year 2026','Year unknown')));
});

test('Beritajakarta cross-checks Indonesian listing dates against English ordinal dates and excludes unrelated city stories', () => {
  const issuer = source('beritajakarta');
  const title = 'LRT Jakarta extends hours past midnight';
  const index = '<li><p class="h3">' + title + '</p><p class="card-text"><small>Rabu, 30 Desember 2026</small></p>' +
    '<a class="stretched-link" href="/en/read/157754/lrt-jakarta"></a></li>';
  const [row] = parseFeed(issuer, index);
  assert.equal(row.url, 'https://www.beritajakarta.id/en/read/157754/lrt-jakarta');
  assert.equal(row.date, '2026-12-30');
  assert.equal(classify(issuer, row.title), 'Destinations');
  assert.equal(classify(issuer, 'New Year’s Eve traffic restrictions in Sudirman'), 'Travel Alerts');
  assert.equal(classify(issuer, 'Jakarta opens government offices in the city'), null);
  const page = '<div class="col-lg-8"><div class="h1">' + title + '</div><p class="card-text"><small>Wednesday, December 30th 2026</small></p>' +
    '<div class="clearfix">' + body + 'Last boarding time is subject to change.</div></div><div class="clearfix">Unrelated</div>';
  assert.ok(verifyPage(issuer, row, { url: row.url, body: page }));
  assert.ok(!verifyPage(issuer, row, { url: row.url, body: page.replace('30th', '29th') }));
  assert.ok(!verifyPage(issuer, row, { url: row.url, body: page.replace('extends', 'reduces') }));
  const text = extractArticle(page, title, issuer.id).body;
  assert.match(text, /Last boarding time/);
  assert.doesNotMatch(text, /Unrelated/);
  assert.equal(parseFeed(issuer, index.replace('/en/read/', '/read/'))[0].url, null);
  assert.equal(parseFeed(issuer, index.replace('Desember', 'unknown'))[0].date, undefined);
});

test('AirAsia uses the English RSS and exact publication instant on its own article with no author or pagination text', () => {
  const issuer = source('airasia');
  assert.match(issuer.url, /category\/English\?format=rss$/);
  const title = 'AirAsia launches air and land connectivity between Thailand and Laos';
  const xml = '<rss><channel><item><title>' + title + '</title><link>https://newsroom.airasia.com/news/link</link>' +
    '<pubDate>Fri, 18 Dec 2026 02:11:00 +0000</pubDate></item></channel></rss>';
  const [row] = parseFeed(issuer, xml);
  const page = '<meta itemprop="datePublished" content="2026-12-18T10:11:00+0800"><article class="BlogItem">' +
    '<h1 class="BlogItem-title">' + title + '</h1><div data-layout-label="Post Body">' + body + '</div><p>UNRELATED_CARD</p></article>';
  assert.ok(verifyPage(issuer, row, { url: row.url, body: page }));
  assert.ok(!verifyPage(issuer, row, { url: row.url, body: page.replace('10:11', '10:12') }));
  assert.equal(classify(issuer, row.title), 'Flights');
  assert.equal(classify(issuer, 'AirAsia introduces surcharge on international flights'), 'Flights');
  assert.equal(classify(issuer, 'AirAsia Group financial results'), null);
  assert.equal(classify(issuer, 'AirAsia travel advisory about flights'), 'Travel Alerts');
  const text = extractArticle(page, title, issuer.id).body;
  assert.match(text, /departure times/);
  assert.doesNotMatch(text, /UNRELATED_CARD/);
});

test('Bali Bird Park restricts extraction to the operator’s own post, with booking conditions intact', () => {
  const issuer = source('balibird');
  const title = 'Bali Bird Park discount on tickets';
  const row = { title, date:'2026-12-24', url:'https://www.balibirdpark.com/blog/offer/' };
  const page = '<meta property="article:published_time" content="2026-12-24"><article><h1 class="entry-title">' + title + '</h1>' +
    '<div class="entry-content">' + body + '<p>Walk-up tickets are excluded.</p></div><p>UNRELATED_CARD</p></article>';
  assert.ok(verifyPage(issuer, row, { url: row.url, body: page }));
  assert.equal(classify(issuer, title), 'Travel Deals');
  assert.equal(classify(issuer, 'Rare parrots at Bali Bird Park'), null);
  const text = extractArticle(page, title, issuer.id).body;
  assert.match(text, /Walk-up tickets are excluded/);
  assert.doesNotMatch(text, /UNRELATED_CARD/);
});
