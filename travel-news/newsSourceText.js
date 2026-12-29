'use strict';

const { JSDOM, VirtualConsole } = require('jsdom');
const { headlineSelector } = require('./travel-news-sources.cjs');
const { clean, words } = require('./newsRules');

const maxLength = 33000;
const minWords = 90;

// Accept only King County's simple, rectangular departure timetable. Keep each time
// associated with its own direction. Other tables still require editorial review.
function departureTimes(root) {
  for (const table of root.querySelectorAll('table')) {
    if (!table.matches('table.tablepress') || table.querySelector('table,[rowspan],[colspan],caption,tfoot')) return false;
    if (!clean(table.textContent)) { table.remove(); continue; }
    const headings = [...table.querySelectorAll('thead tr > th')].map(th => clean(th.textContent));
    const rows = [...table.querySelectorAll('tbody > tr')];
    if (headings.length !== 2 || new Set(headings).size !== 2 || headings.some(h => !h || h.length > 120) ||
      table.rows.length !== rows.length + 1 || !rows.length || rows.length > 60) return false;
    const columns = [[], []];
    for (const row of rows) {
      if (row.cells.length !== 2) return false;
      for (const [i, cell] of [...row.cells].entries()) {
        const time = clean(cell.textContent);
        if (!/^(?:[1-9]|1[0-2]):[0-5]\d [ap]\.m\.$/i.test(time)) return false;
        columns[i].push(time);
      }
    }
    const times = table.ownerDocument.createElement('p');
    times.textContent = headings.map((h, i) => h + ' — ' + columns[i].join(', ')).join('\n');
    table.replaceWith(times);
  }
  return true;
}

const bodySelectors = {
  alaska: '.et_pb_post_content', msy: '.et_pb_post_content', reno: '.news-detail__content.wysiwyg',
  frontier: '.text_companyprofile', lufthansa: '.text_companyprofile', schiphol: 'article.div_text_companyprofile',
  nebraskaparks: 'section.body-content .container.slim > .wp-content', ridemetrolink: '.blog-article',
  hyatt: '.wd_news_body', vail: '.wd_news_body', whg: '.container.panel.content',
  everglades: 'main.blog-post .post-content',
};

// Exact issuer labels only. "About Hyatt Regency Penang", for example, may
// describe the property itself. Never drop the rest of an article at a heading.
const about = {
  hyatt: /^about hyatt(?: regency| hotels corporation)?$/,
  hilton: /^about (?:hilton|waldorf astoria hotels resorts)$/,
  whg: /^about (?:wyndham hotels resorts|dazzler select by wyndham)$/,
  vail: /^about vail resorts(?: inc)?$/,
  delta: /^about delta air lines$/,
  alaska: /^about alaska (?:airlines|air group)$/,
  frontier: /^about frontier airlines$/,
  avelo: /^about avelo airlines$/,
  amtrak: /^about amtrak$/,
  dclpress: /^about disney cruise line$/,
};

// Protect mixed paragraphs. Prefer keeping context or asking for review
// over silently deleting any booking terms alongside corporate boilerplate.
const conditions = [
  /[$€£¥]|\b(?:fares?|fees?|deposits?|reservations?|passes|tickets?|refund\w*|nonrefundable|cancel\w*)\b/i,
  /\b(?:book(?:ed|ing)? (?:by|before|between|through)|blackout|deadlines?|valid|expires?|minimum stay|must|availability)\b/i,
  /\b(?:terms (?:and|&) conditions|conditions apply|subject to change|not available|not included|eligible|eligibility|exclusions?|exceptions?)\b/i,
  /\b(?:restrictions?(?! (?:that )?may limit our ability to conduct business)|weekends?|weekdays?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)\b/i,
  /\b(?:opens?|starts?|ends?|effective|until|through|from|before|after) (?:on )?(?:\d|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i,
];
const hasConditions = text => conditions.some(pattern => pattern.test(text));
const contact = /^(?:(?:press|media) contacts?|for more information contact)$/;

function boilerplate(label, text, publisher) {
  if (!text || hasConditions(text)) return false;
  if (contact.test(label)) return text.length < 480 && /\S+@\S+|\d{3}[-. ]\d{4}\b/.test(text);
  if (Object.hasOwn(about, publisher) && about[publisher].test(label)) {
    return /\b(?:headquartered|global collection|global hospitality|worldwide|portfolio of|brand is|extension of|nyse|nasdaq)\b/i.test(text.slice(0, 240));
  }
  return /^(?:cautionary (?:note|statement) (?:regarding|about) )?forward looking statements?$/.test(label) &&
    /forward[-\s]looking statements?/i.test(text.slice(0, 240)) &&
    /\b(?:securities|actual results|risks and uncertainties)\b/i.test(text);
}

function paragraphs(root, publisher) {
  const lines = new Set();
  const blocks = [...root.querySelectorAll('p,li,h2,h3,h4,h5,h6')];
  for (let i = 0; i < blocks.length; i++) {
    const node = blocks[i];
    if (node.matches('li') && node.querySelector('p,li')) continue;
    const raw = clean(node.textContent);
    if (!raw) continue;
    const next = blocks[i + 1];
    // Separate heading and one adjacent paragraph (including Hilton's nested brand section).
    if (raw.length < 100 && next?.matches('p') &&
      (next === node.nextElementSibling || node.closest('section.block-brand')?.contains(next)) &&
      boilerplate(words(raw), clean(next.textContent), publisher)) {
      i++;
      continue;
    }
    // Some releases put a bold label and the paragraph in a single element.
    const first = node.firstElementChild;
    if (first?.matches('strong,b')) {
      const label = clean(first.textContent);
      if (raw.startsWith(label) && boilerplate(words(label), raw.slice(label.length).trim(), publisher)) continue;
    }
    const line = clean(raw.replace(/(?:https?:\/\/|www\.)\S+|(?<!\S)\S+@\S+/gi, ''));
    if (!line || /^(?:contact|press contacts?|media contacts?|related posts|share)\s*:?$/i.test(line)) continue;
    if (/^(?:media contacts?|press contacts?)\s*:/i.test(line) && !hasConditions(line)) continue;
    lines.add(line);
  }
  return [...lines].join('\n');
}

function reject(code, reason) {
  return { body: '', code, reason };
}

function extractArticle(html, title, publisher) {
  const dom = new JSDOM(html, { virtualConsole: new VirtualConsole() });
  try {
    const doc = dom.window.document;
    const heading = Array.from(doc.querySelectorAll(headlineSelector(publisher))).find(h => words(h.textContent) === words(title));
    if (!heading) return reject('source_heading', 'The page no longer contains the verified headline.');
    const article = heading.closest('article');
    const scope = article || heading.closest('main,[role="main"],#content') || doc;
    doc.querySelectorAll('script,style,template,noscript,iframe,svg,form,button,nav,aside,header,footer,figure,' +
      '[hidden],[inert],[aria-hidden="true"],[role="navigation"],.comments,.related,.share,.sharedaddy,.sidebar,#gallery-dialog-error')
      .forEach(node => node.remove());
    if (publisher === 'doi' && scope !== doc) {
      scope.querySelectorAll('article.node--view-mode-full article.node--view-mode-card').forEach(node => node.remove());
    }
    let root;
    const selector = bodySelectors[publisher];
    if (selector) {
      const matches = doc.querySelectorAll(selector);
      if (matches.length !== 1 || matches[0].querySelector('article')) {
        return reject('source_layout', 'Cannot identify a single release body in the publisher layout.');
      }
      root = matches[0];
    } else {
      if (scope.querySelectorAll('article').length > (article ? 0 : 1)) {
        return reject('source_multiple', 'Multiple articles share this page. Check the source URL.');
      }
      root = scope.querySelector('.entry-content,[itemprop="articleBody"],.field--name-body,.ArticleBody') ||
        article || scope.querySelector('article') || (scope === doc ? doc.querySelector('main,[role="main"],#content') : scope);
    }
    if (!root) return reject('source_layout', 'No article body found in the publisher layout.');
    if (publisher === 'kingcounty' && !departureTimes(root)) {
      return reject('source_timetable', 'Cannot safely match departure times to route directions. Verify the timetable.');
    }
    if (root.querySelector('table')) return reject('source_table', 'Unsupported table layout. Check fares, dates and conditions manually.');
    const body = paragraphs(root, publisher);
    if (body.length > maxLength) {
      return reject('source_long', 'Source contains ' + body.length + ' characters after cleanup. Maximum ' + maxLength + '. No text was truncated.');
    }
    const count = words(body).split(' ').filter(Boolean).length;
    if (count < minWords) return reject('source_short', 'Source contains ' + count + ' words after cleanup. Minimum ' + minWords + '.');
    return { body };
  } finally { dom.window.close(); }
}

module.exports = { extractArticle };
