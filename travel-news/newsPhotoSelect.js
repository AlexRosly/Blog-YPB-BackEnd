'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { JSDOM, VirtualConsole } = require('jsdom');
const { clean, words, storyUrl } = require('./newsRules');
const { sources, verifyPage } = require('./travel-news-sources.cjs');
const { request } = require('./collect-travel-news.cjs');
const { prepareImage } = require('./newsPhotoAssets');
const { checkedPhoto, commonsName, licenses, relevant, topics, text, contains, knownCredit, safeLabel } = require('./newsPhotoRules');
const { visualKey, nearDuplicate } = require('./newsPhotoSimilarity');
const { sourceImages, matchesSource } = require('./newsPhotoOrigin');
const { searchBudget, batches } = require('./newsPhotoSearch');
const library = require('./photo-library/verified.json');

const list = value => Array.isArray(value) ? value : [value];
const fileHost = 'upload.wikimedia.org';
const licenseFrom = url => [...licenses].find(([, link]) => url === link || url + '/' === link);

// A publisher's site-wide copyright field, hero image, logo or og:image
// alone is never a grant. Require rights on the article's actual ImageObject.
function publisherCandidate(html, notice, names, observe) {
  const dom = new JSDOM(html, { virtualConsole: new VirtualConsole() });
  try {
    const doc = dom.window.document;
    if (observe) observe(sourceImages(doc, notice));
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
    landscape: info.width / info.height >= 1.35 && info.width / info.height <= 2.25,
    highResolution: info.width >= 1800 && info.height >= 1013,
    photo: { provider: 'commons', href: info.descriptionurl, credit, title,
      caption: 'File photo — ' + description, alt: description, license: grant[0], licenseUrl: grant[1] } };
}

function selected(candidate, asset, notice, method) {
  const photo = checkedPhoto({ ...candidate.photo, width: 1200, height: 675,
    src: '/travel-news/photos/' + asset.id + '.webp' }, notice);
  if (!photo) throw new Error('Invalid credit');
  return { photo, asset, evidence: { method, original: candidate.original, sha256: asset.originalSha256,
    ...(candidate.checkedOn && { reviewed: candidate.checkedOn }),
    ...(candidate.pageId && { pageId: candidate.pageId }) } };
}

function reviewedPhoto(item) {
  // A headline can use the city name instead of the operator. Require
  // the exact reviewed article URL and corroboration in public copy.
  return library.find(entry => entry.article === item.notice.href &&
    (contains(item.copy.title, entry.subject) || (contains(item.notice.title, entry.subject) &&
      contains(item.copy.summary, entry.subject))));
}

// Exact subject and license checks come first. Among qualified candidates
// prefer relevant context and a crop that keeps most of the original frame.
function rank(match, item) {
  const context = words(item.copy.title + ' ' + item.copy.summary).split(' ');
  const label = words(match.photo.alt + ' ' + match.photo.title);
  const features = ['train', 'ferry', 'terminal', 'runway', 'station', 'platform', 'bridge', 'waterfront',
    'exterior', 'entrance', 'hotel', 'valley', 'mountain', 'trail', 'bus', 'beach', 'harbor', 'lake'];
  const overlap = features.filter(w => context.includes(w) && contains(label, w)).length;
  return 5 * overlap + (match.landscape ? 2 : 0) + (match.highResolution ? 1 : 0);
}

async function selectPhoto(item, { fetcher = fetch, skipPublisher = false, onDenied = () => {},
  used = () => false, report = () => {}, budget = searchBudget(), timeout = 40000, reviewedOnly = false } = {}) {
  const { notice } = item;
  const publisher = sources.find(s => s.id === notice.publisherId);
  if (!publisher || storyUrl(publisher, notice.href) !== notice.href) return;
  const pin = reviewedPhoto(item);
  const unused = async candidate => {
    candidate.evidence.visual = await visualKey(candidate.asset.large);
    if (!used(candidate)) return candidate;
    report('duplicates');
  };
  if (pin) {
    if (!/^[0-9a-f]{64}$/.test(pin.id)) return;
    const file = path.join(__dirname, 'photo-library', pin.id);
    const [large, small] = await Promise.all([fs.readFile(file + '.webp'), fs.readFile(file + '-768.webp')]);
    const result = await unused(selected(pin, { id: pin.id, large, small, originalSha256: pin.originalSha256 }, notice, 'reviewed-commons'));
    if (result) return result;
  }
  if (reviewedOnly) return;
  const names = topics(item).slice(0, 3);
  if (!names.length) { report('noSubject'); return; }
  let seen;
  let publisherImage;
  const deadline = AbortSignal.timeout(Math.max(1, Math.min(40000, Math.floor(timeout))));
  // Reserve a short window for the licensed source if discovery runs slow.
  const independent = AbortSignal.timeout(Math.max(1, Math.min(32000, Math.floor(timeout) - 8000)));
  const network = async (url, init) => {
    deadline.throwIfAborted();
    const host = new URL(url).hostname;
    if (budget.paused.has(host)) throw new Error('Photo host paused');
    const limit = publisherImage && host !== new URL(notice.href).hostname ? independent : deadline;
    limit.throwIfAborted();
    const res = await fetcher(url, { ...init, signal: AbortSignal.any([limit, init.signal]) });
    if ([403, 429].includes(res.status)) budget.paused.add(host);
    return res;
  };
  if (!skipPublisher) {
    try {
      const page = await request(publisher, notice.href, network, AbortSignal.timeout(6500));
      if (page.url === notice.href && verifyPage(publisher, notice, page)) {
        publisherImage = publisherCandidate(page.body, notice, names, hints => { seen = hints; });
      }
    } catch (error) {
      if (error?.status === 403 || error?.status === 429) onDenied(publisher.id);
      report('sourceErrors');
    }
  }

  // Compare only a rights-cleared publisher asset. Never request a remote
  // image merely because it appeared in the source markup.
  let loaded;
  const fromPublisher = () => {
    if (!publisherImage) return;
    if (!loaded) loaded = (async () => {
      const m = publisherImage;
      try {
        const asset = await prepareImage(m.original, network, m.hosts);
        return await unused(selected(m, asset, notice, 'image-license'));
      } catch { report('assetErrors'); }
    })();
    return loaded;
  };
  const examined = new Set();
  let downloads = 0;
  let fallback;
  let indexError;
  async function tryCommons(match, via) {
    downloads++;
    try {
      const asset = await prepareImage(match.original, network, match.hosts, match.expected);
      const pick = selected(match, asset, notice, 'commons-imageinfo');
      pick.evidence.via = via;
      return await unused(pick);
    } catch { report('assetErrors'); }
  }
  try {
    search: for await (const { name, via, rows } of batches(names, network, budget, report)) {
      const matches = [];
      for (const page of rows) {
        let m;
        try { m = commonsCandidate(page, [name]); } catch { /* omit invalid metadata */ }
        if (!m) { report('unverified'); continue; }
        if (examined.has(m.pageId)) continue;
        examined.add(m.pageId);
        if (used({ photo: m.photo, evidence: { original: m.original, pageId: m.pageId } })) {
          report('duplicates');
          continue;
        }
        matches.push(m);
      }
      for (const m of matches.sort((a, b) => rank(b, item) - rank(a, item))) {
        if (matchesSource(seen, m.original) || matchesSource(seen, m.photo.href)) {
          report('sourceMatches');
          fallback ??= { match: m, via };
          continue;
        }
        if (downloads >= 3 || deadline.aborted || budget.paused.has(fileHost)) break search;
        const result = await tryCommons(m, via);
        if (!result) continue;
        const original = await fromPublisher();
        if (original && (original.evidence.sha256 === result.evidence.sha256 ||
            nearDuplicate(original.evidence.visual, result.evidence.visual))) {
          report('sourceMatches');
          continue;
        }
        return result;
      }
      if (downloads >= 3 || deadline.aborted || budget.paused.has(fileHost)) break;
    }
  } catch (error) { indexError = error; report('indexErrors'); }
  const original = await fromPublisher();
  if (original) {
    original.evidence.sourceFallback = true;
    return original;
  }
  // The source can itself use a Commons image. Its Commons rights must
  // still be verified, even when the article did not declare a license.
  if (fallback && downloads < 3 && !deadline.aborted && !budget.paused.has(fileHost)) {
    const result = await tryCommons(fallback.match, fallback.via);
    if (result) {
      result.evidence.sourceFallback = true;
      return result;
    }
  }
  if (indexError) throw indexError;
  if (deadline.aborted || budget.paused.has(fileHost)) throw new Error('Photo lookup incomplete');
}

module.exports = { selectPhoto, reviewedPhoto, topics, publisherCandidate, commonsCandidate };
