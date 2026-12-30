'use strict';

const { summarize } = require('./audit-cycles');
const { safeCode, safeStage, safeNext, kindOf } = require('./newsReason');
const { maxItems } = require('./newsCapacity');
const publishers = new Set(require('./newsPublishers.json').map(p => p.id));
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;

// A separate allowlist at both write and read boundaries. Never include a
// search query, source URL, internal ID, exception or a thumbnail fingerprint.
const photoFields = ['checked', 'attached', 'noMatch', 'changed', 'failed', 'deferred', 'duplicate',
  'reviewed', 'search', 'category', 'openverse', 'wikidata', 'commons', 'publisher', 'illustrated',
  'lookups', 'noSubject', 'duplicates', 'sourceMatches', 'unverified', 'indexErrors',
  'sourceErrors', 'assetErrors', 'imageAttempts', 'imageErrors', 'waiting'];
function photoTotals(raw) {
  if (!raw || typeof raw !== 'object' || !['complete', 'failed'].includes(raw.status)) return null;
  return { status: raw.status, ...Object.fromEntries(photoFields.map(k => [k, number(raw[k])])) };
}

// This trace records *selection* only. Starts and outcomes always come from the
// committed journal, even when a worker loses its lease or crashes mid-report.
function selectionTrace(snapshot) {
  const positions = new Map();
  const rows = snapshot.items.slice(0, maxItems).map(() => ({ code: 'not_observed', stage: 'selection' }));
  const put = (i, code, stage, editor = false) => {
    if (rows[i]) rows[i] = { code, stage, editor, eligible: code === 'ready' };
  };
  return {
    rows,
    link: (n, i) => positions.set(n.id, i),
    skip: (i, code) => put(i, code, 'preflight'),
    mark: (n, code, stage) => put(positions.get(n.id), code, stage),
    editor: n => put(positions.get(n.id), 'risk', 'preflight', true),
    stop(code) {
      for (const row of rows) {
        if (['not_observed', 'ready'].includes(row.code)) row.code = code;
      }
    },
  };
}

function intake(sources) {
  const totals = { received: 0, invalid: 0, irrelevant: 0, outsideWindow: 0, duplicates: 0,
    unchecked: 0, checked: 0, failures: 0, verified: 0 };
  const issues = [];
  for (const s of sources || []) {
    if (!publishers.has(s?.id)) continue;
    for (const key of Object.keys(totals)) totals[key] += number(s[key]);
    if (s.error || s.failures || s.unavailable || s.skipped || s.unchecked) issues.push({
      publisher: s.id, code: s.skipped ? 'cooldown' : s.httpStatus === 403 ? 'source_http_403' :
        s.unavailable ? 'feed_unavailable' : s.failures ? 'page_check' : s.error ? 'feed_invalid' : 'page_cap',
      failures: number(s.failures), unchecked: number(s.unchecked),
    });
  }
  if (sources?.some(s => s.unchecked === undefined && s.received)) totals.unchecked = null;
  return { ...totals, issues };
}

function rollup(scan, events, trace, closed) {
  const { snapshot } = scan;
  const { starts } = summarize(snapshot, events, closed);
  const groups = new Map();
  const selections = Array.isArray(trace?.rows) && trace.rows.length === snapshot.items.length ? trace.rows : null;
  const results = {
    generatedAt: new Date(snapshot.generatedAt).toISOString(),
    status: selections ? (trace.complete ? 'complete' : 'partial') : scan.flowVersion === 1 ?
      (closed ? 'interrupted' : 'pending') : 'legacy',
    covers: photoTotals(trace?.covers),
    intake: intake(snapshot.sources), found: snapshot.items.length,
    eligible: selections ? 0 : null, rejected: selections ? 0 : null, deferred: selections ? 0 : null,
    started: starts.length, drafts: 0, published: 0, unresolved: 0, technical: 0, editorial: 0,
  };
  function add(source, result, stage, code, next, detail = null) {
    const publisher = publishers.has(source) ? source : 'unknown';
    code = safeCode(code);
    const kind = kindOf(code);
    const group = { publisher, result, stage: safeStage(stage), code, next: safeNext(next, code), detail };
    if (kind === 'editorial' || kind === 'technical') results[kind]++;
    const key = JSON.stringify(group);
    if (!groups.has(key)) groups.set(key, { ...group, kind: kind === 'unknown' ? 'other' : kind, count: 0 });
    groups.get(key).count++;
  }
  const started = new Set();
  for (const start of starts) {
    if (start.id) started.add(start.id);
    if (start.outcome === 'published') results.published++;
    else if (start.outcome === 'draft') results.drafts++;
    else results.unresolved++;
    const pending = start.outcome === 'unresolved' && !selections && !closed;
    add(start.publisher, start.outcome, start.stage, start.code,
      pending ? 'wait_for_result' : start.next, start.detail);
  }
  if (selections) {
    const { noticeId } = require('./desk');
    const matched = new Set();
    for (const [index, item] of snapshot.items.entries()) {
      const row = selections[index];
      const id = typeof item?.url === 'string' && typeof item.title === 'string' && noticeId(item.url, item.title);
      if (started.has(id) && !matched.has(id)) { matched.add(id); results.eligible++; continue; }
      if (row?.eligible === true) { results.eligible++; results.deferred++; }
      else results.rejected++;
      const code = row?.code === 'ready' ? 'job_changed' : row?.code;
      if (row?.editor === true) results.drafts++;
      add(item?.publisher, row?.editor ? 'editor_card' : row?.eligible ? 'deferred' : 'excluded', row?.stage, code);
    }
    if (matched.size !== starts.length || results.unresolved || selections.some(r => r.code === 'not_observed')) {
      results.status = 'partial';
    }
  }
  return { ...results, reasons: [...groups.values()] };
}

async function diagnostics(collection, top) {
  const high = top?._id || 0;
  const scans = await collection.find({ _id: { $gt: 0, $lte: high }, snapshot: { $exists: true } }, {
    projection: { flowVersion: 1, 'snapshot.generatedAt': 1, 'snapshot.sources': 1,
      'snapshot.items.publisher': 1, 'snapshot.items.title': 1, 'snapshot.items.url': 1 }, maxTimeMS: 3500,
  }).sort({ _id: -1 }).limit(12).toArray();
  if (!scans.length) return { version: 1, cycles: [] };
  const [events, traces] = await Promise.all([
    collection.find({ _id: { $gt: scans.at(-1)._id, $lte: high }, 'event.action': { $exists: true } }, {
      projection: { articleId: 1, 'event.id': 1, 'event.at': 1, 'event.action': 1,
        'event.diagnostic.code': 1, 'event.diagnostic.stage': 1, 'event.diagnostic.next': 1,
        'event.diagnostic.reason': 1 }, maxTimeMS: 3500,
    }).sort({ _id: 1 }).toArray(),
    collection.find({ _id: { $in: scans.map(s => 'flow:' + s.snapshot.generatedAt) } },
      { projection: { complete: 1, rows: 1, covers: 1 }, maxTimeMS: 3500 }).toArray(),
  ]);
  const cycles = scans.map((s, i) => rollup(s,
    events.filter(e => e._id > s._id && e._id < (i ? scans[i - 1]._id : high + 1)),
    traces.find(t => t._id === 'flow:' + s.snapshot.generatedAt), !!i));
  return { version: 1, cycles };
}
module.exports = { diagnostics, selectionTrace, photoTotals };
