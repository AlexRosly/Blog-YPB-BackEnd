'use strict';

const { createHash } = require('node:crypto');
const maxBytes = 16 * 1024 * 1024;
const maxPixels = 36_000_000;
const maxVariant = 1024 * 1024;
const assetId = /^[a-f0-9]{64}$/;
const mimeTypes = new Map([['image/jpeg', 'jpeg'], ['image/png', 'png'], ['image/webp', 'webp']]);

function checkedUrl(input, allowedHosts) {
  // Only the selector supplies host names. No URL is accepted from public requests.
  const raw = input instanceof URL ? input.href : input;
  if (typeof raw !== 'string' || raw.length > 2048 ||
      !/^https:\/\/[a-z0-9.-]+\//i.test(raw) || /[?#\\\s\x00-\x1f\x7f]/.test(raw)) {
    throw new Error('Invalid photo URL');
  }
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname) ||
      !(allowedHosts instanceof Set ? allowedHosts.has(url.hostname) :
        Array.isArray(allowedHosts) && allowedHosts.includes(url.hostname))) {
    throw new Error('Unapproved photo host');
  }
  return url.href;
}

// libpng can silently read an animated PNG as its first frame. Check the
// container before decoding. Also reject animated WebP even with one frame.
function staticRaster(buf, format) {
  if (format === 'jpeg') return buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (format === 'webp') {
    return buf.length > 20 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.readUInt32LE(4) + 8 === buf.length &&
      buf.toString('latin1', 8, 12) === 'WEBP' &&
      (/^VP8[ L]$/.test(buf.toString('latin1', 12, 16)) ||
        (buf.toString('latin1', 12, 16) === 'VP8X' && !(buf[20] & 2)));
  }
  if (format !== 'png' || buf.toString('hex', 0, 8) !== '89504e470d0a1a0a') return false;
  for (let i = 8; i + 12 <= buf.length;) {
    const type = buf.toString('latin1', i + 4, i + 8);
    if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') return false;
    i += 12 + buf.readUInt32BE(i);
    if (type === 'IEND') return i === buf.length;
  }
  return false;
}

async function download(url, fetcher) {
  const signal = AbortSignal.timeout(12000);
  const response = await fetcher(url, {
    signal, credentials: 'omit', redirect: 'error',
    headers: { 'User-Agent': 'TheWandered/1.0 (https://www.thewandered.com/travel-news)',
      Accept: 'image/jpeg, image/png, image/webp' },
  });
  const format = mimeTypes.get(response.headers.get('content-type')?.split(';')[0].trim().toLowerCase());
  if (!format || response.status !== 200 || response.redirected || (response.url && response.url !== url) ||
      !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('Invalid photo response');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error('Photo exceeds byte limit');
    chunks.push(chunk);
  }
  signal.throwIfAborted();
  const buf = Buffer.concat(chunks, size);
  if (!staticRaster(buf, format)) throw new Error('Expected a single raster photo');
  return { buf, format };
}

const digest = (buf, algorithm = 'sha256') => createHash(algorithm).update(buf).digest('hex');
const keyFor = (large, small) => createHash('sha256').update(large).update(small).digest('hex');

async function prepareImage(url, fetcher = fetch, allowedHosts = ['upload.wikimedia.org'], expected = {}) {
  const { buf, format } = await download(checkedUrl(url, allowedHosts), fetcher);
  const originalSha256 = digest(buf);
  if ((expected.sha256 !== undefined && expected.sha256 !== originalSha256) ||
      (expected.sha1 !== undefined && expected.sha1 !== digest(buf, 'sha1'))) {
    throw new Error('Photo has changed since its rights check');
  }
  return renderVariants(buf, format, originalSha256);
}

async function prepareIllustration(buf) {
  if (!Buffer.isBuffer(buf) || buf.length > maxBytes || !staticRaster(buf, 'webp')) {
    throw new Error('Invalid illustration format');
  }
  return renderVariants(buf, 'webp', digest(buf));
}

async function renderVariants(buf, format, originalSha256) {
  // Keep native decoding outside the publication path. Missing native support
  // should affect only enrichment. Never store or serve the untrusted original.
  const sharp = require('sharp');
  const image = sharp(buf, { failOn: 'warning', limitInputPixels: maxPixels });
  const meta = await image.metadata();
  const swap = meta.orientation >= 5 && meta.orientation <= 8;
  const width = swap ? meta.height : meta.width;
  const height = swap ? meta.width : meta.height;
  if (meta.format !== format || (meta.pages || 1) !== 1 || !(width >= 1200 && height >= 675) ||
      width * height > maxPixels) throw new Error('Photo dimensions or format unsuitable');
  // A single crop keeps desktop and mobile composition identical. Sharp strips
  // metadata by default, including camera location and embedded previews.
  const render = async (w, h) => {
    const { data, info } = await image.clone().rotate().flatten({ background: '#fff' })
      .resize(w, h, { fit: 'cover', position: 'centre', withoutEnlargement: true })
      .webp({ quality: 82, effort: 4 }).timeout({ seconds: 8 }).toBuffer({ resolveWithObject: true });
    if (info.width !== w || info.height !== h || data.length > maxVariant) throw new Error('Invalid WebP output');
    return data;
  };
  const large = await render(1200, 675);
  const small = await render(768, 432);
  return { id: keyFor(large, small), large, small, originalSha256 };
}

function validVariant(buf) {
  return Buffer.isBuffer(buf) && buf.length <= maxVariant && staticRaster(buf, 'webp');
}

async function saveAsset(db, { id, large, small }) {
  if (!validVariant(large) || !validVariant(small) || id !== keyFor(large, small)) {
    throw new Error('Invalid photo asset');
  }
  await db.collection('TravelNewsPhotos', { writeConcern: { w: 'majority' } })
    .updateOne({ _id: id }, { $setOnInsert: { large, small } }, { upsert: true });
}

async function readAsset(db, id, width) {
  if (typeof id !== 'string' || !assetId.test(id)) return null;
  const field = width === 1200 || width === '1200' ? 'large' : width === 768 || width === '768' ? 'small' : null;
  if (!field) return null;
  const row = await db.collection('TravelNewsPhotos').findOne({ _id: id },
    { projection: { _id: 0, [field]: 1 }, promoteBuffers: true, maxTimeMS: 3000 });
  return validVariant(row?.[field]) ? row[field] : null;
}

module.exports = { prepareImage, prepareIllustration, saveAsset, readAsset };
