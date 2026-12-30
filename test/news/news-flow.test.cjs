'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const { fixture } = require('./mongo.cjs');
const { trimet, copy, audit, html } = require('./fixtures/tri-portland.cjs');
const { readPublic, edit, dashboard, runDesk, noticeId } = require('../../travel-news/desk');
const { tick } = require('../../travel-news/worker');
const { travelNewsRouter } = require('../../routes/travelNews');
const { writeDraft } = require('../../travel-news/draft-travel-news.cjs');
const { sources } = require('../../travel-news/travel-news-sources.cjs');
const { collect } = require('../../travel-news/collect-travel-news.cjs');
const { nightScans } = require('../../travel-news/audit-cycles');
const start = new Date(nightScans[0]);
const next = new Date(nightScans[1]);
const third = new Date('2026-12-30T09:21:00.000Z');
const fourth = new Date('2026-12-30T15:22:00.000Z');
const bus = { ...trimet, title: 'To drone shows or cherry drops, ride free on TriMet this New Year’s Eve' };
const nps = { publisher: 'nps', date: '2026-12-28', category: 'National Parks',
  title: 'Winter Pile Burning Operations Planned in Rocky Mountain National Park When Conditions Permit',
  url: 'https://www.nps.gov/romo/learn/news/winter-pile-burning-operations-planned-in-rocky-mountain-national-park-when-conditions-permit.htm' };
const other = { publisher: 'pit', category: 'Flights', date: '2026-12-29',
  title: 'New flights to Sample Bay begin in June', url: 'https://blueskypit.com/sample-bay/' };
const withheld = { stage: 'source', code: 'risk', reason: 'Sensitive topic or travel alert. Editorial review required.' };
const count = async store => (await store.diagnostics(await store.head())).cycles[0];
function scan(time, items) {
  const generatedAt = time.toISOString();
  return { version: 1, generatedAt, items: items.map(it => ({ ...it, checkedAt: generatedAt })),
    sources: [...new Set(items.map(it => it.publisher))].map(id => ({ id, received: 1, verified: 1, checked: 1, unchecked: 0 })) };
}
async function init(t) {
  const { db, store } = await fixture(t);
  Object.assign(process.env, { TRAVEL_NEWS_OPENAI_KEY: 'fake-only', TRAVEL_NEWS_MODEL: 'fixture', TRAVEL_NEWS_DAILY_LIMIT: '50' });
  await edit({ revision: 0, action: 'mode', mode: 'auto' }, store, start);
  const cycle = (at, items, writer, options) => tick(store, {
    clock: () => at, run: async () => scan(at, items), writer, ...options,
  });
  return { db, store, cycle };
}
async function legacyHold(t, source = bus, reason = withheld) {
  const ctx = await init(t);
  const { db, store } = ctx;
  await store.saveSnapshot(scan(start, [source]));
  await runDesk(async () => reason, store, () => start);
  const last = (await store.head())._id;
  await db.collection('TravelNews').updateOne({ _id: last }, { $set: { 'item.rulesVersion': 2 } });
  return ctx;
}
function modelResponse(data) {
  return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: JSON.stringify(data) }] }] });
}
test('confirmed TriMet v2 source hold gets one fresh review under same ID, local illustration on outage, later scans inert', async t => {
  const { store, cycle } = await legacyHold(t);
  const calls = [];
  const writer = (notice, opts) => writeDraft(notice, { ...opts, now: next, fetcher: async (url, options) => {
    if (url === bus.url) return new Response(html.replace(trimet.title, bus.title));
    const type = JSON.parse(options.body).text.format.name;
    calls.push(type);
    return modelResponse(type === 'travel_report' ? { issue: 'none', copy } : audit);
  } });
  await cycle(next, [bus], writer, { photos: async () => { throw new Error('offline'); } });
  const first = await count(store);
  assert.equal(first.status, 'complete');
  assert.deepEqual([first.found, first.eligible, first.started, first.drafts, first.published], [1,1,1,0,1]);
  const state = await store.read();
  assert.equal(state.items.length, 1);
  const [entry] = (await readPublic(store, next)).published;
  assert.equal(entry.story.id, noticeId(bus.url, bus.title));
  assert.equal(entry.story.through, '2026-12-31');
  assert.equal(entry.story.photo.provider, 'illustration');
  assert.match(entry.story.photo.src, /^\/travel-news\/covers\/(rail|bus)\.webp$/);
  assert.equal(state.events[0].diagnostic.retry, true);
  await cycle(third, [bus], writer);
  assert.deepEqual(calls, ['travel_report','travel_review']);
  assert.equal((await count(store)).reasons[0].code, 'already_published');
  const usage = await store.usage(await store.head(), '2026-12-30');
  assert.deepEqual([usage.month.used, usage.month.attempts], [1,2]);
});

test('a declined retry goes to an editor and is never silently repeated, even on the following day', async t => {
  const { store, cycle } = await legacyHold(t);
  let calls = 0;
  const writer = async () => {
    calls++;
    return { copy, stage: 'facts', code: 'fact_mismatch', reason: 'Check unsupported figure "secret".' };
  };
  await cycle(next, [bus], writer);
  const result = await count(store);
  assert.equal(result.reasons[0].next, 'editor_review');
  assert.equal(result.drafts, 1);
  for (const at of [third, fourth]) await cycle(at, [bus], writer);
  assert.equal(calls, 1);
  assert.equal((await store.read()).items[0].copy.title, copy.title);
  assert.equal((await readPublic(store, fourth)).published.length, 0);
});

test('urgency ordering, sensitive NPS blank review card, expired notice, duplicate and editorial refusal reconcile', async t => {
  const { store, cycle } = await init(t);
  const jobs = [];
  await cycle(third, [other, nps, { ...other, date: '2026-12-25', title: 'Earlier flight', url: other.url+'old' },
    bus, { ...bus, title: 'Portland has free rides for New Year’s Eve', url: bus.url+'earlier/' }], async notice => {
    jobs.push(notice.publisher);
    if (notice.publisher === 'trimet') return { copy, reason: '' };
    return { stage: 'review', code: 'unsupported', reason: 'Private' };
  });
  assert.deepEqual(jobs, ['trimet','pit']);
  const f = await count(store);
  assert.deepEqual([f.found, f.eligible, f.rejected, f.started, f.drafts, f.published, f.deferred], [5,2,3,2,2,1,0]);
  assert.deepEqual(f.reasons.map(r => r.code).sort(), ['already_covered','outside_window','published','risk','unsupported']);
  const editor = (await dashboard(store, third)).items.find(i => i.notice.publisherId === 'nps');
  assert.equal(editor.status, 'draft');
  assert.equal(editor.copy, null);
  assert.equal(editor.diagnostic.next, 'editor_review');
  assert.equal(editor.aiDrafted, false);
  assert.equal((await store.usage(await store.head(), '2026-12-30')).day.attempts, 2);
});

test('a source outage is retried only after a new verification, not from cache or within the same cycle', async t => {
  const { cycle, store } = await init(t);
  let calls = 0;
  const writer = async () => { calls++; return { reason: 'Private', stage: 'source', code: 'source_http_503', technical: true }; };
  await cycle(start,[other],writer);
  assert.equal((await count(store)).reasons[0].next, 'retry_once');
  await runDesk(writer, store, () => start);
  await cycle(next,[other],writer,{ run: async () => {
    const s = scan(next,[other]); s.items[0].checkedAt = start.toISOString(); return s;
  } });
  assert.equal((await count(store)).reasons[0].code, 'cached');
  assert.equal(calls, 1);
  await cycle(third,[other],writer);
  assert.equal((await count(store)).reasons[0].next,'editor_review');
  await cycle(fourth,[other],writer);
  assert.equal(calls,2);
});
test('no exemption for a different risk, an editorial rejection or a dismissed or expired TriMet notice', async t => {
  for (const [source, why, at, dismiss] of [
    [other, withheld, next], [bus, { ...withheld, stage:'review' }, next], [bus, withheld, next, true],
    [bus, withheld, new Date('2027-01-01T05:00:00Z')],
  ]) {
    const { cycle, store } = await legacyHold(t,source,why);
    if (dismiss) await edit({ action:'discard', id:noticeId(bus.url,bus.title), revision:(await store.head())._id },store,start);
    let jobs = 0;
    await cycle(at,[source],async () => { jobs++; return { copy, reason:'' }; });
    assert.equal(jobs,0);
    assert.equal((await count(store)).published,0);
  }
});
test('diagnostics route only returns allowed aggregate values for old and new scans, no IDs, bodies, errors or keys', async t => {
  const { db, store, cycle } = await legacyHold(t);
  const extra = { ...other, title: 'New flights to London', url: other.url+'lon/' };
  await cycle(next,[other, extra],async item => item.url === extra.url ?
    { stage:'review', code:'unsupported', reason:'privatetext' } :
    { stage:'writer-private',code:'private-marker', reason:'privatetext' });
  const app = express();
  app.use('/travel-news', travelNewsRouter(() => db));
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening'); t.after(()=>server.close());
  const result=await fetch('http://127.0.0.1:'+server.address().port+'/travel-news/public?view=diagnostics');
  assert.equal(result.status,200);
  assert.match(result.headers.get('cache-control'),/no-store/);
  const body=await result.json();
  assert.equal(body.version,1);
  assert.doesNotMatch(JSON.stringify(body), /fake-only|private|secret|https?:|acf65f4a75|sourceDigest|articleId|title|original notice|Portland/i);
  assert.equal(body.cycles[1].status,'legacy');
  assert.equal(body.cycles[1].eligible,null);
  assert.equal(body.cycles[1].reasons[0].code,'risk');
  assert.equal(body.cycles[0].reasons[0].code,'unknown');
  assert.equal(body.cycles[0].editorial,1);
  assert.equal(body.cycles[0].started,2);
  assert.equal(body.cycles[0].drafts,2);
  assert.equal(body.cycles[0].published,0);
  assert.equal((await store.read()).items.length,3);
});

test('prioritize free transit before the five-article cap and report the unexamined count', async () => {
  const feed = sources.find(s => s.id === 'trimet');
  const records = Array.from({ length: 6 }, (_, i) => ['New station opens on route '+i, 'https://news.trimet.org/service/'+i]);
  records.push([bus.title, bus.url]);
  const rss = '<rss><channel>'+records.map(([title,url]) =>
    '<item><title>'+title+'</title><link>'+url+'</link><pubDate>2026-12-29</pubDate></item>').join('')+'</channel></rss>';
  const hits=[];
  const result=await collect({ feeds:[feed], now:third,makeReader:()=>async url=>{
    if(url===feed.url) return {url,body:rss};
    hits.push(url);
    return { url,body:'<h1>'+records.find(r=>r[1]===url)[0]+'</h1><meta property="article:published_time" content="2026-12-29">' };
  }});
  assert.equal(hits[0],bus.url);
  assert.equal(result.items.length,5);
  assert.equal(result.sources[0].unchecked,2);
});

test('independent publisher outages do not suppress a healthy source, no eligibility from cache', async t => {
  const { cycle, store } = await init(t);
  const list=['delta','alaska','bna'].map(publisher=>({ ...other, publisher,
    url: new URL('/launch/', sources.find(s => s.id === publisher).url).href,
    title:'New nonstop flights in May by '+publisher }));
  await cycle(third, [...list,other], async item => item.publisher === 'pit' ? {copy,reason:''} :
    { stage:'source', code:'source_fetch', technical:true, reason:'Private' });
  const view=await count(store);
  assert.deepEqual([view.technical,view.editorial,view.published,view.started],[3,0,1,4]);
});
test('quota deferral and interrupted jobs remain visible without spending additional slots', async t => {
  const { cycle, store } = await init(t);
  process.env.TRAVEL_NEWS_DAILY_LIMIT = '1';
  await cycle(third, [other,bus],async ()=>({copy,reason:''}));
  const view=await count(store);
  assert.deepEqual([view.found,view.eligible,view.published,view.deferred],[2,2,1,1]);
  assert.equal(view.reasons.find(x=>x.code==='quota').next,'wait_for_slot');
  const { cycle: again, store: different } = await init(t);
  let stopped = false;
  await assert.rejects(again(third,[other],async()=>{ stopped=true; return {copy,reason:''}; },
    { stopping:()=>stopped }),/stopping/);
  const interrupted=await count(different);
  assert.deepEqual([interrupted.status,interrupted.unresolved,interrupted.published],['partial',1,0]);
});
test('Hyatt and Vashon IDs already published in the journal never restart when a higher priority notice arrives',async t=>{
  const {cycle,store}=await init(t);
  const pins = require('../../travel-news/photo-library/verified.json');
  const hotel={publisher:'hyatt',category:'Destinations',url:pins.find(p=>p.article.includes('hyatt')).article,
    title:'Hyatt Regency Penang Opens In The Northern Peninsular Of Malaysia',date:'2026-12-29'};
  const ferry={publisher:'kingcounty',category:'Destinations',url:pins.find(p=>p.article.includes('kingcounty')).article,
    title:'Vashon will return to seven-day-a week Water Taxi Service in Spring 2027',date:'2026-12-28'};
  const ids = [noticeId(hotel.url,hotel.title),noticeId(ferry.url,ferry.title)];
  assert.ok(ids[0].endsWith('70c7a58d2e') && ids[1].endsWith('2f19d7e073'));
  // Seed two existing published records through the normal validation path.
  const sample = require('./fixtures/news-copy.cjs');
  await cycle(start,[hotel,ferry],async it=>({copy:it.publisher==='hyatt'?sample:copy, reason:''}));
  assert.equal((await count(store)).published,2);
  const jobs=[];
  await cycle(next,[hotel,ferry,bus],async n=>{jobs.push(n.publisher);return withheld;});
  assert.deepEqual(jobs,['trimet']);
  const res=await count(store);
  assert.equal(res.reasons.filter(x=>x.code==='already_published').length,2);
  assert.equal(res.started,1);
});

test('a prior v2 manual draft of the exact offer remains visible with the shorter display window', async t=>{
  const {store,db} = await legacyHold(t);
  const id=noticeId(bus.url,bus.title);
  const cmd=async action=>edit({ revision:(await store.head())._id, action, id, copy },store,start);
  await cmd('save');
  await cmd('publish');
  await db.collection('TravelNews').updateOne({_id:(await store.head())._id},{$set:{'item.through':'2027-01-11'}});
  const view = await readPublic(store,third);
  assert.equal(view.published[0].story.through,'2026-12-31');
  assert.equal(view.published[0].story.autoPublished,false);
  assert.equal((await store.usage(await store.head(),'2026-12-30')).month.used,0);
});

test('worker sends only numeric cover diagnostics for the matching scan and keeps the auto count', async t => {
  const { db, store, cycle } = await init(t);
  const { enrichPublished } = require('../../travel-news/newsPhotos');
  await cycle(next,[bus],async()=>({copy,reason:''}),{
    photos: async options => enrichPublished(db,{...options,reviewedOnly:true,
      fetcher:async()=>{throw Error('unexpected network');}}),
  });
  const flow=await count(store);
  assert.equal(flow.published,1);
  assert.equal(flow.covers.status,'complete');
  assert.deepEqual([flow.covers.checked,flow.covers.attached,flow.covers.reviewed,flow.covers.imageAttempts],[1,1,1,0]);
  assert.doesNotMatch(JSON.stringify(flow.covers),/http|Truflip|TriMet|\.webp|sha256|visual/);
  await cycle(third,[bus],async()=>{throw Error('duplicate');},{photos:async()=>{throw Error('private');}});
  const {cycles}=await store.diagnostics(await store.head());
  assert.equal(cycles[0].covers.status,'failed');
  assert.equal(cycles[1].covers.reviewed,1);
  assert.doesNotMatch(JSON.stringify(cycles),/private/);
});

test('a verified tip survives the journal and API, disappears after removal by the editor and never costs a second publication', async t => {
  const { store, cycle } = await init(t);
  const base = require('./fixtures/news-copy.cjs');
  const report = { ...base, title: 'Sample Bay gets a weekend route from Pittsburgh International Airport' };
  const paragraph = 'The Airport Flyer connects Oakland to the airport in Pittsburgh.';
  const full = structuredClone(report);
  full.sections[1].paragraphs.push(paragraph);
  const write = async () => ({ copy: full, contextId: 'pit-ground', contextParagraph: paragraph, reason: '' });
  await cycle(start, [other], write, { photos: async () => ({}) });
  const first = (await readPublic(store, start)).published;
  assert.equal(first.length, 1);
  const entry = first[0];
  assert.match(entry.details.references[0].href, /^https:\/\/flypittsburgh\.com\//);
  assert.equal(entry.details.sections[1].paragraphs.at(-1), paragraph);
  const ui = await dashboard(store, start);
  assert.deepEqual(ui.items[0].references, entry.details.references);
  assert.doesNotMatch(JSON.stringify([first, ui]), /contextId|contextHash|contextParagraph|paragraphSha256|travelerDecision|tipEvidence/);
  assert.equal((await count(store)).published, 1);
  const id = entry.story.id;
  await edit({ action: 'withdraw', revision: ui.revision, id }, store, start);
  const revision = (await dashboard(store, start)).revision;
  await edit({ action: 'save', revision, id, copy: report, contextId: 'pit-ground', references: entry.details.references }, store, start);
  assert.equal((await dashboard(store, start)).items[0].references, undefined);
  assert.equal((await readPublic(store, start)).published.length, 0);
});
