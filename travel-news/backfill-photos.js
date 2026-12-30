'use strict';

// Optional deployment step. No call to tick(), the writer, or the collector.
async function main() {
  const reviewedOnly = process.argv[3] === '--reviewed-only';
  if (process.argv.length !== (reviewedOnly ? 4 : 3) || process.argv[2] !== '--apply') {
    throw new Error('Use node travel-news/backfill-photos.js --apply [--reviewed-only] to process published stories.');
  }
  require('dotenv').config();
  if (process.env.TRAVEL_NEWS_ENABLED !== 'true' || process.env.TRAVEL_NEWS_PHOTOS_ENABLED === 'false') {
    throw new Error('Travel News photo processing disabled.');
  }
  const { MongoClient } = require('mongodb');
  const { enrichPublished } = require('./newsPhotos');
  const client = await MongoClient.connect(process.env.DB_SERVER, { serverSelectionTimeoutMS: 8000 });
  try {
    const result = await enrichPublished(client.db(), { reviewedOnly });
    console.log('Travel News photo backfill', result);
    if (result.failed) process.exitCode = 1;
  } finally { await client.close(); }
}

if (require.main === module) main().catch(() => {
  console.error('Photo backfill incomplete. Check the Blog API environment, MongoDB and photo dependencies.');
  process.exitCode = 1;
});
