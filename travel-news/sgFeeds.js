'use strict';

// Read the same public release lists visible to visitors. These publishers
// show a Singapore calendar date, not an instant to shift to New York time.
const { JSDOM, VirtualConsole } = require('jsdom');
const { createHash } = require('node:crypto');
const { clean, storyUrl, words } = require('./newsRules');

const read = (el, selector) => clean(el.querySelector(selector)?.textContent);
const alone = (el, selector) => {
  const matches = el.querySelectorAll(selector);
  return matches.length === 1 ? matches[0] : null;
};

function index(extract) {
  return (source, body, publication) => {
    const dom = new JSDOM(body, { virtualConsole: new VirtualConsole() });
    try {
      const row = (href, title, stamp, path) => {
        const url = storyUrl(source, href);
        if (!url || !path.test(new URL(url).pathname)) return null;
        return { title: clean(title), url, date: publication(stamp)?.date };
      };
      return extract(dom.window.document, row, publication).filter(Boolean);
    } finally { dom.window.close(); }
  };
}

// STB and CAAS use the government Isomer publishing platform. The date is
// rendered twice on index cards (mobile and desktop). Both must agree.
function isomer(path, classify, footerHash) {
  return {
    parseFeed: index((doc, row) => Array.from(doc.querySelectorAll('main a[href]'), link => {
      const heading = link.querySelector('h2');
      const dates = [link.querySelector(':scope > p'), heading?.previousElementSibling].filter(Boolean);
      if (!heading || !dates.length || dates.some(p => p.tagName !== 'P' || clean(p.textContent) !== clean(dates[0].textContent))) return null;
      return row(link.getAttribute('href'), heading.textContent, dates[0].textContent, path);
    })),
    heading: 'main h1', body: 'main div.overflow-x-auto.overflow-y-hidden', mixed: true,
    published: (doc, stamp) => stamp(alone(doc, 'main p.prose-label-sm-medium')?.textContent),
    prepare(root) {
      // Only the exact three terminal agency/press blocks inspected on
      // 2026-12-30 can be removed. Keep changed text and every annex.
      const tail = Array.from(root.children).slice(-3);
      const digest = createHash('sha256').update(tail.map(el => clean(el.textContent)).join('\n')).digest('hex');
      if (digest === footerHash && !tail.some(el => el.matches('table') || el.querySelector('table'))) {
        tail.forEach(el => el.remove());
      }
      for (const span of root.querySelectorAll('a span.sr-only')) {
        if (clean(span.textContent) === '(opens in new tab)') span.remove();
      }
    },
    classify,
  };
}

function transit(text) {
  if (/\b(diversions?|route amendments?|affected by|adjustments? to operating hours|bus stops? skipped|change[sd]? (?:in|to) (?:boarding berths|operat\w* hours)|shorter operating hours|early closure|fewer trains)\b/.test(text)) return 'Travel Alerts';
  if (/\b(introduction of bus service|new bus service|additional bus stops?|route extension|last (?:bus|train).*extension|extended train service|passenger service|rts link service commencement|open(?:s|ing)? (?:of |for )?(?:a |the )?(?:new )?(?:mrt |bus |rail )?(?:stations?|lines?|interchanges?|terminals?))\b/.test(text)) return 'Destinations';
}

const sglta = {
  parseFeed: index((doc, row, stamp) => Array.from(doc.querySelectorAll('li.item'), item => {
    const link = item.querySelector('h5.title a[href]');
    if (!link || !item.querySelector('.News-Releases')) return null;
    const date = read(item, 'span.date');
    if (!date || date !== stamp(read(item, 'small'))?.date) return null;
    return row(link.getAttribute('href'), link.textContent, date,
      /^\/content\/ltagov\/en\/newsroom\/\d{4}\/\d{1,2}\/news-releases\/[a-z0-9_-]+\.html$/i);
  })),
  heading: 'main h2.page-title', body: 'main .main-content-col > .parsys', mixed: true,
  published: (doc, stamp) => stamp(alone(doc, 'main .pressroomTag span.header-date-tag')?.textContent),
  classify: transit,
};

const sgsbs = {
  parseFeed: index((doc, row) => Array.from(doc.querySelectorAll('.main-content .panel .panel-body a[href]'), link => {
    const month = read(link.closest('.panel'), '.panel-heading .panel-title');
    return row(link.getAttribute('href'), read(link, '.text'), read(link, '.number') + ' ' + month, /^\/news\/[a-z0-9_-]+\/?$/i);
  })),
  heading: '.main-content h1.title-1', body: '.main-content .document', mixed: true,
  published: (doc, stamp) => {
    const first = read(doc, '.main-content .document > p:first-of-type');
    return stamp(first.match(/^\d{1,2} [a-z]+ \d{4}\b/i)?.[0]);
  },
  classify: transit,
};

const sgsmrt = {
  parseFeed: index((doc, row) => Array.from(doc.querySelectorAll('a[href] .latestNewsCardTitle'), title => {
    const link = title.closest('a');
    return row(link.getAttribute('href'), title.textContent, read(link, '.latestNewsCardDate'),
      /^\/news-publications\/newsroom\/service-announcements\/[a-z0-9_-]+\/$/i);
  })),
  heading: '.newsroom-container > h3', body: '.newsroom-container > .fr-view', mixed: true,
  published: (doc, stamp) => stamp(alone(doc, '.newsroom-container > p')?.textContent),
  classify: transit,
};

function aviation(text) {
  if (/\b(cybersecurity|traffic figures|operating indicators|aircraft movements|workforce|airspace management|agreements?|memorandum)\b/.test(text)) return null;
  if (/\b(passengers?|flights?)\b/.test(text) && /\b(levy|surcharges?|terminal change|passenger (?:fees?|charges?))\b/.test(text)) return 'Flights';
  if (/\b(?:launch|new|introduce|resume|begin|add|expand)\w*\b.*\b(?:routes?|flights?|service|connectivity|lounges?)\b/.test(text)) return 'Flights';
  if (/\b(changi airport|jewel)\b/.test(text) && /\b(opens?|festival|festive village|new attractions?|dining|exhibitions?)\b/.test(text)) return 'Destinations';
}

function schema(doc, type) {
  const rows = [];
  for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
    let data;
    try { data = JSON.parse(script.textContent); } catch { continue; }
    if (data?.['@type'] === type) rows.push(data);
  }
  return rows.length === 1 ? rows[0] : null;
}

// Changi's article itself is encoded in an inert JSON attribute. Match
// its title and day to the separate NewsArticle declaration before exposing
// only the article tiles to normal text/table/safety checks. No script runs.
function changiArticle(doc) {
  const element = alone(doc, 'div[data-component="news-details"][data-props]');
  const record = schema(doc, 'NewsArticle');
  const duplicates = doc.querySelectorAll('[data-sg-release]');
  if (duplicates.length) {
    duplicates.forEach(node => node.removeAttribute('data-sg-release'));
    return;
  }
  if (!element || !record) return;
  let props;
  try { props = JSON.parse(element.getAttribute('data-props')); } catch { return; }
  const detail = props?.detail;
  if (props?.type !== 'mediarelease' || props.detailView !== true || typeof detail?.title !== 'string' || typeof detail.publishdate !== 'string' ||
      !words(detail.title) || words(detail.title) !== words(record.headline) ||
      !/^\d{4}-\d\d-\d\dT00:00:00(?:\.000)?Z$/.test(detail.publishdate) ||
      detail.publishdate.slice(0, 10) !== String(record.datePublished).slice(0, 10) ||
      !Array.isArray(detail.newsTiles) || !detail.newsTiles.length || detail.newsTiles.length > 80) return;
  const root = doc.createElement('article');
  root.setAttribute('data-sg-release', '');
  const heading = doc.createElement('h1');
  heading.textContent = detail.title;
  const content = doc.createElement('div');
  root.append(heading, content);
  for (const tile of detail.newsTiles) {
    if (!tile || typeof tile !== 'object') return;
    if (!tile.text && tile.image) continue;
    if (typeof tile.text !== 'string' || /[<>]/.test(tile.text)) return;
    const decoded = doc.createElement('textarea');
    decoded.innerHTML = tile.text;
    const template = doc.createElement('template');
    template.innerHTML = decoded.value;
    if (template.content.querySelector('script,style,iframe,form,object,embed,template,article,svg,math')) return;
    // Only preserve structure. No links, attributes, styles or image URLs.
    for (const el of template.content.querySelectorAll('*')) {
      if (el.hidden || el.getAttribute('aria-hidden') === 'true' || el.style?.display === 'none' || el.style?.visibility === 'hidden') return;
      for (const attr of Array.from(el.attributes)) el.removeAttribute(attr.name);
    }
    content.append(template.content);
  }
  doc.body.append(root);
}

const changiPath = /^\/en\/corporate\/our-media-hub\/newsroom\/\d{4}\/[a-z0-9_-]+\.html$/i;

// Some responses render an empty JSON-LD ItemList while the public
// news-listing on the same page still contains the official dated cards.
// Accept only explicitly visible, first-party cards with a year and slug.
function changiListing(doc, row) {
  const el = alone(doc, 'div[data-component="news-listing"][data-props]');
  if (!el) return [];
  let listing;
  try { listing = JSON.parse(el.getAttribute('data-props')); } catch { return []; }
  if (listing?.type !== 'mediarelease' || listing.detailView !== false || !Array.isArray(listing.data) ||
      listing.detailPageLink !== 'https://www.changiairport.com/en/corporate/our-media-hub/newsroom.html') return [];
  const rows = [];
  for (const card of listing.data) {
    if (card?.hideNews !== false || card.openInNewWindow !== false || typeof card.detailPageUrl !== 'string' ||
        !/^\d{4}\/[a-z0-9_-]+$/i.test(card.detailPageUrl) || !words(card.title)) continue;
    const entry = row('/en/corporate/our-media-hub/newsroom/' + card.detailPageUrl + '.html', card.title, card.publishdate, changiPath);
    if (entry?.date && card.detailPageUrl.startsWith(entry.date.slice(0, 4) + '/')) rows.push(entry);
  }
  return rows.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 10);
}

const sgchangi = {
  parseFeed: index((doc, row) => {
    const news = schema(doc, 'WebPage')?.mainEntity;
    if (!news || (news['@type'] === 'ItemList' && Array.isArray(news.itemListElement) && !news.itemListElement.length)) {
      return changiListing(doc, row);
    }
    if (news['@type'] !== 'ItemList' || !Array.isArray(news.itemListElement)) return [];
    return news.itemListElement.map(entry => {
      const item = entry?.item;
      const url = item?.mainEntityOfPage?.['@id'];
      if (item?.['@type'] !== 'NewsArticle' || !url || url !== item.url) return null;
      return row(url, item.headline, item.datePublished, changiPath);
    });
  }),
  hydrate: changiArticle, heading: 'article[data-sg-release] > h1', body: 'article[data-sg-release] > div', mixed: true,
  verify(doc, item, page, stamp) {
    const release = schema(doc, 'NewsArticle');
    return !!release && release.url === page.url && release.mainEntityOfPage?.['@id'] === page.url &&
      stamp(release.datePublished)?.date === item.date && !!alone(doc, 'link[rel="canonical"]');
  },
  classify: aviation,
};

module.exports = {
  sgstb: isomer(/^\/about-stb\/media-publications\/media-centre\/[a-z0-9_-]+\/$/i, text => {
    if (/\b(travel agent|licences?|licensing|regulations?|research|tourism performance)\b/.test(text)) return null;
    if (/\b(cruises?|festival|concerts?|seasonal deployment|homeport|itineraries|exhibitions?|visitor experiences?|attractions?)\b/.test(text) &&
        /\b(announc\w*|launch\w*|returns?|begins?|expands?|seasonal|tickets?|dates?|new|unveils?|sailings?)\b/.test(text)) return 'Destinations';
  }, '956df8deaa4aff5d07a271d9e3bc78d754762307e6e26249cea6cf1d58e6cb72'),
  sgcaas: isomer(/^\/resources\/media-and-publication\/newsroom\/[a-z0-9_-]+\/$/i, aviation,
    '430a11a834f8924e1caf628849cb05b4960de92a7c8e0ecbea8b15ec7f5bd8b2'),
  sgchangi, sglta, sgsbs, sgsmrt,
};
