'use strict';
const publishers = require('./newsPublishers.json');
const singapore = new Set(publishers.filter(p => p.country === 'Singapore').map(p => p.id));
const transit = new Set(publishers.filter(p => p.kind === 'transit').map(p => p.id));
const { words } = require('./newsRules');

// Priority only influences ordering. It cannot make an ineligible story eligible.
const free = /\b(ride free|rides? for free|free (?:transit|rides?|fares?|travel|service|admission)|fare free|no fare)\b/;
const nye = /\b(new years eve|nye|dec(?:ember)? 31)\b/;
function holidayDeal(n) {
  return n.category === 'Travel Deals' && /^\d{4}-12-\d{2}$/.test(n.date) &&
    free.test(words(n.title)) && nye.test(words(n.title));
}
function priority(n) {
  const title = words(n.title);
  if (holidayDeal(n)) return 4;
  if (free.test(title) || /\b(ends? (today|tomorrow|soon)|tonight|last day|deadline|this weekend|book by|limited time|extra service|last train|additional trains?)\b/.test(title)) return 3;
  if (/\b(reopen\w*|resum\w*|restore\w*|fare changes?|timed entry|reservations? required|shuttle|schedule changes?)\b/.test(title)) return 2;
  return n.category === 'Travel Deals' ? 1 : 0;
}
// Only break ties. Newer releases and time-critical notices from any
// destination come first. The issuer location is never an article fact.
function aboutSingapore(n) {
  return singapore.has(n.publisherId || n.publisher) ||
    /\b(singapore(?! airlines\b)|changi airport|sentosa|marina bay sands)\b/.test(words(n.title));
}
function publicationOrder(a, b) {
  return priority(b) - priority(a) || b.date.localeCompare(a.date) ||
    Number(aboutSingapore(b)) - Number(aboutSingapore(a));
}
function burning(n) {
  return /\b(pile burn\w*|burn piles?|prescribed (?:burn\w*|fire)|wildland fire|smoke advisory)\b/.test(words(n.title));
}
// The service end time isn't known. This is a conservative *display* cutoff
// for a single verified offer, not a claim about when the last bus runs.
const trimetId = 'to-drone-shows-or-cherry-drops-ride-free-on-trimet-this-new-year-acf65f4a75';
function trimetOffer(n) {
  return n.publisherId === 'trimet' && n.id === trimetId && n.date === '2026-12-29' && holidayDeal(n);
}
function sameHolidayDeal(n, peer) {
  return transit.has(n.publisherId) && n.publisherId === peer.publisherId && holidayDeal(n) && holidayDeal(peer) &&
    n.date.slice(0, 4) === peer.date.slice(0, 4);
}

module.exports = { priority, publicationOrder, burning, trimetOffer, sameHolidayDeal };
