'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assignment, styleIssue, countWords, decisionInCopy } = require('../../travel-news/newsEditorial');
const { validateCopy } = require('../../travel-news/desk');
const sample = require('./fixtures/news-copy.cjs');
const item = { title: 'Exploring the waterfront', url: 'https://example.test/visit', publisher: 'tourism', category: 'Destinations' };

test('seven assignments reflect the reader’s decision and keep complex and last-minute stories distinct', () => {
  const long = 'Previously a different arrangement applied. '.repeat(130);
  for (const [details, format, target] of [
    [{ title:'Last train for this weekend' }, 'brief', [120,220]],
    [{ category:'Flights' }, 'transport', [200,350]],
    [{ category:'Travel Deals' }, 'offer', [200,350]],
    [{ publisher:'hyatt', title:'Hyatt Regency Penang' }, 'hotel', [300,500]],
    [{}, 'destination', [350,600]],
    [{ publisher:'nps', category:'National Parks' }, 'park', [300,550]],
    [{ title:'Several new routes from Pittsburgh', category:'Flights' }, 'analysis', [450,700]],
    [{ title:'Several new routes for this weekend', category:'Flights' }, 'brief', [120,220]],
    [{ title:'Vashon Water Taxi', publisher:'kingcounty' }, 'transport', [200,350]],
  ]) {
    const result = assignment({ ...item, ...details }, long);
    assert.equal(result.format, format);
    assert.deepEqual(result.targetWords, target);
    assert.ok(result.angle && result.opening);
  }
  assert.equal(assignment({ ...item, title:'Several new routes', category:'Flights' }, 'A short item.').format, 'transport');
  assert.match(assignment(item, 'Short.').depth, /Compact/);
  assert.ok(new Set([1,2,3,4].map(i => assignment({ ...item, url: item.url + i }, long).opening)).size >= 3);
});

test('short verified copy is enough, full-length copy fits existing editor fields and excess stays in draft', () => {
  const changed = structuredClone(sample);
  changed.sections[0].heading = 'Which return flight works for you?';
  assert.equal(styleIssue(validateCopy(changed)), undefined);
  const size = countWords(changed);
  assert.ok(size < 200 && size >= 120);
  for (let i = 0; i < 4; i++) {
    const n = Math.floor((700 - countWords(changed)) / (4 - i));
    changed.sections[i % 2].paragraphs.push('route' + i + ' ' + 'test '.repeat(n - 2) + 'end');
  }
  const full = validateCopy(changed);
  assert.equal(countWords(full), 700);
  assert.equal(styleIssue(full), undefined);
  full.summary += ' More.';
  assert.match(styleIssue(full), /700/);
  assert.match(styleIssue({ ...sample, summary: sample.title + ' and more.' }), /headline/);
  assert.equal(decisionInCopy(sample, 'check both dates before you choose a hotel'), true);
  assert.equal(decisionInCopy(sample, 'heck both dates before you choose a hotel'), false);
  assert.equal(decisionInCopy({ ...sample, summary: 'Visit the website for details.' }, 'Visit the website for details.'), false);
});
