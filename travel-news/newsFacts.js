'use strict';

// Local checks can rule out a claim. Only the independent source review may
// approve one. Never alter the actual article or the reviewer's source text.
const month = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/gi;
const weekday = /\b(mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)s?\b/gi;
const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const number = /(?:(?:(?:US|CA|AU|NZ|HK|SG|C|A)\$|[$€£¥])[ \t]*|[a-z]{2,3})?\d+(?:[.,:]\d+)*(?:[ \t]*(?:%|[ap]m\b))?/gi;
const time = /\b(?:\d{1,2}:\d{2}(?:[ap]m)?|\d{1,2}[ap]m)\b/gi;

function normalize(text) {
  return text.normalize('NFKC').replace(/[‐‑–—]/g, '-')
    .replace(/\b(0?[1-9]|1[0-2])(?::([0-5]\d))?[ \t]*([ap])\.?m\b/gi,
      (_, h, m, ap) => Number(h) + ':' + (m || '00') + ap.toLowerCase() + 'm')
    .replace(/([ap]m)\.(?= (?:[a-z]|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\w*\b(?! at)))/g, '$1')
    .replace(/\b(USD|CAD|AUD|NZD|EUR|GBP|JPY|CHF|CNY|INR|MXN)[ \t]+(?=\d)/gi, '$1')
    .replace(/([$€£¥])[ \t]*(\d+)\.(\d{2})\b(?![.,]\d)/g, (_, sign, n, cents) =>
      sign + n + (cents === '00' ? '' : '.' + cents))
    .replace(/(\d)[ \t]+percent\b/gi, '$1%')
    .replace(weekday, (full, name) => {
      // "sat" and "sun" are also ordinary words.
      if (name.length <= 3 && !/^[A-Z]/.test(full)) return full;
      return days.find(day => day.slice(0, 3).toLowerCase() === name.slice(0, 3).toLowerCase());
    })
    .replace(month, name => name.slice(0, 3).toLowerCase())
    .replace(/\b(\d{1,2})(?:st|nd|rd|th)? (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/g, '$2 $1')
    .replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\.?[ \t]+(\d{1,2})(?:st|nd|rd|th)?\b/g,
      (_, name, day) => name + ' ' + Number(day))
    .replace(/\b([A-Z]{2,3}) (\d{1,4})\b/g, (full, code, n) =>
      /^(?:AT|ON|IN|BY|TO|OF|FOR|VIA)$/.test(code) ? full : code + n);
}

const transport = /\b(?:service|sailings?|trips?|ferries|ferry|runs?|departures?|trains?|flights?|buses|shuttles?)\b/i;
const allWeek = /\b(?:(?:seven|7)[ -]days?[ -](?:(?:a|per)[ -])week|every day)\b/i;
const exception = /\b(?:except\w*|exclud\w*|only|unless|not|no|without|select(?:ed)?|limited|holidays?|cancel\w*|suspend\w*|subject to|alternate|alternating)\b/i;

function supportsWeekendPair(source) {
  // Confine the equivalence to the change announced in the lead. A historical
  // pilot or separate timetable elsewhere cannot establish weekend operation.
  if (exception.test(source)) return false;
  const lead = source.split(/[\n.!?]/, 5).map(s => s.trim()).filter(Boolean);
  const headline = lead[0] || '';
  if (!allWeek.test(headline) || !transport.test(headline) || /\b(?:was|were|ran|ended|pilot|could|propos\w*)\b/i.test(headline)) return false;
  const terms = new Set(headline.match(/\b[A-Z][a-z]{3,}\b/g));
  return lead.some(line => /\bweekend(?:s)?\b/i.test(line) && transport.test(line) &&
    (line === headline || (line.match(/\b[A-Z][a-z]{3,}\b/g) || []).some(t => terms.has(t) &&
      !/^(?:Taxi|Water|Public|Service|Weekend|Spring|Summer|Winter|Autumn|Fall|Seven)$/.test(t))));
}

function weekendEquivalents(text, source) {
  if (!supportsWeekendPair(source)) return text;
  // Remove just the paired labels from local weekday matching. A solo Sunday,
  // a date, a direction or an invented weekend time still needs direct proof.
  return text.replace(/[^.!?\n]+/g, sentence => {
    const pair = /\bSaturday and Sunday (?=sailings?|service|trips?|runs?|departures?|flights?|trains?|buses|shuttles?)/;
    if (!pair.test(sentence)) return sentence;
    const clause = sentence.split(/\band (?:a )?\d{1,2}:\d{2}[ap]m (?:Monday|Tuesday|Wednesday|Thursday|Friday)\b/)[0];
    if (!pair.test(clause) || exception.test(clause) || /\d|\b(?:from|to|inbound|outbound|morning|afternoon|evening|night)\b/i.test(clause)) return sentence;
    const otherNames = clause.trim().split(' ').slice(1).filter(w => /^[A-Z][a-z]+$/.test(w) && !['Saturday', 'Sunday'].includes(w));
    if (otherNames.some(name => !source.includes(name))) return sentence;
    if (/\bflights?\b/i.test(clause) && !/\bflights?\b/i.test(source)) return sentence;
    if (/\bsailings?\b/i.test(clause) && !/\b(sailings?|ferr(?:y|ies)|water taxi|boats?|ships?)\b/i.test(source)) return sentence;
    return sentence.replace(pair, 'weekend ');
  });
}

function facts(text) {
  const out = new Map();
  function add(kind, token) {
    out.set(kind + ':' + token.toLowerCase().replace(/[ \t]/g, ''), { kind, token });
  }
  for (const m of text.matchAll(number)) {
    add('figure', m[0]);
    if (!/[$€£¥]/.test(m[0])) continue;
    const before = text.slice(Math.max(0, m.index - 32), m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 32);
    const fare = before.match(/\b(one[ -]way|round[ -]trip)(?: fare)?(?: of| is| at| costs)? $/i)?.[1]
      || after.match(/^ (?:per person )?(each way|one[ -]way|round[ -]trip)\b/i)?.[1];
    if (fare) add('fare', (/^round/i.test(fare) ? 'round trip ' : 'one way ') + m[0]);
  }
  for (const [date, m, day, year] of text.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec) (\d{1,2})\b(?:,? (\d{4}))?/gi)) {
    add('date', m + ' ' + day);
    if (year) add('date', date.replace(',', ''));
  }
  for (const [date] of text.matchAll(/\b\d{4}-\d\d-\d\d\b/g)) add('date', date);
  for (const [day] of text.matchAll(/\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/g)) add('weekday', day);
  for (const m of text.matchAll(time)) {
    // Bind a directly stated departure time to its operating day. The same
    // hour elsewhere in the schedule does not authorize a new departure.
    const before = text.slice(Math.max(0, m.index - 44), m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 44);
    const day = before.match(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b(?: (?:service|run|departure|flight))?(?: at)? $/)?.[1]
      || after.match(/^ (?:run |departure |flight |service )?(?:on )?(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/)?.[1];
    if (day) add('weekday and time', day + ' ' + m[0]);
    const direction = before.match(/\b((?:north|south|west|east|out|in)bound)(?: (?:service|run|departure|flight))?(?: at)? $/i)?.[1]
      || after.match(/^ ((?:north|south|west|east|out|in)bound)\b/i)?.[1];
    if (direction) add('direction and time', direction + ' ' + m[0]);
  }
  for (const [, age, side] of text.matchAll(/\b(\d{1,3}) (?:and|or) (under|younger|over|older)\b/gi)) {
    add('age restriction', age + (/^(?:under|younger)$/i.test(side) ? ' and under' : ' and over'));
  }
  for (const [restriction] of text.matchAll(/\b(?:under|over) \d{1,3}\b/gi)) {
    add('restriction', restriction);
  }
  return out;
}

function checkFacts(original, prose) {
  const source = normalize(original);
  const proposed = weekendEquivalents(normalize(prose), source);
  if (/\bSaturday and Sunday\b/.test(proposed) &&
      /\b(?:except|excluding|without|no|not on)\s+(?:Saturday|Sunday)\b/i.test(source)) {
    return { code: 'fact_mismatch', reason: 'Check unsupported Saturday and Sunday service against the stated exception.' };
  }
  const known = facts(source);
  for (const [key, { kind, token }] of facts(proposed)) {
    if (known.has(key)) continue;
    // Only a short, pattern-matched token from the draft goes to the desk.
    const sample = token.length <= 28 && !/\d{7,}/.test(token) ? ' "' + token + '"' : '';
    return { code: 'fact_mismatch', reason: 'Check unsupported ' + kind + sample + ' against the original announcement.' };
  }
  return null;
}

module.exports = { checkFacts };
