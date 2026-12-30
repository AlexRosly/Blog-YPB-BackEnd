'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { DeskError } = require('./store.js');
const { checkedCover, localCover } = require('./newsCovers');
const { eastern, words, identity, timely, storyUrl } = require('./newsRules.js');
const publishers = require('./newsPublishers.json');
const { maxItems, generationLimits } = require('./newsCapacity');
const { coverage } = require('./newsCoverage');
const originalSources = require('./travelNewsSources.json');

const { publicationOrder, trimetOffer, sameHolidayDeal, burning } = require('./newsPriority');
const { nextFor, safeCode } = require('./newsReason');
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
  if (trimetOffer(notice)) return '2026-12-31';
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

function scan(snapshot, now, trace) {
  const { generatedAt, items } = snapshot || {};
  const age = now.getTime() - Date.parse(generatedAt);
  if (snapshot?.version !== 1 || !Array.isArray(items) || items.length > maxItems || !(age >= 0 && age < day)) {
    return { notices: [], lastScan: null };
  }
  const notices = [];
  const seen = new Set();
  const unavailable = new Set((Array.isArray(snapshot.sources) ? snapshot.sources : [])
    .filter(s => s?.unavailable || s?.skipped || s?.httpStatus === 403).map(s => s.id));
  for (const [index, item] of items.entries()) {
    const skip = code => trace?.skip(index, code);
    if (unavailable.has(item?.publisher)) { skip('source_unavailable'); continue; }
    if (item?.checkedAt !== generatedAt) { skip('cached'); continue; }
    const publisher = publishers.find(p => p.id === item?.publisher);
    // The official ticker can display a cached item during outages. The desk cannot publish from it.
    if (!publisher || typeof item.url !== 'string' || typeof item.title !== 'string') { skip('invalid_notice'); continue; }
    if (!timely(item, eastern.format(now))) { skip('outside_window'); continue; }
    const n = { id: noticeId(item.url, item.title), title: item.title, href: item.url, date: item.date,
      category: item.category, publisher: publisher.name, publisherId: publisher.id, checkedAt: item.checkedAt };
    if (!validNotice(n)) {
      const known = storyUrl(publisher, n.href) === n.href && duplicate(seedKeys, n);
      skip(known ? 'already_covered' : 'invalid_notice'); continue;
    }
    if (duplicate(seen, n)) { skip('duplicate'); continue; }
    trace?.link(n, index);
    identity(n.href, n.title).forEach(k => seen.add(k));
    notices.push(n);
  }
  return { notices, lastScan: generatedAt };
}

function available(state, notices) {
  const seen = new Set(state.items.flatMap(item => identity(item.notice.href, item.notice.title)));
  return notices.filter(n => !duplicate(seen, n));
}

// Resolve trusted IDs on the server. Neither clients nor the model can
// submit a destination URL. The existing editor only posts the copy.
const paragraphHash = p => createHash('sha256').update(p).digest('hex');
function referencesFor(item) {
  if (!item.contextId || !item.contextHash || !item.copy ||
    !item.copy.sections.some(s => s.paragraphs.some(p => paragraphHash(p) === item.contextHash))) return {};
  const ref = require('./newsContext').referenceFor(item.contextId, item.notice, item.copy);
  return ref ? { references: [ref] } : {};
}

function publicEntry(item, today) {
  const { notice, published, id } = item;
  // A v2 record saved before deployment used the generic 14-day display
  // window. Keep that record readable and project only the shorter date.
  const through = notice && trimetOffer(notice) && item.through === '2027-01-11'
    ? expiry(notice) : item.through;
  if (item.status !== 'published' || !validNotice(notice) || id !== notice.id ||
    typeof published !== 'string' || !timely({ date: published, title: '' }, published) ||
    published < notice.date || published > today || through !== expiry(notice) || published > through ||
    typeof item.aiDrafted !== 'boolean' || typeof item.autoPublished !== 'boolean' ||
    (item.autoPublished && (!item.aiDrafted || item.reason !== '' || sensitive(notice)))) return null;
  const { title, summary, country, sections, description } = validateCopy(item.copy);
  const { category, publisher: name, href, date } = notice;
  const cover = process.env.TRAVEL_NEWS_PHOTOS_ENABLED !== 'false' &&
    checkedCover(item.photo, item.photoEvidence, item);
  const link = category === 'Flights'
    ? { kind: 'flights', label: 'Check airports and flights', href: '/live-flights-map' }
    : { kind: 'weather', label: 'Check your local forecast', href: '/global-weather' };
  return {
    story: {
      id, title, summary, country, category, published, through, format: 'news',
      aiDrafted: item.aiDrafted, autoPublished: item.autoPublished,
      source: { name, href, date, updated: notice.publisherId === 'state' },
      photo: cover || localCover(item),
      links: [link],
    },
    details: { description, sections, ...referencesFor(item) },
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
  return { revision: state.revision, quotaMetric: 'autoPublished', mode: state.mode, configured: configured(),
    items: state.items.map(({ attempt, sourceDigest, photoEvidence, photoSubjects, contextId, contextHash, ...item }) =>
      ({ ...item, ...referencesFor({ ...item, contextId, contextHash }) })),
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
    if (holidayPeer(state.items, item.notice) || recent.matches(title, category, publisherId) || recent.matches(item.copy.title, category, publisherId) ||
      recent.hasBody(item.sourceDigest) || recent.reused(item.copy)) {
      throw new DeskError('Possible repeat of an existing story. Check for a material change before publishing.');
    }
  }
  if (trimetOffer(item.notice) && !item.published && eastern.format(now) > expiry(item.notice)) {
    throw new DeskError('This one-night fare offer has expired.');
  }
  item.through = expiry(item.notice);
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
        if (!referencesFor(item).references) {
          delete item.contextId;
          delete item.contextHash;
        }
        delete item.photoSubjects;
        // Reassess image relevance if a corrected text is published later.
        if (item.photoEvidence) {
          delete item.photo;
          delete item.photoEvidence;
        }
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
      delete item.diagnostic;
    }
    return { action, id, at };
  });
  return dashboard(store, now);
}

function sensitive(n) {
  return burning(n) || n.publisherId === 'state' || n.category === 'Travel Alerts' ||
    /\b(emergency|evacuat\w*|fatal\w*|death|injur\w*|warnings?|hurricane|wildfires?|flood\w*|shooting|visas?|advisory|advisories|ground stop|safety)\b/i.test(n.title);
}

// Only reprocess holds associated with a specific parser or fact-check fix.
// A rule change must be explicit. A new scan alone never retries a rejection.
const rulesVersion = 3;
function retryableSource(code) {
  // Only a new verified scan of the same notice provides evidence of recovery.
  return /^(?:source_fetch|source_http_(?:403|408|429|5\d\d))$/.test(code);
}
function fixApplies(item, notice) {
  if (!item || item.status !== 'draft' || item.attempt || item.published || item.autoPublished ||
    item.diagnostic?.retry || !(Date.parse(item.notice.checkedAt) < Date.parse(notice.checkedAt)) ||
    !['id', 'date', 'href', 'title', 'category', 'publisherId'].every(k => item.notice[k] === notice[k])) return false;
  const empty = !item.copy && !item.sourceDigest && !item.aiDrafted;
  if (item.diagnostic?.stage === 'source' && empty && item.diagnostic.retry === false &&
      [2, rulesVersion].includes(item.rulesVersion)) {
    if (retryableSource(item.diagnostic.code)) return true;
    // v2 read a reporting hotline as a warning. Re-read the complete page.
    // No other risk decision, model rejection or edited draft is reopened.
    return item.rulesVersion === 2 && item.diagnostic.code === 'risk' && trimetOffer(notice);
  }
  if ((item.rulesVersion || 1) >= 2 || item.diagnostic) return false;
  return (item.reason === 'Insufficient evidence or practical value for travelers.' && empty) ||
    (item.reason === 'Check unsupported facts, figures or restrictions.' &&
      !!item.copy && item.aiDrafted && !!item.sourceDigest);
}

function ageBlock(n, now) {
  const age = +now - Date.parse(n.checkedAt);
  const days = Date.parse(eastern.format(now)) - Date.parse(n.date);
  if (!(days >= 0 && days <= 2 * day) || (trimetOffer(n) && eastern.format(now) > '2026-12-31')) return 'outside_window';
  if (!(age >= 0 && age < 3600000)) return 'source_stale';
}
function timelyForAutomation(n, now) {
  return !ageBlock(n, now) && !sensitive(n);
}
function holidayPeer(items, n) {
  return items.some(i => i.id !== n.id && (i.status === 'published' || i.status === 'withdrawn' || i.attempt || i.copy || i.sourceDigest) &&
    sameHolidayDeal(n, i.notice));
}

// Evaluate the snapshot in priority order but retain the original index in the
// private trace. No IDs, text, source URLs or model responses in public counts.
async function candidate(state, store, now, denied, visited, trace) {
  const { notices } = scan(state.snapshot, now, trace);
  const byId = new Map(state.items.map(item => [item.id, item]));
  const existing = new Set(state.items.flatMap(item => identity(item.notice.href, item.notice.title)));
  const recent = coverage(state.items, now);
  let best;
  const editors = [];
  for (const notice of notices.sort(publicationOrder)) {
    if (visited.has(notice.id)) continue;
    const mark = (code, stage = 'selection') => trace?.mark(notice, code, stage);
    const held = byId.get(notice.id);
    if (denied.has(notice.publisherId)) { mark('blocked_source', 'source'); continue; }
    if (state.dismissed?.some(r => r.id === notice.id && r.date === notice.date)) { mark('dismissed'); continue; }
    if (held?.status === 'published') { mark('already_published'); continue; }
    if (held?.status === 'withdrawn') { mark('withdrawn'); continue; }
    const expired = ageBlock(notice, now);
    if (expired) { mark(expired); continue; }
    if (holidayPeer(state.items, notice)) { mark('already_covered'); continue; }
    if (!held && (duplicate(existing, notice) || recent.matches(notice.title, notice.category, notice.publisherId))) {
      mark('already_covered'); continue;
    }
    if (sensitive(notice)) {
      mark('risk','preflight');
      // Never send excluded subjects to the model. A blank source card can
      // only be completed by an editor. Keep the State advisory ticker separate.
      if (!held && notice.publisherId !== 'state' && (state.mode === 'auto' || burning(notice))) editors.push(notice);
      continue;
    }
    let prior = recent;
    if (held) {
      if (!fixApplies(held, notice) || !await store.automatedHold(held.id, state)) {
        mark(held.attempt ? 'processing' : 'existing_draft'); continue;
      }
      prior = coverage(state.items, now, held.id);
      if (prior.matches(notice.title, notice.category, notice.publisherId) ||
        !available({ items: state.items.filter(row => row.id !== held.id) }, [notice]).length) {
        mark('already_covered'); continue;
      }
    }
    mark('ready');
    best ||= { notice, recent: prior, held };
  }
  return { best, editor: editors[0] };
}
async function quotaBlock(store, state, now, limits) {
  const counts = await store.publicationCounts(state.revision, eastern.format(now));
  if (counts.month >= limits.monthlyLimit) return 'Monthly auto-publication limit reached.';
  if (counts.day >= limits.dailyLimit) return 'Daily auto-publication limit reached.';
  if (counts.cycle >= limits.perScan) return 'Auto-publication limit for this source scan reached.';
  return '';
}

function activeJob(state, job, now) {
  const n = job.notice;
  return job.mode === state.mode && job.modeRevision === state.modeRevision &&
    state.snapshot?.generatedAt === n.checkedAt && timelyForAutomation(n, now) &&
    state.items.some(i => i.id === n.id && i.attempt === job.attempt && i.status === 'draft');
}

// One durable start per distinct eligible notice. Publication quota is
// consumed only by the journal insert that also makes the story public.
async function runDesk(writer, store, clock = () => new Date(), ensureLease = async () => {}, onDenied = async () => {}, trace) {
  const denied = new Set();
  const visited = new Set();
  const initial = await store.read();
  if (initial.mode === 'manual') return trace?.stop('manual');
  if (!configured()) return trace?.stop('configuration');
  let limits;
  try { limits = generationLimits(); }
  catch (error) { trace?.stop('configuration'); throw error; }
  let technicalFailures = 0;
  while (visited.size < maxItems) {
    await ensureLease();
    let job, queued;
    await store.change(async state => {
      const start = clock();
      if (state.mode !== initial.mode || state.modeRevision !== initial.modeRevision ||
        state.snapshot?.generatedAt !== initial.snapshot?.generatedAt) return trace?.stop('job_changed');
      const { best: selected, editor } = await candidate(state, store, start, denied, visited, trace);
      // Save sensitive notices as blank source cards independently of
      // model availability, the publication quota and later circuit breaks.
      if (editor) {
        const at = start.toISOString();
        const row = draft(editor, at);
        row.reason = 'Sensitive subject. Check the official notice and conditions manually. No model call.';
        row.diagnostic = { stage: 'preflight', code: 'risk', next: 'editor_review', retry: false };
        state.items.unshift(row);
        queued = row;
        return { action: 'draft', id: row.id, at, diagnostic: { ...row.diagnostic, reason: row.reason } };
      }
      if (!selected) return;
      if (state.mode === 'auto' && await quotaBlock(store, state, start, limits)) return trace?.stop('quota');
      const { notice, recent, held } = selected;
      const at = start.toISOString();
      const item = held || draft(notice, at);
      if (!held) state.items.unshift(item);
      item.updatedAt = at;
      item.notice = notice;
      item.through = expiry(notice);
      item.rulesVersion = rulesVersion;
      item.diagnostic = { stage: 'processing', code: 'started', next: 'wait_for_result', retry: !!held };
      item.reason = 'Processing or interrupted. A completed independent review is required.';
      item.attempt = randomUUID();
      job = { notice, recent, attempt: item.attempt, mode: state.mode, modeRevision: state.modeRevision,
        retry: !!held, existingCopy: held?.copy || null };
      return { action: 'start', at, id: item.id };
    });
    if (queued) {
      visited.add(queued.id);
      trace?.editor(queued.notice);
      continue;
    }
    if (!job) return;
    const { notice, recent } = job;
    visited.add(notice.id);
    await ensureLease();
    let sourceDigest, photoSubjects, contextId, contextHash;
    let copy = null;
    let reason = 'The writer returned no approved report.';
    let stage = 'writer';
    let code = 'no_report';
    let technical = false;
    let stop = false;
    try {
      const result = await writer({ publisher: notice.publisherId, url: notice.href, title: notice.title,
        category: notice.category, date: notice.date, checkedAt: notice.checkedAt },
      { apiKey: process.env.TRAVEL_NEWS_OPENAI_KEY, model: process.env.TRAVEL_NEWS_MODEL,
        existingCopy: job.existingCopy, related: recent.related, seenBody: digest => {
          sourceDigest = digest;
          return recent.hasBody(digest);
        },
        beforeModel: async pendingCopy => {
          await ensureLease();
          const current = await store.read();
          const now = clock();
          if (!activeJob(current, job, now)) return false;
          const live = coverage(current.items, now, notice.id);
          if (holidayPeer(current.items, notice) || live.hasBody(sourceDigest) || live.matches(notice.title, notice.category, notice.publisherId)) return false;
          if (pendingCopy && (live.matches(pendingCopy.title, notice.category, notice.publisherId) ||
            live.reused(pendingCopy))) return false;
          return current.mode !== 'auto' || !await quotaBlock(store, current, now, limits);
        } });
      if (result.sourceDenied === true) denied.add(notice.publisherId);
      else if (result.copy) {
        copy = validateCopy(result.copy);
        if (!result.reason && typeof result.contextId === 'string' &&
          typeof result.contextParagraph === 'string' &&
          copy.sections.some(s => s.paragraphs.includes(result.contextParagraph)) &&
          require('./newsContext').referenceFor(result.contextId, notice, copy)) {
          contextId = result.contextId;
          contextHash = paragraphHash(result.contextParagraph);
        }
        if (!result.reason) photoSubjects = require('./newsPhotoRules').groundedSubjects(result.photoSubjects, copy);
      }
      if (typeof result.reason === 'string' && (copy || result.reason)) reason = result.reason.slice(0, 240);
      stage = result.stage || stage;
      code = result.code || code;
      technical = !!result.technical;
      stop = !!result.stop;
    } catch (error) {
      if (error instanceof DeskError) {
        reason = error.message;
        code = 'invalid_copy';
      } else {
        technical = true;
        reason = 'Processing interrupted before a verified article was returned.';
        code = 'processing_error';
      }
    }
    if (denied.has(notice.publisherId)) await onDenied(notice.publisherId);

    const finalize = async state => {
      const item = state.items.find(entry => entry.id === notice.id && entry.attempt === job.attempt);
      if (!item || item.status !== 'draft') return;
      const now = clock();
      const active = activeJob(state, job, now);
      delete item.attempt;
      if (sourceDigest) item.sourceDigest = sourceDigest;
      // A failed retry cannot erase an earlier draft or authorize its publication.
      item.copy = copy || job.existingCopy;
      item.aiDrafted = Boolean(item.copy);
      item.updatedAt = now.toISOString();
      item.reason = reason;
      let diagnostic = { stage, code, retry: job.retry };
      delete item.photoSubjects;
      delete item.contextId;
      delete item.contextHash;
      if (copy && !reason) {
        if (contextId) Object.assign(item, { contextId, contextHash });
        if (photoSubjects?.length) item.photoSubjects = photoSubjects;
        diagnostic = { stage: 'publication', code: 'ready', retry: job.retry };
        if (!active) {
          item.reason = 'Mode or source scan changed, or verification expired. Review the draft manually.';
          diagnostic.code = 'job_changed';
        } else if (job.mode === 'auto') {
          item.reason = await quotaBlock(store, state, now, limits);
          if (item.reason) diagnostic.code = 'quota';
          else {
            try { publish(state, item, scan(state.snapshot, now).notices, now, true); }
            catch (error) {
              if (!(error instanceof DeskError)) throw error;
              item.reason = error.message;
              diagnostic.code = 'publication_check';
            }
          }
        } else item.reason = 'Ready for editorial review.';
      }
      if (item.status === 'published') {
        delete item.diagnostic;
        return { at: item.updatedAt, id: item.id, action: 'auto publish',
          ...(job.retry && { diagnostic: { stage: 'publication', code: 'published', next: 'none', retry: true,
            reason: 'Rechecked and published after a rule fix.' } }) };
      }
      if (safeCode(diagnostic.code) !== 'unknown') {
        diagnostic.next = nextFor(diagnostic.code, !job.retry && stage === 'source' &&
          !item.copy && !item.sourceDigest && retryableSource(diagnostic.code));
        if (job.retry && retryableSource(diagnostic.code)) diagnostic.next = 'editor_review';
      }
      item.diagnostic = diagnostic;
      return { at: item.updatedAt, id: item.id, action: 'draft', diagnostic: { ...diagnostic, reason: item.reason } };
    };
    // Recheck only the database decision after a conflict, never a paid request.
    for (let retry = 0; ; retry++) {
      await ensureLease();
      try {
        await store.change(finalize);
        break;
      } catch (error) {
        if (!(error instanceof DeskError) || error.status !== 409 || retry >= 2) throw error;
      }
    }
    if (stage !== 'source') technicalFailures = technical ? technicalFailures + 1 : 0;
    if (stop || technicalFailures >= 3) return trace?.stop('circuit_breaker');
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

module.exports = { noticeId, readPublic, dashboard, edit, runDesk, validateCopy, validNotice, expiry, publicEntry };
