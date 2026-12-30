'use strict';

const { words } = require('./newsRules');

// Comparison hints only. Nothing discovered here is fetched or treated as a license.
function keys(raw, base) {
  if (typeof raw !== 'string' || raw.length > 2048 || !raw.trim() || raw.trim().startsWith('#')) return;
  try {
    const u = new URL(raw, base);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.port || u.pathname.endsWith('/')) return;
    const path = decodeURIComponent(u.pathname);
    const file = path.split('/').pop().replace(/^File:/i, '').replace(/^\d{2,5}px-/i, '');
    const stem = file.replace(/\.(?:jpe?g|png|webp|avif)$/i, '')
      .replace(/[-_](?:scaled|\d{2,5}x\d{2,5})$/i, '').replace(/\.(?:jpe?g|png)$/i, '');
    const name = words(stem);
    // Never equate unrelated /hero.jpg or /DSC_0001.jpg on different sites.
    const distinct = name.length >= 10 && /\p{L}{3}/u.test(name) &&
      !/^(?:[0-9 ]|img|image|hero|banner|photo|thumbnail|default|featured|header|background|placeholder|dsc)+$/i.test(name);
    const pathKey = u.pathname.replace(/[-_](?:scaled|\d{2,5}x\d{2,5})(?=\.(?:jpe?g|png|avif|webp)$)/i, '');
    return { url: 'https://' + u.host + pathKey, name: distinct ? name : '' };
  } catch { /* invalid URL or escape */ }
}

function sourceImages(doc, notice) {
  const urls = new Set();
  const names = new Set();
  const add = value => {
    if (urls.size >= 48) return;
    const key = keys(value, notice.href);
    if (!key || key.url === notice.href) return;
    urls.add(key.url);
    if (key.name) names.add(key.name);
  };
  function* first(selector, limit) {
    for (const node of doc.querySelectorAll(selector)) {
      if (limit-- <= 0 || urls.size >= 48) break;
      yield node;
    }
  }
  for (const node of first('meta[property^="og:image" i], meta[name^="twitter:image" i], meta[property^="twitter:image" i]', 16)) {
    if (/^(?:og|twitter):image(?::(?:url|secure_url|src))?$/i.test(node.getAttribute('property') || node.name)) add(node.content);
  }
  // Read only image-bearing schema fields, not unrelated links in publishers or breadcrumbs.
  let budget = 120;
  function visit(obj, image = false, depth = 0) {
    if (--budget < 0 || depth > 5 || obj == null) return;
    if (Array.isArray(obj)) {
      for (const item of obj.slice(0, 24)) visit(item, image, depth + 1);
    } else if (typeof obj === 'object') {
      if (image || obj['@type'] === 'ImageObject') {
        add(obj.contentUrl);
        add(obj.url);
      }
      for (const key of ['image', 'primaryImageOfPage', 'thumbnailUrl', '@graph', 'mainEntity']) {
        if (obj[key]) visit(obj[key], key !== '@graph' && key !== 'mainEntity', depth + 1);
      }
    } else if (image) add(obj);
  }
  for (const node of first('script[type="application/ld+json" i]', 6)) {
    const raw = node.textContent;
    if (raw.length <= 65536) {
      try { visit(JSON.parse(raw)); } catch { /* invalid markup cannot block selection */ }
    }
  }
  const scope = doc.querySelector('article') ? 'article ' : doc.querySelector('main') ? 'main ' : '';
  for (const node of first(scope + 'img, ' + scope + 'picture source', 36)) {
    for (const attr of ['src', 'data-src', 'data-lazy-src']) add(node.getAttribute(attr));
    for (const attr of ['srcset', 'data-srcset']) {
      const srcset = node.getAttribute(attr);
      if (!srcset || srcset.length > 8192) continue;
      for (const part of srcset.split(/,\s+|,(?=(?:https?:)?\/)|(?<=\d[wx]),/i, 12)) add(part.trim().split(/\s/, 1)[0]);
    }
  }
  return { urls: [...urls], names: [...names] };
}

function matchesSource(seen, url) {
  const key = keys(url);
  return !!(key && (seen?.urls?.includes(key.url) || (key.name && seen?.names?.includes(key.name))));
}

module.exports = { sourceImages, matchesSource };
