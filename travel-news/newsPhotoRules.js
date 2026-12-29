'use strict';

const { clean, words } = require('./newsRules');
const licenses = new Map([
  ['CC BY 4.0', 'https://creativecommons.org/licenses/by/4.0/'],
  ['CC BY 3.0', 'https://creativecommons.org/licenses/by/3.0/'],
  ['CC BY-SA 4.0', 'https://creativecommons.org/licenses/by-sa/4.0/'],
  ['CC BY-SA 3.0', 'https://creativecommons.org/licenses/by-sa/3.0/'],
  ['CC0 1.0', 'https://creativecommons.org/publicdomain/zero/1.0/'],
]);

const text = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max && s === clean(s) &&
  !/[<>\p{Cc}\p{Cf}]|https?:|www\.|\S+@\S+/iu.test(s);
function commonsName(url) {
  const prefix = 'https://commons.wikimedia.org/wiki/File:';
  if (typeof url !== 'string' || url.length > 1500 || !url.startsWith(prefix) || /\s/.test(url)) return;
  try {
    const name = decodeURIComponent(url.slice(prefix.length)).replaceAll('_', ' ');
    if (text(name, 210) && !/[/\\?#]/.test(name) && /\.(jpe?g|png|webp)$/i.test(name)) return name;
  } catch { /* malformed filename */ }
}

function checkedPhoto(photo, notice) {
  if (!photo || typeof photo !== 'object') return;
  const { src, width, height, provider, href, credit, title, caption, alt, license, licenseUrl } = photo;
  if (typeof src !== 'string' || !/^\/travel-news\/photos\/[0-9a-f]{64}\.webp$/.test(src) ||
    width !== 1200 || height !== 675 || !licenses.has(license) || licenses.get(license) !== licenseUrl ||
    !knownCredit(credit) || !text(title, 180) || !text(caption, 240) || !text(alt, 180)) return;
  if (provider === 'publisher' ? href !== notice.href : provider !== 'commons' || !commonsName(href)) return;
  return { src, width, height, provider, href, credit, title, caption, alt, license, licenseUrl };
}

// Prefer missing a match over identifying a destination from a generic word,
// an airline alone, a country or the date of the article.
const landmark = /\b(?:airport|station|water taxi|ferry|terminal|national park|state park|bridge|railway|railroad|harbor|harbour|hotel|resort|beach|mountain|island|falls|trail|canyon|express|pier|museum|valley|monument|lake|tower)\b/i;
const generic = new Set(('a the at from to of and in for new american international global united states city county north south east west air ' +
  'airlines flights deals service travel season spring summer winter fall year national state park beach country center centre ' +
  'airport water taxi ferry terminal railway railroad island station express mountain hotel resort pier bridge lake trail ' +
  'tourism visitors passenger passengers airlines weekends weekend visitors opens opening extension adds return returns starts ' +
  'announces launches brings restores extends schedule route tickets fees prices free tickets changes updates daily').split(' '));

const ambiguous = /^(?:union station|central station|central park|main street|international airport|grand hotel|holiday inn|hyatt regency|hilton hotels?|king county|water taxi|new york|springfield|[a-z ]+ (?:airlines|air lines|airways|hotels|resorts))$/;
const contains = (haystack, needle) => (' ' + words(haystack) + ' ').includes(' ' + words(needle) + ' ');
function topics(item) {
  const { title, summary } = item.copy;
  const candidates = new Set();
  for (const line of [title, item.notice.title, summary]) {
    const groups = line.match(/\b[A-Z][\p{L}'’.-]+(?:[ -](?:of |the |and )?[A-Z][\p{L}'’.-]+){1,7}/gu) || [];
    for (const group of groups) {
      const parts = group.replace(/[.,;:]+$/, '').split(' ');
      while (parts.length > 1 && /^(?:The|Visit|Explore|At|From|In|On|To|For|As)$/.test(parts[0])) parts.shift();
      const name = parts.join(' ');
      const distinctive = words(name).split(' ').filter(t => t.length > 2 && !generic.has(t));
      if (name.length > 85 || !distinctive.length || (!landmark.test(name) && distinctive.length < 2)) continue;
      if (ambiguous.test(words(name)) || !contains(title, name) ||
        (!contains(item.notice.title, name) && !contains(summary, name))) continue;
      candidates.add(name);
    }
  }
  return [...candidates].slice(0, 4);
}

const unsuitable = /\b(?:logo|emblem|signage|information screen|sign|brochure|ticket machine|advertising|poster|screenshot|ticket|timetable|infographic|painting|drawing|illustration|cartoon|map|diagram|portrait|rendering|render|flag|seal|award|livery design|advertisement|ai generated|generated with ai|midjourney|stable diffusion|dall e|obsolete|demolished|accident|memorial|crash|nudity|nude)\b/i;
function knownCredit(credit) {
  return text(credit, 160) && !/\b(?:unknown|anonymous|uncredited|not specified|author missing|unidentified|unspecified|copyright holder)\b|^n\/?a$/i.test(credit);
}

function safeLabel(label) {
  return text(label, 240) && !unsuitable.test(words(label)) &&
    !/\b(?:all rights reserved|no derivatives|non commercial|editorial use only|cannot be reused|do not (?:reuse|publish)|no redistribution|permission required)\b/i.test(words(label));
}

function relevant(label, names) {
  return safeLabel(label) && names.some(name => contains(label, name));
}

module.exports = { checkedPhoto, commonsName, licenses, relevant, topics, text, contains, knownCredit, safeLabel };
