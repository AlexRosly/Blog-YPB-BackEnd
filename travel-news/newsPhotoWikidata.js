'use strict';

const { text } = require('./newsPhotoRules');

const endpoint = 'https://www.wikidata.org/w/api.php';
const agent = 'TheWandered/1.0 (https://www.thewandered.com/travel-news)';
const maxBytes = 1024 * 1024;
const empty = () => ({ files: [], categories: [] });
const canonical = s => s.normalize('NFC').toLowerCase();

async function query(params, fetcher) {
  const url = endpoint + '?' + new URLSearchParams({ format: 'json', formatversion: '2', maxlag: '5', ...params });
  const signal = AbortSignal.timeout(7000);
  const response = await fetcher(url, {
    credentials: 'omit', redirect: 'error', signal, headers: { 'User-Agent': agent, Accept: 'application/json' },
  });
  if (response.status !== 200 || !response.body || response.redirected || (response.url && response.url !== url) ||
      !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || '') ||
      Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw Object.assign(new Error('Wikidata unavailable'), { status: response.status });
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error('Wikidata response too large');
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('Invalid Wikidata response'); }
  if (data?.success !== 1 || data.error || data.warnings) throw new Error('Incomplete Wikidata response');
  return data;
}

// Only pass titles to Commons. Never take a URL, license, caption, or credit
// from an entity, even if it has a Commons sitelink or a preferred image.
function title(raw) {
  if (!text(raw, 200) || /[|:#/\\?%{}[\]]|^\./.test(raw)) return;
  const value = raw.replaceAll('_', ' ').normalize('NFC');
  if (text(value, 200)) return value;
}

function claims(entity, property, datatype) {
  const rows = entity.claims?.[property];
  if (!Array.isArray(rows)) return [];
  const rank = rows.some(row => row?.rank === 'preferred') ? 'preferred' : 'normal';
  return rows.flatMap(row => {
    const snak = row?.mainsnak;
    if (row?.type !== 'statement' || row.rank !== rank || row.qualifiers?.P582 ||
        snak?.property !== property || snak.snaktype !== 'value' || snak.datatype !== datatype ||
        snak.datavalue?.type !== 'string') return [];
    const value = title(snak.datavalue.value);
    return value ? [value] : [];
  });
}

async function discoverEntity(name, fetcher = fetch) {
  if (!text(name, 100) || !title(name) || !/\p{L}/u.test(name)) return empty();
  const exact = value => text(value, 100) && canonical(value) === canonical(name);
  const result = await query({ action: 'wbsearchentities', type: 'item', language: 'en', uselang: 'en',
    search: name, limit: '20' }, fetcher);
  if (!Array.isArray(result.search) || result.search.length > 20 || result['search-continue'] != null) return empty();
  const hits = result.search.filter(row => exact(row?.label));
  const id = hits[0]?.id;
  if (hits.length !== 1 || typeof id !== 'string' || !/^Q[1-9]\d{0,14}$/.test(id)) return empty();

  const data = await query({ action: 'wbgetentities', ids: id, languages: 'en',
    props: 'labels|claims|sitelinks', sitefilter: 'commonswiki' }, fetcher);
  const entity = data.entities?.[id];
  if (entity?.id !== id || entity.type !== 'item' || 'missing' in entity || 'redirect' in entity ||
      entity.labels?.en?.language !== 'en' || !exact(entity.labels.en.value)) return empty();
  // A disambiguation page can have a unique label and its own image.
  const types = entity.claims?.P31;
  if (types !== undefined && (!Array.isArray(types) ||
      types.some(row => row?.mainsnak?.datavalue?.value?.id === 'Q4167410'))) return empty();
  const files = claims(entity, 'P18', 'commonsMedia').filter(file => /\.(jpe?g|png|webp)$/i.test(file));
  const categories = new Set(claims(entity, 'P373', 'string'));
  const link = entity.sitelinks?.commonswiki;
  if (link?.site === 'commonswiki' && typeof link.title === 'string' && link.title.startsWith('Category:')) {
    const category = title(link.title.slice(9));
    if (category) categories.add(category);
  }
  return { files: [...new Set(files)].slice(0, 3), categories: categories.size === 1 ? [...categories] : [] };
}

module.exports = { discoverEntity };
