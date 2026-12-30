'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./mongo.cjs');
const { auditCycles, nightScans, safeCode, safeStage, kindOf } = require('../../travel-news/audit-cycles');
const { noticeId } = require('../../travel-news/desk');

const transit = { publisher: 'trimet', title: 'To drone shows or cherry drops, ride free on TriMet this New Year’s Eve',
  url: 'https://news.trimet.org/2026/12/to-drone-shows-or-cherry-drops-ride-free-on-trimet-this-new-years-eve/' };
const park = { publisher: 'nps', title: 'Winter Pile Burning Operations Planned in Rocky Mountain National Park When Conditions Permit',
  url: 'https://www.nps.gov/romo/learn/news/winter-pile-burning-operations-planned-in-rocky-mountain-national-park-when-conditions-permit.htm' };
const busId = noticeId(transit.url, transit.title);
const parkId = noticeId(park.url, park.title);
const [first, second] = nightScans;
const scan = (generatedAt, items = [park, transit]) => ({ snapshot: { generatedAt, items } });
const row = (id, action, diagnostic, at = first) => ({
  articleId: id, event: { id, action, diagnostic, at }, settings: { secret: 'hidden-key' },
  item: { reason: 'private-held-copy', copy: { title: 'never disclose this' } },
});
async function seed(t, documents) {
  const { db } = await fixture(t);
  const c = db.collection('TravelNews');
  await c.insertMany([{ _id: 'scheduler' }, ...documents.map((doc, i) => ({ ...doc, _id: i + 1 }))]);
  return c;
}

test('audit pairs each start to its actual outcome between snapshot revisions without writing', async t => {
  // Synthetic ordering intentionally differs from the feed. Never assign a
  // reason to a real night scan by looking at the first notice in its list.
  const c = await seed(t, [
    row(busId, 'start'), scan(first), row(parkId, 'start'), row(busId, 'save'),
    row(parkId, 'draft', { stage: 'source', code: 'risk', reason: 'private reason', retry: false }),
    scan(second), row(busId, 'start', null, second),
    row(busId, 'draft', { stage: 'facts', code: 'fact_mismatch', retry: true,
      reason: 'Check unsupported figure "private secret" against the original announcement.' }, second),
    scan('2026-12-30T09:30:00.000Z'), row(busId, 'start'), row(busId, 'auto publish'),
  ]);
  const before = await c.find().toArray();
  const reports = await auditCycles(c);
  assert.deepEqual(await c.find().toArray(), before);
  assert.deepEqual(reports.map(r => r.status), ['closed', 'closed']);
  assert.deepEqual(reports.map(r => r.starts.map(s => [s.id, s.publisher, s.stage, s.code, s.kind, s.retry, s.detail])), [
    [[parkId, 'nps', 'source', 'risk', 'editorial', false, null]],
    [[busId, 'trimet', 'facts', 'fact_mismatch', 'editorial', true, 'figure']],
  ]);
  assert.deepEqual(reports.map(r => r.candidates.map(x => [x.present, x.started])),
    [[[true, false], [true, true]], [[true, true], [true, false]]]);
  assert.doesNotMatch(JSON.stringify(reports), /hidden|private|secret|never disclose|https?:/);
});

test('manual intervention and later starts cannot supply a missing automatic decision', async t => {
  const c = await seed(t, [
    scan(first), row(busId, 'start'), row(parkId, 'start'), row(parkId, 'save'),
    row(parkId, 'draft', { stage: 'writer', code: 'writer_declined' }),
    scan(second), row(busId, 'start'), row(busId, 'draft', { stage: 'source', code: 'source_http_403' }),
    row(busId, 'start'), row(busId, 'auto publish'), row(parkId, 'start'),
  ]);
  const [one, two] = await auditCycles(c);
  assert.deepEqual(one.starts.map(s => [s.outcome, s.code]), [['interrupted', 'unknown'], ['interrupted', 'unknown']]);
  assert.equal(two.status, 'latest');
  assert.deepEqual(two.starts.map(s => [s.outcome, s.kind]), [
    ['draft', 'technical'], ['published', 'published'], ['unresolved', 'unknown'],
  ]);
});

test('unknowns stay unknown, only allowlisted journal hints survive the operator report', async t => {
  const c = await seed(t, [
    scan(second, [transit]), row('private-id', 'start', null, 'secret-time'),
    row('private-id', 'draft', { stage: 'review', code: 'duplicate' }),
    row(busId, 'start'), row(busId, 'draft', { stage: 'review', code: 'unsupported',
      reason: 'Check unsupported facts, figures or restrictions. (section 2) Verify amount, currency and fare basis.' }),
    row(busId, 'start'), row(busId, 'draft', { stage: 'private-stage', code: 'private-code', reason: 'secret' }),
  ]);
  const [one, two] = await auditCycles(c);
  assert.deepEqual(one, { generatedAt: first, status: 'snapshot_missing', starts: null, candidates: null });
  assert.equal(two.candidates[1].present, false);
  assert.equal(two.candidates[1].started, null);
  assert.equal(two.starts[0].id, null);
  assert.equal(two.starts[1].detail, 'price:section_2');
  assert.equal(two.starts[2].stage, 'unknown');
  assert.equal(two.starts[2].code, 'unknown');
  assert.doesNotMatch(JSON.stringify(two), /private|secret|https?:/);
  await assert.rejects(auditCycles(c, [{ $gt: '' }]), /timestamps/);
});

test('forensic stage and code allowlists reject arbitrary fields and invalid HTTP statuses', () => {
  for (const code of ['source_http_403', 'model_http_500', 'model_timeout', 'processing_error']) {
    assert.equal(safeCode(code), code);
    assert.equal(kindOf(code), 'technical');
  }
  for (const code of ['source_http_200', 'source_http_403-extra', 'model_http_600', 'constructor', {}, null]) {
    assert.equal(safeCode(code), 'unknown');
    assert.equal(kindOf(code), 'unknown');
    assert.equal(safeStage(code), 'unknown');
  }
});
