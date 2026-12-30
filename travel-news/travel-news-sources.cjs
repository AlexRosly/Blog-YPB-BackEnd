// Read only public publisher feeds. Never run page scripts, load subresources or retain article bodies.
const { JSDOM, VirtualConsole } = require('jsdom');
const hawaiiDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Pacific/Honolulu' });

const adapters = require('./regionalFeeds');
const sources = require('./newsPublishers.json');

const { clean, words, storyUrl, eastern } = require('./newsRules.js');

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
  const rfc = /^(?:[A-Za-z]{3}, )?(\d\d?) ([A-Za-z]{3,9}) (\d{4})( \d\d:\d\d:\d\d (?:GMT|UTC|[+-]\d{4}))?$/.exec(s);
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
  const adapter = adapters[source.id];
  if (adapter?.parseFeed) {
    const entries = adapter.parseFeed(source, body, publication);
    if (!Array.isArray(entries) || !entries.length) throw new Error('No releases found');
    return entries.map(row => {
      const title = clean(row?.title);
      const url = storyUrl(source, row?.url);
      const date = publication(row?.date)?.date;
      const time = row?.time;
      return { title, url, date, ...(Number.isFinite(time) ? { time } : {}) };
    });
  }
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
      // New feeds use different UTC offsets. Use the same editorial day at both checks.
      if (source.kind && stamp?.time && !['hyatt', 'vail'].includes(source.id)) stamp.date = eastern.format(stamp.time);
      if (source.id === 'hawaii' && stamp?.time) stamp.date = hawaiiDate.format(stamp.time);
      return { title: field('title'), url: storyUrl(source, field('link')), ...stamp };
    });
  } finally { dom.window.close(); }
}

function classify(source, title) {
  if (source.id === 'state') return / - Level [1-4]: /i.test(title) ? 'Travel Alerts' : null;
  const text = words(title);
  if (/\b(things to do|fun things|reasons to visit|bucket list|roundup|recap|traditional activities|snowmachining)\b/.test(text)) return null;
  if (source.kind && /\b(awards?|honors?|highlights|recap|issues bolo|record breaking|ridership record|gift cards?|sponsor\w*|partnership|quarterly|financial|board meeting|signings?|loyalty|recipes?|projects?|employee\w*|behind the scenes|giveaway|sweepstakes|construction update)\b/.test(text)) return null;
  if (source.id === 'faa' && /\b(highlights|praises|proposes|record breaking)\b/.test(text)) return null;
  if (/\b(award|superintendent|employee|employees|leadership|investment|anniversary|committee|volunteer|volunteers|job|hiring|appointed|grants|groundbreaking|contract|proposes fine|enforcement|lessons)\b/.test(text)) return null;
  if (source.kind && /\b(shelters?|warming centers?|service changes?|warnings?|evacuation|emergency|waivers?|cancellations?|delays?|ground stop|disruption\w*|closures?|closed|suspend\w*|suspension|weather|advisory|advisories|storms?|noreaster|flexible options|modified schedules?|service alerts?|rider alert|detours?|temporary|travel tips|travel restrictions)\b/.test(text)) return 'Travel Alerts';
  if (/\b(fare sale|fare discount|deals?|discounts?|promo code|kids ride free|free admission|fee free|free rides?|percent off|passes on sale)\b/.test(text)) return 'Travel Deals';
  const special = adapters[source.id]?.classify?.(text, source);
  if (special !== undefined) return special;
  if (source.kind === 'transit') {
    if (/\b(free transit|ride free|fare free|free fares?)\b/.test(text)) return 'Travel Deals';
    if (/\b(schedule changes?|service changes?|holiday schedules?|service adjustments?|reduced service|bus bridge)\b/.test(text)) return 'Travel Alerts';
    return /\b(new (route|stop|station|service|train|schedule)s?|bus stop opens|tap to pay|fare changes?|additional trains?|special trains?|new departures?|extra service|extends service|begins service|service (resumes|returns)|resum\w* .*services?|return .*water taxi service|expands? .*service|restor\w* .*service)\b/.test(text) ? 'Destinations' : null;
  }
  if (source.kind === 'parks') {
    return /\b(park|campgrounds?|reservations?|trails?|visitor center|reopen\w*|access|permits?)\b/.test(text) &&
      /\b(opens?|opening|reopens?|reopening|begins?|new|reservations?|fee changes?|restrictions?)\b/.test(text) ? 'Destinations' : null;
  }
  if (source.kind === 'hotel') {
    return /\b(opens?|opening|reopens?|reopening|now accepting reservations|now bookable|now welcoming guests|begins welcoming guests)\b/.test(text) &&
      /\b(hotel\w*|resort\w*|hilton|hyatt|wyndham|waldorf astoria)\b/.test(text) ? 'Destinations' : null;
  }
  if (source.kind === 'cruise') {
    return /\b(new (cruises?|ships?|ports?|sailings?|itinerar\w*|homeport|routes?)|itineraries|maiden voyage|inaugural season|begins sailing|begins service|bookings? open|now sailing|now open for booking|cruise terminal|adds? .*sailings?)\b/.test(text) ? 'Destinations' : null;
  }
  if (source.kind === 'destination' || source.kind === 'ski') {
    return /\b(opens?|reopens?|reopening|opening dates?|tickets? (are )?(now )?on sale|passes .*on sale|now open|festival .*dates|lift tickets?|night skiing .*returns|terrain availability|season (begins|starts)|reservations? open|timed entry|new attractions?|new rides?)\b/.test(text) ? 'Destinations' : null;
  }
  if (source.kind === 'aviation' && /\b(new (international |seasonal )?(services?|lounges?|gates?)|launch\w* .*flights?|adds? .*flights?|begins? .*service|extends? .*schedule|lounge opens?|routes? (return|resume)|opens? .*terminal)\b/.test(text)) return 'Flights';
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

// Selectors are fixed in code, never supplied by an RSS item or a redirect.
function headlineSelector(id) {
  if (adapters[id]?.heading) return adapters[id].heading;
  if (id === 'unipress') return 'article h2.entry-title';
  if (id === 'hyatt' || id === 'vail') return '.wd_title';
  if (id === 'ridemetrolink') return '.blog-article h2';
  if (id === 'hawaii') return '.pagetitle h2';
  return 'h1';
}

function publishedOnPage(d, id) {
  if (adapters[id]?.published) return adapters[id].published(d, publication);
  if (id === 'septa') return publication(d.querySelector('article time.entry-date.published')?.dateTime);
  if (id === 'vatravel') return publication(d.querySelector('article time.entry-time')?.dateTime);
  if (id === 'hyatt') return publication(d.querySelector('.wd_date')?.textContent);
  if (id === 'vail') {
    const text = clean(d.querySelector('.wd_news_body')?.textContent).slice(0, 1000);
    const date = text.match(/\(([A-Za-z]+)\.? (\d{1,2}, \d{4})\)/);
    return date && publication(date[1] + ' ' + date[2]);
  }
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
    adapters[source.id]?.hydrate?.(d);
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
    if (![...d.querySelectorAll(headlineSelector(source.id))].some(h => words(h.textContent) === words(item.title))) return false;
    if (source.id === 'doi') return d.querySelector('meta[name="dcterms.date"]')?.content === item.date;
    if (source.id === 'nps') {
      const date = d.body.textContent.match(/News Release Date:\s*([a-z]+ \d{1,2}, \d{4})/i)?.[1];
      return publication(date)?.date === item.date;
    }
    if (source.id === 'faa') return publication(described('.mb-4'))?.date === item.date;
    const canonical = d.querySelector('link[rel="canonical"]')?.getAttribute('href');
    if (canonical && storyUrl(source, canonical)?.replace(/\/$/, '') !== storyUrl(source, page.url)?.replace(/\/$/, '')) return false;
    if (adapters[source.id]?.verify) return adapters[source.id].verify(d, item, page, publication) === true;
    const published = publishedOnPage(d, source.id);
    if (source.kind && published?.time && item.time == null) return eastern.format(published.time) === item.date;
    return Boolean(published && (item.time != null && published.time != null
      ? published.time === item.time : published.date === item.date));
  } finally { dom.window.close(); }
}

module.exports = { sources, storyUrl, words, publication, parseFeed, classify, verifyPage, headlineSelector };
