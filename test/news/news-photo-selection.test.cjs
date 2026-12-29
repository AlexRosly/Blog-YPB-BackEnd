'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { selectPhoto, topics, commonsCandidate, publisherCandidate } = require('../../travel-news/newsPhotoSelect');
const { checkedPhoto } = require('../../travel-news/newsPhotoRules');
const library = require('../../travel-news/photo-library/verified.json');

const name = 'Sample Bay International Airport';
const headline = name + ' adds a new route';
const row = {
  notice: { href: 'https://blueskypit.com/news/', title: headline, date: '2026-12-29', publisherId: 'pit' },
  copy: { title: headline, summary: name + ' will welcome new flights.' },
};
const original = 'https://blueskypit.com/photo.jpg';
const caption = 'The passenger terminal at ' + name + '.';
const metadata = { '@type': 'ImageObject', contentUrl: original, name, caption, license: 'https://creativecommons.org/licenses/by/4.0/',
  creator: { '@type': 'Person', name: 'Test Photographer' } };
function page(image = metadata, extra = {}) {
  const article = { '@context': 'https://schema.org', '@type': 'NewsArticle', headline, image, ...extra };
  return '<meta property="article:published_time" content="2026-12-29"><meta property="og:image" content="' + original + '">' +
    '<h1>' + headline + '</h1><img src="' + original + '"><script type="application/ld+json">' +
    JSON.stringify(article) + '</script>';
}

const sampleName = 'Sample_Bay_International_Airport_Terminal.jpg';
const src = 'https://upload.wikimedia.org/wikipedia/commons/1/11/' + sampleName;
function file(bytes) {
  const props = {
    Artist: '<a href="//commons.wikimedia.org/wiki/User:Test">Test Photographer</a>', Credit: '<span>Own work</span>',
    LicenseShortName: 'CC BY-SA 4.0', LicenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0',
    Restrictions: '', ObjectName: name + ' Terminal', ImageDescription: caption,
  };
  return { pageid: 1234, ns: 6, title: 'File:' + sampleName.replaceAll('_', ' '), categories: [{ title: 'Category:' + name }],
    imageinfo: [{ url: src + '?utm_source=commons.wikimedia.org', width: 1300, height: 850, size: bytes.length,
      mime: 'image/jpeg', descriptionurl: 'https://commons.wikimedia.org/wiki/File:' + sampleName,
      sha1: createHash('sha1').update(bytes).digest('hex'),
      extmetadata: Object.fromEntries(Object.entries(props).map(([k, value]) => [k, { value }])) }] };
}
const sample = () => sharp({ create: { width: 1300, height: 850, channels: 3, background: '#5c8237' } }).jpeg().toBuffer();
const raster = bytes => new Response(bytes, { headers: { 'Content-Type': 'image/jpeg' } });

test('a matching first-party photo with an explicit image grant wins before Commons', async () => {
  const bytes = await sample();
  const urls = [];
  const picked = await selectPhoto(row, { fetcher: async url => {
    urls.push(url);
    return url === row.notice.href ? new Response(page()) : raster(bytes);
  } });
  assert.deepEqual(urls, [row.notice.href, original]);
  assert.equal(picked.photo.provider, 'publisher');
  assert.equal(picked.photo.license, 'CC BY 4.0');
  assert.equal(picked.photo.credit, metadata.creator.name);
  assert.equal(picked.photo.href, row.notice.href);
  assert.equal(picked.photo.caption, caption);
  assert.ok(checkedPhoto(picked.photo, row.notice));
});

test('no inference of image rights from publication, metadata on another object, or generic relevance', () => {
  assert.deepEqual(topics(row), [name]);
  for (const image of [null, original, [metadata, metadata],
    [metadata, { ...metadata, license: 'https://creativecommons.org/licenses/by-nc/4.0/' }], ...[
    { creator: { '@type': 'Person', name: 'Unknown' } }, { name: 'map of the airport' },
    { description: 'Image. All rights reserved.' }, { copyrightHolder: { name: 'Another person' } },
    { contentUrl: 'https://example.org/file.jpg' }, { license: 'https://creativecommons.org/licenses/by-nc/4.0/' },
    { license: 'https://creativecommons.org/licenses/by-nd/4.0/' }, { license: undefined }, { creator: null },
    { caption: 'An unrelated airport' }, { caption: name + ' logo' }, { copyrightNotice: 'All rights reserved' },
    { creditText: 'Different person' }, { caption: '<b>' + name + '</b>' },
  ].map(change => ({ ...metadata, ...change }))]) {
    assert.equal(publisherCandidate(page(image, { license: metadata.license }), row.notice, [name]), undefined);
  }
  assert.equal(publisherCandidate(page(metadata, { headline: 'Different story' }), row.notice, [name]), undefined);
  assert.equal(publisherCandidate(page().replace('<img ', '<div '), row.notice, [name]), undefined);
  for (const phrase of ['Union Station', 'Holiday Inn', 'Delta Air Lines', 'Hyatt Regency']) {
    const title = phrase + ' welcomes travelers';
    assert.deepEqual(topics({ notice: { title }, copy: { title, summary: title } }), []);
  }
  assert.deepEqual(topics({ notice: { title: 'Sales are open' }, copy: { title: headline, summary: 'An unspecified airline.' } }), []);
  assert.deepEqual(topics({ notice: { title: 'Travel News' }, copy: { title: 'New Flights', summary: 'Airport Updates' } }), []);
});

test('Commons fallback checks rights, digest and subject, including category mode during search overload', async () => {
  const bytes = await sample();
  for (const mode of ['search', 'category', 'replaced', 'rate-limit']) {
    const fetched = [];
    const picked = selectPhoto(row, { fetcher: async (url, opts) => {
      fetched.push(url);
      if (url === row.notice.href) return new Response(page({ ...metadata, license: undefined }));
      if (url === src) return raster(mode === 'replaced' ? Buffer.concat([bytes, Buffer.from('edited')]) : bytes);
      assert.equal(opts.redirect, 'error');
      assert.equal(new URL(url).hostname, 'commons.wikimedia.org');
      if (mode === 'rate-limit') return new Response('Busy', { status: 429 });
      if (mode === 'category' && url.includes('generator=search')) {
        return Response.json({ error: { code: 'cirrussearch-too-busy-error' } });
      }
      return Response.json({ query: { pages: [file(bytes)] } });
    } });
    if (mode === 'rate-limit') {
      await assert.rejects(picked);
      assert.equal(fetched.length, 2);
    } else if (mode === 'replaced') assert.equal(await picked, undefined);
    else {
      const result = await picked;
      assert.equal(result.photo.provider, 'commons');
      assert.equal(result.photo.credit, 'Test Photographer');
      assert.equal(result.photo.alt, caption);
      assert.equal(result.evidence.original, src);
      assert.equal(fetched.length, mode === 'category' ? 4 : 3);
    }
  }
});

test('mismatched file, prohibited use, disputed or incomplete license, unrelated location and uncredited images are skipped', () => {
  const bytes = Buffer.from('untrusted');
  for (const change of [
    x => { x.url = 'https://example.org/image.jpg'; }, x => { x.descriptionurl += '?redirect=1'; },
    x => { x.url = src.replace('Sample', 'Different'); }, x => { x.width = 1199; }, x => { x.mime = 'image/svg+xml'; },
    x => { delete x.sha1; }, x => { x.extmetadata.Restrictions.value = 'personality'; },
    x => { delete x.extmetadata.Restrictions; }, x => { x.extmetadata.Attribution = { value: 'Custom credit required' }; },
    x => { x.extmetadata.ImageDescription.value = 'A building in another country'; },
    x => { x.extmetadata.Artist.value = 'Unknown'; }, x => { x.extmetadata.Credit.value = 'Copied from social media'; },
    x => { x.extmetadata.LicenseUrl.value = 'https://creativecommons.org/licenses/by-nc/4.0/'; },
    x => { x.extmetadata.LicenseShortName.value = 'CC BY 4.0'; },
  ]) {
    const p = file(bytes);
    change(p.imageinfo[0]);
    assert.equal(commonsCandidate(p, [name]), undefined);
  }
  const p = file(bytes);
  p.categories.push({ title: 'Category:Deletion requests' });
  assert.equal(commonsCandidate(p, [name]), undefined);
});

test('two reviewed Commons crops match only their original stories after first-party checks', async () => {
  for (const pin of library) {
    const publisherId = pin.subject.includes('Vashon') ? 'kingcounty' : 'hyatt';
    const item = { notice: { publisherId, href: pin.article, title: pin.subject }, copy: { title: pin.subject, summary: '' } };
    const calls = [];
    const picked = await selectPhoto(item, { fetcher: async url => { calls.push(url); return new Response('', { status: 403 }); } });
    assert.deepEqual(calls, [pin.article]);
    const { asset, photo } = picked;
    assert.equal(createHash('sha256').update(asset.large).update(asset.small).digest('hex'), pin.id);
    for (const [variant, width] of [['large', 1200], ['small', 768]]) {
      const meta = await sharp(asset[variant]).metadata();
      assert.deepEqual([meta.width, meta.height, meta.format, meta.exif], [width, width * 9 / 16, 'webp', undefined]);
    }
    assert.equal(photo.license, 'CC BY-SA 4.0');
    assert.equal(photo.credit, publisherId === 'hyatt' ? '*angys*' : 'Dudhhr');
    assert.ok(photo.alt && photo.caption && photo.title);
    if (publisherId === 'hyatt') assert.doesNotMatch(photo.caption + photo.alt, /hotel|hyatt/i);
    const missing = await selectPhoto({ ...item, notice: { ...item.notice, href: pin.article + '-another' } }, {
      skipPublisher: true, fetcher: async () => Response.json({ query: { pages: [] } }),
    });
    assert.equal(missing, undefined);
    assert.equal((await fs.stat(path.join(__dirname, '../../travel-news/photo-library/', pin.id + '.webp'))).size, asset.large.length);
  }
});
