'use strict';

// Compare the actual crop seen by readers, independent of WebP compression.
// Preserve color and layout so flat areas (sky, water) alone cannot match.
const width = 8;
const height = 5;
const pixels = width * height;
const valid = key => typeof key === 'string' && key.length === 163 && /^v1:[A-Za-z0-9_-]{160}$/.test(key);

async function visualKey(webpBuffer) {
  if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length > 1024 * 1024 ||
      webpBuffer.toString('latin1', 0, 4) !== 'RIFF' || webpBuffer.toString('latin1', 8, 12) !== 'WEBP') {
    throw new Error('Expected a prepared WebP cover');
  }
  const sharp = require('sharp');
  const rgb = await sharp(webpBuffer, { limitInputPixels: 1200 * 675, failOn: 'warning' })
    .flatten({ background: '#fff' }).resize(width, height, { fit: 'fill' })
    .toColourspace('srgb').raw().toBuffer();
  if (rgb.length !== pixels * 3) throw new Error('Invalid cover thumbnail');
  return 'v1:' + rgb.toString('base64url');
}

function nearDuplicate(a, b) {
  if (!valid(a) || !valid(b)) return false;
  if (a === b) return true;
  const left = Buffer.from(a.slice(3), 'base64url');
  const right = Buffer.from(b.slice(3), 'base64url');
  // Small color shifts are typical after resizing or recompression. Reject
  // both large global changes and a new subject in an otherwise similar shot.
  let total = 0;
  let changed = 0;
  for (let i = 0; i < left.length; i += 3) {
    const delta = Math.abs(left[i] - right[i]) + Math.abs(left[i + 1] - right[i + 1]) +
      Math.abs(left[i + 2] - right[i + 2]);
    total += delta;
    if (delta > 3 * 15) changed++;
    if (changed > 2 || total > pixels * 3 * 5) return false;
  }
  return true;
}

module.exports = { visualKey, nearDuplicate };
