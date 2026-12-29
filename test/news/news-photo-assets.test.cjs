'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash } = require('node:crypto');
const sharp = require('sharp');
const { fixture } = require('./mongo.cjs');
const { prepareImage, saveAsset, readAsset } = require('../../travel-news/newsPhotoAssets');

const url = 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Photo.jpg';
const hash = (buf, alg = 'sha256') => createHash(alg).update(buf).digest('hex');
const photo = (width = 1440, height = 960) =>
  sharp({ create: { width, height, channels: 3, background: '#ef5712' } });
const respond = (type, body, status = 200, headers = {}) =>
  async () => new Response(body, { status, headers: { 'Content-Type': type, ...headers } });

test('photo processing binds downloads to checked bytes, normalizes orientation and strips metadata', async () => {
  const buf = await photo(720, 1280).withMetadata({ orientation: 6 }).jpeg().toBuffer();
  const originalSha256 = hash(buf);
  const expected = { sha1: hash(buf, 'sha1'), sha256: originalSha256 };
  const fetcher = async (target, init) => {
    assert.equal(target, url);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.headers.Authorization, undefined);
    assert.match(init.headers['User-Agent'], /TheWandered.*https:/);
    assert.ok(init.signal instanceof AbortSignal);
    return respond('image/jpeg; charset=binary', buf)();
  };
  const asset = await prepareImage(url, fetcher, undefined, expected);
  assert.equal(asset.originalSha256, originalSha256);
  assert.equal(asset.id, hash(Buffer.concat([asset.large, asset.small])));
  for (const [variant, w, h] of [[asset.large, 1200, 675], [asset.small, 768, 432]]) {
    const metadata = await sharp(variant).metadata();
    assert.deepEqual([metadata.format, metadata.width, metadata.height], ['webp', w, h]);
    assert.equal(metadata.exif, undefined);
    assert.equal(metadata.orientation, undefined);
    assert.equal(metadata.hasProfile, false);
  }
  for (const pin of [{ sha1: '0'.repeat(40) }, { sha256: '0'.repeat(64) }, { sha1: '' }]) {
    await assert.rejects(prepareImage(url, fetcher, undefined, pin), /rights check/);
  }
});

test('only exact approved HTTPS hosts can be fetched and a redirect never results in another request', async () => {
  let calls = 0;
  const denied = async () => { calls++; return new Response(null, { status: 302, headers: { location: url } }); };
  for (const bad of [null, 'file:///source', url.replace('https:', 'http:'), url + '#fragment', url + '?token',
    url + '?', url + '#', url.replace('.org/', '.org:8080/'), url.replace('upload.', 'name:secret@upload.'),
    url.replace('upload.', 'evilupload.'), url.replace('upload.', 'other.upload.'), 'https://127.0.0.1/icon.jpg',
    'https://u.example/path']) await assert.rejects(prepareImage(bad, denied));
  assert.equal(calls, 0);
  await assert.rejects(prepareImage('https://u.example/path', denied, new Set(['u.example'])), /Invalid photo response/);
  assert.equal(calls, 1);
});

test('timeouts, excessive declared and streamed bytes, animation and content type spoofing fail closed', async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort());
  await assert.rejects(prepareImage(url, respond('image/jpeg', Buffer.from('x'))), { name: 'AbortError' });
  assert.equal(timeout.mock.calls[0].arguments[0], 12000);
  timeout.mock.restore();
  const max = 16 * 1024 * 1024;
  const block = Buffer.alloc(1024 * 1024);
  let cancelled = false;
  const stream = new ReadableStream({ pull(controller) { controller.enqueue(block); }, cancel() { cancelled = true; } });
  await assert.rejects(prepareImage(url, respond('image/png', stream)), /exceeds byte limit/);
  assert.ok(cancelled);
  await assert.rejects(prepareImage(url, respond('image/png', block, 200, { 'Content-Length': max + 1 })), /Invalid photo response/);
  const png = await photo().png().toBuffer();
  const animated = Buffer.concat([png.subarray(0, 33), Buffer.from('000000086163544C', 'hex'), png.subarray(33)]);
  const webp = await photo().withMetadata().webp().toBuffer();
  assert.equal(webp.toString('latin1', 12, 16), 'VP8X');
  webp[20] |= 2;
  for (const [type, bytes] of [['image/jpeg', png], ['image/png', animated], ['image/webp', webp],
    ['image/jpeg', '<svg width="1200" height="675"></svg>'], ['image/svg+xml', png],
    ['text/html', png], ['image/png', png.subarray(0, 50)], ['image/jpeg', Buffer.from('ffd8ff00', 'hex')]]) {
    await assert.rejects(prepareImage(url, respond(type, bytes)));
  }
});

test('minimum dimensions apply after EXIF rotation and high pixel counts are rejected even in small files', async () => {
  for (const [w, h, orientation] of [[1199, 675, 1], [1200, 674, 1], [1200, 675, 6]]) {
    const buf = await photo(w, h).withMetadata({ orientation }).jpeg().toBuffer();
    await assert.rejects(prepareImage(url, respond('image/jpeg', buf)), /unsuitable/);
  }
  // Change only the JPEG frame header instead of allocating a huge image.
  const big = await photo().jpeg().toBuffer();
  const offset = big.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(offset > 0);
  big.writeUInt16BE(6400, offset + 5);
  big.writeUInt16BE(6400, offset + 7);
  await assert.rejects(prepareImage(url, respond('image/jpeg', big)), /pixel limit|unsuitable/i);
  for (const type of ['png', 'webp']) {
    const img = await photo(1200, 675)[type]().toBuffer();
    assert.ok((await prepareImage(url, respond('image/' + type, img))).large.length);
  }
});

test('MongoDB saves immutable derivatives once, serves exact widths and keeps the news journal untouched', async t => {
  const { db, store } = await fixture(t);
  const asset = await prepareImage(url, respond('image/jpeg', await photo().jpeg().toBuffer()));
  const { id } = asset;
  assert.equal(await readAsset(db, id, 1200), null);
  await saveAsset(db, asset);
  await saveAsset(db, asset);
  assert.equal(await db.collection('TravelNewsPhotos').countDocuments(), 1);
  const doc = await db.collection('TravelNewsPhotos').findOne({ _id: id });
  assert.deepEqual(Object.keys(doc).sort(), ['_id', 'large', 'small']);
  assert.equal(await store.head(), null);
  assert.deepEqual(await readAsset(db, id, 1200), asset.large);
  assert.deepEqual(await readAsset(db, id, '768'), asset.small);
  for (const [key, width] of [[id, 300], [id, '768.0'], [id, ['1200']], [id, true], [id + '/file', 1200],
    [{ $exists: true }, 1200]]) assert.equal(await readAsset(db, key, width), null);
  await assert.rejects(saveAsset(db, { ...asset, small: asset.large }), /Invalid photo asset/);
  await db.collection('TravelNewsPhotos').updateOne({ _id: id }, { $set: { large: Buffer.from('invalid') } });
  assert.equal(await readAsset(db, id, 1200), null);
});
