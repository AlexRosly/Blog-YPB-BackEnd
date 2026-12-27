const { MongoClient } = require('mongodb');
const { randomUUID } = require('node:crypto');
const { createStore } = require('../../travel-news/store');

async function fixture(t) {
  // Dedicated loopback test instance. Never read DB_SERVER or use an existing database.
  const port = Number(process.env.NEWS_TEST_MONGO_PORT || 27869);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 27017) throw new Error('Use a dedicated Mongo test port.');
  const client = await MongoClient.connect('mongodb://127.0.0.1:' + port, { serverSelectionTimeoutMS: 2500 });
  const db = client.db('travel_news_test_' + randomUUID().replaceAll('-', ''));
  t.after(async () => {
    try { await db.dropDatabase(); } finally { await client.close(); }
  });
  return { db, store: createStore(db) };
}
module.exports = { fixture };
