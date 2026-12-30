'use strict';

// Optional, independently checked local context. A publication can always
// proceed from its primary source alone. Neither the writer nor a page gets
// to choose a host, a URL, or any text to pass into another model call.
const { createHash } = require('node:crypto');
const { parse } = require('parse5');
const { clean, words, storyUrl } = require('./newsRules');
const sources = require('./newsContextSources.json');
const publishers = require('./newsPublishers.json');

const maxBytes = 1300000;
const includes = (body, term) => (' ' + body + ' ').includes(' ' + words(term) + ' ');
const related = (entry, canonical) => entry.terms.some(group => group.every(term => includes(canonical, term)));
function allowed(entry, item) {
  const issuer = item?.publisherId || item?.publisher;
  const primary = publishers.find(p => p.id === issuer);
  const href = item?.href || item?.url;
  if (!entry || !primary || issuer === 'state' || item.category === 'Travel Alerts' ||
    !entry.publishers.includes(issuer) || (href && storyUrl(primary, href) !== href)) return false;
  return entry.href !== href;
}

// Derive the public URL and label afresh. Stored ids must still be bound
// to both the original publisher and the subject of the public copy.
function referenceFor(id, item, copy) {
  const entry = sources.find(row => row.id === id);
  if (!allowed(entry, item) || !copy) return;
  const lines = [copy.title, copy.summary, copy.description];
  if (Array.isArray(copy.sections)) {
    for (const section of copy.sections.slice(0, 4)) {
      lines.push(section?.heading);
      if (Array.isArray(section?.paragraphs)) lines.push(...section.paragraphs.slice(0, 3));
    }
  }
  if (!related(entry, words(lines.map(clean).join(' ')))) return;
  return { label: entry.label, href: entry.href };
}

const ignored = new Set(['script','style','template','noscript','nav','footer','form','aside','svg','math']);
function excluded(node) {
  return ignored.has(node.tagName) || node.attrs?.some(({ name, value }) =>
    name === 'hidden' || (name === 'aria-hidden' && value.toLowerCase() === 'true') ||
    (name === 'style' && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(value)));
}
function visible(node) {
  if (excluded(node)) return '';
  return node.nodeName === '#text' ? node.value : (node.childNodes || []).map(visible).join('');
}
function verified(entry, html) {
  // Hash the entire reviewed paragraph so even the same words inside
  // a denial or a longer sentence cannot pass by substring matching.
  const queue = [parse(html)];
  let title;
  while (queue.length) {
    const node = queue.pop();
    if (excluded(node)) continue;
    if (node.tagName === 'title' && !title) {
      title = words(visible(node));
      if (!includes(title, entry.title)) return false;
    }
    if (node.tagName === 'p' && title) {
      const line = clean(visible(node)).normalize('NFC');
      if (line && createHash('sha256').update(line).digest('hex') === entry.paragraphSha256) return true;
    }
    const children = node.childNodes || [];
    for (let i = children.length - 1; i >= 0; i--) queue.push(children[i]);
  }
  return false;
}

async function load(entry, fetcher, signal) {
  const res = await fetcher(entry.href, { credentials: 'omit', redirect: 'error', signal,
    headers: { Accept: 'text/html', 'User-Agent': 'TheWandered/1.0 (https://www.thewandered.com/travel-news)' } });
  if (res.status !== 200 || !res.body || res.redirected || (res.url && res.url !== entry.href) ||
      !/^text\/html(?:;|$)/i.test(res.headers.get('content-type') || '') ||
      Number(res.headers.get('content-length')) > maxBytes) {
    await res.body?.cancel();
    return;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    if (size > maxBytes) return;
    chunks.push(chunk);
  }
  signal.throwIfAborted();
  if (!verified(entry, Buffer.concat(chunks, size).toString('utf8'))) return;
  const { id, label, href, text } = entry;
  return { id, label, href, text };
}

async function collectContext(item, body, fetcher = fetch) {
  const headline = words(item?.title);
  const article = words(clean(item?.title) + ' ' + clean(body).slice(0, 33000));
  const matches = sources.filter(e => allowed(e, item) && related(e, article))
    .sort((a, b) => Number(related(b, headline)) - Number(related(a, headline))).slice(0, 2);
  if (!matches.length) return [];
  const controller = new AbortController();
  const notes = [];
  let timer;
  try {
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(); }, 5500);
    });
    const work = matches.map(async (entry, i) => {
      try {
        const note = await load(entry, fetcher, controller.signal);
        if (note && !controller.signal.aborted) notes[i] = note;
      } catch { /* A missing, changed or delayed source contributes no context. */ }
    });
    await Promise.race([Promise.all(work), deadline]);
    return notes.filter(Boolean);
  } finally { clearTimeout(timer); }
}
module.exports = { collectContext, referenceFor };
