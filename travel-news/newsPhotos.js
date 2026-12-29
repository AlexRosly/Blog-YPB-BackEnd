'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { createStore, DeskError } = require('./store');
const { publicEntry } = require('./desk');
const { eastern } = require('./newsRules');
const { selectPhoto } = require('./newsPhotoSelect');
const { checkedPhoto } = require('./newsPhotoRules');
const { saveAsset } = require('./newsPhotoAssets');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hour = 3600000;
const fingerprint = row => digest([row.notice, row.copy, row.published, row.updatedAt]);
const eligible = (row, today) => {
  if (!row || row.status !== 'published' || row.photo || row.notice?.category === 'Travel Alerts') return false;
  try { return !!publicEntry(row, today); } catch { return false; }
};

// Retry only the journal insert on an unrelated concurrent edit. Never re-use
// a photo selection after the article changed, or turn a withdrawal into a post.
async function attach(store, row, selected, clock, ensure) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await ensure();
    let changed = false;
    try {
      await store.change(async state => {
        const current = state.items.find(i => i.id === row.id);
        const now = clock();
        if (!eligible(current, eastern.format(now)) || fingerprint(current) !== fingerprint(row)) return;
        current.photo = selected.photo;
        current.photoEvidence = { ...selected.evidence, attachedAt: now.toISOString() };
        changed = true;
        return { at: now.toISOString(), id: current.id, action: 'photo attached' };
      });
      return changed;
    } catch (error) {
      if (!(error instanceof DeskError && error.status === 409) || attempt === 2) throw error;
    }
  }
}

// Separate, bounded queue for already-public articles. Claims are keyed to the
// current article version and expire after a crash. Do not alter article state
// or fill the editorial journal with unsuccessful searches.
async function enrichPublished(db, {
  select = selectPhoto, fetcher = fetch, ensure = async () => {}, clock = () => new Date(),
  limit = 18, timeout = 180000, blocked = [],
} = {}) {
  const store = createStore(db);
  const jobs = db.collection('TravelNewsPhotoJobs');
  const { items, snapshot } = await store.read(true);
  const start = clock();
  const today = eastern.format(start);
  const stats = { checked: 0, attached: 0, noMatch: 0, failed: 0, changed: 0 };
  const due = items.filter(row => eligible(row, today));
  if (!due.length) return stats;
  const denied = new Set([...blocked, ...(snapshot?.sources || []).filter(s => s.unavailable ||
    s.skipped || s.httpStatus === 403).map(s => s.id)]);
  const waiting = await jobs.find({ next: { $gt: start } }, { projection: { _id: 1, version: 1 } }).toArray();
  const skip = new Map(waiting.map(j => [j._id, j.version]));
  // Make room for older stories even on days with many new arrivals.
  const ordered = due.filter(i => skip.get(i.id) !== fingerprint(i))
    .sort((a, b) => b.published.localeCompare(a.published));
  for (const row of ordered) {
    if (stats.checked >= limit || +clock() - +start >= timeout) break;
    await ensure();
    const now = clock();
    const version = fingerprint(row);
    const owner = randomUUID();
    let job;
    try {
      job = await jobs.findOneAndUpdate({
        _id: row.id, $or: [{ next: { $lte: now } }, { version: { $ne: version } }],
      }, { $set: { version, owner, next: new Date(+now + hour), checkedAt: now, state: 'working' } },
      { upsert: true, returnDocument: 'before', includeResultMetadata: false });
    } catch (err) {
      if (err.code === 11000) continue;
      throw err;
    }
    stats.checked++;
    const attempts = (job?.version === version ? job.attempts || 0 : 0) + 1;
    let result = 'noMatch';
    try {
      const picked = await select(row, { fetcher, skipPublisher: denied.has(row.notice.publisherId),
        onDenied: id => denied.add(id) });
      if (picked) {
        const valid = checkedPhoto(picked.photo, row.notice);
        if (!valid || valid.src !== '/travel-news/photos/' + picked.asset.id + '.webp' ||
          !/^[a-f0-9]{64}$/.test(picked.evidence?.sha256)) throw new Error('Invalid photo provenance');
        await ensure();
        await saveAsset(db, picked.asset);
        result = await attach(store, row, { ...picked, photo: valid }, clock, ensure) ? 'attached' : 'changed';
      }
    } catch { result = 'failed'; }
    stats[result]++;
    const wait = result === 'failed' && attempts === 1 ? 6 : attempts <= 2 ? 24 : 168;
    // Older misses remain eligible for later corrections without displacing
    // current news in every scan. Never store remote error text or credentials.
    await jobs.updateOne({ _id: row.id, owner }, { $set: { attempts, state: result,
      next: new Date(+clock() + wait * hour) }, $unset: { owner: '' } });
  }
  return stats;
}

module.exports = { enrichPublished };
