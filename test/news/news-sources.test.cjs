const assert = require('node:assert/strict');
const test = require('node:test');
const { sources, storyUrl, publication, parseFeed, classify, verifyPage } = require('../../travel-news/travel-news-sources.cjs');
const { request } = require('../../travel-news/collect-travel-news.cjs');

const byId = Object.fromEntries(sources.map(source => [source.id, source]));
const rss = item => '<rss version="2.0"><channel><title>City news</title><item>' + item + '</item></channel></rss>';
const notice = (title, date) => rss(`<title>${title}</title><link>/news/update/?utm_source=feed#story</link><pubDate>${date}</pubDate>`);

function check(id, feed, title, date, category, body) {
  const source = byId[id];
  const items = parseFeed(source, feed);
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(item.url, new URL('/news/update/', source.url).href);
  assert.equal(item.title, title);
  assert.equal(item.date, date);
  assert.equal(classify(source, item.title), category);
  const verify = html => verifyPage(source, item, { body: html, url: item.url });
  assert.equal(verify(body), true);
  assert.equal(verify('<h1>Welcome to our home page</h1>'), false);
  assert.equal(verify(body.replaceAll('2026', '2025')), false);
  return verify;
}

test('State advisories require an exact destination, risk level and issue date', () => {
  const title = 'Sample Islands - Level 2: Exercise Increased Caution';
  const page = `<h1>Sample Islands</h1><div class="travel-level">Level 2: Exercise Increased Caution</div>
    <div class="date-issued">Issued December 21, 2026</div>`;
  const verify = check('state', notice(title, 'Mon, 21 Dec 2026'), title, '2026-12-21', 'Travel Alerts', page);
  assert.equal(verify(page.replace('Islands', 'Bay')), false);
  assert.equal(verify(page.replace('Level 2', 'Level 3')), false);
});

test('park releases use the Solr row and the release date in the article', () => {
  const title = 'Scenic road reopens in North Valley';
  const feed = JSON.stringify({ response: { docs: [{
    Title: title, PageURL: '/news/update/', Date_Released: '2026-12-18T18:16:00Z',
  }] } });
  const page = `<h1>${title}</h1><p><b>News Release Date:</b> December 18, 2026</p>`;
  const verify = check('nps', feed, title, '2026-12-18', 'National Parks', page);
  assert.equal(verify(page.replace('News Release Date', 'Last updated')), false);
});

test('Interior cards resolve relative bookmarks and verify date metadata', () => {
  const title = 'New park passes available this spring';
  const feed = `<div class="node--view-mode-horizontal-card__info"><a href="/other">More</a>
    <h3><a href="/news/update/" rel="bookmark">${title}</a></h3><span class="publication-info--date">2/9/2026</span></div>`;
  check('doi', feed, title, '2026-02-09', 'National Parks',
    `<meta name="dcterms.date" content="2026-02-09"><h1>${title}</h1>`);
});

test('FAA releases compare date-only fields and safely decode XML text', () => {
  const title = 'Holiday air travel & new flights';
  check('faa', notice('Holiday air travel  &amp; new flights', 'December 18, 2026'), title, '2026-12-18', 'Flights',
    `<h1>Holiday air travel &amp; new flights</h1><div class="mb-4">Friday, December 18, 2026</div>`);
});

test('Hawaiʻi news dates follow local time across midnight UTC', () => {
  const title = 'New hiking trail on Hawaiʻi Island';
  check('hawaii', notice(title, 'Thu, 24 Dec 2026 04:57:37 +0000'), title, '2026-12-23', 'Destinations',
    `<div class="pagetitle"><h2>${title}</h2><span>Posted on Dec 23, 2026 in News</span></div>`);
  assert.equal(classify(byId.hawaii, 'Beach closed for repairs'), 'Travel Alerts');
});

for (const [id, title, category, metadata] of [
  ['pit', 'New nonstop service at City Airport', 'Flights', '<meta property="article:published_time" content="2026-12-14T22:00:00Z">'],
  ['mia', 'Winter holiday travel tips', 'Travel Alerts', '{"datePublished":"2026-12-14T23:00:00+01:00"}'],
  ['tpa', 'Holiday passengers expected at City Airport', 'Flights', '[{"datePublished":"2026-12-14T22:00:00Z"}]'],
  ['downeaster', 'Winter fare sale starts Friday', 'Travel Deals', '{"@graph":[{},{"datePublished":"2026-12-14T22:00:00Z"}]}'],
  ['capitol', 'Special trains for stadium events', 'Destinations', '<meta property="article:published_time" content="2026-12-14T17:00:00-05:00">'],
]) {
  test(id + ' requires matching headline, canonical path and publication instant', () => {
    const data = metadata.startsWith('<') ? metadata : `<script type="application/ld+json">${metadata}</script>`;
    const page = `<link rel="canonical" href="/news/update"><script type="application/ld+json">bad JSON</script>${data}<h1>${title}</h1>`;
    const feed = notice(`<![CDATA[${title}]]>`, 'Mon, 14 Dec 2026 17:00:00 -0500');
    const verify = check(id, feed, title, '2026-12-14', category, page);
    assert.equal(verify(page.replace(title, 'News archive')), false);
    assert.equal(verify(page.replace('/news/update', '/news/other')), false);
    assert.equal(verify(page.replace('/news/update', 'https://other.example/news/update')), false);
    assert.equal(verify(page.replace(':00:00', ':00:01')), false);
    assert.equal(verify(page.replace('published_time', 'modified_time').replace('datePublished', 'dateModified')), false);
  });
}

test('invalid calendar days and ambiguous timestamps are rejected', () => {
  assert.deepEqual(publication('29 Feb 2024'), { date: '2024-02-29' });
  for (const value of ['29 Feb 2026', 'April 31, 2026', '2026-13-01', '2026-02-30T12:00:00Z',
    'Januaryfoo 14, 2026', '2026-01-02T24:00:00Z',
    '2026-12-09T12:00:00', '2026-12-09T25:00:00Z', 'yesterday', '', null]) {
    assert.equal(publication(value), null, String(value));
  }
});

test('only direct RSS fields contribute to the candidate, ignoring embedded article markup', () => {
  const feed = rss(`<description><title>Body heading</title><link>/sidebar</link><pubDate>2025-01-01</pubDate></description>
    <title>New nonstop service</title><link>/news/update/</link><pubDate>2026-12-14</pubDate>`);
  const [item] = parseFeed(byId.pit, feed);
  assert.equal(item.title, 'New nonstop service');
  assert.equal(item.date, '2026-12-14');
  assert.equal(item.url, new URL('/news/update/', byId.pit.url).href);
});

test('broken documents and XML entity declarations fail closed', () => {
  for (const body of ['<rss>', '<html><body>Maintenance</body></html>', '<rss><channel/></rss>',
    '<!DOCTYPE rss>' + rss('<title>Test</title>'), '<!DOCTYPE rss [<!ENTITY city "Sample">]>' + rss('<title>&city;</title>'),
    rss('<title>&undeclared;</title>')]) assert.throws(() => parseFeed(byId.mia, body));
  assert.throws(() => parseFeed(byId.doi, '<html><h3>No news</h3></html>'));
  for (const body of ['{', '{}', '{"response":{"docs":[]}}']) assert.throws(() => parseFeed(byId.nps, body));
});

test('irrelevant stories are excluded even when their titles mention a travel keyword', () => {
  for (const [id, title] of [
    ['state', 'Sample City - Level 5: Special Notice'], ['faa', 'Airport employee award for new terminal'],
    ['faa', 'Agency highlights holiday air travel'], ['tpa', 'New flights and five fun things to do in town'],
    ['mia', 'Nonstop service roundup'], ['nps', 'Snowmachining season begins on the scenic road'],
    ['pit', 'Leadership discusses new flights'], ['nps', 'Prescribed fire near the scenic road'],
    ['nps', 'Permit bidding opens Monday'], ['doi', 'Road construction contract'],
    ['hawaii', 'Public records office closed Friday'], ['downeaster', 'Board committee schedule'],
    ['capitol', 'Volunteer day at the stadium'],
  ]) assert.equal(classify(byId[id], title), null, title);
});

test('article URLs strip campaign data and reject off-origin, credentialed and feed links', () => {
  const source = byId.pit;
  const origin = new URL(source.url).origin;
  assert.equal(storyUrl(source, '/news/update?utm_medium=rss#more'), origin + '/news/update');
  for (const link of [source.url, '', '#fragment', '//other.example/x', 'http://blueskypit.com/news',
    'https://reader@blueskypit.com/news', origin + ':8443/news', origin + '/news//update']) {
    assert.equal(storyUrl(source, link), null, link);
  }
});

test('redirects follow local article paths only, with a finite hop limit', async () => {
  const source = byId.pit;
  const origin = new URL(source.url).origin;
  const start = origin + '/old';
  const calls = [];
  const target = origin + '/new/?utm_source=rss';
  const body = '<link rel="canonical" href="/new"><meta property="article:published_time" content="2026-12-14"><h1>News</h1>';
  const reply = (url, options) => {
    assert.equal(options.redirect, 'manual');
    calls.push(url);
    return url === start ? Response.redirect(target, 301) : new Response(body);
  };
  const page = await request(source, start, reply);
  assert.deepEqual(calls, [start, target]);
  assert.equal(verifyPage(source, { title: 'News', date: '2026-12-14', url: start }, page), true);
  for (const location of ['https://other.example/news', 'http://blueskypit.com/news', source.url]) {
    let attempts = 0;
    await assert.rejects(request(source, start, () => {
      attempts++;
      return Response.redirect(location);
    }), /Unapproved redirect/);
    assert.equal(attempts, 1);
  }
  await assert.rejects(request(source, start, () => Response.redirect(start)), /Redirect limit/);
});
