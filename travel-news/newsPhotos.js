'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { createStore, DeskError } = require('./store');
const { publicEntry } = require('./desk');
const { eastern } = require('./newsRules');
const { selectPhoto, reviewedPhoto } = require('./newsPhotoSelect');
const { checkedCover } = require('./newsCovers');
const { mayIllustrate, drawCover } = require('./newsIllustration');
const { saveAsset } = require('./newsPhotoAssets');
const { photoHistory } = require('./newsPhotoHistory');
const { visualKey } = require('./newsPhotoSimilarity');
const { searchBudget } = require('./newsPhotoSearch');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hour = 3600000;
const fingerprint = row => digest([row.notice, row.copy, row.published, row.updatedAt]);
const eligible = (row, today) => {
  if (!row || row.status !== 'published' || row.notice?.category === 'Travel Alerts') return false;
  try {
    const entry = publicEntry(row, today);
    return entry?.story.photo.provider === 'illustration' ||
      (entry && row.photoEvidence?.sourceFallback === true && entry.story.through >= today);
  } catch { return false; }
};

// Retry only the journal insert on an unrelated concurrent edit. Never re-use
// a photo selection after the article changed, or turn a withdrawal into a post.
async function attach(store, row, selected, clock, ensure, history) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await ensure();
    let outcome = 'changed';
    try {
      await store.change(async state => {
        const current = state.items.find(i => i.id === row.id);
        const now = clock();
        if (!eligible(current, eastern.format(now)) || fingerprint(current) !== fingerprint(row) ||
          (selected.photo.provider === 'illustration' && current.photo)) return;
        await history.refresh(state.revision);
        if (history.used(row.id, selected)) {
          outcome = 'duplicate';
          return;
        }
        current.photo = selected.photo;
        current.photoEvidence = { ...selected.evidence, attachedAt: now.toISOString() };
        outcome = 'attached';
        return { at: now.toISOString(), id: current.id, action: 'photo attached' };
      });
      return outcome;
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
  limit = 18, timeout = 480000, blocked = [], reviewedOnly = false,
  generate = false, imageFetcher = fetch,
} = {}) {
  const store = createStore(db);
  const jobs = db.collection('TravelNewsPhotoJobs');
  const { items, snapshot, revision } = await store.read(true);
  const history = photoHistory(db);
  const budget = searchBudget();
  const start = clock();
  const today = eastern.format(start);
  const stats = { checked: 0, attached: 0, noMatch: 0, failed: 0, changed: 0 };
  let paused = false;
  const report = key => { stats[key] = (stats[key] || 0) + 1; };
  const apiKey = generate && !reviewedOnly && process.env.TRAVEL_NEWS_AI_COVERS_ENABLED === 'true'
    ? process.env.TRAVEL_NEWS_OPENAI_KEY?.trim() : '';
  const due = items.filter(row => eligible(row, today) && (!reviewedOnly || reviewedPhoto(row)));
  if (!due.length) return stats;
  const denied = new Set([...blocked, ...(snapshot?.sources || []).filter(s => s.unavailable ||
    s.skipped || s.httpStatus === 403).map(s => s.id)]);
  const waiting = await jobs.find({ $or: [{ next: { $gt: start } }, { fallbackChecks: { $gte: 2 } }] }, { projection: { _id: 1, version: 1 } }).toArray();
  const skip = new Map(waiting.map(j => [j._id, j.version]));
  // Make room for older stories even on days with many new arrivals.
  // A newly reviewed exact match can be installed immediately, including
  // after an earlier no-match. Never take over an in-flight job.
  const ordered = due.filter(i => reviewedOnly || skip.get(i.id) !== fingerprint(i))
    .sort((a, b) => Number(b.through >= today) - Number(a.through >= today) ||
      Number(!!a.photo) - Number(!!b.photo) || b.published.localeCompare(a.published));
  if (ordered.length) await history.refresh(revision);
  for (const row of ordered) {
    if (stats.checked >= limit || +clock() - +start >= timeout) break;
    await ensure();
    const now = clock();
    const version = fingerprint(row);
    const owner = randomUUID();
    let job;
    try {
      job = await jobs.findOneAndUpdate({
        _id: row.id, $or: [{ next: { $lte: now } }, { version: { $ne: version } },
          ...(reviewedOnly ? [{ owner: { $exists: false } }] : [])],
      }, { $set: { version, owner, next: new Date(+now + hour), checkedAt: now, state: 'working' } },
      { upsert: true, returnDocument: 'before', includeResultMetadata: false });
    } catch (err) {
      if (err.code === 11000) continue;
      throw err;
    }
    stats.checked++;
    const attempts = (job?.version === version ? job.attempts || 0 : 0) + 1;
    let result = 'noMatch';
    let method = 'none';
    try {
      await history.refresh((await store.head())?._id || revision);
      let picked;
      try {
        picked = await select(row, { fetcher, reviewedOnly, budget, report,
          timeout: timeout - (+clock() - +start),
          used: candidate => history.used(row.id, candidate),
          skipPublisher: reviewedOnly || denied.has(row.notice.publisherId),
          onDenied: id => denied.add(id) });
      } catch { result = 'failed'; }
      const remaining = timeout - (+clock() - +start);
      // An outage is not a completed search. Keep the local cover and do
      // not turn one failed service into a burst of paid generations.
      const wantsArt = !picked && result === 'noMatch' && apiKey &&
        !job?.illustrationClaimed && mayIllustrate(row, eastern.format(clock()));
      if (wantsArt && (paused || remaining < 30000)) {
        result = 'deferred';
        stats.deferred ??= 0;
      } else if (wantsArt) {
        await ensure();
        const fresh = (await store.read(true)).items.find(i => i.id === row.id);
        if (!fresh || fingerprint(fresh) !== version || !mayIllustrate(fresh, eastern.format(clock()))) {
          result = 'changed';
        } else {
          // One durable claim per story, including across worker restarts,
          // concurrent runs, read timeouts, source revisions and backfills.
          const claim = await jobs.updateOne({ _id: row.id, owner, version,
            illustrationClaimed: { $exists: false } }, { $set: { illustrationClaimed: clock() } },
            { writeConcern: { w: 'majority' } });
          if (claim.modifiedCount === 1) {
            stats.imageAttempts = (stats.imageAttempts || 0) + 1;
            try {
              picked = await drawCover(fresh, apiKey, imageFetcher, Math.min(90000, remaining));
            } catch (err) {
              // Do not burn every pending story's one opportunity when
              // credentials, rate limits or the provider itself fail.
              if ([401, 403, 404, 429].includes(err?.status) || err?.status >= 500 ||
                  err?.name === 'TimeoutError' || err?.name === 'TypeError') paused = true;
              stats.imageErrors = (stats.imageErrors || 0) + 1;
              result = 'failed';
            }
          }
        }
      }
      if (row.photoEvidence?.sourceFallback && picked?.evidence?.sourceFallback) {
        picked = undefined; // keep the existing image; never churn the journal
      }
      if (picked) {
        const valid = checkedCover(picked.photo, picked.evidence, row);
        if (!valid || valid.src !== '/travel-news/photos/' + picked.asset.id + '.webp' ||
          !/^[a-f0-9]{64}$/.test(picked.evidence?.sha256)) throw new Error('Invalid photo provenance');
        await ensure();
        picked.evidence.visual = await visualKey(picked.asset.large);
        if (history.used(row.id, picked)) result = 'duplicate';
        else {
          await saveAsset(db, picked.asset);
          result = await attach(store, row, { ...picked, photo: valid }, clock, ensure, history);
        }
        if (result === 'attached') {
          method = valid.provider === 'illustration' ? 'illustrated' : valid.provider === 'publisher' ? 'publisher' :
            picked.evidence.method === 'reviewed-commons' ? 'reviewed' :
            ['search', 'category', 'wikidata', 'openverse'].includes(picked.evidence.via) ? picked.evidence.via : 'commons';
          report(method);
        }
      }
    } catch { result = 'failed'; }
    report(result);
    const fallbackChecks = row.photoEvidence?.sourceFallback
      ? (job?.version === version ? job.fallbackChecks || 0 : 0) + 1 : 0;
    const shortRetry = result === 'deferred' || (result === 'failed' && attempts === 1);
    const wait = shortRetry ? 6 : (row.photoEvidence?.sourceFallback || attempts <= 2 ? 24 : 168);
    // Older misses remain eligible for later corrections without displacing
    // current news in every scan. Never store remote error text or credentials.
    await jobs.updateOne({ _id: row.id, owner }, { $set: { attempts, state: result, method, fallbackChecks,
      next: new Date(+clock() + wait * hour) }, $unset: { owner: '' } });
  }
  stats.waiting = Math.max(0, ordered.length - stats.checked);
  return stats;
}

module.exports = { enrichPublished };
