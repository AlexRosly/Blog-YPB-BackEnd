'use strict';

const { JSDOM, VirtualConsole } = require('jsdom');
const { clean, storyUrl } = require('./newsRules');

// Read only the release links within official English-language listing cards.
// As with RSS, the story page must independently agree on title and date.
function cards(html, selector, read) {
  const dom = new JSDOM(html, { virtualConsole: new VirtualConsole() });
  try { return Array.from(dom.window.document.querySelectorAll(selector), read); }
  finally { dom.window.close(); }
}

function released(source, href, pattern) {
  const url = storyUrl(source, href);
  return url && pattern.test(new URL(url).pathname) ? url : null;
}

function hkHeading(node) {
  // Some HKIA records store a line break as escaped text in both headings.
  return clean(node?.textContent?.replace(/<br\s*\/?>/ig, ' '));
}

function hkDate(node) {
  const date = clean(node?.textContent);
  return /^\d{4}\/\d\d\/\d\d$/.test(date) ? date.replaceAll('/', '-') : null;
}

// Let the shared classifier handle ordinary routes, discounts and alerts.
// Keep rankings, meetings, annual reports and passenger counts out of the queue.
function airline(text) {
  if (/\b(traffic figures|traffic growth|annual results|passenger traffic|guests expected|million (guests|passengers)|flight simulator|cargo|hackathon|job fair|career fair|honours|memorandum|mou|inter school)\b/.test(text)) return null;
  if (/\b(first|new|introduc\w+|adds?|launch\w+|open\w*|expand\w*|resum\w*|return\w*|unveils?)\b/.test(text) &&
      /\b(flights?|lounges?|boarding|terminal[s]?|new destinations?|routes?|check in|baggage service|passenger services?|park and (fly|visit)|park (visit|fly)|airport express|airport shuttle)\b/.test(text)) return 'Flights';
}

function destinations(text) {
  if (/\b(border control|passport|immigration|visa[s]?|entry requirements?|safety|evacuation|typhoon|earthquake|natural disasters?)\b/.test(text)) return 'Travel Alerts';
  if (/\b(economic impact|revenue|billion|survey|market trends|monthly data|travel mart|trade show|seminar|delegation|tourism growth|promotion campaign)\b/.test(text)) return null;
  if (/\b(events in kyoto|special openings|joya no kane|tourist information service|new year countdowns?|thailand countdown|songkran|loy krathong|lantern festival|parade returns|festivals? and events)\b/.test(text)) return 'Destinations';
  if (/\b(calendar|festivals?|celebrations?|parades?)\b/.test(text) &&
    /\b(announces?|confirmed|dates|returns?|begins?|starts?|tickets?|schedule|20\d\d)\b/.test(text)) return 'Destinations';
}

module.exports = {
  tat: {
    body: '.elementor-widget-theme-post-content', mixed: true, classify: destinations,
    prepare(root) {
      // Story view counts change between scans. They aren't event attendance.
      root.querySelectorAll('.post-views.pvc-container[data-pvc-metric="views"]').forEach(el => el.remove());
    },
  },
  kyoto: {
    parseFeed(source, body) {
      return cards(body, 'main li.card-link.clickable-card', row => ({
        url: released(source, row.querySelector(':scope > a[href]')?.getAttribute('href'), /^\/en\/news\/[\w-]+\/$/),
        title: clean(row.querySelector(':scope > div > p.text-black')?.textContent),
        date: row.querySelector('time[datetime]')?.getAttribute('datetime'),
      }));
    },
    heading: 'main h1',
    body: 'main .entry-content-block .article-common-text',
    published(doc, publication) {
      const dates = doc.querySelectorAll('main .entry-content-block time[datetime]');
      return dates.length === 1 ? publication(dates[0].getAttribute('datetime')) : null;
    },
    mixed: true,
    classify(text) {
      // A rotating brochure index contains links to years of PDFs, not the event details.
      if (/\bnewest events in kyoto information\b/.test(text)) return null;
      return destinations(text);
    },
  },
  hkia: {
    parseFeed(source, body) {
      return cards(body, '.resultDataContainerBox .listingDataBox .data[role="row"]', row => {
        const link = row.querySelector('.articleData a[href]');
        return {
          url: released(source, link?.getAttribute('href'), /^\/en\/media-centre\/press-release\/\d{4}\/pr_\d+$/),
          title: hkHeading(link),
          date: hkDate(row.querySelector('.dateData')),
        };
      });
    },
    hydrate(doc) {
      for (const h of doc.querySelectorAll('.prDetail h1.componentTitle')) h.textContent = hkHeading(h);
    },
    heading: '.prDetail h1.componentTitle',
    body: '.prDetail .prTxt .html-content',
    published(doc, publication) {
      const dates = doc.querySelectorAll('.prDetail h2.dateTitle');
      return dates.length === 1 ? publication(hkDate(dates[0])) : null;
    },
    mixed: true, classify: airline,
  },
  cathay: { body: 'main article > section[class*="Story_storyBody"]', mixed: true, classify: airline },
  dxb: {
    body: 'article.div_text_companyprofile',
    classify(text) {
      if (/\b(first|new|opens?|returns?)\b/.test(text) && /\b(festive market|terminal attraction)\b/.test(text)) return 'Destinations';
      return airline(text);
    },
  },
};
