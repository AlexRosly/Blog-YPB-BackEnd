'use strict';

const { discoverEntity } = require('./newsPhotoWikidata');
const { contains, text } = require('./newsPhotoRules');

const agent = 'TheWandered/1.0 (https://www.thewandered.com/travel-news)';
const commons = 'commons.wikimedia.org';
const openverse = 'api.openverse.org';
const wikidata = 'www.wikidata.org';
const maxBytes = 1024 * 1024;
const unavailable = status => Object.assign(new Error('Photo index unavailable'), { status });

// Shared across one pass. Stop using a failing index for the whole pass.
// References from secondary indexes always go back to the Commons API.
function searchBudget() {
  return { paused: new Set(), openverseLeft: 4, busy: false };
}

async function readIndex(host, params, fetcher) {
  const url = 'https://' + host + (host === commons ? '/w/api.php?' : '/v1/images/?') + new URLSearchParams(params);
  const signal = AbortSignal.timeout(7000);
  const response = await fetcher(url, { credentials: 'omit', redirect: 'error', signal,
    headers: { 'User-Agent': agent, Accept: 'application/json' } });
  if (response.status !== 200 || !response.body || response.redirected || (response.url && response.url !== url) ||
      !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || '') ||
      Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw unavailable(response.status);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    if (size > maxBytes) throw unavailable();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function openverseIds(name, fetcher) {
  // No credentials, arbitrary hosts, thumbnails or grants from the index.
  const data = await readIndex(openverse, { q: name, source: 'wikimedia', page_size: '12',
    mature: 'false', license_type: 'commercial,modification' }, fetcher);
  if (!Array.isArray(data?.results)) throw unavailable();
  const ids = new Set();
  for (const item of data.results.slice(0, 12)) {
    if (item?.source !== 'wikimedia' || item.mature !== false || item.unstable__sensitivity?.length ||
        !text(item.title, 240) || !contains(item.title, name) || typeof item.foreign_landing_url !== 'string') continue;
    const id = /^https:\/\/commons\.wikimedia\.org\/w\/index\.php\?curid=([1-9]\d{0,11})$/.exec(item.foreign_landing_url)?.[1];
    if (id) ids.add(id);
  }
  return [...ids];
}

async function pages(params, fetcher, budget) {
  const data = await readIndex(commons, {
    action: 'query', format: 'json', formatversion: '2', maxlag: '5',
    prop: 'imageinfo|categories', cllimit: 'max', iiprop: 'url|mime|size|sha1|extmetadata',
    iiextmetadatalanguage: 'en', iiextmetadatafilter: 'Artist|Credit|ObjectName|ImageDescription|Restrictions|LicenseUrl|LicenseShortName|Permission|Attribution',
    ...params,
  }, fetcher);
  if (params.generator === 'search' && data?.error?.code === 'cirrussearch-too-busy-error') {
    budget.busy = true;
    return [];
  }
  if (data?.error || data?.warnings || data?.continue?.clcontinue) throw unavailable();
  const rows = data?.query?.pages;
  return Array.isArray(rows) ? rows.slice(0, 12) : [];
}

// Yield batches in order, not a fan-out. No work after the first accepted match.
// At most six Commons lookups for exact terms, two via an exact entity and
// one from Openverse. A 403/429 or incomplete rights data never triggers a retry.
async function* batches(names, fetcher, budget, report) {
  const [first] = names;
  if (!first) return;
  if (budget.paused.has(commons)) throw unavailable();
  async function batch(name, via, params) {
    try {
      const rows = await pages(params, fetcher, budget);
      report('lookups');
      return { name, via, rows };
    } catch (error) {
      if ([403, 429].includes(error.status) || error.status >= 500) budget.paused.add(commons);
      throw error;
    }
  }
  for (const name of names.slice(0, 3)) {
    if (!budget.busy) yield await batch(name, 'search', {
      generator: 'search', gsrnamespace: '6', gsrlimit: '12', gsrsearch: '"' + name + '" filetype:bitmap',
    });
    yield await batch(name, 'category', category(name));
  }
  if (budget.openverseLeft > 0 && !budget.paused.has(openverse)) {
    let ids;
    budget.openverseLeft--;
    try { ids = await openverseIds(first, fetcher); }
    catch (error) {
      if ([403, 429].includes(error.status) || error.status >= 500) budget.paused.add(openverse);
      report('indexErrors');
    }
    if (ids?.length) {
      const result = await batch(first, 'openverse', { pageids: ids.join('|') });
      yield { ...result, rows: result.rows.filter(row => ids.includes(String(row?.pageid))) };
    }
  }
  if (!budget.paused.has(wikidata)) {
    let entity;
    try { entity = await discoverEntity(first, fetcher); }
    catch (error) {
      if ([403, 429].includes(error.status) || error.status >= 500) budget.paused.add(wikidata);
      report('indexErrors');
    }
    if (entity?.files.length) {
      const titles = entity.files.map(n => 'File:' + n);
      const result = await batch(first, 'wikidata', { titles: titles.join('|') });
      yield { ...result, rows: result.rows.filter(row => titles.includes(row?.title)) };
    }
    for (const name of entity?.categories || []) {
      if (!names.includes(name)) yield await batch(first, 'wikidata', category(name));
    }
  }
}

function category(name) {
  return { generator: 'categorymembers', gcmtitle: 'Category:' + name, gcmtype: 'file', gcmlimit: '12' };
}

module.exports = { batches, searchBudget };
