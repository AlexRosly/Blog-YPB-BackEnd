'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { fixture } = require('./mongo.cjs');
const { edit, runDesk, readPublic } = require('../../travel-news/desk');
const { localCover, checkedCover } = require('../../travel-news/newsCovers');
const { drawCover, mayIllustrate } = require('../../travel-news/newsIllustration');
const { enrichPublished } = require('../../travel-news/newsPhotos');
const { readAsset } = require('../../travel-news/newsPhotoAssets');
const { topics } = require('../../travel-news/newsPhotoRules');
const { selectPhoto } = require('../../travel-news/newsPhotoSelect');
const { trimet, copy: portland } = require('./fixtures/tri-portland.cjs');
const copy = require('./fixtures/news-copy.cjs');
const now = new Date('2026-12-30T10:10:00Z');
const day = '2026-12-30';
const clock = () => now;
const flight = { publisher: 'pit', category: 'Flights', title: 'Pittsburgh adds new flights to Sample Bay',
  url: 'https://blueskypit.com/flight-to-sample-bay/', date: day };
const max = { ...portland, title: 'TriMet offers free New Year’s Eve rides and later MAX service' };
const absent = async () => undefined;
const deny = async () => { throw new Error('unexpected network'); };
const image = async (width = 1536) => sharp({ create: { width, height: 864, channels: 3,
  background: '#385570' } }).webp().toBuffer();
const answer = buf => Response.json({ data: [{ b64_json: buf.toString('base64') }] });

async function setup(t, item = flight, body = copy) {
  const { db, store } = await fixture(t);
  Object.assign(process.env, { TRAVEL_NEWS_OPENAI_KEY: 'offline-secret', TRAVEL_NEWS_MODEL: 'mock-only',
    TRAVEL_NEWS_DAILY_LIMIT: '50', TRAVEL_NEWS_AI_COVERS_ENABLED: 'true' });
  const change = async command => edit({ revision: (await store.head())?._id || 0, ...command }, store, now);
  await change({ action: 'mode', mode: 'auto' });
  await store.saveSnapshot({ version: 1, generatedAt: now.toISOString(), sources: [{ id: item.publisher }],
    items: [{ ...item, checkedAt: now.toISOString() }] }, { dailyLimit: 50, monthlyLimit: 1500, perScan: 13 });
  await runDesk(async () => ({ copy: body, reason: '' }), store, clock);
  const photo = async () => (await readPublic(store, now)).published[0].story.photo;
  const usage = async () => store.usage(await store.head(), day);
  return { db, store, photo, usage, change };
}

test('TriMet MAX before holiday names; reviewed-only backfill bypasses old miss and never calls a provider', async t => {
  const row = { notice: { publisherId: 'trimet', title: trimet.title }, copy: max };
  assert.deepEqual(topics(row), ['TriMet MAX']);
  const { db, photo, usage } = await setup(t, trimet, max);
  const before = await usage();
  assert.equal((await photo()).src, '/travel-news/covers/rail.webp');
  assert.equal((await enrichPublished(db, { clock, select: absent })).noMatch, 1);
  let calls = 0;
  const config = { reviewedOnly: true, clock, generate: true, imageFetcher: deny,
    fetcher: async () => { calls++; return deny(); } };
  assert.equal((await enrichPublished(db, config)).attached, 1);
  const cover = await photo();
  assert.deepEqual([cover.provider, cover.credit, cover.license], ['commons', 'Truflip99', 'CC BY 4.0']);
  assert.match(cover.caption, /2025/);
  assert.equal((await enrichPublished(db, config)).checked, 0);
  assert.equal(calls, 0);
  assert.deepEqual(await usage(), before);
});

test('one image request after a photo miss, public disclosure, both WebPs, no new starts, real photo upgrade', async t => {
  const { db, store, photo, usage } = await setup(t);
  const before = await usage();
  assert.equal((await photo()).src, '/travel-news/covers/flight.webp');
  const order = [];
  const opts = { clock, select: async () => { order.push('photos'); }, generate: true, imageFetcher: async (url, opts) => {
    order.push('drawing');
    assert.equal(url, 'https://api.openai.com/v1/images/generations');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers.Authorization, 'Bearer offline-secret');
    const body = JSON.parse(opts.body);
    assert.equal(body.n, 1);
    assert.equal(body.output_format, 'webp');
    assert.match(body.prompt, /Pittsburgh/);
    assert.doesNotMatch(body.prompt, /https|offline-secret|private/);
    return answer(await image());
  } };
  const results = await Promise.all([enrichPublished(db, opts), enrichPublished(db, opts)]);
  assert.equal(results.reduce((n, r) => n + (r.illustrated || 0), 0), 1);
  assert.deepEqual(order, ['photos','drawing']);
  const art = await photo();
  assert.equal(art.provider, 'illustration');
  assert.match(art.alt, /^AI illustration/);
  assert.match(art.src, /^\/travel-news\/photos\/[0-9a-f]{64}\.webp$/);
  assert.doesNotMatch(JSON.stringify(art), /sha256|license|offline-secret|api\.openai|b64_json/);
  const row = (await store.read()).items[0];
  assert.equal(checkedCover({ ...art, license: 'CC BY 4.0' }, row.photoEvidence, row), undefined);
  for (const width of [768,1200]) {
    const m = await sharp(await readAsset(db, row.photoEvidence.assetId, width)).metadata();
    assert.deepEqual([m.width,m.height,m.format], [width,width * 9/16,'webp']);
  }
  const later = () => new Date(+now + 25*3600000);
  await enrichPublished(db, { ...opts, clock: later });
  assert.equal(order.filter(v => v==='drawing').length, 1);
  const real = await selectPhoto({ notice: { publisherId: 'trimet', href: trimet.url }, copy: max }, { skipPublisher: true });
  const next = () => new Date(+now + 50*3600000);
  const licensed = { ...real, photo: { ...real.photo, provider: 'publisher', href: flight.url, title: 'Sample Bay Airport',
    credit: 'Example Photographer', caption: 'A plane at Sample Bay Airport.', alt: 'A plane at Sample Bay Airport.' } };
  assert.equal((await enrichPublished(db, { ...opts, clock: next, select: async () => licensed })).attached, 1);
  assert.equal((await photo()).provider, 'publisher');
  assert.deepEqual(await usage(), before);
});

test('timeout does not spend article quota or retry a possibly paid call, even across restarts', async t => {
  const { db, photo, usage } = await setup(t);
  const before = await usage();
  let attempts = 0;
  const opts = { select: absent, clock, generate: true, imageFetcher: async () => { attempts++; throw Error('private key'); } };
  const first = await enrichPublished(db, opts);
  assert.equal(first.imageErrors, 1);
  await enrichPublished(db, { ...opts, clock: () => new Date(+now + 7*3600000) });
  assert.equal(attempts, 1);
  assert.equal((await photo()).src, '/travel-news/covers/flight.webp');
  assert.doesNotMatch(JSON.stringify(await db.collection('TravelNewsPhotoJobs').find().toArray()),/private key|offline-secret/);
  assert.deepEqual(await usage(), before);
});

test('image calls require the worker flag, a current, non-sensitive auto story and an explicit opt-in', async t => {
  const { db, store } = await setup(t);
  const row = (await store.read()).items[0];
  assert.equal(mayIllustrate(row, day), true);
  assert.equal(mayIllustrate(row, '2027-02-01'), false);
  for (const change of [{ status: 'withdrawn' }, { status: 'draft' }, { autoPublished: false },
    { notice: { ...row.notice, category: 'Travel Alerts' } }, { copy: { ...copy, summary: 'Danger from wildfires' } }]) {
    assert.equal(mayIllustrate({ ...row, ...change }, day), false);
  }
  let calls = 0;
  const options = { clock, select: absent, imageFetcher: async () => { calls++; return deny(); } };
  await enrichPublished(db, options);
  process.env.TRAVEL_NEWS_AI_COVERS_ENABLED = 'false';
  await enrichPublished(db, { ...options, generate: true, clock: () => new Date(+now + 25*3600000) });
  assert.equal(calls, 0);
});

test('malformed, undersized, redirected, untrusted and non-image payloads are rejected locally', async () => {
  const row = { notice: { publisherId: 'pit', category: 'Flights' }, copy };
  for (const mock of [() => Response.redirect('https://example.org/'), () => Response.json({data:[{url:'https://example.org/'}]}),
    () => answer(Buffer.from('not an image')), async () => answer(await image(640)),
    () => new Response('x',{headers:{'Content-Type':'application/json','Content-Length':'200000000'}})]) {
    await assert.rejects(drawCover(row, 'offline', mock, 10000));
  }
  assert.equal(localCover(row).src, '/travel-news/covers/flight.webp');
});

test('withdrawal while generating a cover cannot restore a story or attach a stale illustration', async t => {
  const { db, store, change } = await setup(t);
  const id = (await store.read()).items[0].id;
  const result = await enrichPublished(db, { clock, select: absent, generate: true, imageFetcher: async () => {
    await change({ action: 'withdraw', id });
    return answer(await image());
  } });
  assert.equal(result.changed, 1);
  assert.equal((await readPublic(store, now)).published.length, 0);
  assert.equal((await store.read()).items[0].photo, undefined);
});

test('a short time budget defers drawing, keeps an immediate cover and preserves the single attempt', async t => {
  const { db, photo } = await setup(t);
  let calls = 0;
  const opts = { clock, select: absent, generate: true, imageFetcher: async () => { calls++; return answer(await image()); } };
  const short = await enrichPublished(db, { ...opts, timeout: 25000 });
  assert.equal(short.deferred, 1);
  assert.equal(calls, 0);
  assert.equal((await photo()).src, '/travel-news/covers/flight.webp');
  const later = () => new Date(+now + 7*3600000);
  assert.equal((await enrichPublished(db, { ...opts, clock: later })).illustrated, 1);
  assert.equal(calls, 1);
});

test('a real reviewed photo wins even with AI enabled, with zero image requests', async t => {
  const { db, photo } = await setup(t, trimet, max);
  let calls = 0;
  const result = await enrichPublished(db, { clock, generate: true, fetcher: async () => new Response('', { status: 403 }),
    imageFetcher: async () => { calls++; return deny(); } });
  assert.equal(result.attached, 1);
  assert.equal((await photo()).provider, 'commons');
  assert.equal(calls, 0);
});

test('history reserves images across publishers, withdrawal, process restart and differently encoded copies', async t => {
  const { photoHistory } = require('../../travel-news/newsPhotoHistory');
  const { visualKey } = require('../../travel-news/newsPhotoSimilarity');
  const { db, store, change } = await setup(t, trimet, max);
  await enrichPublished(db, { clock, reviewedOnly: true, fetcher: deny });
  const row = (await store.read()).items[0];
  const other = 'another-publisher';
  await change({action: 'withdraw', id: row.id});
  const history = photoHistory(db);
  await history.refresh((await store.head())._id);
  const evidence = row.photoEvidence;
  assert.equal(history.used(other, {photo:{src:row.photo.src}}),true);
  assert.equal(history.used(other, {photo:{provider:'commons',href:row.photo.href}}),true);
  assert.equal(history.used(other, {evidence:{sha256:evidence.sha256}}),true);
  assert.equal(history.used(other, {evidence:{original:evidence.original}}),true);
  assert.equal(history.used(row.id, {photo:row.photo, evidence}),false);
  const saved = await readAsset(db,row.photo.src.split('/').at(-1).slice(0,-5),768);
  const recoded = await sharp(saved).resize(1200,675).webp({ quality:55 }).toBuffer();
  assert.equal(history.used(other, {evidence:{visual:await visualKey(recoded)}}),true);
  assert.equal(history.used(other, {evidence:{visual:await visualKey(await sharp(await image(1200)).resize(1200,675).webp().toBuffer())}}),false);
});

test('a newly committed duplicate between selection and attach loses the race without changing quota', async t => {
  const { db, store, usage, photo } = await setup(t, trimet, max);
  const before = await usage();
  const result = await enrichPublished(db, { clock, select: async (item, options) => {
    const picked = await selectPhoto(item,options);
    const state = await store.read();
    const other = 'competing-story';
    const { _id,settings } = await store.head();
    await store.append(_id,settings,{ articleId: other, item: {
      id: other, status:'published', photo:picked.photo, photoEvidence:picked.evidence,
    }, event:{ action:'photo attached', id:other, at:now.toISOString() } });
    assert.equal(state.revision,_id);
    return picked;
  } });
  assert.equal(result.duplicate,1);
  assert.equal(result.attached,0);
  assert.equal((await photo()).src,'/travel-news/covers/rail.webp');
  assert.deepEqual(await usage(),before);
});

test('the existing diagnostics view exposes allowlisted numbers, not questions, IDs, photos or keys', async t => {
  const { store, usage } = await setup(t);
  const prior = await usage();
  const head = await store.head();
  await store.saveSelection(now.toISOString(),[],true);
  await store.saveCovers(now.toISOString(), {status:'complete', checked:4, openverse:2,
    sourceMatches:5, duplicates:2, unverified:2, photoSubjects:['secret'], error:'private',
    title:'personal', secretKey:'do-not-echo', imageErrors:'credential', assetErrors:-1});
  const view = (await store.diagnostics(await store.head())).cycles[0].covers;
  assert.equal(view.status,'complete');
  assert.deepEqual([view.checked,view.openverse,view.duplicates,view.imageErrors,view.assetErrors],[4,2,2,0,0]);
  assert.doesNotMatch(JSON.stringify(view),/personal|secret|private|credential|do-not-echo/i);
  assert.deepEqual(await store.head(),head);
  assert.deepEqual(await usage(),prior);
});

test('a blocked search keeps the local cover and does not consume the one paid opportunity', async t => {
  const { db, photo, usage } = await setup(t);
  const prior=await usage();
  let calls = 0;
  const options={ clock, generate:true, imageFetcher:async()=>{calls++;return answer(await image());} };
  const first=await enrichPublished(db,{...options,select:deny});
  assert.equal(first.failed,1);
  assert.equal(calls,0);
  assert.equal((await photo()).src,'/travel-news/covers/flight.webp');
  const next=await enrichPublished(db,{...options,select:absent,clock:()=>new Date(+now+7*3600000)});
  assert.equal(next.illustrated,1);
  assert.equal(calls,1);
  assert.deepEqual(await usage(),prior);
});

test('source fallback gets at most two opportunities to upgrade, without replacing a source with itself', async t => {
  const { db, store, usage }=await setup(t);
  const before=await usage();
  const pin=await selectPhoto({notice:{publisherId:'trimet',href:trimet.url},copy:max},{reviewedOnly:true});
  const picked={...pin,photo:{...pin.photo,provider:'publisher',href:flight.url},
    evidence:{...pin.evidence,sourceFallback:true,method:'image-license'}};
  const pass=hours=>enrichPublished(db,{clock:()=>new Date(+now+hours*3600000),select:async()=>picked,generate:true,imageFetcher:deny});
  assert.equal((await pass(0)).attached,1);
  const after=await store.head();
  assert.equal((await pass(25)).checked,1);
  assert.equal((await pass(50)).checked,1);
  assert.equal((await pass(75)).checked,0);
  assert.deepEqual(await store.head(),after);
  assert.deepEqual(await usage(),before);
});
