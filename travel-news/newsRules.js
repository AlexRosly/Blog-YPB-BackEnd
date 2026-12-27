// Shared by the isolated collector and the server-rendered page. No network or DOM dependencies.
const eastern = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' });

function clean(value) {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
}

function words(value) {
  return clean(value).normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/[’']/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function storyUrl(source, value) {
  if (!clean(value)) return null;
  try {
    const url = new URL(value, source.url);
    if (url.origin !== new URL(source.url).origin || url.username || url.password ||
      !/^\/[a-z0-9._/-]+$/i.test(url.pathname) || url.pathname.includes('//') ||
      url.pathname.length > 450 || url.pathname === new URL(source.url).pathname) return null;
    // These publishers identify stories by path. Discard campaigns, fragments and other query data.
    return url.origin + url.pathname;
  } catch { return null; }
}

function identity(url, title) {
  const path = new URL(url).pathname.replace(/\/$/, '').toLowerCase();
  const keys = ['url:' + new URL(url).hostname + path, 'title:' + words(title)];
  // Syndicated releases often keep an identical descriptive slug on a second official domain.
  const slug = path.split('/').pop();
  if (slug.length >= 28 && slug.split('-').length >= 5) keys.push('slug:' + slug);
  return keys;
}

function timely(item, today) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(item.date)) return false;
  const date = Date.parse(item.date);
  if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== item.date) return false;
  const age = (Date.parse(today) - date) / 86400000;
  if (age < 0) return false;
  // These are dated announcements, never live status. Shorter windows for transient news.
  if (/\b(high surf|weather warning|ground stop|evacuation|flash flood|emergency|closures?|closed|delays?|suspended)\b/i.test(item.title)) return age < 2;
  if (/\b(stadium|festival|concert|special trains?|sale|promo code)\b/i.test(item.title)) return age < 7;
  return age < 14;
}

module.exports = { clean, words, storyUrl, identity, eastern, timely };
