'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { discoverEntity } = require('../../travel-news/newsPhotoWikidata');

const name = 'Rocky Mountain National Park';
const id = 'Q777183';
const empty = { files: [], categories: [] };
const hit = { id, label: name };
const search = { success: 1, search: [hit] };
const claim = (property, value, rank = 'normal') => ({
  rank, type: 'statement', mainsnak: { property, datatype: property === 'P18' ? 'commonsMedia' : 'string',
    snaktype: 'value', datavalue: { type: 'string', value } },
});
const entity = overrides => ({ success: 1, entities: { [id]: {
  id, type: 'item', labels: { en: { language: 'en', value: name } },
  claims: { P18: [claim('P18', 'Example.jpg')] }, ...overrides,
} } });
function stub(...responses) {
  let calls = 0;
  return async (url, options) => {
    const u = new URL(url);
    assert.equal(u.origin + u.pathname, 'https://www.wikidata.org/w/api.php');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.ok(options.signal instanceof AbortSignal);
    assert.match(options.headers['User-Agent'], /thewandered\.com/);
    const params = u.searchParams;
    assert.equal(params.get('maxlag'), '5');
    assert.equal(params.get('action'), calls === 0 ? 'wbsearchentities' : 'wbgetentities');
    if (!calls) assert.equal(params.get('search'), name);
    else assert.equal(params.get('ids'), id);
    assert.ok(calls < 2 && calls < responses.length, 'Unexpected request');
    const response = responses[calls++];
    return response instanceof Response ? response : Response.json(response);
  };
}

test('entity discovery yields only bounded bare Commons titles, never URLs, captions or rights', async () => {
  const info = entity({
    claims: {
      P18: [claim('P18', 'Ignored.png'), ...['A_B.JPG', 'A B.JPG', 'C.webp', 'D.png', 'E.jpg']
        .map(file => claim('P18', file, 'preferred'))],
      P373: [claim('P373', name)],
    },
    sitelinks: { commonswiki: { site: 'commonswiki', title: 'Category:' + name } },
  });
  assert.deepEqual(await discoverEntity(name, stub(search, info)), {
    files: ['A B.JPG', 'C.webp', 'D.png'], categories: [name],
  });
  const sitelinks = { commonswiki: { site: 'commonswiki', title: 'Category:' + name } };
  assert.deepEqual(await discoverEntity(name, stub(search, entity({ sitelinks, claims: {} }))),
    { files: [], categories: [name] });
  assert.deepEqual(await discoverEntity(name, stub(search, entity({ sitelinks,
    claims: { P373: [claim('P373', 'Conflicting category')] } }))), empty);
});

test('ambiguous, partial, stale or redirected identities cannot lead to an image', async () => {
  for (const term of ['', 'https://bad.invalid', 'Invalid|title', 'a'.repeat(101)]) {
    assert.deepEqual(await discoverEntity(term, stub()), empty);
  }
  for (const result of [{ search: [hit, { ...hit, id: 'Q42' }] }, { search: [{ ...hit, label: name + ' East' }] },
    { search: [{ ...hit, id: 'Q42|Q123' }] }, { 'search-continue': 20 }, { search: [] }]) {
    assert.deepEqual(await discoverEntity(name, stub({ ...search, ...result })), empty);
  }
  for (const change of [{ id: 'Q42' }, { missing: '' }, { redirect: '' }, { type: 'property' },
    { claims: { P18: [claim('P18', 'Example.jpg')], P31: [{ mainsnak: { datavalue: { value: { id: 'Q4167410' } } } }] } },
    { labels: { en: { language: 'en', value: name + ' station' } } }]) {
    assert.deepEqual(await discoverEntity(name, stub(search, entity(change))), empty);
  }
});

test('unsafe titles, wrong snaks, deprecated and expired values do not pass discovery', async () => {
  const invalid = ['File:Wrong.jpg', 'https://bad.invalid/a.jpg', 'a|b.jpg', 'A.svg', 'A.pdf',
    '../p.jpg', 'A%23z.jpg', 'a#b.jpg', 'bad[.png', 'A?B.gif', 1, null].map(v => claim('P18', v));
  invalid.push(null, { rank: 'normal' }, claim('P373', 'Wrong.jpg'), claim('P18', 'Old.jpg', 'deprecated'),
    { ...claim('P18', 'Past.jpg'), qualifiers: { P582: [{}] } });
  const info = entity({ claims: { P18: invalid, P373: [claim('P373', 'Category:wrong')] } });
  assert.deepEqual(await discoverEntity(name, stub(search, info)), empty);
});

test('service and size errors stop after the first request without leaking returned data', async () => {
  for (const response of [new Response('untrusted', { status: 429 }), new Response('untrusted', { status: 302 }),
    new Response('untrusted'), { error: { code: 'maxlag' } }, { ...search, warnings: ['untrusted'] },
    new Response('untrusted', { headers: { 'Content-Type': 'application/json' } }),
    Response.json({ large: 'A'.repeat(1024 * 1024) })]) {
    await assert.rejects(discoverEntity(name, stub(response)), /Wikidata/);
  }
});
