'use strict';

// Keep the site limit in sync. A publisher can contribute at most five verified notices.
const maxPerSource = 5;
const maxItems = require('./newsPublishers.json').length * maxPerSource;

function limitsForDay(dailyLimit) {
  if (!Number.isSafeInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 50) return null;
  return { dailyLimit, monthlyLimit: 1500, perScan: Math.ceil(dailyLimit / 4) };
}

// Never raise an unset installation's limit automatically.
function workerLimits() {
  const raw = process.env.TRAVEL_NEWS_DAILY_LIMIT ?? '5';
  return /^[1-9]\d?$/.test(raw) ? limitsForDay(Number(raw)) : null;
}

function generationLimits() {
  const limits = workerLimits();
  if (!limits) throw new Error('TRAVEL_NEWS_DAILY_LIMIT must be from 1 to 50');
  return limits;
}

module.exports = { maxPerSource, maxItems, generationLimits, limitsForDay, workerLimits };
