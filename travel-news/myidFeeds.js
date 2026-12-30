'use strict';

const { createHash } = require('node:crypto');
const { JSDOM, VirtualConsole } = require('jsdom');
const { clean, words, storyUrl } = require('./newsRules');

function cards(body, fn) {
  const dom = new JSDOM(body, { virtualConsole: new VirtualConsole() });
  try { return fn(dom.window.document); } finally { dom.window.close(); }
}

const text = (el, selector) => clean(el.querySelector(selector)?.textContent);
function link(source, el, selector, path) {
  const href = storyUrl(source, el.querySelector(selector)?.getAttribute('href'));
  return href && path.test(new URL(href).pathname) ? href : null;
}

function malaysia(source, body, publication) {
  return cards(body, d => {
    const year = /^Year (\d{4})$/i.exec(text(d, '.media-page__year'))?.[1];
    if (!year || d.querySelectorAll('.media-page__year').length !== 1) return [];
    return Array.from(d.querySelectorAll('article .media-card__title'), title => {
      const row = title.closest('article');
      const stamp = clean(title.previousElementSibling?.textContent).match(/^(\d{1,2})(?:st|nd|rd|th)\s*of ([a-z]+)$/i);
      return { title: clean(title.textContent), url: link(source, row, 'a[href]', /^\/media\/view\/[a-z0-9-]+\/?$/i),
        date: stamp && publication(stamp[1] + ' ' + stamp[2] + ' ' + year)?.date };
    });
  });
}

// Do not remove the trip terms that may follow a generic "About" heading.
// Only the Tourism Malaysia issuer tail after the explicit release end is boilerplate.
function malaysiaTail(root) {
  const end = [...root.children].find(p => p.matches('p') && clean(p.textContent) === '-END-');
  if (!end || words(end.nextElementSibling?.textContent) !== 'about tourism malaysia' || root.querySelector('table')) return;
  const range = root.ownerDocument.createRange();
  range.selectNodeContents(root);
  range.setStartAfter(end);
  // Reviewed English corporate description and press contacts, December 2026.
  // Keep the entire tail if it differs, including any appended booking conditions.
  if (createHash('sha256').update(clean(range.toString())).digest('hex') !==
    '4066e4bb7f32eb6e081f0db026dfddb94dd1e37af917aa30e0e44c15f8739b28') return;
  while (end.nextSibling) end.nextSibling.remove();
  end.remove();
}

// The Jakarta city government lists English articles under Indonesian dates.
// Compare the actual date on the English page, never the copyright or crawl year.
const idMonths = 'januari februari maret april mei juni juli agustus september oktober november desember'.split(' ');
function jakarta(source, body, publication) {
  return cards(body, d => Array.from(d.querySelectorAll('li a.stretched-link[href]'), anchor => {
    const row = anchor.closest('li');
    const parts = text(row, '.card-text small').match(/^(?:[a-z]+, )?(\d{1,2}) ([a-z]+) (\d{4})$/i);
    const date = parts && [parts[3], String(1 + idMonths.indexOf(parts[2].toLowerCase())).padStart(2,'0'),
      parts[1].padStart(2,'0')].join('-');
    return { title: text(row, 'p.h3'), url: link(source, row, 'a.stretched-link', /^\/en\/read\/\d+\/[a-z0-9-]+\/?$/i),
      date: publication(date)?.date };
  }));
}

module.exports = {
  tourismmy: {
    parseFeed: malaysia, heading: 'article h1.article-detail__title', body: 'article .article-detail__content',
    published: (d, publication) => publication(text(d, 'article .article-detail__header > div:first-child > div:first-child > span')),
    prepare: malaysiaTail,
    classify(value) {
      if (/\b(inaugural|direct|charter|new|welcomes|launch\w*|resum\w*)\b/.test(value) && /\bflights?\b/.test(value)) return 'Flights';
      if (/\b(hotel promotions?|room discounts?|tourism offers?)\b/.test(value)) return 'Travel Deals';
      if (/\b(festival|celebrations?)\b/.test(value) && /\b(returns|welcomes|opens|set to|celebrate|begins|new year)\b/.test(value)) return 'Destinations';
      if (/\b(meriahkan|sambutan|pelancaran|baharu|penerbangan|lawatan)\b/.test(value)) return null;
    },
  },
  airasia: {
    heading: 'article.BlogItem h1.BlogItem-title', body: 'article.BlogItem [data-layout-label="Post Body"]',
    published: (d, publication) => publication(d.querySelector('meta[itemprop="datePublished"]')?.content),
    classify(value) {
      if (/\b(promo|sale)\b/.test(value) && /\b(flights?|seats?|fares?)\b/.test(value)) return 'Travel Deals';
      if (/\b(launch\w*|introduc\w*|expand\w*|restor\w*|resum\w*)\b/.test(value) &&
        /\b(surcharges?|routes?|air and land connectivity|check in|baggage allowance)\b/.test(value)) return 'Flights';
    },
  },
  beritajakarta: {
    parseFeed: jakarta, heading: '.col-lg-8 > div.h1', body: '.col-lg-8 > div.clearfix', mixed: true,
    published: (d, publication) => publication(text(d, '.col-lg-8 > div.h1 + p.card-text small')
      .replace(/(\d{1,2})(?:st|nd|rd|th) (\d{4})$/i, '$1, $2')),
    classify(value) {
      if (/\b(traffic restrictions?|traffic diversion|road restrictions?|forced closure|flooding)\b/.test(value)) return 'Travel Alerts';
      if (/\b(lrt|mrt|transjakarta|ferry|rail|commuter line|bus)\b/.test(value) &&
        /\b(extend\w*|longer|new routes?|extra trips?|expan\w*|service resumes|new stations?)\b/.test(value)) return 'Destinations';
      if (/\b(new years eve|festival)\b/.test(value) && /\b(spend|celebrate|returns?|starts?|begins?)\b/.test(value)) return 'Destinations';
      if (!/\b(museums?|parks?|islands?|tourism|attractions?|stations?|tickets?|visitors?|galleries|monas|ancol|zoo)\b/.test(value)) return null;
    },
  },
  balibird: { heading: 'article h1.entry-title', body: 'article .entry-content' },
};
