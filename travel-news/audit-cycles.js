'use strict';

// Read-only, local operator tool. The journal, not the current draft, tells
// which attempt ended where. Never copy source text, free-form reason strings,
// exception messages, settings, credentials or article bodies to stdout.
const { storyUrl } = require('./newsRules');
const publishers = new Map(require('./newsPublishers.json').map(p => [p.id, p]));
const nightScans = ['2026-12-29T21:19:54.828Z', '2026-12-30T03:20:08.914Z'];
const targets = [
  ['trimet', 'to-drone-shows-or-cherry-drops-ride-free-on-trimet-this-new-year-acf65f4a75'],
  ['nps', 'winter-pile-burning-operations-planned-in-rocky-mountain-nationa-1fd7c78f98'],
];
const { safeCode, safeStage, kindOf, safeNext } = require('./newsReason');

// Legacy v2 stored an issue label only in a longer event reason. Recover
// known categories, never the quoted draft fact or the original message.
const hints = {
  timing: 'Verify the date, time and operating days.',
  route: 'Verify service, direction and terminals.',
  terms: 'Check eligibility, applicable restrictions and exceptions.',
  price: 'Verify amount, currency and fare basis.',
  status: 'Check whether the change is confirmed and still applies.',
  attribution: 'Verify the named party or location.',
  relevance: 'No concrete trip-planning consequence was established.',
  wording: 'Inspect originality and promotional wording.',
  duplicate: 'This event may already be covered.',
  risk: 'Sensitive or unsafe material requires editorial review.',
  other: 'Review the underlying evidence manually.',
};
function detailFor(code, reason) {
  if (typeof reason !== 'string' || reason.length > 240 || code === 'unknown') return null;
  if (code === 'fact_mismatch') {
    const kind = /^Check unsupported (figure|fare|date|weekday and time|direction and time|weekday|age restriction|restriction)(?: |\.)/.exec(reason);
    return kind ? kind[1].replaceAll(' ', '_') : null;
  }
  if (code === 'publication_check' && /^(?:Possible repeat of an existing story|Another published report uses)/.test(reason)) return 'duplicate';
  const hint = Object.entries(hints).find(([, text]) => reason.endsWith(' ' + text));
  const field = / \((title|summary|country|description|section [1-4])\)/.exec(reason);
  return [hint?.[0], field?.[1]?.replace(' ', '_')].filter(Boolean).join(':') || null;
}

function timestamp(value) {
  return typeof value === 'string' && value.length === 24 && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value ? value : null;
}
function knownNotices(items) {
  const { noticeId } = require('./desk');
  const allowed = new Map();
  for (const item of items || []) {
    const publisher = publishers.get(item?.publisher);
    if (!publisher || typeof item.title !== 'string' || item.title.length > 240 ||
      typeof item.url !== 'string' || storyUrl(publisher, item.url) !== item.url) continue;
    allowed.set(noticeId(item.url, item.title), publisher.id);
  }
  return allowed;
}

function summarize(snapshot, events, closed) {
  const known = knownNotices(snapshot.items);
  const starts = [];
  const pending = new Map();
  for (const row of events) {
    const event = row.event;
    const id = event.id;
    const matched = typeof id === 'string' && known.has(id) && row.articleId === id;
    if (event.action === 'start') {
      const attempt = {
        id: matched ? id : null, publisher: matched ? known.get(id) : null,
        startedAt: timestamp(event.at), finishedAt: null, retry: null,
        outcome: closed ? 'interrupted' : 'unresolved', stage: 'unknown', code: 'unknown', kind: 'unknown', detail: null,
      };
      starts.push(attempt);
      if (matched) pending.set(id, attempt);
      continue;
    }
    const attempt = matched && pending.get(id);
    if (!attempt) continue;
    // A manual edit, discard or withdrawal ends the automatic attempt too.
    pending.delete(id);
    const published = event.action === 'auto publish';
    if (event.action !== 'draft' && !published) {
      attempt.outcome = 'interrupted';
      continue;
    }
    const diagnostic = event.diagnostic;
    const code = published ? 'published' : safeCode(diagnostic?.code);
    Object.assign(attempt, {
      finishedAt: timestamp(event.at), retry: typeof diagnostic?.retry === 'boolean' ? diagnostic.retry : null,
      outcome: published ? 'published' : 'draft', stage: published ? 'publication' : safeStage(diagnostic?.stage),
      ...(diagnostic?.next && { next: safeNext(diagnostic.next, code) }),
      code, kind: published ? 'published' : kindOf(code), detail: detailFor(code, diagnostic?.reason),
    });
  }
  const candidates = targets.map(([publisher, id]) => ({
    id, publisher, present: known.get(id) === publisher,
    started: starts.some(s => s.id === id) ? true : starts.some(s => !s.id) ? null : false,
  }));
  return { generatedAt: snapshot.generatedAt, status: closed ? 'closed' : 'latest', starts, candidates };
}

async function auditCycles(collection, timestamps = nightScans) {
  if (!Array.isArray(timestamps) || !timestamps.length || timestamps.length > 12 || !timestamps.every(timestamp)) {
    throw new Error('Expected 1–12 canonical UTC timestamps.');
  }
  // Pin all reads to one append-only revision. Ignore the string scheduler ID.
  const top = await collection.findOne({ _id: { $gt: 0 } }, { sort: { _id: -1 }, projection: { _id: 1 }, maxTimeMS: 3000 });
  const high = top?._id || 0;
  const reports = [];
  for (const generatedAt of timestamps) {
    const scan = await collection.findOne({ _id: { $gt: 0, $lte: high }, 'snapshot.generatedAt': generatedAt }, {
      projection: { _id: 1, 'snapshot.generatedAt': 1, 'snapshot.items.publisher': 1, 'snapshot.items.url': 1, 'snapshot.items.title': 1 },
      maxTimeMS: 3000,
    });
    if (!scan) {
      reports.push({ generatedAt, status: 'snapshot_missing', starts: null, candidates: null });
      continue;
    }
    const next = await collection.findOne({ _id: { $gt: scan._id, $lte: high }, snapshot: { $exists: true } },
      { sort: { _id: 1 }, projection: { _id: 1 }, maxTimeMS: 3000 });
    const events = await collection.find({
      _id: { $gt: scan._id, $lte: next ? next._id - 1 : high }, 'event.action': { $exists: true },
    }, { projection: { _id: 0, articleId: 1, 'event.id': 1, 'event.at': 1, 'event.action': 1,
      'event.diagnostic.next': 1, 'event.diagnostic.code': 1, 'event.diagnostic.stage': 1, 'event.diagnostic.reason': 1, 'event.diagnostic.retry': 1 },
      maxTimeMS: 3000 }).sort({ _id: 1 }).toArray();
    reports.push(summarize(scan.snapshot, events, Boolean(next)));
  }
  return reports;
}

async function main() {
  require('dotenv').config({ quiet: true });
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(process.env.DB_SERVER, { serverSelectionTimeoutMS: 8000, readPreference: 'primary' });
  try {
    await client.connect();
    const reports = await auditCycles(client.db().collection('TravelNews'));
    console.log(JSON.stringify(reports, null, 2));
    if (reports.some(r => r.status === 'snapshot_missing')) process.exitCode = 2;
  } finally { await client.close(); }
}
if (require.main === module) main().catch(() => {
  console.error('Unable to read Travel News history. Verify the database environment and read access.');
  process.exitCode = 1;
});
module.exports = { summarize, auditCycles, nightScans, safeCode, safeStage, kindOf };
