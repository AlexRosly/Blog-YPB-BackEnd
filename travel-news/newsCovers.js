'use strict';

const { clean } = require('./newsRules');
const { text, checkedPhoto } = require('./newsPhotoRules');

// These eight originals ship in the site's public/travel-news/covers directory.
// No network, credentials or database writes are needed to cover an article.
const scenes = {
  flight: 'a passenger jet over a coastal city',
  rail: 'a train winding through hills',
  bus: 'a bus on a tree-lined city street',
  ferry: 'a ferry crossing the water near islands',
  park: 'a river winding through a mountain valley',
  hotel: 'a resort hotel beside a swimming pool',
  city: 'a city skyline seen from the waterfront',
  journey: 'a suitcase overlooking the coast',
};
function theme(value) {
  if (/\b(ferr(?:y|ies)|water taxi|cruise|sailings?)\b/i.test(value)) return 'ferry';
  if (/\b(trains?|rail(?:road|way)?|amtrak|streetcar|tram|subway|downeaster|capitol corridor)\b/i.test(value)) return 'rail';
  if (/\b(bus(?:es)?|shuttle|transit)\b/i.test(value)) return 'bus';
  if (/\b(flights?|airports?|airlines?|aviation|air travel|air lines|airways?|airfare|lufthansa)\b/i.test(value)) return 'flight';
  if (/\b(trails?|national parks?|state parks?|hiking|ski|campgrounds?|mountains?|yosemite)\b/i.test(value)) return 'park';
  if (/\b(hotels?|resorts?|lodging|hyatt|hilton|wyndham)\b/i.test(value)) return 'hotel';
  if (/\b(city|downtown|festival|museum|skyline)\b/i.test(value)) return 'city';
}
function topic({ notice, copy }) {
  if (notice.publisherId === 'trimet' && /\bMAX\b/.test(copy.title + ' ' + copy.summary)) return 'rail';
  return theme(copy.title) || (notice.category === 'Flights' ? 'flight' : notice.category === 'National Parks' ? 'park' : '') ||
    theme(copy.summary) || theme(notice.publisher) || (notice.category === 'Destinations' ? 'city' : 'journey');
}
function illustration(src, alt, caption) {
  return { provider: 'illustration', src, width: 1200, height: 675, credit: 'The Wandered',
    href: '/authors#travel-news-policy', alt, caption };
}
function localCover(item) {
  const name = topic(item);
  return illustration('/travel-news/covers/' + name + '.webp', 'AI illustration of ' + scenes[name] + '.',
    'An illustration of ' + scenes[name] + '.');
}
function generatedCover(item, id) {
  const title = clean(item.copy.title);
  const subject = text(title, 110) ? title : 'travel planning';
  return illustration('/travel-news/photos/' + id + '.webp', 'AI illustration for “' + subject + '”',
    'An editorial illustration inspired by this report.');
}

// Only accept an internal job's attestation and the exact public fields that
// belong to this story. Never apply a photo license or a camera credit to art.
function checkedCover(photo, evidence, item) {
  if (!/^[0-9a-f]{64}$/.test(evidence?.sha256)) return;
  if (photo?.provider !== 'illustration') return checkedPhoto(photo, item.notice);
  if (evidence.method !== 'openai-image' || !/^[0-9a-f]{64}$/.test(evidence.assetId)) return;
  const safe = generatedCover(item, evidence.assetId);
  if (Object.keys(photo).length === Object.keys(safe).length &&
      Object.entries(safe).every(([key, value]) => photo[key] === value)) return safe;
}

module.exports = { topic, localCover, generatedCover, checkedCover };
