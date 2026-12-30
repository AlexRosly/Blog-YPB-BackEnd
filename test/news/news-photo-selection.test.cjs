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

test('a matching publisher grant remains usable after the independent index fails', async () => {
  const bytes = await sample();
  const urls = [];
  const picked = await selectPhoto(row, { fetcher: async url => {
    urls.push(url);
    if (url === row.notice.href) return new Response(page());
    return url === original ? raster(bytes) : new Response('busy', { status: 503 });
  } });
  assert.deepEqual(urls.map(s => new URL(s).hostname), ['blueskypit.com', 'commons.wikimedia.org', 'blueskypit.com']);
  assert.equal(urls[2], original);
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

test('three reviewed Commons crops match only their original stories, before any network access', async () => {
  for (const pin of library) {
    const publisherId = pin.subject === 'TriMet' ? 'trimet' : pin.subject.includes('Vashon') ? 'kingcounty' : 'hyatt';
    const item = { notice: { publisherId, href: pin.article, title: pin.subject }, copy: { title: pin.subject, summary: '' } };
    const calls = [];
    const picked = await selectPhoto(item, { fetcher: async url => { calls.push(url); return new Response('', { status: 403 }); } });
    assert.deepEqual(calls, []);
    const { asset, photo } = picked;
    assert.equal(createHash('sha256').update(asset.large).update(asset.small).digest('hex'), pin.id);
    for (const [variant, width] of [['large', 1200], ['small', 768]]) {
      const meta = await sharp(asset[variant]).metadata();
      assert.deepEqual([meta.width, meta.height, meta.format, meta.exif], [width, width * 9 / 16, 'webp', undefined]);
    }
    assert.equal(photo.license, publisherId === 'trimet' ? 'CC BY 4.0' : 'CC BY-SA 4.0');
    assert.equal(photo.credit, publisherId === 'trimet' ? 'Truflip99' : publisherId === 'hyatt' ? '*angys*' : 'Dudhhr');
    assert.ok(photo.alt && photo.caption && photo.title);
    if (publisherId === 'hyatt') assert.doesNotMatch(photo.caption + photo.alt, /hotel|hyatt/i);
    const missing = await selectPhoto({ ...item, notice: { ...item.notice, href: pin.article + '-another' } }, {
      skipPublisher: true, fetcher: async () => Response.json({ query: { pages: [] } }),
    });
    assert.equal(missing, undefined);
    assert.equal((await fs.stat(path.join(__dirname, '../../travel-news/photo-library/', pin.id + '.webp'))).size, asset.large.length);
  }
});

const second = async () => sharp({ create: { width: 1300, height: 850, channels: 3, background: '#7a3855' } }).jpeg().toBuffer();
function alternative(bytes) {
  const p = file(bytes);
  p.pageid++;
  p.title = p.title.replace('Terminal','Exterior');
  p.imageinfo[0].url = p.imageinfo[0].url.replace('Terminal','Exterior');
  p.imageinfo[0].descriptionurl = p.imageinfo[0].descriptionurl.replace('Terminal','Exterior');
  return p;
}
const alt = src.replace('Terminal','Exterior');

test('independent photo wins even with a licensed publisher image, skipping a renamed copy and the source thumbnail', async () => {
  const [one,two] = await Promise.all([sample(), second()]);
  for (const mode of ['renamed', 'social', 'used', 'visual']) {
    const calls = [], counters = [];
    const result = await selectPhoto(row, {
      used: ({ evidence }) => mode === 'used' && evidence.pageId === 1234,
      report: key => counters.push(key),
      fetcher: async url => {
        calls.push(url);
        if (url === row.notice.href) {
          return new Response(mode === 'social' ? '<meta property="og:image" content="' + src + '">' + page() : page());
        }
        if (url === original) return raster(mode === 'visual' ? await sharp(one).jpeg({ quality: 60 }).toBuffer() : one);
        if (url === src) return raster(one);
        if (url === alt) return raster(two);
        return Response.json({ query: { pages: [file(one),alternative(two)] } });
      },
    });
    assert.equal(result.photo.provider, 'commons');
    assert.equal(result.evidence.pageId, 1235);
    assert.equal(result.evidence.via, 'search');
    assert.equal(result.evidence.original, alt);
    assert(counters.includes(mode === 'used' ? 'duplicates' : 'sourceMatches'));
    if (['social','used'].includes(mode)) assert(!calls.includes(src));
    assert.equal(calls.filter(c => c === original).length, 1);
  }
});

test('a signed source photograph is a fallback when there is no different qualified shot', async () => {
  const one = await sample();
  const shot = await selectPhoto(row, { fetcher: async url => {
    if (url === row.notice.href) return new Response(page());
    if (url === original || url === src) return raster(one);
    if (url.includes('wikidata.org') || url.includes('openverse.org')) return new Response('busy',{status:429});
    return Response.json({ query: { pages: [file(one)] } });
  } });
  assert.equal(shot.photo.provider, 'publisher');
  assert.equal(shot.photo.href, row.notice.href);
});

test('Openverse only supplies candidate page IDs and never licenses or download URLs', async () => {
  const bytes = await sample();
  for (const mode of ['valid','uncleared','wrongId','mature','wrongHost','unrelated']) {
    const calls = [];
    const result = await selectPhoto(row, { skipPublisher: true, fetcher: async url => {
      calls.push(url);
      if (url === src) return raster(bytes);
      const u = new URL(url);
      if (u.hostname === 'www.wikidata.org') return Response.json({ success: 1, search: [] });
      if (u.hostname === 'api.openverse.org') return Response.json({ results: [{
        title: mode === 'unrelated' ? 'Unrelated Airport' : name, source:'wikimedia', mature: mode === 'mature',
        url: 'https://example.org/image.jpg', license: 'cc0',
        foreign_landing_url: 'https://' + (mode === 'wrongHost' ? 'example.org' : 'commons.wikimedia.org') + '/w/index.php?curid=1234',
      }] });
      if (u.searchParams.get('pageids') === '1234') {
        const f = file(bytes);
        if (mode === 'uncleared') delete f.imageinfo[0].extmetadata.LicenseUrl;
        if (mode === 'wrongId') f.pageid++;
        return Response.json({ query: { pages:[f] } });
      }
      return Response.json({query:{pages:[]}});
    } });
    assert(!calls.some(u => u.includes('example.org')));
    if (mode === 'valid') {
      assert.equal(result.evidence.via, 'openverse');
      assert.equal(result.photo.license,'CC BY-SA 4.0');
      assert.equal(result.evidence.pageId,1234);
    } else {
      assert.equal(result, undefined);
      assert(!calls.includes(src));
    }
  }
});

test('a unique exact Wikidata match resolves only through a fresh file-level Commons check', async () => {
  const bytes = await sample();
  for (const mode of ['found','mismatched','disputed']) {
    const calls = [];
    const chosen = await selectPhoto(row, { skipPublisher:true, fetcher: async url => {
      calls.push(url);
      if (url === src) return raster(bytes);
      const params = new URL(url).searchParams;
      if (params.get('action') === 'wbsearchentities') return Response.json({ success: 1, search:[{id:'Q7', label:name}] });
      if (params.get('action') === 'wbgetentities') return Response.json({ success: 1, entities: { Q7: {
        id:'Q7', type:'item', labels:{en:{ language:'en',value:name }},
        claims:{P18:[{rank:'normal',type:'statement',mainsnak:{ property:'P18', datatype:'commonsMedia',
          snaktype:'value', datavalue:{type:'string',value:mode==='mismatched'?'Another.jpg':sampleName} }}]},
      } } });
      if (params.has('titles')) {
        const f=file(bytes);
        if (mode==='disputed') f.categories.push({title:'Category:Copyright problems'});
        return Response.json({query:{pages:[f]}});
      }
      if(url.includes('openverse.org'))return Response.json({results:[]});
      return Response.json({query:{pages:[]}});
    }});
    if(mode==='found') assert.equal(chosen.evidence.via,'wikidata');
    else assert.equal(chosen,undefined);
    assert.equal(calls.includes(src),mode==='found');
  }
});

test('one rate limit pauses the index for the whole pass without suppressing the publisher fallback', async () => {
  const budget = require('../../travel-news/newsPhotoSearch').searchBudget();
  const bytes = await sample();
  const calls = [];
  const fetcher = async url => {
    if (url === row.notice.href) return new Response(page());
    if (url === original) return raster(bytes);
    calls.push(url);
    return new Response('busy',{status:429});
  };
  for (let i=0;i<2;i++) assert.equal((await selectPhoto(row,{budget,fetcher})).photo.provider,'publisher');
  assert.equal(calls.length,1);
});

test('named properties and physical places beat broad place words and ambiguous titles', () => {
  for(const n of ['Hyatt Regency Penang','Rocky Mountain National Park','Golden Gate Bridge','Pittsburgh International Airport']) {
    const title=n+' extends public hours';
    assert.deepEqual(topics({ notice:{title},copy:{title,summary:title} }),[n]);
  }
  const item = { notice:{title:'New flights available'},copy:{title:'New York adds new flights',summary:'Daily flights from Pittsburgh International Airport'} };
  assert.deepEqual(topics(item),[]);
  assert.deepEqual(topics({...item,photoSubjects:['Pittsburgh International Airport','Unrelated Airport']}),['Pittsburgh International Airport']);
});

test('at most three failed image downloads per story and no third-party URL from derived metadata', async () => {
  const bytes=await sample();
  let downloads=0;
  const rows=Array.from({length:12}, (_,i)=>{
    const entry=file(bytes);
    entry.pageid += i;
    entry.title=entry.title.replace('Terminal','Terminal '+i);
    for (const field of ['url','descriptionurl']) entry.imageinfo[0][field]=entry.imageinfo[0][field].replace('Terminal','Terminal_'+i);
    return entry;
  });
  const value=await selectPhoto(row,{skipPublisher:true,fetcher:async url=>{
    if(new URL(url).hostname==='upload.wikimedia.org') {downloads++;return new Response('gone',{status:404});}
    return Response.json({query:{pages:rows}});
  }});
  assert.equal(value,undefined);
  assert.equal(downloads,3);
});

test('one incomplete category result does not disable healthy Commons searches for later stories', async () => {
  const budget = require('../../travel-news/newsPhotoSearch').searchBudget();
  const bytes = await sample();
  const first = await selectPhoto(row,{budget,fetcher:async url=>{
    if (url===row.notice.href) return new Response(page());
    if (url===original) return raster(bytes);
    return Response.json({continue:{clcontinue:'incomplete'},query:{pages:[file(bytes)]}});
  }});
  assert.equal(first.photo.provider,'publisher');
  assert.equal(first.evidence.sourceFallback,true);
  const next=await selectPhoto(row,{budget,skipPublisher:true,fetcher:async url=>
    url===src ? raster(bytes) : Response.json({query:{pages:[file(bytes)]}})});
  assert.equal(next.evidence.via,'search');
});

test('connectors within international airport names are preserved in both discovery paths', () => {
  const full='Paris Charles de Gaulle Airport';
  const item={ notice:{title:full}, copy:{title:full+' adds trains',summary:full} };
  assert.deepEqual(topics(item),[full]);
  assert.deepEqual(topics({...item, copy:{...item.copy,title:'New trains in Paris'},photoSubjects:[full]}),[full]);
});
