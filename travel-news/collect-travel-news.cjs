const { setTimeout: sleep } = require('node:timers/promises');
const { sources, storyUrl, words, parseFeed, classify, verifyPage } = require('./travel-news-sources.cjs');

const { priority } = require('./newsPriority');
const { eastern, identity, timely } = require('./newsRules.js');
const day = 86400000;
const { maxPerSource, maxItems } = require('./newsCapacity');
const concurrency = 8;
// Bound the complete set of batches to twelve minutes of network time,
// leaving room for parsing and persistence under the worker’s 15-minute lease.
const sourceTimeout = Math.min(120000, Math.floor(720000 / Math.ceil(sources.length / concurrency)));
const maxBytes = 2 * 1024 * 1024;

async function readText(response) {
  if (!response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('Invalid response size');
  }
  const parts = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > maxBytes) throw new Error('Response exceeds size limit');
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString('utf8');
}

// A fixed feed can only link to its own HTTPS origin, including every redirect.
async function request(source, link, fetcher = fetch, deadline) {
  const timeout = AbortSignal.timeout(22000);
  const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
  let url = link;
  for (let hop = 0; hop <= 3; hop++) {
    if (url !== source.url && !storyUrl(source, url)) throw new Error('Unapproved link');
    const response = await fetcher(url, {
      redirect: 'manual', signal,
      headers: { 'User-Agent': 'TheWandered-TravelNews/1.0 (+https://www.thewandered.com/travel-resources)' },
    });
    if (response.status === 200) return { url, body: await readText(response) };
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
      throw Object.assign(new Error('HTTP ' + response.status), { status: response.status });
    }
    url = new URL(location, url).href;
    if (!storyUrl(source, url)) throw new Error('Unapproved redirect');
  }
  throw new Error('Redirect limit');
}

function reader(source) {
  const deadline = AbortSignal.timeout(sourceTimeout);
  let next = 0;
  return async url => {
    for (let attempt = 0; ; attempt++) {
      const wait = next - Date.now();
      if (wait > 0) await sleep(wait, undefined, { signal: deadline });
      deadline.throwIfAborted();
      next = Date.now() + (source.delay ?? 1500);
      try {
        return await request(source, url, fetch, deadline);
      } catch (error) {
        if (attempt || !/^(HTTP 5\d\d|fetch failed|The operation was aborted due to timeout)/.test(error.message)) throw error;
        await sleep(1500, undefined, { signal: deadline });
      }
    }
  };
}

function block(stats, stage, now) {
  stats.httpStatus = 403;
  stats.stage = stage;
  stats.retryAt = new Date(+now + day).toISOString();
}

async function collectSource(source, makeReader, now, cooldown) {
  const stats = { id: source.id, name: source.name, received: 0, invalid: 0, outsideWindow: 0,
    irrelevant: 0, duplicates: 0, checked: 0, failures: 0, verified: 0 };
  const stories = [];
  const today = eastern.format(now);
  if (cooldown && Date.parse(cooldown.retryAt) > +now && Date.parse(cooldown.retryAt) <= +now + day) {
    Object.assign(stats, { skipped: true, httpStatus: 403, stage: cooldown.stage,
      retryAt: cooldown.retryAt, error: 'Waiting after HTTP 403', unavailable: cooldown.stage === 'feed' });
    return { stats, stories };
  }
  let rows, read;
  try {
    read = makeReader(source);
    const feed = await read(source.url);
    rows = parseFeed(source, feed.body);
  } catch (error) {
    if (error.status === 403) block(stats, 'feed', now);
    stats.error = 'Feed unavailable or unreadable';
    stats.unavailable = true;
    return { stats, stories };
  }
  stats.received = rows.length;
  const candidates = [];
  for (const row of rows) {
    if (!row.url || !row.date || !words(row.title) || row.title.length > 240) {
      stats.invalid++;
      continue;
    }
    if (!timely(row, today) || row.time > now.getTime()) {
      stats.outsideWindow++;
      continue;
    }
    const category = classify(source, row.title);
    if (!category) {
      stats.irrelevant++;
      continue;
    }
    candidates.push({ ...row, category });
  }
  if (stats.invalid === rows.length) stats.error = 'No usable records';
  const seen = new Set();
  // Rank useful expiring notices before the page-check cap, without
  // letting old deals crowd out current material.
  const rank = row => Date.parse(today) - Date.parse(row.date) <= 2 * day ? priority(row) : -1;
  candidates.sort((a, b) => rank(b) - rank(a) || b.date.localeCompare(a.date));
  for (const item of candidates) {
    if (stats.checked >= maxPerSource) break;
    if (identity(item.url, item.title).some(k => seen.has(k))) {
      stats.duplicates++;
      continue;
    }
    stats.checked++;
    try {
      const page = await read(item.url);
      const url = storyUrl(source, page.url);
      if (!url || !verifyPage(source, item, page)) {
        stats.failures++;
        continue;
      }
      for (const key of identity(url, item.title)) seen.add(key);
      stories.push({ publisher: source.id, category: item.category, title: item.title, date: item.date, url,
        checkedAt: now.toISOString() });
    } catch (error) {
      stats.failures++;
      if (error.status === 403) {
        block(stats, 'page', now);
        stats.error = 'Publisher denied page access';
        break; // Do not try the remaining links on a refusing origin.
      }
    }
  }
  stats.unchecked = Math.max(0, candidates.length - stats.checked - stats.duplicates);
  if (!stats.error && stats.checked && stats.checked === stats.failures) stats.error = 'No matching source pages';
  return { stats, stories };
}

// An unreachable feed can briefly retain previously verified items. A healthy feed is
// authoritative, including when an article disappears, changes date or no longer verifies.
async function collect({ previous = [], now = new Date(), feeds = sources, makeReader = reader, cooldowns = [] } = {}) {
  // Preserve publisher order regardless of network timing, including for duplicate stories.
  const batches = new Array(feeds.length);
  let next = 0;
  async function scan() {
    while (next < feeds.length) {
      const index = next++;
      const source = feeds[index];
      const cooldown = cooldowns.find(c => c.id === source.id);
      batches[index] = await collectSource(source, makeReader, now, cooldown);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, feeds.length) }, scan));
  const results = batches.flatMap(({ stats, stories }) => {
    const rows = stats.unavailable
      ? previous.filter(item => item?.publisher === stats.id && typeof item.title === 'string' &&
        storyUrl(feeds.find(feed => feed.id === stats.id), item.url) === item.url && timely(item, eastern.format(now)) &&
        Date.parse(item.checkedAt) <= now.getTime() && now.getTime() - Date.parse(item.checkedAt) < day).slice(0, maxPerSource)
      : stories;
    return rows.map(story => ({ story, stats }));
  });
  const items = [];
  const seen = new Set();
  for (const { story, stats } of results.sort((a, b) =>
    Number(a.stats.unavailable || false) - Number(b.stats.unavailable || false) ||
    b.story.date.localeCompare(a.story.date))) {
    const keys = identity(story.url, story.title);
    if (keys.some(key => seen.has(key))) {
      stats.duplicates++;
      continue;
    }
    if (items.length === maxItems) break;
    for (const key of keys) seen.add(key);
    if (!stats.unavailable) stats.verified++;
    items.push(story);
  }
  return { version: 1, generatedAt: now.toISOString(), sources: batches.map(b => b.stats), items };
}

module.exports = { collect, request, identity };
