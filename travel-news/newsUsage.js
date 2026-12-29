'use strict';

const { eastern } = require('./newsRules');
const { limitsForDay } = require('./newsCapacity');
const timeZone = eastern.resolvedOptions().timeZone;
const metric = 'autoPublished';

function previousDay(day) {
  // Arithmetic on ISO calendar labels, never subtract 24h from a local instant.
  return new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10);
}

function quota(counts, limit) {
  return { ...counts, limit, remaining: limit === null ? null : Math.max(0, limit - counts.used) };
}

function validLimits(limits) {
  const expected = limitsForDay(limits?.dailyLimit);
  return expected && limits.monthlyLimit === expected.monthlyLimit && limits.perScan === expected.perScan;
}

// Read one append-only revision. Attribute each event to its NY calendar day
// and the immediately preceding snapshot, even for cycles crossing midnight.
async function usageReport(collection, top, today) {
  const through = { $gt: 0, $lte: top?._id || 0 };
  const scans = await collection.find({ _id: through, snapshot: { $exists: true } }, {
    projection: { 'snapshot.generatedAt': 1, scanLimits: 1, quotaMetric: 1 }, maxTimeMS: 2500,
  }).sort({ _id: -1 }).limit(12).toArray();
  const cycle = scans.length ? { $switch: {
    branches: scans.map(row => ({ case: { $gt: ['$_id', row._id] }, then: row._id })),
    default: 0,
  } } : { $literal: 0 };
  // Use the full journal, including earlier releases. Count only committed
  // automatic publications. A subsequent withdrawal cannot refund a slot.
  // Starts are separate diagnostics, independent of calls to the model.
  const rows = await collection.aggregate([
    { $match: { _id: through, 'event.action': { $in: ['start', 'auto publish'] } } },
    { $group: {
      _id: {
        day: { $dateToString: { date: { $toDate: '$event.at' }, format: '%Y-%m-%d', timezone: timeZone } },
        cycle,
      },
      used: { $sum: { $cond: [{ $eq: ['$event.action', 'auto publish'] }, 1, 0] } },
      attempts: { $sum: { $cond: [{ $eq: ['$event.action', 'start'] }, 1, 0] } },
    } },
  ], { maxTimeMS: 2500 }).toArray();

  const counts = new Map();
  const total = key => counts.get(key) || { used: 0, attempts: 0 };
  for (const { _id, used, attempts } of rows) {
    if (!_id.day) throw new Error('Missing quota event date');
    // Dates/months are strings and cycle revisions are numbers.
    for (const key of [_id.day, _id.day.slice(0, 7), _id.cycle]) {
      const prev = total(key);
      counts.set(key, { used: prev.used + used, attempts: prev.attempts + attempts });
    }
  }
  const past = period => ({ period, ...total(period) });
  const month = today.slice(0, 7);
  // Don't apply an older worker's attempt-based limits to publications.
  const marked = scans[0]?.quotaMetric === metric;
  const limits = marked && scans[0].scanLimits;
  const valid = validLimits(limits);
  const status = !marked ? 'pending' : valid ? 'ready' : 'invalid';
  return {
    version: 2, metric, timeZone, status,
    day: { period: today, ...quota(total(today), valid ? limits.dailyLimit : null) },
    month: { period: month, ...quota(total(month), valid ? limits.monthlyLimit : null) },
    previousDay: past(previousDay(today)),
    previousMonth: past(previousDay(month + '-01').slice(0, 7)),
    cycles: scans.filter(row => row.quotaMetric === metric).map(row => {
      const generatedAt = new Date(row.snapshot.generatedAt).toISOString();
      const limit = validLimits(row.scanLimits) ? row.scanLimits.perScan : null;
      return { generatedAt, ...quota(total(row._id), limit) };
    }),
  };
}

module.exports = { usageReport };
