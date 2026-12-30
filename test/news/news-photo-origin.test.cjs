'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { sourceImages, matchesSource } = require('../../travel-news/newsPhotoOrigin');
const notice = { href: 'https://news.example.org/story/portland' };
const base = 'https://news.example.org';
function inspect(html) {
  const page = new JSDOM(html);
  try { return sourceImages(page.window.document, notice); } finally { page.window.close(); }
}

test('publisher images include social tags, the article, lazy pictures and responsive variants', () => {
  const seen = inspect('<meta property="og:image" content="/hero.jpg?version=7">' +
    '<meta property="og:image:width" content="1024"><meta name="twitter:image:src" content="//cdn.example.org/sunrise.jpg">' +
    '<nav><img src="/header.jpg"></nav><article><figure><picture>' +
    '<source srcset="small.jpg 500w,large.jpg 1800w"><img src="/hero.jpg#frag" data-src="/station.jpg"' +
    ' data-srcset="/a.jpg 1x, /b.jpg 2x"></picture></figure></article>');
  assert.equal(seen.urls.length, 7);
  for (const path of ['/hero-960x540.jpg?width=960', '/story/small.jpg', '/story/large.jpg', '/station.jpg', '/a.jpg', '/b.jpg']) {
    assert.ok(matchesSource(seen, base + path), path);
  }
  assert.ok(matchesSource(seen, 'https://cdn.example.org/sunrise.jpg'));
  assert.ok(!matchesSource(seen, base + '/header.jpg'));
  assert.ok(!matchesSource(seen, 'https://another.example.org/hero.jpg'));
});

test('JSON-LD images are matched across CDN crops, Commons descriptions and thumbnails', () => {
  const data = { '@graph': [{ '@type': 'NewsArticle', image: [
    { contentUrl: '/TriMet_MAX_Pioneer_Square-1024x768.webp' }, '/ferry.jpg'] },
  { '@type': 'ImageObject', url: '/photo.jpg' }, { '@type': 'Person', url: '/person' }] };
  const seen = inspect('<script type="application/ld+json">' + JSON.stringify(data) + '</script>');
  assert.ok(matchesSource(seen, 'https://commons.wikimedia.org/wiki/File:TriMet_MAX_Pioneer_Square.jpg'));
  assert.ok(matchesSource(seen, 'https://upload.wikimedia.org/wikipedia/commons/thumb/1/11/a/600px-TriMet%20MAX%20Pioneer%20Square.jpg'));
  assert.ok(!matchesSource(seen, 'https://upload.wikimedia.org/wikipedia/commons/1/11/TriMet_MAX_Pioneer_Square_2.jpg'));
  assert.ok(matchesSource(seen, base + '/ferry.jpg'));
  assert.ok(matchesSource(seen, base + '/photo.jpg'));
  assert.ok(!matchesSource(seen, base + '/person'));
});

test('malformed, excessive and unsafe hints do not expand the set or confer trust', () => {
  const bad = ['javascript:alert(1)', 'data:image/png;base64,123', 'https://user:pass@example.org/photo.jpg',
    'file:///tmp/file.jpg', '#anchor', notice.href, '/%FF', '/'+ 'x'.repeat(2050)];
  const html = '<script type="application/ld+json">{oops</script>' + bad.map(s => '<img src="' + s + '">').join('');
  assert.deepEqual(inspect(html), { urls: [], names: [] });
  assert.ok(!matchesSource(undefined, 'https://example.org/photo.jpg'));
  const many = inspect(Array.from({ length: 80 }, (_, i) => '<img src="/image' + i + '.jpg" data-src="/other' + i + '.jpg">').join(''));
  assert.equal(many.urls.length, 48);
  assert.ok(!matchesSource(many, base + '/other79.jpg'));
});
