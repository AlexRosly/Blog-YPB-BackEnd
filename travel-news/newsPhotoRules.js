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
const landmark = /\b(?:airport|station|water taxi|light rail|ferry|terminal|national park|state park|bridge|railway|railroad|harbor|harbour|hotel|resort|beach|mountain|mount|island|falls|trail|canyon|express|pier|museum|valley|monument|lake|tower|aquarium|gardens|tramway|rail|monorail|castle|cathedral|lighthouse|glacier|plaza|waterfront|seaport|marina|gondola|boardwalk|shoreline|botanic garden|statue|opera house|aqueduct|scenic drive|parkway|space needle|observatory|skyway|basilica|stadium|cruise port|market|fortress|archipelago|sanctuary|national forest|hot springs|botanical garden|palace)\b/i;
// A chain alone is ambiguous. Require an actual property or destination.
const property = /^(?:Hyatt (?:Regency|Place|House|Centric)|Grand Hyatt|Park Hyatt|Four Seasons|Waldorf Astoria|Ritz-Carlton|JW Marriott|InterContinental|Hilton Garden Inn|Disneyland|Walt Disney World) [\p{Lu}][\p{L}’'.-]+/u;
const specific = name => landmark.test(name) || property.test(name) ||
  /^(?:Walt Disney World|Tokyo Disneyland|Hong Kong Disneyland|Disneyland Paris|Disney California Adventure)$/.test(name);
const generic = new Set(('a the at from to of and in for new american international global united states city county north south east west air mount pass downtown old main tourist light rail central ' +
  'airlines flights deals service travel season spring summer winter fall year national state park beach country center centre ' +
  'airport water taxi ferry terminal railway railroad island station express mountain hotel resort pier bridge lake trail ' +
  'tourism visitors passenger passengers airlines weekends weekend visitors opens opening extension adds return returns starts ' +
  'announces launches brings restores extends schedule route tickets fees prices free tickets changes updates daily').split(' '));

const ambiguous = /^(?:new years?(?: eve| day)?|christmas(?: eve| day)?|independence day|labor day|memorial day|union station|central station|central park|main street|international airport|grand hotel|holiday inn|hyatt regency|hilton hotels?|king county|water taxi|new york|springfield|[a-z ]+ (?:airlines|air lines|airways|hotels|resorts))$/;
const contains = (haystack, needle) => (' ' + words(haystack) + ' ').includes(' ' + words(needle) + ' ');
// A model suggestion is only a search term. No URLs, celebrity names,
// invented aliases, quotes or search operators. Search only a named physical
// subject in the public lead that the reviewer could also see in the source.
function groundedSubjects(suggestions, copy, source) {
  if (!Array.isArray(suggestions)) return [];
  const lead = [copy.title, copy.summary, copy.description];
  const result = new Set();
  for (const name of suggestions.slice(0, 3)) {
    if (!text(name, 85) || !/^[\p{Lu}][\p{L}\p{M}’'.-]*(?: (?:(?:of|the|and|de|du|del|la|le|des|da|di|van|von|den|am|an|der) ){0,2}[\p{Lu}][\p{L}\p{M}’'.-]*){1,7}$/u.test(name) ||
        !specific(name) || ambiguous.test(words(name)) || !safeLabel(name) ||
        !words(name).split(' ').some(t => t.length > 2 && !generic.has(t)) ||
        !lead.some(line => contains(line, name)) || (source && !contains(source, name))) continue;
    result.add(name);
  }
  return [...result];
}

function topics(item) {
  const { title, summary } = item.copy;
  const candidates = new Set();
  // Require both the operator and the named local service. A holiday
  // alone is not a subject, nor does every transit story depict a train.
  if (item.notice.publisherId === 'trimet' && contains(item.notice.title, 'TriMet') &&
      contains(title, 'TriMet') && contains(title + ' ' + summary, 'MAX') &&
      contains(title + ' ' + summary, 'Portland')) candidates.add('TriMet MAX');
  for (const line of [title, item.notice.title, summary]) {
    const groups = line.match(/\b[A-Z][\p{L}'’.-]+(?:[ -](?:(?:of|the|and|de|du|del|la|le|des|da|di|van|von|den|am|an|der) ){0,2}[A-Z][\p{L}'’.-]+){1,7}/gu) || [];
    for (const group of groups) {
      const parts = group.replace(/[.,;:]+$/, '').split(' ');
      while (parts.length > 1 && /^(?:The|Visit|Explore|At|From|In|On|To|For|As)$/.test(parts[0])) parts.shift();
      const name = parts.join(' ');
      const distinctive = words(name).split(' ').filter(t => t.length > 2 && !generic.has(t));
      if (name.length > 85 || !distinctive.length || !specific(name) || !safeLabel(name)) continue;
      if (ambiguous.test(words(name)) || !contains(title, name) ||
        (!contains(item.notice.title, name) && !contains(summary, name))) continue;
      candidates.add(name);
    }
  }
  // Give concrete objects priority over regional and business names.
  // A term such as "Central Station" without its location is insufficient.
  const grounded = groundedSubjects(item.photoSubjects, item.copy);
  return [...new Set([...candidates, ...grounded])].slice(0, 3);
}

const unsuitable = /\b(?:logo|emblem|signage|information screen|sign|brochure|ticket machine|advertising|poster|screenshot|ticket|timetable|infographic|painting|drawing|illustration|cartoon|map|diagram|portrait|rendering|render|flag|seal|award|livery design|advertisement|ai generated|generated with ai|midjourney|stable diffusion|dall e|obsolete|demolished|accident|memorial|crash|nudity|nude|damage|damaged|wreckage|burned|disaster|firefighters?|wildfires?|evacuation|debris|injured)\b/i;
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

module.exports = { checkedPhoto, commonsName, licenses, relevant, groundedSubjects, topics, text, contains, knownCredit, safeLabel };
