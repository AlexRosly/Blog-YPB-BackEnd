'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkFacts } = require('../../travel-news/newsFacts');

function reject(source, draft, detail) {
  const result = checkFacts(source, draft);
  assert.equal(result?.code, 'fact_mismatch', draft);
  assert.match(result.reason, /unsupported/);
  if (detail) assert.match(result.reason, detail);
  assert.ok(result.reason.length <= 180);
}

test('Vashon style weekend expansion is bounded to the service and its direct supporting context', () => {
  const source = [
    'Vashon restores seven-day-a week water taxi service in spring 2027',
    'New funding brings weekend trips back to the Vashon route.',
    'Saturday service began as a pilot. There is a 7:00 p.m. run on Friday.',
    'A single ticket is $7 each way. Riders 18 and under travel free.',
  ].join('\n');
  const report = 'The new timetable adds Saturday and Sunday sailings and a 7:00 p.m. Friday run. ' +
    'The fare is $7.00 one way. Travelers 18 or younger ride free.';
  assert.equal(checkFacts(source, report), null);
  assert.equal(checkFacts(source, 'Saturday and Sunday sailings will return.'), null);
  reject(source, 'Sunday service starts at 7 p.m.', /Sunday/);
  reject(source, 'Saturday and Sunday sailings leave at 7 p.m.', /Sunday/);
  reject(source, 'Saturday and Sunday morning trips return.', /Sunday/);
  reject(source, 'Outbound Saturday and Sunday sailings start soon.', /Sunday/);
  reject(source, 'Saturday and Sunday sailings only.', /Sunday/);
  reject(source, 'Saturday and Sunday sailings. The Sunday departure is at 7pm.', /Sunday/);
  reject(source + '\nExcept public holidays.', report, /Sunday/);
  reject(source + '\nExcept Sunday.', report, /Sunday/);
  reject(source, 'Additional Saturday and Sunday flights will be added.', /Sunday/);
  reject(source.replace('seven-day-a week', 'seasonal'), report, /Sunday/);
  reject(source.replace('weekend trips', 'departures'), report, /Sunday/);
  reject(source.replace('the Vashon route', 'the Bristol route'), report, /Sunday/);
  reject('Service starts every day with weekend trips except on holidays.', report);
  reject('The old pilot ran seven days a week with weekend trips.', report);
});

test('explicit dates and equivalent prices, times, percentages and weekdays keep their units', () => {
  const source = 'On September 04, 2027, flight AB220 starts. Fri at 07:00 PM. The fare is $7 each way, a 15% saving.';
  assert.equal(checkFacts(source, 'Friday at 7 p.m. on Sept. 4th, 2027. AB 220 costs $7.00 one-way, down 15 percent.'), null);
  assert.equal(checkFacts('Departures at 7pm on Fridays. Adult tickets $ 7.00.', '7:00 p.m. Friday run. The price is $7.'), null);
  for (const claim of ['€7.00', '7%', '7', '$7.01', '$7 round trip', 'AB221', 'AC 220', '220',
    '7 a.m.', '7:01 PM', '7:00', 'Saturday at 7pm', '15.1%', '15', 'October 4th', 'September 15']) {
    reject(source, claim);
  }
  reject('May 15, 2026 and June 1, 2027.', 'June 15', /jun 15/);
  reject('May 15, 2026 and June 1, 2027.', '15 June', /jun 15/);
  assert.equal(checkFacts('May 15, 2026.', '15 May 2026'), null);
  reject('2027-01-12 and 2027-02-14.', '2027-01-14', /date/);
  reject('May 15, 2026 and June 1, 2027.', 'May 15, 2027', /may 15 2027/);
  reject('Weekend tickets cost CAD 60.', 'USD 60');
  reject('The fare is US$7.', 'The fare is CA$7.');
  reject('Save $0.05.', 'Save $0.');
});

test('days, direct directions, thresholds and fare types cannot borrow another known value', () => {
  const source = 'Monday at 7 p.m. and Friday at 9 p.m. Outbound at 7 p.m. Inbound at 9 p.m. ' +
    'Children 18 and under ride free. $10 each way or $19 round trip.';
  assert.equal(checkFacts(source, '7 p.m. on Monday. 9pm inbound. Riders 18 and under. $10 one-way.'), null);
  reject(source, 'Friday at 7pm', /weekday and time/);
  reject(source, '9:00 p.m. outbound', /direction and time/);
  reject(source, 'Under 18 ride free', /restriction/);
  reject(source, 'Passengers 18 and over travel free.', /restriction/);
  reject(source, 'The round-trip fare is $10.', /fare/);
});

test('failure reason quotes only a bounded token from the proposed copy', () => {
  const result = checkFacts('Private original', 'Private draft text before $89 plus a trailing source note');
  assert.match(result.reason, /\$89/);
  assert.doesNotMatch(result.reason, /Private|trailing/);
  const large = checkFacts('No figures', 'ID ' + '7'.repeat(150));
  assert.doesNotMatch(large.reason, /777/);
  assert.ok(large.reason.length <= 180);
});
