'use strict';

const { eastern } = require('./newsRules.js');
const { usageReport } = require('./newsUsage.js');

// A journal in one isolated collection. Each edit is ONE insert, including
// its resulting article version and desk settings. The numeric _id
// is also the compare-and-swap revision. This works on a standalone MongoDB.
// No destructive replacement, multi-document transactions or filesystem lock.
class DeskError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function createStore(db) {
  const collection = db.collection('TravelNews', { readPreference: 'primary', writeConcern: { w: 'majority' } });
  const head = () => collection.findOne({ _id: { $gt: 0 } }, {
    sort: { _id: -1 }, projection: { _id: 1, settings: 1 },
  });
  async function append(revision, settings, fields) {
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid revision');
    try {
      await collection.insertOne({ _id: revision + 1, settings, ...fields });
    } catch (err) {
      if (err.code === 11000) throw new DeskError('The desk has changed. Refresh and review the latest version.', 409);
      throw err;
    }
  }
  async function latest(revision, publicOnly) {
    // Pick the latest version *before* checking status. An old publication
    // must not survive a withdrawal, edit, or deletion in any public read.
    const rows = await collection.aggregate([
      { $match: { _id: { $gt: 0, $lte: revision }, articleId: { $exists: true } } },
      { $sort: { _id: -1 } },
      { $group: { _id: '$articleId', record: { $first: '$item' }, revision: { $first: '$_id' } } },
      { $match: publicOnly ? { 'record.status': 'published' } : { record: { $ne: null } } },
      { $sort: { revision: -1 } },
      { $replaceRoot: { newRoot: '$record' } },
    ], { allowDiskUse: true }).toArray();
    return rows;
  }
  async function snapshot(revision) {
    const row = await collection.findOne({ _id: { $gt: 0, $lte: revision }, snapshot: { $exists: true } },
      { sort: { _id: -1 }, projection: { snapshot: 1 } });
    return row?.snapshot || null;
  }
  // Count at the revision we are about to append to. A competing insert
  // fails the CAS, forcing a new count before publication can be committed.
  // 'start', 'draft', manual 'publish' and old settings.budget are unrelated.
  async function publicationCounts(revision, day) {
    const through = { $gt: 0, $lte: revision };
    const scan = await collection.findOne({ _id: through, snapshot: { $exists: true } },
      { sort: { _id: -1 }, projection: { _id: 1 } });
    if (!scan) throw new DeskError('No saved source scan.', 409);
    const sum = cond => ({ $sum: { $cond: [cond, 1, 0] } });
    const [counts] = await collection.aggregate([
      { $match: { _id: through, 'event.action': 'auto publish' } },
      { $project: { day: { $dateToString: { date: { $toDate: '$event.at' },
        format: '%Y-%m-%d', timezone: eastern.resolvedOptions().timeZone } } } },
      { $group: { _id: null,
        cycle: sum({ $gt: ['$_id', scan._id] }),
        day: sum({ $eq: ['$day', day] }),
        month: sum({ $eq: [{ $substrBytes: ['$day', 0, 7] }, day.slice(0, 7)] }),
      } },
      { $project: { _id: 0 } },
    ]).toArray();
    return counts || { cycle: 0, day: 0, month: 0 };
  }
  // The legacy hold reason alone is not proof of machine ownership. Require
  // an uninterrupted pair of worker versions in the same editorial mode.
  async function automatedHold(id, state) {
    const [held, started] = await collection.find({
      _id: { $gt: 0, $lte: state.revision }, articleId: id,
    }, { projection: { 'event.action': 1, 'item.attempt': 1,
      'settings.modeRevision': 1, 'settings.mode': 1 } }).sort({ _id: -1 }).limit(2).toArray();
    return held?.event?.action === 'draft' && started?.event?.action === 'start' &&
      typeof started.item?.attempt === 'string' && [held, started].every(row =>
        row.settings?.mode === state.mode && row.settings.modeRevision === state.modeRevision);
  }
  function settingsOf(state) {
    const { mode, modeRevision = 0, budget = null, dismissed = [] } = state;
    return { mode, modeRevision, budget, dismissed };
  }
  async function read(publicOnly = false) {
    const top = await head();
    const revision = top?._id || 0;
    if (top && (!Number.isSafeInteger(revision) || !['manual', 'draft', 'auto'].includes(top.settings?.mode))) {
      throw new Error('Unknown news schema');
    }
    const [items, feed, events] = await Promise.all([
      latest(revision, publicOnly), snapshot(revision),
      publicOnly ? [] : collection.find({ _id: { $gt: 0, $lte: revision }, event: { $exists: true } },
        { projection: { event: 1 } }).sort({ _id: -1 }).limit(100).toArray(),
    ]);
    return { mode: 'manual', ...top?.settings, revision, items, snapshot: feed, events: events.map(row => row.event) };
  }
  async function change(operation) {
    const state = await read();
    const event = await operation(state);
    if (!event) return;
    const fields = { event };
    if (event.id) {
      fields.articleId = event.id;
      fields.item = state.items.find(item => item.id === event.id) || null;
      if (!fields.item && event.action !== 'discard') throw new Error('Missing news record');
    }
    await append(state.revision, settingsOf(state), fields);
  }
  async function saveSnapshot(next, limits, flowVersion) {
    const top = await head();
    const revision = top?._id || 0;
    const previous = await snapshot(revision);
    if (previous && previous.generatedAt >= next.generatedAt) throw new DeskError('Outdated source refresh.', 409);
    const fields = { snapshot: next };
    if (flowVersion === 1) fields.flowVersion = 1;
    if (limits !== undefined) {
      fields.scanLimits = limits;
      fields.quotaMetric = 'autoPublished';
    }
    await append(revision, top?.settings || settingsOf({ mode: 'manual' }), fields);
  }
  // Durable single scheduler across PM2 restarts. The lease expires after a
  // crash. An interrupted job is held for review without using a publication.
  async function claim(owner, now, ttl) {
    // Cheap idle check. Only the conditional update below can grant a lease.
    if (await collection.findOne({ _id: 'scheduler', until: { $gt: now } }, { projection: { _id: 1 } })) return false;
    try {
      const result = await collection.updateOne({ _id: 'scheduler', until: { $lte: now } },
        { $set: { owner, until: new Date(+now + ttl) } }, { upsert: true });
      return Boolean(result.matchedCount || result.upsertedCount);
    } catch (err) {
      if (err.code === 11000) return false;
      throw err;
    }
  }
  async function renew(owner, now, ttl, done = false) {
    const result = await collection.updateOne({ _id: 'scheduler', owner, until: { $gt: now } },
      { $set: { until: new Date(+now + ttl), owner: done ? null : owner } });
    if (!result.matchedCount) throw new Error('Scheduler lease expired');
  }
  // A full outage must retain the last good public snapshot but still remember 403s.
  async function readCooldowns(owner) {
    const doc = await collection.findOne({ _id: 'scheduler', owner }, { projection: { cooldowns: 1 } });
    if (!doc) throw new Error('Scheduler lease expired');
    return doc.cooldowns || [];
  }
  async function saveCooldowns(owner, now, cooldowns) {
    const result = await collection.updateOne({ _id: 'scheduler', owner, until: { $gt: now } },
      { $set: { cooldowns } });
    if (!result.matchedCount) throw new Error('Scheduler lease expired');
  }
  // String IDs like the scheduler do not advance editorial revisions, change
  // quotas or enter the stories collection projection. Write once per scan.
  async function saveSelection(generatedAt, rows, complete) {
    await collection.insertOne({ _id: 'flow:' + generatedAt, rows, complete });
  }
  async function saveCovers(generatedAt, report) {
    const covers = require('./newsDiagnostics').photoTotals(report);
    if (covers) await collection.updateOne({ _id: 'flow:' + generatedAt }, { $set: { covers } });
  }
  const diagnostics = top => require('./newsDiagnostics').diagnostics(collection, top);
  const usage = (top, day) => usageReport(collection, top, day);
  return { read, change, saveSnapshot, saveSelection, saveCovers, diagnostics, claim, renew, append, head, publicationCounts, automatedHold, readCooldowns, saveCooldowns, usage };
}
module.exports = { DeskError, createStore };
