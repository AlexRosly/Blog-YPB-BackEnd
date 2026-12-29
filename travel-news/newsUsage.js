'use strict';

const { eastern } = require('./newsRules');
const { limitsForDay } = require('./newsCapacity');
const timeZone = eastern.resolvedOptions().timeZone;

function previousDay(day) {
  // Arithmetic on ISO calendar labels, never subtract 24h from a local instant.
  return new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10);
}

function quota(used, limit) {
  return { used, limit, remaining: limit === null ? null : Math.max(0, limit - used) };
}

function validLimits(limits) {
  const expected = limitsForDay(limits?.dailyLimit);
  return expected && limits.monthlyLimit === expected.monthlyLimit && limits.perScan === expected.perScan;
}

// Read the same append-only revision for all counters. Each successful worker
// cycle starts with one snapshot. A reservation belongs to the latest snapshot
// preceding its insert, even if the cycle crosses midnight or is interrupted.
async function usageReport(collection, top, today) {
  const through = { $gt: 0, $lte: top?._id || 0 };
  const scans = await collection.find({ _id: through, snapshot: { $exists: true } }, {
    projection: { 'snapshot.generatedAt': 1, scanLimits: 1 }, maxTimeMS: 2500,
  }).sort({ _id: -1 }).limit(12).toArray();
  const cycle = scans.length ? { $switch: {
    branches: scans.map(row => ({ case: { $gt: ['$_id', row._id] }, then: row._id })),
    default: 0,
  } } : { $literal: 0 };
  // Match the worker's monthly gate. Never count publications, finalizations
  // or just the last 100 admin events. MongoDB returns only grouped totals.
  const rows = await collection.aggregate([
    { $match: { _id: through, 'event.action': 'start' } },
    { $group: { _id: {
      day: { $dateToString: { date: { $toDate: '$event.at' }, format: '%Y-%m-%d', timezone: timeZone } },
      cycle,
    }, used: { $sum: 1 } } },
  ], { maxTimeMS: 2500 }).toArray();

  const periods = new Map();
  const counts = new Map();
  for (const { _id, used } of rows) {
    if (!_id.day) throw new Error('Missing reservation date');
    for (const period of [_id.day, _id.day.slice(0, 7)]) {
      periods.set(period, (periods.get(period) || 0) + used);
    }
    counts.set(_id.cycle, (counts.get(_id.cycle) || 0) + used);
  }
  const total = period => ({ period, used: periods.get(period) || 0 });
  const month = today.slice(0, 7);
  const limits = scans[0]?.scanLimits;
  const valid = validLimits(limits);
  const budget = top?.settings?.budget;
  const dayUsed = total(today).used;
  const consistent = dayUsed === (budget?.date === today ? budget.count : 0);
  const status = limits === undefined ? 'pending' : !valid ? 'invalid' : !consistent ? 'inconsistent' : 'ready';
  const day = quota(dayUsed, valid ? limits.dailyLimit : null);
  // A legacy imported daily budget can include events absent from the journal.
  // Never promise slots if these two independent sources disagree.
  if (!consistent) day.remaining = null;
  return {
    version: 1, timeZone, status,
    day: { period: today, ...day },
    month: { period: month, ...quota(total(month).used, valid ? limits.monthlyLimit : null) },
    previousDay: total(previousDay(today)),
    previousMonth: total(previousDay(month + '-01').slice(0, 7)),
    cycles: scans.filter(row => row.scanLimits !== undefined).map(row => {
      const generatedAt = new Date(row.snapshot.generatedAt).toISOString();
      const limit = validLimits(row.scanLimits) ? row.scanLimits.perScan : null;
      return { generatedAt, ...quota(counts.get(row._id) || 0, limit) };
    }),
  };
}

module.exports = { usageReport };
