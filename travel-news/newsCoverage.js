'use strict';

const { words } = require('./newsRules');
const originals = require('./travelNewsSources.json');
const windowMs = 30 * 86400000;
const carriers = new Set(['delta', 'alaska', 'avelo', 'frontier', 'lufthansa']);
const noise = new Set(('a an and are as at between by for from in into is its of on or the this to will with via ' +
  'announces announced announce unveils unveiled introduces introducing introduced welcomes reveals plans planned ' +
  'new first ever now launches launch launched launching flying begins begin beginning starts starting start adds add adding ' +
  'offers offering brings sets direct nonstop airline airlines flights flight route routes service services late').split(' '));

// A high-confidence local match requires the same change and the same distinctive
// terms. Keep numbers, months, seasons, prices, terminals and route endpoints.
function describe(title, category, publisherId) {
  const text = words(title.replaceAll('%', ' percent ').replaceAll('$', ' usd ').replaceAll('€', ' eur ')
    .replaceAll('£', ' gbp ').replaceAll('¥', ' yen '))
    .replace(/\bnon stop\b/g, 'nonstop').replace(/\bnew york(?: city)?\b/g, 'nyc')
    .replace(/\bair lines\b/g, 'airlines');
  const carrier = text.match(/\b(delta|avelo|frontier|lufthansa|jetblue|southwest|american|united|alaska)\b/)?.[1] ||
    (carriers.has(publisherId) ? publisherId : '');
  const change = [
    ['reopen', /\b(reopen\w*|resum\w*|restor\w*|return\w*)\b/],
    ['close', /\b(clos\w*|suspend\w*|cancel\w*)\b/],
    ['extend', /\b(extend\w*|extension\w*)\b/],
    ['cut', /\b(reduc\w*|cuts?)\b/],
    ['open', /\b(open\w*|debut\w*)\b/],
    ['launch', /\b(new|launch\w*|start\w*|begin\w*|adds?|introduc\w*|nonstop|direct)\b/],
  ].find(([, re]) => re.test(text));
  const type = /\b(train\w*|rail|railway|amtrak)\b/.test(text) ? 'rail' :
    category === 'Flights' || /\b(flights?|airlines?|nonstop)\b/.test(text) ? 'air' : 'other';
  const core = new Set(text.split(' ').filter(w => w && w !== carrier && !noise.has(w) && !change?.[1].test(w)));
  const terms = [...core].sort();
  const names = terms.filter(w => /^[a-z]{3,}$/.test(w));
  const event = change && names.length >= 2 ? [type, change[0], ...terms].join(' ') : '';
  return { event, carrier, terms };
}

function spans(summary) {
  const tokens = words(summary).split(' ');
  const result = new Set();
  for (let i = 0; i + 6 <= tokens.length; i++) result.add(tokens.slice(i, i + 6).join(' '));
  return result;
}

// Match private attempts locally. Only public fields can enter the model shortlist.
// Rebuild from the current journal revision when committing an automatic publication.
function coverage(items, now, excludeId) {
  const events = new Map();
  const digests = new Set();
  const published = [];
  const paragraphs = new Set();
  function index(info) {
    if (!info.event) return;
    if (!events.has(info.event)) events.set(info.event, new Set());
    events.get(info.event).add(info.carrier);
  }
  for (const { title } of Object.values(originals)) {
    const info = describe(title);
    index(info);
    published.push({ terms: info.terms, title });
  }
  for (const row of items) {
    if (row.id === excludeId) continue;
    const notice = row.notice;
    const issued = Date.parse(notice.date);
    if (!Number.isFinite(issued) || +now - issued > windowMs) continue;
    // No verified body or draft survived a failed source check. A peer
    // publisher can still supply the story. Keep pending reservations locked.
    if (row.status === 'draft' && !row.attempt && !row.copy && !row.sourceDigest) continue;
    if (row.sourceDigest) digests.add(row.sourceDigest);
    const source = describe(notice.title, notice.category, notice.publisherId);
    index(source);
    if (row.status !== 'published' || !row.copy) continue;
    const { title, summary, sections } = row.copy;
    if (typeof title !== 'string' || typeof summary !== 'string' || !Array.isArray(sections)) continue;
    for (const section of sections) {
      if (!Array.isArray(section?.paragraphs)) continue;
      for (const paragraph of section.paragraphs) {
        if (typeof paragraph === 'string' && paragraph.length >= 80) paragraphs.add(words(paragraph));
      }
    }
    const info = describe(title, notice.category, notice.publisherId);
    index(info);
    published.push({ title, summary, date: row.published, terms: [...new Set([...info.terms, ...source.terms])] });
  }

  function matches(title, category, publisherId) {
    const { event, carrier } = describe(title, category, publisherId);
    const seen = events.get(event);
    return Boolean(seen && (!carrier || seen.has('') || seen.has(carrier)));
  }

  function related(title, body) {
    const lead = new Set(words(title).split(' '));
    const text = new Set(words(body).split(' '));
    return published.map(row => ({
      row, score: row.terms.reduce((score, w) =>
        score + (w.length < 3 || /^\d+$/.test(w) ? 0 : lead.has(w) ? 4 : text.has(w) ? 1 : 0), 0),
    })).filter(hit => hit.score >= 2).sort((a, b) => b.score - a.score).slice(0, 6)
      .map(({ row }) => ({ title: row.title, date: row.date, summary: row.summary?.slice(0, 220) }));
  }

  function reused({ summary, sections }) {
    const repeated = sections.flatMap(s => s.paragraphs).filter(p => paragraphs.has(words(p)));
    if (repeated.length >= 2) return true;
    const wanted = spans(summary);
    if (wanted.size < 8) return false;
    return published.some(row => {
      if (!row.summary) return false;
      let hits = 0;
      for (const phrase of spans(row.summary)) {
        if (wanted.has(phrase) && ++hits >= wanted.size * 0.6) return true;
      }
      return false;
    });
  }

  return { matches, related, reused, hasBody: digest => digests.has(digest) };
}

module.exports = { coverage };
