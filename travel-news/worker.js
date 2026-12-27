'use strict';

const { randomUUID } = require('node:crypto');
const { createStore } = require('./store');
const { collect } = require('./collect-travel-news.cjs');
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
  await store.saveSnapshot(result);
  return result;
}

async function tick(store, { run = collect, writer = writeDraft, clock = () => new Date(), stopping = () => false } = {}) {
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
    const result = await refresh(store, run, ensure);
    console.info('Travel News scan', result.generatedAt, result.items.length, 'notices');
    await runDesk(writer, store, clock, ensure);
    if (!result.sources.some(s => s.error)) delay = 6 * hour;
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
    try { await tick(store, { stopping: () => stopping }); }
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
