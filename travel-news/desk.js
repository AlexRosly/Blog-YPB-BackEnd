'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { DeskError } = require('./store.js');
const { eastern, words, identity, timely, storyUrl } = require('./newsRules.js');
const publishers = require('./newsPublishers.json');
const { maxItems, generationLimits } = require('./newsCapacity');
const { coverage } = require('./newsCoverage');
const originalSources = require('./travelNewsSources.json');

const modes = ['manual', 'draft', 'auto'];
const categories = ['Flights', 'Travel Alerts', 'Destinations', 'National Parks', 'Travel Deals'];
const day = 86400000;
const seedKeys = new Set(Object.values(originalSources).flatMap(({ href, actions = [], title }) =>
  [href, ...actions].flatMap(url => identity(url, title))));
const duplicate = (set, notice) => identity(notice.href, notice.title).some(key => set.has(key));
const configured = () => Boolean(process.env.TRAVEL_NEWS_OPENAI_KEY?.trim() && process.env.TRAVEL_NEWS_MODEL?.trim());
function plain(value, min, max, field) {
  if (typeof value !== 'string' || value.trim().length < min || value.trim().length > max ||
    /[<>\p{Cc}\p{Cf}]|(?:https?:|www\.)/iu.test(value)) {
    throw new DeskError('Check ' + field + ' (' + min + '–' + max + ' characters, plain text only).');
  }
  return value.trim();
}

// Whitelist display fields. Model/editor input cannot set dates, links, publisher or authorship.
function validateCopy(value) {
  const title = plain(value?.title, 20, 110, 'title');
  const country = plain(value.country, 2, 60, 'country');
  const summary = plain(value.summary, 80, 650, 'summary');
  const description = plain(value.description, 65, 180, 'description');
  if (!Array.isArray(value.sections) || value.sections.length < 2 || value.sections.length > 4) {
    throw new DeskError('Provide 2 to 4 sections.');
  }
  const sections = value.sections.map(section => {
    const heading = plain(section?.heading, 4, 100, 'heading');
    if (!Array.isArray(section.paragraphs) || section.paragraphs.length < 1 || section.paragraphs.length > 3) {
      throw new DeskError('Provide 1 to 3 paragraphs per section.');
    }
    return { heading, paragraphs: section.paragraphs.map(p => plain(p, 30, 1200, 'paragraph')) };
  });
  const paragraphs = [summary, ...sections.flatMap(s => s.paragraphs)];
  if (new Set(paragraphs.map(words)).size !== paragraphs.length ||
    new Set(sections.map(s => words(s.heading))).size !== sections.length) {
    throw new DeskError('Remove repeated paragraphs or headings.');
  }
  if (words(paragraphs.join(' ')).split(' ').length < 120) throw new DeskError('Write at least 120 words including the summary.');
  return { title, country, summary, description, sections };
}

function noticeId(href, title) {
  const slug = words(title).replace(/[^a-z0-9]+/g, '-').slice(0, 64).replace(/^-|-$/g, '');
  return (slug || 'update') + '-' + createHash('sha256').update(href).digest('hex').slice(0, 10);
}

function expiry(notice) {
  let through = notice.date;
  for (let days = 1; days < 14; days++) {
    const next = new Date(Date.parse(notice.date) + days * day).toISOString().slice(0, 10);
    if (!timely(notice, next)) break;
    through = next;
  }
  return through;
}

function validNotice(n) {
  const source = publishers.find(p => p.id === n?.publisherId);
  return Boolean(source && source.name === n.publisher && typeof n.href === 'string' &&
    storyUrl(source, n.href) === n.href && typeof n.title === 'string' && words(n.title) && n.title.length <= 240 &&
    n.id === noticeId(n.href, n.title) && categories.includes(n.category) &&
    typeof n.date === 'string' && timely(n, n.date) && !duplicate(seedKeys, n));
}

function scan(snapshot, now) {
  const { generatedAt, items } = snapshot || {};
  const age = now.getTime() - Date.parse(generatedAt);
  if (snapshot?.version !== 1 || !Array.isArray(items) || items.length > maxItems || !(age >= 0 && age < day)) {
    return { notices: [], lastScan: null };
  }
  const notices = [];
  const seen = new Set();
  const unavailable = new Set((Array.isArray(snapshot.sources) ? snapshot.sources : [])
    .filter(s => s?.unavailable || s?.skipped || s?.httpStatus === 403).map(s => s.id));
  for (const item of items) {
    if (unavailable.has(item?.publisher)) continue;
    const publisher = publishers.find(p => p.id === item?.publisher);
    // The official ticker can display a cached item during outages. The desk cannot publish from it.
    if (!publisher || item.checkedAt !== generatedAt || typeof item.url !== 'string' ||
      typeof item.title !== 'string' || !timely(item, eastern.format(now))) continue;
    const n = { id: noticeId(item.url, item.title), title: item.title, href: item.url, date: item.date,
      category: item.category, publisher: publisher.name, publisherId: publisher.id, checkedAt: item.checkedAt };
    if (!validNotice(n) || duplicate(seen, n)) continue;
    identity(n.href, n.title).forEach(k => seen.add(k));
    notices.push(n);
  }
  return { notices, lastScan: generatedAt };
}

function available(state, notices) {
  const seen = new Set(state.items.flatMap(item => identity(item.notice.href, item.notice.title)));
  return notices.filter(n => !duplicate(seen, n));
}

function publicEntry(item, today) {
  const { notice, published, through, id } = item;
  if (item.status !== 'published' || !validNotice(notice) || id !== notice.id ||
    typeof published !== 'string' || !timely({ date: published, title: '' }, published) ||
    published < notice.date || published > today || through !== expiry(notice) || published > through ||
    typeof item.aiDrafted !== 'boolean' || typeof item.autoPublished !== 'boolean' ||
    (item.autoPublished && (!item.aiDrafted || item.reason !== '' || sensitive(notice)))) return null;
  const { title, summary, country, sections, description } = validateCopy(item.copy);
  const { category, publisher: name, href, date } = notice;
  const link = category === 'Flights'
    ? { kind: 'flights', label: 'Check airports and flights', href: '/live-flights-map' }
    : { kind: 'weather', label: 'Check your local forecast', href: '/global-weather' };
  return {
    story: {
      id, title, summary, country, category, published, through, format: 'news',
      aiDrafted: item.aiDrafted, autoPublished: item.autoPublished,
      source: { name, href, date, updated: notice.publisherId === 'state' },
      photo: { src: '/social/travel-resources.png', alt: 'The Wandered Travel Resources',
        credit: 'The Wandered', href: '/authors#travel-news-policy' },
      links: [link],
    },
    details: { description, sections },
  };
}

function publishedStories(state, now) {
  const today = eastern.format(now);
  const stories = [];
  for (const item of state.items) {
    try {
      const entry = publicEntry(item, today);
      if (entry) stories.push(entry);
    } catch { console.error('Travel News omitted an invalid report'); }
  }
  return stories;
}

async function dashboard(store, now = new Date()) {
  const state = await store.read();
  const feed = scan(state.snapshot, now);
  return { revision: state.revision, mode: state.mode, configured: configured(),
    items: state.items.map(({ attempt, sourceDigest, ...item }) => item),
    notices: available(state, feed.notices), events: state.events, lastScan: feed.lastScan };
}

function draft(notice, at) {
  return { id: notice.id, notice, status: 'draft', copy: null, reason: '', updatedAt: at,
    through: expiry(notice), aiDrafted: false, autoPublished: false };
}

function publish(state, item, notices, now, automatic, reviewed = false) {
  if (item.status !== 'draft' || !item.copy) throw new DeskError('Save a complete draft first.');
  // A corrected report can outlive its source's feed window. Only a human can
  // restore it after checking the original source, without moving its first date.
  const restoring = !automatic && item.published && reviewed === true;
  if (!restoring && !notices.some(n => n.id === item.id && n.date === item.notice.date && n.title === item.notice.title &&
    n.category === item.notice.category && n.href === item.notice.href)) {
    throw new DeskError('The latest scan did not confirm the original notice. Review the source.');
  }
  if (seedKeys.has('title:' + words(item.copy.title)) ||
    state.items.some(other => other.id !== item.id && other.status === 'published' &&
    (words(other.copy.title) === words(item.copy.title) || words(other.copy.summary) === words(item.copy.summary)))) {
    throw new DeskError('Another published report uses this headline or summary.');
  }
  if (automatic) {
    // A different report may have been approved while the writer was running.
    const recent = coverage(state.items, now, item.id);
    const { title, category, publisherId } = item.notice;
    if (recent.matches(title, category, publisherId) || recent.matches(item.copy.title, category, publisherId) ||
      recent.hasBody(item.sourceDigest) || recent.reused(item.copy)) {
      throw new DeskError('Possible repeat of an existing story. Check for a material change before publishing.');
    }
  }
  item.published ||= eastern.format(now);
  item.status = 'published';
  item.autoPublished = automatic;
  item.reason = '';
}

async function edit(command, store, now = new Date()) {
  const at = now.toISOString();
  if (!Number.isSafeInteger(command?.revision)) throw new DeskError('Missing revision.');
  await store.change(async state => {
    if (command.revision !== state.revision) throw new DeskError('The desk has changed. Refresh and review the latest version.', 409);
    const { action, id, mode } = command;
    if (action === 'mode') {
      if (!modes.includes(mode)) throw new DeskError('Unknown mode.');
      if (mode !== 'manual' && !configured()) throw new DeskError('Configure the server writer key and model first.');
      state.mode = mode;
      // Any explicit mode change cancels outstanding automatic publication permissions.
      state.modeRevision = state.revision + 1;
      return { at, action: 'mode ' + mode };
    }
    if (typeof id !== 'string') throw new DeskError('Choose a notice or report.');
    const item = state.items.find(entry => entry.id === id);
    if (action === 'create') {
      const { notices } = scan(state.snapshot, now);
      const notice = available(state, notices).find(n => n.id === id);
      if (!notice) throw new DeskError('Notice unavailable or already in the desk.');
      state.items.unshift(draft(notice, at));
    } else {
      if (!item) throw new DeskError('Report not found.', 404);
      if (action === 'discard') {
        if (item.status !== 'draft' || item.published) throw new DeskError('Only unpublished drafts can be discarded.');
        state.items = state.items.filter(row => row.id !== item.id);
        // Keep a short suppression list so an editor's dismissal does not spend more API credits.
        state.dismissed = [{ id, date: item.notice.date }, ...(state.dismissed || [])].filter(entry =>
          Date.parse(eastern.format(now)) - Date.parse(entry.date) <= 2 * day);
        return { action, id, at };
      }
      if (action === 'save') {
        if (item.status === 'published') throw new DeskError('Withdraw the report before editing.');
        item.copy = validateCopy(command.copy);
        item.status = 'draft';
        item.reason = 'Edited manually. Check the source before publishing.';
      } else if (action === 'publish') {
        publish(state, item, (scan(state.snapshot, now)).notices, now, false, command.reviewed);
      } else if (action === 'withdraw') {
        if (item.status === 'withdrawn') throw new DeskError('Already withdrawn.');
        item.status = 'withdrawn';
      } else throw new DeskError('Unknown action.');
      item.updatedAt = at;
      delete item.attempt;
    }
    return { action, id, at };
  });
  return dashboard(store, now);
}

function sensitive(n) {
  return n.publisherId === 'state' || n.category === 'Travel Alerts' ||
    /\b(emergency|evacuat\w*|fatal\w*|death|injur\w*|warnings?|hurricane|wildfires?|flood\w*|shooting|visas?|advisory|advisories|ground stop|safety)\b/i.test(n.title);
}

// One reservation covers both writing and review. No retries or refunds on
// interruption, failed verification or provider errors. No pricing data.
async function runDesk(writer, store, clock = () => new Date(), ensureLease = async () => {}, onDenied = async () => {}) {
  const denied = new Set();
  if (!configured()) return;
  if ((await store.read()).mode === 'manual') return;
  const { dailyLimit, monthlyLimit, perScan } = generationLimits();
  for (let index = 0; index < perScan; index++) {
    await ensureLease();
    const start = clock();
    const date = eastern.format(start);
    let job;
    await store.change(async state => {
      if (state.mode === 'manual') return;
      const used = state.budget?.date === date ? state.budget.count : 0;
      if (used >= dailyLimit) return;
      const { notices } = scan(state.snapshot, start);
      const recent = coverage(state.items, start);
      const notice = available(state, notices).find(n => !denied.has(n.publisherId) && !sensitive(n) &&
        !recent.matches(n.title, n.category, n.publisherId) &&
        !state.dismissed?.some(record => record.id === n.id && record.date === n.date) &&
        start.getTime() - Date.parse(n.checkedAt) < 3600000 && Date.parse(date) - Date.parse(n.date) <= 2 * day);
      if (!notice) return;
      if (await store.countStarts(state.revision, date.slice(0, 7)) >= monthlyLimit) return;
      const item = draft(notice, start.toISOString());
      item.reason = 'Writing or interrupted. Automatic publication requires a successful review.';
      item.attempt = randomUUID();
      state.items.unshift(item);
      state.budget = { date, count: used + 1 };
      job = { notice, recent, attempt: item.attempt, mode: state.mode, modeRevision: state.modeRevision };
      return { action: 'start', at: item.updatedAt, id: item.id };
    });
    if (!job) return;
    await ensureLease();
    const { notice, recent } = job;
    let sourceDigest;
    let copy = null;
    let reason = 'The writer did not finish. Check the source and edit manually.';
    try {
      const result = await writer({ publisher: notice.publisherId, url: notice.href, title: notice.title,
        category: notice.category, date: notice.date, checkedAt: notice.checkedAt },
      { apiKey: process.env.TRAVEL_NEWS_OPENAI_KEY, model: process.env.TRAVEL_NEWS_MODEL,
        related: recent.related, seenBody: digest => {
          sourceDigest = digest;
          return recent.hasBody(digest);
        } });
      if (result.sourceDenied === true) denied.add(notice.publisherId);
      else if (result.copy) copy = validateCopy(result.copy);
      if (typeof result.reason === 'string' && (copy || result.reason)) reason = result.reason.slice(0, 240);
    } catch { console.warn('Travel News held an incomplete report', notice.id); }

    if (denied.has(notice.publisherId)) await onDenied(notice.publisherId);

    const finalize = async state => {
      const item = state.items.find(entry => entry.id === notice.id && entry.attempt === job.attempt);
      if (!item || item.status !== 'draft') return;
      const now = clock();
      delete item.attempt;
      if (sourceDigest) item.sourceDigest = sourceDigest;
      item.copy = copy;
      item.aiDrafted = Boolean(copy);
      item.updatedAt = now.toISOString();
      item.reason = reason;
      if (copy && !reason && job.mode === 'auto' && state.mode === 'auto' &&
        state.modeRevision === job.modeRevision && eastern.format(now) === date &&
        now.getTime() - Date.parse(notice.checkedAt) < 3600000) {
        const feed = scan(state.snapshot, now);
        if (feed.lastScan === notice.checkedAt) {
          try { publish(state, item, feed.notices, now, true); }
          catch (error) {
            if (!(error instanceof DeskError)) throw error;
            item.reason = error.message;
          }
        }
      }
      if (item.status === 'draft' && !item.reason) item.reason = 'Ready for editorial review.';
      return { at: item.updatedAt, id: item.id, action: item.status === 'published' ? 'auto publish' : 'draft' };
    };
    // An unrelated write may win the revision during review. Retry the local
    // comparison only. Never call the paid writer twice or replace an edit.
    for (let retry = 0; ; retry++) {
      await ensureLease();
      try {
        await store.change(finalize);
        break;
      } catch (error) {
        if (!(error instanceof DeskError) || error.status !== 409 || retry >= 2) throw error;
      }
    }
  }
}

async function readPublic(store, now = new Date()) {
  const state = await store.read(true);
  const raw = state.snapshot;
  let snapshot = null;
  if (raw && raw.version === 1 && Array.isArray(raw.items) && Array.isArray(raw.sources)) {
    snapshot = {
      version: 1, generatedAt: raw.generatedAt,
      items: raw.items.map(({ publisher, category, title, date, url, checkedAt }) =>
        ({ publisher, category, title, date, url, checkedAt })),
      sources: raw.sources.map(({ id, unavailable, failures, error }) =>
        ({ id, unavailable: !!unavailable, failures: Number(failures) || 0, error: !!error })),
    };
  }
  return { version: 1, published: publishedStories(state, now), snapshot };
}

module.exports = { readPublic, dashboard, edit, runDesk, validateCopy, validNotice, expiry, publicEntry };
