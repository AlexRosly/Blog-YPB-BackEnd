'use strict';

const express = require('express');
const { timingSafeEqual } = require('node:crypto');
const { DeskError, createStore } = require('../travel-news/store');
const { readPublic, dashboard, edit } = require('../travel-news/desk');
const { readAsset } = require('../travel-news/newsPhotoAssets');
const { eastern } = require('../travel-news/newsRules');

function travelNewsRouter(getDatabase) {
  const router = express.Router();
  let cached;
  let usageCache, flowCache;
  const store = () => {
    const db = getDatabase();
    if (!db) throw new DeskError('Travel News database unavailable.', 503);
    return createStore(db);
  };
  router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    next();
  });
  // Only the last public projection can be cached. A new revision immediately
  // invalidates it, including a withdrawal. Never cache private desk responses.
  router.get('/public', async (req, res, next) => {
    try {
      const db = store();
      const top = await db.head();
      const clock = new Date();
      const today = eastern.format(clock);
      const key = (top?._id || 0) + ':' + today;
      if (req.query.view === 'diagnostics') {
        // Selection metadata can arrive after the final journal revision.
        if (flowCache?.key !== key || +clock >= flowCache.until) {
          flowCache = { key, until: +clock + 15000, value: db.diagnostics(top) };
        }
        const entry = flowCache;
        try { return res.json({ ...await entry.value, asOf: clock.toISOString() }); }
        catch (error) {
          if (flowCache === entry) flowCache = undefined;
          throw error;
        }
      }
      if (req.query.view === 'usage') {
        // Share one in-flight read per revision and NY day. A stats failure
        // must not replace the news cache or turn into zero usage.
        if (usageCache?.key !== key) usageCache = { key, value: db.usage(top, today) };
        const entry = usageCache;
        try {
          return res.json({ ...await entry.value, asOf: clock.toISOString() });
        } catch (error) {
          if (usageCache === entry) usageCache = undefined;
          throw error;
        }
      }
      if (cached?.key !== key) {
        const value = await readPublic(db, clock);
        cached = { key, value };
      }
      // Re-use the existing public Nginx location. A guessed hash is never
      // enough to retrieve an orphan asset or a withdrawn article's image.
      if (req.query.view === 'photo') {
        const { id, width } = req.query;
        if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id) || !['768', '1200'].includes(width) ||
          !cached.value.published.some(entry => entry.story.photo.src === '/travel-news/photos/' + id + '.webp')) {
          return res.status(404).end();
        }
        const buffer = await readAsset(getDatabase(), id, width);
        if (!buffer) return res.status(404).end();
        return res.set('X-Content-Type-Options', 'nosniff').type('image/webp').send(buffer);
      }
      res.json(cached.value);
    } catch (error) { next(error); }
  });

  router.all('/desk', (req, res, next) => {
    if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'Use GET or POST.' });
    const secret = process.env.TRAVEL_NEWS_GATEWAY_SECRET;
    if (!secret || !/^[\x21-\x7e]{32,}$/.test(secret)) {
      return res.status(503).json({ error: 'News desk not configured.' });
    }
    const actual = Buffer.from(req.get('X-Travel-News-Gateway') || '');
    const expected = Buffer.from(secret);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return res.status(403).json({ error: 'Authorized news gateway required.' });
    }
    if (req.method === 'POST' && !req.is('application/json')) {
      return res.status(415).json({ error: 'Expected JSON.' });
    }
    next();
  }, express.json({ limit: '64kb', inflate: false }), async (req, res, next) => {
    try {
      res.json(await (req.method === 'GET' ? dashboard(store()) : edit(req.body, store())));
    } catch (error) { next(error); }
  });
  router.use((error, _req, res, _next) => {
    if (error instanceof DeskError) return res.status(error.status).json({ error: error.message });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Command too large.' });
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    res.status(503).json({ error: 'Travel News unavailable. Refresh before retrying.' });
  });
  return router;
}
module.exports = { travelNewsRouter };
