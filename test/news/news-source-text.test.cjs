'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { extractArticle } = require('../../travel-news/newsSourceText');

const title = 'New hotel opens by the bay';
const main = 'Visitors can follow the path between the hotel and the ferry. '.repeat(9).trim();
const release = (body, publisher = 'hyatt') => extractArticle(
  '<main><h1 class="wd_title">' + title + '</h1><div class="wd_news_body">' + body + '</div></main>', title, publisher);

test('the 33,000 character ceiling is inclusive, after cleanup, and never truncates the last condition', () => {
  const end = 'No refunds after March 2.';
  const full = main.padEnd(33000 - end.length, ' cat') + end;
  const legal = '<h2>Forward-Looking Statements</h2><p>This release contains forward-looking statements concerning securities. ' +
    'Actual results may differ. '.repeat(500) + '</p>';
  const result = release('<p>' + full + '</p>' + legal);
  assert.equal(result.body.length, 33000);
  assert.ok(result.body.endsWith(end));
  const rejected = release('<p>' + full + '!</p>' + legal);
  assert.equal(rejected.code, 'source_long');
  assert.equal(rejected.body, '');
  assert.match(rejected.reason, /33001.+33000/);
  assert.doesNotMatch(rejected.reason, /refunds|March/);
});

test('removes only positively identified adjacent press material, including inline and separate labels', () => {
  const result = release('<p>' + main + '</p><p>Member rate valid through April 3.</p>' +
    '<p><strong>About Hyatt Regency</strong></p><p>This brand is a global collection of hotels.</p>' +
    '<p><b>About Hyatt Hotels Corporation</b><br>Hyatt is headquartered near the coast.</p>' +
    '<p><strong>Forward-Looking Statements</strong></p><p>Forward-looking statements in this release concern securities.</p>' +
    '<p><strong>Media Contacts:</strong></p><p>News Desk<br>press@example.org</p>' +
    '<h3>Terms and conditions</h3><p>Contact the hotel for free cancellation through April 1.</p>');
  assert.deepEqual(result, { body: [main, 'Member rate valid through April 3.', 'Terms and conditions',
    'Contact the hotel for free cancellation through April 1.'].join('\n') });
});

test('keeps property descriptions, fare restrictions and terms next to or mixed into boilerplate', () => {
  const mixed = [
    '<h2>About Hyatt Regency Penang</h2><p>The brand is restoring the pier.</p>',
    '<h2>About Hyatt</h2><p>The brand is expanding. Guests must pay a $20 fee.</p>',
    '<h2>Forward-looking statements</h2><p>Forward-looking statements concern securities. Reservations open in May.</p>',
    '<p><strong>About Hyatt</strong>Our worldwide service ends on January 5.</p>',
    '<h3>Disclaimer</h3><p>Dates are subject to change.</p>',
  ];
  const { body } = release('<p>' + main + '</p>' + mixed.join(''));
  for (const text of ['the pier', '$20 fee', 'Reservations open', 'January 5', 'subject to change']) assert.ok(body.includes(text));
  const other = release('<p>' + main + '</p><h2>About Hyatt</h2><p>Global collection of hotels.</p>', 'pit');
  assert.match(other.body, /Global collection/);
});

test('corporate text cannot satisfy the minimum and ambiguous layouts report only controlled diagnostics', () => {
  const short = release('<p>Just two</p><p>About Hyatt</p><p>This global hospitality group ' + main + '</p>');
  assert.equal(short.code, 'source_short');
  assert.match(short.reason, /2 words/);
  assert.equal(release('<p>' + 'word '.repeat(90) + '</p>').body.split(' ').length, 90);
  const errors = [
    [extractArticle('<h1>Other</h1>', title, 'pit'), 'source_heading'],
    [extractArticle('<h1>' + title + '</h1><main><article></article><article></article></main>', title, 'pit'), 'source_multiple'],
    [release('<table><tr><td>Private table</td></tr></table>'), 'source_table'],
    [release('<table><tr><td>Private table</td></tr></table>', 'kingcounty'), 'source_timetable'],
    [extractArticle('<h1 class="wd_title">' + title + '</h1>', title, 'hyatt'), 'source_layout'],
  ];
  for (const [result, code] of errors) {
    assert.equal(result.code, code);
    assert.equal(result.body, '');
    assert.ok(result.reason.length <= 180);
    assert.doesNotMatch(result.reason, /Private table|Other/);
  }
});

test('schedule context survives extraction but social widgets and press contacts do not', () => {
  const { body } = release('<p>' + main + '</p><h2>Winter service through April 9</h2>' +
    '<p>Ferry departures stop after dusk.</p><h2>For more information, contact:</h2>' +
    '<p>Press officer 555-333-1234</p><div class="sharedaddy"><p>Share this page</p></div>', 'kingcounty');
  assert.match(body, /Winter service through April 9/);
  assert.doesNotMatch(body, /555|Press officer|Share this/);
});
