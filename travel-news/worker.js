'use strict';

const { randomUUID } = require('node:crypto');
const { createStore } = require('./store');
const { collect } = require('./collect-travel-news.cjs');
const { generationLimits, workerLimits } = require('./newsCapacity');
const { runDesk } = require('./desk');
const { writeDraft } = require('./draft-travel-news.cjs');
const minute = 60_000;
const hour = 60 * minute;

async function refresh(store, run = collect, ensureLease = async () => {}) {
  const previous = (await store.read(true)).snapshot?.items || [];
  const result = await run({ previous });
  if (!result.sources.length || result.sources.every(s => s.error)) {
    throw new Error('No source completed verification');
  }
  await ensureLease();
  // Only this process knows its effective PM2 settings. Preserve the public
  // feed even if the configured limit is invalid (runDesk still fails closed).
  await store.saveSnapshot(result, workerLimits(), 1);
  return result;
}

// Optional background is fetched only by the scheduled server worker.
function editorialWriter(item, options) {
  const context = process.env.TRAVEL_NEWS_CONTEXT_ENABLED === 'false' ? undefined :
    require('./newsContext').collectContext;
  return writeDraft(item, { ...options, context });
}

async function tick(store, { run = collect, writer = editorialWriter, photos, clock = () => new Date(), stopping = () => false } = {}) {
  const owner = randomUUID();
  const ttl = 15 * minute;
  if (!await store.claim(owner, clock(), ttl)) return false;
  const ensure = async () => {
    if (stopping()) throw new Error('Worker stopping');
    await store.renew(owner, clock(), ttl);
    if (stopping()) throw new Error('Worker stopping');
  };
  let delay = hour;
  try {
    // The API can still serve verified notices if the writer subsequently fails.
    let blocked = [];
    const result = await refresh(store, async ({ previous }) => {
      const cooldowns = await store.readCooldowns(owner);
      const scan = await run({ previous, now: clock(), cooldowns });
      blocked = scan.sources.filter(s => s.httpStatus === 403 && s.retryAt)
        .map(({ id, stage, retryAt }) => ({ id, stage, retryAt }));
      if (blocked.length || cooldowns.length) {
        await ensure();
        await store.saveCooldowns(owner, clock(), blocked);
        for (const s of scan.sources.filter(s => s.httpStatus === 403 && !s.skipped)) {
          console.warn('Travel News HTTP 403', s.id, s.stage, 'retry from', s.retryAt);
        }
        for (const old of cooldowns) {
          if (scan.sources.some(s => s.id === old.id && !s.error && !s.failures)) {
            console.info('Travel News source scan OK after pause', old.id);
          }
        }
      }
      return scan;
    }, ensure);
    console.info('Travel News scan', result.generatedAt, result.items.length, 'notices');
    const trace = require('./newsDiagnostics').selectionTrace(result);
    let complete = false;
    try {
      await runDesk(writer, store, clock, ensure, async id => {
        // The article may become inaccessible between collection and the writer's recheck.
        await ensure();
        const retryAt = new Date(+clock() + 24 * hour).toISOString();
        blocked.push({ id, stage: 'page', retryAt });
        await store.saveCooldowns(owner, clock(), blocked);
        console.warn('Travel News HTTP 403', id, 'recheck', 'retry from', retryAt);
      }, trace);
      complete = true;
    } finally {
      // A telemetry problem must never run the paid workflow twice.
      try { await store.saveSelection(result.generatedAt, trace.rows, complete); }
      catch { console.warn('Travel News selection diagnostics unavailable', result.generatedAt); }
    }
    // Only a failed cycle needs an hourly recovery attempt. A partial outage is isolated.
    delay = 6 * hour;
    // Publish first. A photo outage cannot turn a successful collection into
    // a failed cycle, trigger a second writing pass, or hide an article.
    if (photos && !stopping()) {
      let totals = { status: 'failed' };
      try {
        await ensure();
        const report = await photos({ ensure, clock, blocked: blocked.map(entry => entry.id) });
        totals = { ...report, status: 'complete' };
        if (report.checked) console.info('Travel News photos', report);
      } catch { console.warn('Travel News photos deferred. News publication is unaffected.'); }
      try { await store.saveCovers(result.generatedAt, totals); }
      catch { console.warn('Travel News cover diagnostics unavailable.'); }
    }
    return true;
  } finally {
    await store.renew(owner, clock(), delay, true);
  }
}

async function main() {
  require('dotenv').config();
  if (process.env.TRAVEL_NEWS_ENABLED !== 'true' || process.env.TRAVEL_NEWS_WORKER_ENABLED !== 'true') {
    throw new Error('Travel News worker disabled');
  }
  if (!/^[\x21-\x7e]{32,}$/.test(process.env.TRAVEL_NEWS_GATEWAY_SECRET || '')) {
    throw new Error('Gateway not configured');
  }
  // Report the effective PM2/dotenv setting without printing any other configuration.
  try {
    const { dailyLimit, monthlyLimit, perScan } = generationLimits();
    console.info('Travel News limits', 'daily=' + dailyLimit, 'monthly=' + monthlyLimit, 'perScan=' + perScan);
  } catch {
    console.warn('Invalid TRAVEL_NEWS_DAILY_LIMIT. Generation is blocked.');
  }
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(process.env.DB_SERVER, { serverSelectionTimeoutMS: 8000 });
  await client.connect();
  const store = createStore(client.db());
  let stopping = false;
  let timer;
  const stop = () => {
    stopping = true;
    if (timer) {
      clearTimeout(timer);
      client.close().catch(() => { process.exitCode = 1; });
    }
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const cycle = async () => {
    timer = undefined;
    const photos = process.env.TRAVEL_NEWS_PHOTOS_ENABLED === 'false' ? undefined :
      options => require('./newsPhotos').enrichPublished(client.db(), { ...options, generate: true });
    try { await tick(store, { stopping: () => stopping, photos }); }
    catch { console.error('Travel News update incomplete. Check sources, database and configuration.'); }
    if (stopping) await client.close();
    else timer = setTimeout(cycle, minute);
  };
  await cycle();
}
if (require.main === module) main().catch(() => {
  console.error('Cannot start Travel News. Check database, flags and gateway configuration.');
  process.exitCode = 1;
});
module.exports = { refresh, tick };
