const assert = require("node:assert/strict");
const test = require("node:test");
const express = require("express");
const { unlink } = require("node:fs/promises");
const upload = require("../middelwares/uploadArticleMedia");
const { requireMediaAdmin } = require("../utils/existingArticleMedia");

test("HTTP multipart: admin authorization precedes parsing and file limits apply", async () => {
  const oldFlag = process.env.BLOG_EXISTING_ARTICLE_MEDIA;
  const oldSecret = process.env.BLOG_MEDIA_GATEWAY_SECRET;
  const key = "test-only-value-not-a-production-key-12345";
  process.env.BLOG_EXISTING_ARTICLE_MEDIA = "true";
  process.env.BLOG_MEDIA_GATEWAY_SECRET = key;
  const endpoint = "/blog/api/post/update-post-media/123456789012345678901234";
  const app = express();
  let calls = 0;
  app.patch(endpoint, requireMediaAdmin, upload, async (req, res) => {
    calls++;
    const result = {
      sizes: req.files.map((f) => f.size),
      media: JSON.parse(req.body.media),
    };
    await Promise.all(req.files.map((f) => unlink(f.path)));
    res.json(result);
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const makeBody = (size = 20, mime = "image/jpeg") => {
    const body = new FormData();
    body.append("media", JSON.stringify({ cover: { alt: "Text", caption: "" }, inline: [] }));
    if (size) body.append("image", new Blob([Buffer.alloc(size)], { type: mime }), "test.jpg");
    return body;
  };
  const call = (body, gateway = key) => fetch(`http://127.0.0.1:${server.address().port}${endpoint}`, {
    method: "PATCH",
    body, headers: gateway ? { "X-Blog-Media-Gateway": gateway } : {},
  });
  try {
    assert.equal((await call(makeBody(), null)).status, 403);
    assert.equal((await call(makeBody(512001))).status, 413);
    assert.equal((await call(makeBody(20, "image/svg+xml"))).status, 400);
    assert.equal((await call("{}")).status, 415);
    assert.equal(calls, 0);
    const single = await call(makeBody(512000));
    assert.equal(single.status, 200);
    assert.deepEqual((await single.json()).sizes, [512000]);
    const cover = await call(makeBody(0));
    assert.deepEqual((await cover.json()).sizes, []);
    assert.equal(calls, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (oldFlag === undefined) delete process.env.BLOG_EXISTING_ARTICLE_MEDIA;
    else process.env.BLOG_EXISTING_ARTICLE_MEDIA = oldFlag;
    if (oldSecret === undefined) delete process.env.BLOG_MEDIA_GATEWAY_SECRET;
    else process.env.BLOG_MEDIA_GATEWAY_SECRET = oldSecret;
  }
});

test("legacy JSON stays bounded; authorized editorial accepts large text without uploading photos", async () => {
  const key = "test-only-editorial-gateway-key-123456";
  const keys = ["BLOG_EXISTING_ARTICLE_MEDIA", "BLOG_MEDIA_GATEWAY_SECRET"];
  const before = keys.map((name) => process.env[name]);
  process.env.BLOG_EXISTING_ARTICLE_MEDIA = "true";
  process.env.BLOG_MEDIA_GATEWAY_SECRET = key;
  const legacy = "/blog/api/post/update-post/123456789012345678901234";
  const editorial = "/blog/api/post/update-post-media/123456789012345678901234";
  const largeMarkup = '<p>New body</p><img src="data:image/jpeg;base64,' + "A".repeat(275000) + '">';
  const app = express();
  app.use(express.json());
  let writes = 0;
  app.patch(legacy, (_req, res) => res.sendStatus(200));
  app.patch(editorial, requireMediaAdmin, upload, (req, res) => {
    assert.equal(req.body.mode, "editorial");
    assert.equal(req.body.revision, "2026-12-04T07:00:00.000Z");
    assert.equal(req.body.markup, largeMarkup);
    assert.equal(req.body.heading, "Published headline");
    assert.equal(req.body.media, undefined);
    assert.deepEqual(req.files, []);
    writes++;
    res.sendStatus(200);
  });
  app.use(require("../middelwares/legacyArticleBodyError"));
  const server = await new Promise((resolve) => {
    const bound = app.listen(0, "127.0.0.1", () => resolve(bound));
  });
  const request = (route, body, headers) => fetch(
    `http://127.0.0.1:${server.address().port}${route}`,
    { method: "PATCH", body, headers },
  );
  const multipart = (markup) => {
    const data = new FormData();
    data.set("mode", "editorial");
    data.set("revision", "2026-12-04T07:00:00.000Z");
    data.set("markup", markup);
    data.set("heading", "Published headline");
    return data;
  };
  try {
    const json = { "Content-Type": "application/json" };
    assert.equal((await request(legacy, JSON.stringify({ markup: "small" }), json)).status, 200);
    const rejected = await request(legacy, JSON.stringify({ markup: largeMarkup }), json);
    assert.equal(rejected.status, 413);
    assert.equal((await rejected.json()).code, "LEGACY_ARTICLE_BODY_TOO_LARGE");
    assert.equal((await request(editorial, multipart(largeMarkup))).status, 403);
    const auth = { "X-Blog-Media-Gateway": key };
    const tooBig = await request(editorial, multipart("x".repeat(2 * 1024 * 1024 + 1)), auth);
    assert.equal(tooBig.status, 413);
    assert.equal((await tooBig.json()).code, "ARTICLE_FIELD_TOO_LARGE");
    assert.equal(writes, 0);
    assert.equal((await request(editorial, multipart(largeMarkup), auth)).status, 200);
    assert.equal(writes, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    keys.forEach((name, i) => {
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
    });
  }
});
