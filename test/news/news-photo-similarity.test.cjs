'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { visualKey, nearDuplicate } = require('../../travel-news/newsPhotoSimilarity');
const library = require('../../travel-news/photo-library/verified.json');

const photo = (id, suffix = '') =>
  fs.readFile(path.join(__dirname, '../../travel-news/photo-library', id + suffix + '.webp'));

test('different encodings of a photograph match but distinct reviewed covers do not', async () => {
  const previous = [];
  for (const subject of ['Vashon Water Taxi', 'Hyatt Regency Penang', 'TriMet']) {
    const { id } = library.find(entry => entry.subject === subject);
    const original = await photo(id);
    const key = await visualKey(original);
    assert.equal(key, await visualKey(original));
    assert.equal(nearDuplicate(key, key), true);
    const small = await photo(id, '-768');
    const reencoded = await sharp(small).resize(1200, 675).webp({ quality: 40 }).toBuffer();
    assert.notDeepEqual(reencoded, original);
    assert.equal(nearDuplicate(key, await visualKey(small)), true);
    assert.equal(nearDuplicate(await visualKey(reencoded), key), true);
    for (const earlier of previous) assert.equal(nearDuplicate(key, earlier), false);
    previous.push(key);
  }
});

test('flat colors and localized changes are not mistaken for resizes', async () => {
  const solid = background => sharp({ create: { width: 1200, height: 675, channels: 3, background } });
  const base = await visualKey(await solid('#ffffff').webp().toBuffer());
  const color = await visualKey(await solid('#ffff00').webp().toBuffer());
  assert.equal(nearDuplicate(base, color), false);
  // A dark patch across three cells changes less than 5 levels on average.
  const patch = { create: { width: 450, height: 135, channels: 3, background: '#cfcfcf' } };
  const changed = await solid('#ffffff').composite([{ input: patch, top: 0, left: 0 }]).webp().toBuffer();
  assert.equal(nearDuplicate(base, await visualKey(changed)), false);
});

test('invalid, missing and unknown key versions never match, even themselves', async () => {
  const key = await visualKey(await photo(library[0].id));
  for (const bad of [null, undefined, 0, {}, [], '', key.slice(1), key + '!', key.replace('v1:', 'v2:'),
    key.slice(0, -1) + '=', key.slice(0, -1) + '\n']) {
    assert.equal(nearDuplicate(key, bad), false);
    assert.equal(nearDuplicate(bad, key), false);
    assert.equal(nearDuplicate(bad, bad), false);
  }
  await assert.rejects(visualKey(null));
  await assert.rejects(visualKey(Buffer.from('not an image')));
  await assert.rejects(visualKey(Buffer.from('RIFFxxxxWEBPbad')));
});
