'use strict';

const { readAsset } = require('./newsPhotoAssets');
const { visualKey, nearDuplicate } = require('./newsPhotoSimilarity');

// Read only the photo fields in the append-only journal, once per pass and then
// only the intervening revisions. A withdrawn image stays reserved to its story.
// A racing attach must reload this history after losing the journal's CAS.
function photoHistory(db) {
  const seen = new Map();
  const visuals = new Map();
  let through = 0;
  let legacyLeft = 24;
  function tags({ photo, evidence }) {
    return [photo?.src, evidence?.sha256, evidence?.original, evidence?.pageId && 'page:' + evidence.pageId,
      photo?.provider === 'commons' && photo.href].filter(Boolean);
  }
  function used(id, selected) {
    for (const key of tags(selected)) {
      if (seen.has(key) && seen.get(key) !== id) return true;
    }
    const visual = selected.evidence?.visual;
    if (visual) {
      for (const [known, owner] of visuals) {
        if (owner !== id && nearDuplicate(visual, known)) return true;
      }
    }
    return false;
  }
  function record(map, tag, id) {
    // Multiple legacy owners must not accidentally exempt either ID.
    map.set(tag, map.has(tag) && map.get(tag) !== id ? null : id);
  }
  async function refresh(revision) {
    if (revision <= through) return;
    const rows = db.collection('TravelNews').find({
      _id: { $gt: through, $lte: revision }, 'item.status': 'published', 'item.photo.src': { $exists: true },
    }, { projection: { articleId: 1, 'item.photo.src': 1, 'item.photo.provider': 1, 'item.photo.href': 1,
      'item.photoEvidence': 1 }, maxTimeMS: 8000 }).sort({ _id: -1 });
    for await (const { articleId, item } of rows) {
      const photo = item.photo;
      const evidence = item.photoEvidence;
      let visual = evidence?.visual;
      const match = /^\/travel-news\/photos\/([a-f0-9]{64})\.webp$/.exec(photo.src);
      if (!visual && match && legacyLeft && !seen.has(photo.src)) {
        legacyLeft--;
        // Older releases have no visual key. Never fetch a URL for this.
        const bytes = await readAsset(db, match[1], 768);
        if (bytes) {
          try { visual = await visualKey(bytes); } catch { /* exact keys still apply */ }
        }
      }
      for (const tag of tags({ photo, evidence })) record(seen, tag, articleId);
      if (visual) record(visuals, visual, articleId);
    }
    through = revision;
  }
  return { refresh, used };
}

module.exports = { photoHistory };
