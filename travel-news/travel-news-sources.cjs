// Read only public publisher feeds. Never run page scripts, load subresources or retain article bodies.
const { JSDOM, VirtualConsole } = require('jsdom');
const hawaiiDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Pacific/Honolulu' });

const sources = require('./newsPublishers.json');

const { clean, words, storyUrl } = require('./newsRules.js');

const months = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
function calendarDate(year, month, day) {
  const iso = [year, String(month).padStart(2, '0'), String(day).padStart(2, '0')].join('-');
  const time = Date.parse(iso + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(iso) ? iso : null;
}

// Preserve date-only announcements. Timestamped feeds and their pages must agree on the instant.
function publication(value) {
  const s = clean(value);
  const iso = /^(\d{4})-(\d\d)-(\d\d)(T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d))?$/.exec(s);
  const rfc = /^(?:[A-Za-z]{3}, )?(\d\d?) ([A-Za-z]{3}) (\d{4})( \d\d:\d\d:\d\d (?:GMT|UTC|[+-]\d{4}))?$/.exec(s);
  const us = /^(?:[A-Za-z]+, )?([A-Za-z]+) (\d\d?), (\d{4})$/.exec(s);
  const month = name => months.findIndex(m => [m, m.slice(0, 3)].includes(name.toLowerCase())) + 1;
  let date;
  if (iso) date = calendarDate(iso[1], iso[2], iso[3]);
  if (rfc) date = calendarDate(rfc[3], month(rfc[2]), rfc[1]);
  if (us) date = calendarDate(us[3], month(us[1]), us[2]);
  if (!date || /[T ]24:/.test(s)) return null;
  if (!iso?.[4] && !rfc?.[4]) return { date };
  const time = Date.parse(s);
  return Number.isFinite(time) ? { date, time } : null;
}

function parseFeed(source, body) {
  if (source.id === 'doi') {
    const dom = new JSDOM(body, { virtualConsole: new VirtualConsole() });
    try {
      const cards = dom.window.document.querySelectorAll('.node--view-mode-horizontal-card__info');
      if (!cards.length) throw new Error('Missing Interior releases');
      return Array.from(cards, card => {
        const link = card.querySelector('h3 a[rel="bookmark"]');
        const [month, day, year] = clean(card.querySelector('.publication-info--date')?.textContent).split('/');
        return { title: clean(link?.textContent), url: storyUrl(source, link?.getAttribute('href')),
          date: calendarDate(year, month, day) };
      });
    } finally { dom.window.close(); }
  }
  if (source.id === 'nps') {
    const rows = JSON.parse(body)?.response?.docs;
    if (!Array.isArray(rows) || !rows.length) throw new Error('Missing park releases');
    return rows.map(row => ({ title: clean(row.Title), url: storyUrl(source, row.PageURL),
      ...publication(row.Date_Released) }));
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(body)) throw new Error('Unexpected XML declaration');
  const dom = new JSDOM(body, { contentType: 'text/xml' });
  try {
    const rows = dom.window.document.querySelectorAll('rss > channel > item');
    if (!rows.length) throw new Error('Missing RSS items');
    return Array.from(rows, item => {
      const field = tag => clean(item.querySelector(':scope > ' + tag)?.textContent);
      const stamp = publication(field('pubDate'));
      if (source.id === 'hawaii' && stamp?.time) stamp.date = hawaiiDate.format(stamp.time);
      return { title: field('title'), url: storyUrl(source, field('link')), ...stamp };
    });
  } finally { dom.window.close(); }
}

function classify(source, title) {
  if (source.id === 'state') return / - Level [1-4]: /i.test(title) ? 'Travel Alerts' : null;
  const text = words(title);
  if (/\b(things to do|fun things|reasons to visit|bucket list|roundup|recap|traditional activities|snowmachining)\b/.test(text)) return null;
  if (source.id === 'faa' && /\b(highlights|praises|proposes|record breaking)\b/.test(text)) return null;
  if (/\b(award|superintendent|employee|employees|leadership|investment|anniversary|committee|volunteer|volunteers|job|hiring|appointed|grants|groundbreaking|contract|proposes fine|enforcement|lessons)\b/.test(text)) return null;
  if (/\b(fare sale|fare discount|deals?|discounts?|promo code|kids ride free|free admission|fee free|free rides?|percent off|passes on sale)\b/.test(text)) return 'Travel Deals';
  if (source.id === 'doi') return /\b(entrance fee|park fees|park passes|entry requirements)\b/.test(text) ? 'National Parks' : null;
  if (source.id === 'nps') {
    if (/\b(prescribed fire|permit bidding)\b/.test(text)) return null;
    return /\b(road|trails?|reopens?|reopening|opens?|closures?|closed|reservations?|permits?|visitor center|shuttle|tour route|campgrounds?|season begins|operations|winter access|timed entry)\b/.test(text) ? 'National Parks' : null;
  }
  if (source.id === 'hawaii') {
    if (!/\b(state parks?|trail|beach|visitor|hiking)\b/.test(text)) return null;
    return /\b(closed|closures?|restrictions?)\b/.test(text) ? 'Travel Alerts' : 'Destinations';
  }
  if (['capitol', 'downeaster'].includes(source.id)) {
    if (/\b(stadium|festival|concert|special trains?)\b/.test(text)) return 'Destinations';
    return /\b(new service|schedule|service (changes|adjustments|reduction|resumption)|departure times|suspended|suspension|delays|cancellations?|bus bridge|travel tips)\b/.test(text) ? 'Travel Alerts' : null;
  }
  if (/\b(ground stop|delays?|travel waiver|cancellations?|closure|closing|closed|security checkpoint|travel tips|travel restrictions)\b/.test(text)) return 'Travel Alerts';
  return /\b(nonstop|non stop|new routes?|new destinations?|air service|new flights?|passengers expected|holiday air travel|flight schedule|schedule expansion|expands at|new terminal)\b/.test(text) ? 'Flights' : null;
}

function publishedOnPage(d) {
  const stamp = d.querySelector('meta[property="article:published_time"]')?.content;
  if (stamp) return publication(stamp);
  for (const script of d.querySelectorAll('script[type="application/ld+json"]')) {
    let data;
    try { data = JSON.parse(script.textContent); } catch { continue; }
    for (const part of [].concat(data?.['@graph'] ?? data)) {
      if (part?.datePublished) return publication(part.datePublished);
    }
  }
  return null;
}

function verifyPage(source, item, page) {
  const dom = new JSDOM(page.body, { virtualConsole: new VirtualConsole() });
  try {
    const d = dom.window.document;
    const described = selector => clean(d.querySelector(selector)?.textContent);
    if (source.id === 'state') {
      // State's rel=canonical can point at the generic destination template.
      const [country, risk] = item.title.split(' - Level ');
      const date = described('.date-issued').match(/[A-Z][a-z]+ \d{1,2}, \d{4}/)?.[0];
      return Boolean(risk && words(country) === words(described('h1')) &&
        words('Level ' + risk) === words(described('.travel-level')) && publication(date)?.date === item.date);
    }
    if (source.id === 'hawaii') {
      const date = described('.pagetitle span').match(/Posted on ([a-z]+ \d{1,2}, \d{4})/i)?.[1];
      return words(described('.pagetitle h2')) === words(item.title) && publication(date)?.date === item.date;
    }
    if (![...d.querySelectorAll('h1')].some(h => words(h.textContent) === words(item.title))) return false;
    if (source.id === 'doi') return d.querySelector('meta[name="dcterms.date"]')?.content === item.date;
    if (source.id === 'nps') {
      const date = d.body.textContent.match(/News Release Date:\s*([a-z]+ \d{1,2}, \d{4})/i)?.[1];
      return publication(date)?.date === item.date;
    }
    if (source.id === 'faa') return publication(described('.mb-4'))?.date === item.date;
    const canonical = d.querySelector('link[rel="canonical"]')?.getAttribute('href');
    if (canonical && storyUrl(source, canonical)?.replace(/\/$/, '') !== storyUrl(source, page.url)?.replace(/\/$/, '')) return false;
    const published = publishedOnPage(d);
    return Boolean(published && (item.time != null && published.time != null
      ? published.time === item.time : published.date === item.date));
  } finally { dom.window.close(); }
}

module.exports = { sources, storyUrl, words, publication, parseFeed, classify, verifyPage };
