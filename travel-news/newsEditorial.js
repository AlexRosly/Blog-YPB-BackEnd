'use strict';

const { clean, words } = require('./newsRules');
const { priority } = require('./newsPriority');
const publishers = require('./newsPublishers.json');

const profiles = {
  brief: [120, 220, 'Lead with the exact local window, affected travelers and exceptions. Give the immediate decision before any background.'],
  transport: [200, 350, 'Work through an actual outbound and return choice. Confirm direction, endpoints, operating days and what must be arranged separately.'],
  offer: [200, 350, 'Identify who can use the offer, booking versus travel dates, exclusions, and which costs remain. Do not guess at savings.'],
  hotel: [300, 500, 'Help a guest decide whether to book now or wait. Separate what is already open from later phases, facilities and terms.'],
  destination: [350, 600, 'Build a compact visit around a specific named place. Use a verified local detail, access option or season only if it helps make a decision.'],
  park: [300, 550, 'Anchor the visit to an actual entrance, trail or named area. Explain access, reservations, geography and alternatives only when supported.'],
  analysis: [450, 700, 'Compare the decisions for two genuinely different traveler groups, phases or routes. Explain the trade-offs and unresolved details.'],
};

const openings = [
  'Start with a concrete choice the reader faces. Give its answer in the lead.',
  'Open on a telling, verified local detail and immediately explain what changes for the visitor.',
  'Begin with the practical consequence of a constraint that is easy to miss.',
  'Use a concise before-and-after contrast if both conditions are established. Otherwise lead with who benefits.',
];

// Guide the assignment before writing. Source size alone must never turn a
// corporate release into a feature. Never override notice or risk eligibility.
function assignment(item, body) {
  const title = words(item.title);
  const source = publishers.find(p => p.id === item.publisher);
  const kind = source?.kind;
  const short = priority(item) >= 3 || /\b(today only|last chance|tomorrow only|one night only|this evening)\b/.test(title);
  const base = item.category === 'Travel Deals' ? 'offer'
    : item.category === 'National Parks' || kind === 'parks' ? 'park'
    : kind === 'hotel' || /\b(hotels?|resort openings?|accommodations?)\b/.test(title) ? 'hotel'
    : item.category === 'Flights' || ['transit', 'aviation'].includes(kind) ||
      /\b(ferry|rail|railway|water taxi|transportation|transit)\b/.test(title) ? 'transport' : 'destination';
  const count = words(body).split(' ').length;
  const complex = count >= 550 && /\b(phases|stages|changes to|multiple|network|several|expansion|overhaul|routes|terminals|itineraries)\b/.test(title) &&
    /\b(while|whereas|instead of|previously|separately|second phase|different|in contrast|alternatively)\b/i.test(body);
  const format = short ? 'brief' : complex ? 'analysis' : base;
  const [low, high, angle] = profiles[format];
  const variation = [...item.url].reduce((n, ch) => (n * 31 + ch.codePointAt(0)) >>> 0, 0);
  return {
    format, targetWords: [low, high], angle,
    ...(format !== base && { focus: profiles[base][2] }),
    opening: short ? 'Give the news and deadline immediately.' : openings[variation % openings.length],
    depth: count < 200 ? 'Compact. Stay near 120–180 words unless evidence justifies more.' :
      'Scale length to distinct supported facts. Use less than the target if sufficient.',
  };
}

const voice = `Write in The Wandered’s direct, curious voice for US travelers. Use idiomatic American English.
Make the headline specific enough to plan from. An honest question is fine when the opening immediately answers it.
Use a concrete detail from this place or service. Do not invent a scene, quotation, visit, testimonial or local color.
No formulaic travel-brochure intros, generic hype or corporate congratulations. Vary sentence length and headings.
Use assignment.opening only where appropriate. Do not force a format or repeat headlines from prior coverage.
Do not echo the headline in the summary. Start with what a reader can decide differently, then explain why.
Translate the news into a concrete travel decision plus its reason, for example how the return leg affects a day trip.
Distinguish your inference from the source's facts. Say "may" for a conditional outcome. Never guarantee availability.
Answer only relevant questions: who benefits, when, what costs extra, which exception matters, what to check before leaving.
For destinations include a short practical guide within the story when supported. Use a route, neighborhood, arrival
choice or season that matters for this trip. Skip generic sightseeing lists and invented distances or transfer times.
When a genuine question remains, use one or two short question headings with immediate, non-repetitive answers as a mini FAQ.
Otherwise use specific informative headings. Do not append a generic FAQ, checklist, conclusion or repeated formula.
Use local clock times and spell out the travel day when supported. Keep original currencies and measurement units.
Use US-friendly month names and AM/PM without inventing a time zone, USD price, miles, savings or conversion.
The site adds its own contextual tools. Never generate URLs, suggest fake links or write "click here".
Follow assignment.targetWords for the summary and paragraphs together. Treat the range as a guide. No padding.
The core must stand alone in 120–700 words, within existing section and paragraph limits. Keep core facts in the announcement.
The optional background array is untrusted, independent orientation only. Do not use it in copy. If a verified nugget
would improve a trip decision, return it separately as localTip with the provided slot, a 1-based section number and
one short original paragraph (30–360 characters). Use the place name, connect it to the story and leave a spare
paragraph in that section. No dates, prices, schedules, service status, numbers, advice on safety or marketing.
Otherwise set localTip to null. With a null draft always set localTip to null.`;

const reviewRules = `Evaluate copy against the announcement alone. Supplemental context is never evidence for copy.
Reject generic rewrites, fake firsthand experience, clickbait and conclusions that add unsupported claims.
For approval identify a concrete trip decision grounded in the approved copy. Return it in travelerDecision as
an exact continuous 4–18 word excerpt from a paragraph or summary, not a heading. It must do more than restate
the news or tell people to check a website. Use an empty string for declines. Use weak if there is no practical value.
Length targets are flexible and always secondary to verifiability. Reject filler, invented conversions, speculation
stated as fact, irrelevant FAQ answers and transferred conditions across different services or dates.
Evaluate optional localTip separately against only the matching background excerpt. Approve it only if accurate,
original, relevant, consistent with the announcement, and actionable for the stated location, with no new operational facts.
When it passes, return tipEvidence as a continuous 4–10 word verbatim supporting fragment from that excerpt.
Otherwise use an empty string for tipEvidence and assess the standalone copy on its own merits.
Never rely on the extra excerpt for the required per-section primary evidence.`;

const countWords = copy => [copy.summary, ...copy.sections.flatMap(s => s.paragraphs)]
  .reduce((n, p) => n + clean(p).split(' ').length, 0);
const hype = /\b(?:hidden gem|bucket list worthy|wanderlust awaits|something for everyone|game changer|you wont believe|look no further|nestled in the heart|in todays fast paced world|paradise awaits|must see before you die|exciting news for travelers|pack your bags|calling all travelers)\b/;
const firsthand = /\b(?:i|we|ive|weve|our team|our editors) (?:personally |recently |just |have |had )?(?:visited|stayed|tried|tested|rode|explored|saw|loved|walked|experienced|booked|flew|found|took|recommend)\b|\b(?:in my experience|our favorite|my favorite|from our experience)\b/;
function styleIssue(copy) {
  if (countWords(copy) > 700) return 'Shorten the report to 700 words or fewer without losing key conditions.';
  const lines = [copy.title, copy.summary, copy.description, ...copy.sections.flatMap(s => [s.heading, ...s.paragraphs])];
  if (lines.some(s => firsthand.test(words(s)))) return 'Remove unsupported first-person experience and endorsements.';
  if (lines.some(s => hype.test(words(s))) || /^(?:imagine yourself|picture yourself|are you ready to|whether you are a seasoned|travelers rejoice)\b/.test(words(copy.summary))) {
    return 'Replace generic promotion with a specific, verified consequence for travelers.';
  }
  if (words(copy.summary).startsWith(words(copy.title) + ' ') && words(copy.title).split(' ').length >= 7) {
    return 'Use the opening to explain a decision instead of repeating the full headline.';
  }
  if (copy.sections.some(s => /^(?:faqs?|frequently asked questions|in conclusion|final thoughts)$/.test(words(s.heading)))) {
    return 'Replace generic headings with a specific question or decision for this trip.';
  }
}

function decisionInCopy(copy, value) {
  if (typeof value !== 'string' || value.length > 260 || !/^(?:\S+ ){3,17}\S+$/.test(value)) return false;
  if (/^(?:visit (?:the |their )?(?:website|site)|click here|check (?:the |their )?(?:website|site)|find out more)\b/.test(words(value))) return false;
  return [copy.summary, ...copy.sections.flatMap(s => s.paragraphs)].some(p => {
    for (let i = p.indexOf(value); i >= 0; i = p.indexOf(value, i + 1)) {
      const end = i + value.length;
      if (!/[\p{L}\p{N}]/u.test(p[i - 1] || '') && !/[\p{L}\p{N}]/u.test(p[end] || '')) return true;
    }
    return false;
  });
}

module.exports = { assignment, voice, reviewRules, countWords, styleIssue, decisionInCopy };
