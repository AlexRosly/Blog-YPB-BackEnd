'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { JSDOM, VirtualConsole } = require('jsdom');
const { clean, words, storyUrl } = require('./newsRules');
const { sources, verifyPage } = require('./travel-news-sources.cjs');
const { request } = require('./collect-travel-news.cjs');
const { prepareImage } = require('./newsPhotoAssets');
const { checkedPhoto, commonsName, licenses, relevant, topics, text, contains, knownCredit, safeLabel } = require('./newsPhotoRules');
const library = require('./photo-library/verified.json');

const list = value => Array.isArray(value) ? value : [value];
const origin = 'https://commons.wikimedia.org';
const fileHost = 'upload.wikimedia.org';
const agent = 'TheWandered/1.0 (https://www.thewandered.com/travel-news)';
const licenseFrom = url => [...licenses].find(([, link]) => url === link || url + '/' === link);

// A publisher's site-wide copyright field, hero image, logo or og:image
// alone is never a grant. Require rights on the article's actual ImageObject.
function publisherCandidate(html, notice, names) {
  const dom = new JSDOM(html, { virtualConsole: new VirtualConsole() });
  try {
    const doc = dom.window.document;
    const host = new URL(notice.href).hostname;
    const images = new Set([...doc.querySelectorAll('img[src]')].map(node => {
      try { return new URL(node.getAttribute('src'), notice.href).href; } catch { return ''; }
    }));
    const candidates = [];
    const declarations = new Map();
    for (const node of doc.querySelectorAll('script[type="application/ld+json"]')) {
      let json;
      try { json = JSON.parse(node.textContent); } catch { continue; }
      for (const root of list(json)) {
        if (!['https://schema.org', 'https://schema.org/'].includes(root?.['@context'])) continue;
        for (const article of list(root['@graph'] || root)) {
          if (!['NewsArticle', 'Article', 'BlogPosting'].includes(article?.['@type']) ||
            words(article.headline) !== words(notice.title) || (article.url && article.url !== notice.href)) continue;
          for (const photo of list(article.image)) {
            if (photo?.contentUrl) declarations.set(photo.contentUrl, (declarations.get(photo.contentUrl) || 0) + 1);
            if (photo?.['@type'] !== 'ImageObject' || typeof photo.contentUrl !== 'string' ||
              !images.has(photo.contentUrl) || !photo.contentUrl.startsWith('https://' + host + '/') ||
              photo.usageInfo || photo.conditionsOfAccess || photo.copyrightNotice || photo.acquireLicensePage ||
              typeof photo.license !== 'string' || !['Person', 'Organization'].includes(photo.creator?.['@type'])) continue;
            const grant = licenseFrom(photo.license);
            const credit = clean(photo.creator.name);
            const caption = clean(photo.caption);
            const title = clean(photo.name) || caption;
            if (!grant || !knownCredit(credit) || !safeLabel(title) ||
              (photo.description && !safeLabel(clean(photo.description))) ||
              (photo.copyrightHolder && clean(photo.copyrightHolder?.name) !== credit) ||
              (photo.creditText && clean(photo.creditText) !== credit) ||
              !relevant(caption, names) || !text(title, 180) || caption.length > 180 || caption.split(' ').length > 24) continue;
            candidates.push({ original: photo.contentUrl, hosts: [host],
              photo: { provider: 'publisher', title, credit, href: notice.href, caption, alt: caption,
                license: grant[0], licenseUrl: grant[1] } });
          }
        }
      }
    }
    // Ambiguous rights or several competing images require human selection.
    if (candidates.length === 1 && declarations.get(candidates[0].original) === 1) return candidates[0];
  } finally { dom.window.close(); }
}

function metadataText(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 2048) return '';
  const fragment = JSDOM.fragment(raw);
  if (fragment.querySelector('script,style,template,iframe,svg,img,form,[hidden]')) return '';
  return clean(fragment.textContent);
}

// File namespace only. Match the exact title, image file and its metadata
// in the same API result. Bind rights to downloaded bytes via imageinfo.sha1.
function commonsCandidate(page, names) {
  if (page?.ns !== 6 || !Number.isInteger(page.pageid) || page.pageid < 1 ||
    page.missing || page.invalid || page.redirect || page.imageinfo?.length !== 1) return;
  const info = page.imageinfo[0];
  const meta = info?.extmetadata;
  const val = key => meta?.[key]?.value;
  const filename = commonsName(info?.descriptionurl);
  if (!filename || 'File:' + filename !== page.title || !meta || !/^[a-f0-9]{40}$/.test(info.sha1) ||
    !['image/jpeg', 'image/png', 'image/webp'].includes(info.mime) ||
    !(info.width >= 1200 && info.height >= 675 && info.size > 0 && info.size <= 16777216) ||
    info.width * info.height > 36000000 || val('Restrictions') !== '' ||
    val('Attribution') || val('Permission') || val('LicenseShortName') === undefined ||
    metadataText(val('Credit')) !== 'Own work') return;
  if (!Array.isArray(page.categories) || page.categories.length === 0 ||
    page.categories.some(c => typeof c?.title !== 'string' ||
      /deletion|disput|copyvio|copyright problem|personality rights|trademark|unverified|ai.generated|synthetic media|permission pending|missing permission|non.free|fair use|no permission|unknown (?:author|source)|license review needed/i.test(c.title))) return;
  const grant = licenseFrom(val('LicenseUrl'));
  if (!grant || !(val('LicenseShortName') === grant[0] ||
    (grant[0] === 'CC0 1.0' && val('LicenseShortName') === 'CC0'))) return;
  const credit = metadataText(val('Artist'));
  const title = metadataText(val('ObjectName'));
  const description = metadataText(val('ImageDescription')).replace(/^English:\s*/i, '');
  const subject = names.find(name => relevant(title, [name]) && relevant(description, [name]));
  if (!subject || !relevant(filename, [subject]) || !text(credit, 160) || !text(title, 180) ||
    /unknown|anonymous|uncredited|not specified|author missing/i.test(credit) ||
    !text(description, 180) || description.split(' ').length > 24 || description.length < 12) return;
  const url = new URL(info.url);
  if (url.origin !== 'https://' + fileHost || url.username || url.password || url.hash ||
    !/^\/wikipedia\/commons\/[a-f0-9]\/[a-f0-9]{2}\/[^/]+$/.test(url.pathname) ||
    decodeURIComponent(url.pathname.split('/').pop()).replaceAll('_', ' ') !== filename ||
    [...url.searchParams.keys()].some(k => !/^utm_(source|campaign|content)$/.test(k))) return;
  url.search = '';
  return { original: url.href, hosts: [fileHost], expected: { sha1: info.sha1 }, pageId: page.pageid,
    photo: { provider: 'commons', href: info.descriptionurl, credit, title,
      caption: 'File photo — ' + description, alt: description, license: grant[0], licenseUrl: grant[1] } };
}

async function commonsPages(name, fetcher, byCategory) {
  const params = new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', maxlag: '5',
    generator: 'search', gsrnamespace: '6', gsrlimit: '5', gsrsearch: '"' + name + '" filetype:bitmap',
    prop: 'imageinfo|categories', cllimit: 'max', iiprop: 'url|mime|size|sha1|extmetadata',
    iiextmetadatalanguage: 'en', iiextmetadatafilter: 'Artist|Credit|ObjectName|ImageDescription|Restrictions|LicenseUrl|LicenseShortName|Permission|Attribution' });
  if (byCategory) {
    for (const key of ['gsrnamespace', 'gsrlimit', 'gsrsearch']) params.delete(key);
    params.set('generator', 'categorymembers');
    params.set('gcmtitle', 'Category:' + name);
    params.set('gcmtype', 'file');
    params.set('gcmlimit', '10');
  }
  const response = await fetcher(origin + '/w/api.php?' + params, {
    credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(9000),
    headers: { 'User-Agent': agent, Accept: 'application/json' },
  });
  if (response.status !== 200 || !response.body || !/^application\/json\b/i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel();
    throw new Error('Commons search unavailable');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 1024 * 1024) throw new Error('Commons response too large');
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!byCategory && data.error?.code === 'cirrussearch-too-busy-error') return [];
  if (data.error || data.warnings || data.continue?.clcontinue) throw new Error('Commons could not verify results');
  const pages = data.query?.pages;
  if (!Array.isArray(pages)) return [];
  return pages.slice(0, byCategory ? 10 : 5).sort((a, b) => (a.index || 0) - (b.index || 0));
}

async function searchCommons(name, fetcher) {
  // Exact Commons categories are independent of full-text search. Do not
  // retry a rate limit, access denial, timeout, maxlag or incomplete metadata.
  for (const byCategory of [false, true]) {
    const matches = [];
    for (const page of await commonsPages(name, fetcher, byCategory)) {
      try {
        const match = commonsCandidate(page, [name]);
        if (match) matches.push(match);
      } catch { /* malformed metadata cannot qualify this file */ }
    }
    if (matches.length) {
      const quality = match => /\b(?:aerial|exterior|skyline|panorama|from an airplane)\b/i.test(match.photo.alt) ? 1 : 0;
      return matches.sort((a, b) => quality(b) - quality(a));
    }
  }
  return [];
}

function selected(candidate, asset, notice, method) {
  const photo = checkedPhoto({ ...candidate.photo, width: 1200, height: 675,
    src: '/travel-news/photos/' + asset.id + '.webp' }, notice);
  if (!photo) throw new Error('Invalid credit');
  return { photo, asset, evidence: { method, original: candidate.original, sha256: asset.originalSha256,
    ...(candidate.checkedOn && { reviewed: candidate.checkedOn }),
    ...(candidate.pageId && { pageId: candidate.pageId }) } };
}

async function selectPhoto(item, { fetcher = fetch, skipPublisher = false, onDenied = () => {} } = {}) {
  const { notice } = item;
  const publisher = sources.find(s => s.id === notice.publisherId);
  if (!publisher || storyUrl(publisher, notice.href) !== notice.href) return;
  const pin = library.find(entry => entry.article === notice.href && contains(item.copy.title, entry.subject));
  const names = pin ? [pin.subject] : topics(item);
  if (!skipPublisher && names.length) {
    try {
      const page = await request(publisher, notice.href, fetcher, AbortSignal.timeout(8500));
      if (page.url === notice.href && verifyPage(publisher, notice, page)) {
        const match = publisherCandidate(page.body, notice, names);
        if (match) return selected(match, await prepareImage(match.original, fetcher, match.hosts), notice, 'image-license');
      }
    } catch (error) {
      if (error?.status === 403 || error?.status === 429) onDenied(publisher.id);
    }
  }

  // These reviewed Commons derivatives work even during a search outage.
  // The source URL and current article subject must still match.
  if (pin) {
    if (!/^[0-9a-f]{64}$/.test(pin.id)) return;
    const file = path.join(__dirname, 'photo-library', pin.id);
    const [large, small] = await Promise.all([fs.readFile(file + '.webp'), fs.readFile(file + '-768.webp')]);
    return selected(pin, { id: pin.id, large, small, originalSha256: pin.originalSha256 }, notice, 'reviewed-commons');
  }
  if (!names.length) return;
  let inspected = 0;
  for (const match of await searchCommons(names[0], fetcher)) {
    try {
      return selected(match, await prepareImage(match.original, fetcher, match.hosts, match.expected), notice, 'commons-imageinfo');
    } catch { if (++inspected >= 2) break; }
  }
}

module.exports = { selectPhoto, topics, publisherCandidate, commonsCandidate, searchCommons };
