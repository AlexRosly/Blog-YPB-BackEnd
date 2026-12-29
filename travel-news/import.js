'use strict';

// One-time, offline import. Read a frozen backup. Keep URL IDs, first
// publication dates, editorial history and the day budget. Never resume auto.
const fs = require('node:fs/promises');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { createStore } = require('./store');
const { expiry, publicEntry, validNotice, validateCopy } = require('./desk');
const { eastern, identity, timely, storyUrl } = require('./newsRules');
const publishers = require('./newsPublishers.json');
const { maxItems } = require('./newsCapacity');

function check(ok) {
  if (!ok) throw new Error('Legacy data did not pass validation');
}
const text = (s, n) => typeof s === 'string' && s.length <= n;
const timestamp = s => text(s, 40) && Number.isFinite(Date.parse(s));
const date = d => text(d, 10) && timely({ date: d, title: '' }, d);
const validId = id => text(id, 75) && /^[a-z0-9-]{1,64}-[a-f0-9]{10}$/.test(id);

function snapshotData(snapshot) {
  check(snapshot.version === 1 && timestamp(snapshot.generatedAt) && Array.isArray(snapshot.sources) &&
    snapshot.sources.length <= publishers.length && Array.isArray(snapshot.items) && snapshot.items.length <= maxItems);
  const sources = snapshot.sources.map(({ id, failures, unavailable, error }) => {
    check(publishers.some(p => p.id === id));
    return { id, failures: Number.isSafeInteger(failures) ? failures : 0, unavailable: !!unavailable, error: !!error };
  });
  const items = snapshot.items.map(({ publisher, url, category, title, date: issued, checkedAt }) => {
    const source = publishers.find(p => p.id === publisher);
    check(source && text(url, 600) && storyUrl(source, url) === url && text(category, 50) && text(title, 240) &&
      date(issued) && timestamp(checkedAt) && checkedAt <= snapshot.generatedAt);
    return { publisher, url, category, title, date: issued, checkedAt };
  });
  return { version: 1, generatedAt: snapshot.generatedAt, items, sources };
}

function plan(state, snapshot, now = new Date()) {
  const records = [];
  const settings = { mode: 'manual', modeRevision: 0, budget: null, dismissed: [] };
  if (state) {
    check(state.version === 1 && ['manual', 'draft', 'auto'].includes(state.mode) &&
      Number.isSafeInteger(state.revision) && state.revision >= 0 &&
      Array.isArray(state.items) && Array.isArray(state.events) && state.events.length <= 100);
    if (state.budget) {
      const { date: day, count } = state.budget;
      check(date(day) && Number.isInteger(count) && count >= 0 && count <= 5);
      settings.budget = { date: day, count };
    }
    settings.dismissed = (state.dismissed || []).map(({ id, date: day }) => {
      check(validId(id) && date(day));
      return { id, date: day };
    });
    const ids = new Set();
    const seen = new Set();
    for (const old of [...state.items].reverse()) {
      const { id, status, reason, updatedAt, through, aiDrafted, autoPublished, published } = old;
      const { title, href, date: day, category, publisher, publisherId, checkedAt } = old.notice;
      const notice = { id, title, href, date: day, category, publisher, publisherId, checkedAt };
      check(validId(id) && !ids.has(id) && old.notice.id === id && validNotice(notice) && timestamp(checkedAt) &&
        through === expiry(notice) && ['draft', 'published', 'withdrawn'].includes(status) && timestamp(updatedAt) &&
        typeof aiDrafted === 'boolean' && typeof autoPublished === 'boolean' && text(reason, 500));
      const keys = identity(href, title);
      check(!keys.some(key => seen.has(key)));
      keys.forEach(key => seen.add(key));
      ids.add(id);
      const item = { id, notice, status, updatedAt, through, aiDrafted, autoPublished,
        reason, copy: old.copy === null ? null : validateCopy(old.copy) };
      if (published !== undefined) {
        check(date(published) && published >= day && published <= through && published <= eastern.format(now));
        item.published = published;
      }
      if (status === 'published') check(publicEntry(item, eastern.format(now)));
      records.push({ articleId: id, item });
    }
    for (const { id, action, at } of [...state.events].reverse()) {
      check(timestamp(at) && text(action, 60) && (!id || validId(id)));
      records.push({ event: { action, at, ...(id && { id }) } });
    }
    records.push({ legacyRevision: state.revision });
  }
  if (snapshot) records.push({ snapshot: snapshotData(snapshot) });
  check(records.length);
  return records.map((fields, i) => ({ _id: i + 1, settings, ...fields }));
}

async function importData(db, records, apply = false) {
  const target = db.collection('TravelNews');
  // An interrupted import can resume only from the identical prefix.
  const existing = await target.countDocuments();
  if (existing > records.length) throw new Error('Destination already in use');
  for (let i = 0; i < existing; i++) {
    const row = await target.findOne({ _id: i + 1 });
    if (!isDeepStrictEqual(row, records[i])) throw new Error('Destination differs from backup');
  }
  if (apply && existing < records.length) {
    await target.insertMany(records.slice(existing), { ordered: true, writeConcern: { w: 'majority' } });
  }
  return { existing, total: records.length };
}

async function optional(file) {
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    check(data && typeof data === 'object');
    return data;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function main() {
  require('dotenv').config();
  const [directory, action = '--check'] = process.argv.slice(2);
  if (!directory || !['--check', '--apply'].includes(action) || process.env.TRAVEL_NEWS_WORKER_ENABLED === 'true') {
    throw new Error('Use a frozen source directory with the worker disabled.');
  }
  const state = await optional(path.join(directory, 'desk.json'));
  const snapshot = await optional(path.join(directory, 'verified.json'));
  const records = plan(state, snapshot);
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(process.env.DB_SERVER, { serverSelectionTimeoutMS: 8000 });
  try {
    await client.connect();
    const db = client.db();
    const result = await importData(db, records, action === '--apply');
    const count = state?.items.length || 0;
    const published = (state?.items || []).filter(i => i.status === 'published').length;
    if (action === '--apply') {
      const current = await createStore(db).read();
      check(current.mode === 'manual' && current.items.length === count &&
        current.items.filter(i => i.status === 'published').length === published);
    }
    console.log(action, { ...result, count, published, notices: snapshot?.items.length || 0 });
  } finally { await client.close(); }
}
if (require.main === module) main().catch(() => {
  console.error('Import stopped. Verify the frozen backup, worker flag, DB_SERVER and empty or matching destination.');
  process.exitCode = 1;
});
module.exports = { plan, importData };
