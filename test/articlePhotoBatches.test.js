const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { compileFunction } = require("node:vm");
const path = require("node:path");
const express = require("express");
const rules = require("../utils/existingArticleMedia");
const { createBatchStore } = require("../utils/articlePhotoBatches");
const upload = require("../middelwares/uploadArticleMedia");
const wrap = require("../middelwares/ctrlWrapper");

const id = "123456789012345678901234";
const revision = "2026-12-12T10:00:00.000Z";
const secret = "local-gateway-fixture-only".repeat(2);
const photo = (id) => ({ url: "https://res.cloudinary.com/demo/" + id + ".webp", id });
const range = (n, start = 0) => Array.from({ length: n }, (_, i) => start + i);
const body = (images) => images.map(img => '<p><img src="' + img.src + '"></p>').join("");
const cover = { alt: "Cover", caption: "Original cover" };

async function fixture(t, { failAt, conflict = false } = {}) {
  const root = await fs.mkdtemp(path.join(__dirname, "../temp/article-test-"));
  const batches = createBatchStore(root);
  const saved = {
    _id: id, updatedAt: new Date(revision), imageUrl: [photo("cover"), ...range(30).map(i => photo("old-" + i))],
    markup: body(range(30).map(i => ({ src: "blob:old-" + i }))),
  };
  const log = { writes: [], uploaded: [], removed: [] };
  let pending = 0;
  const deps = {
    "../../utils/existingArticleMedia": rules,
    "../../utils/articlePhotoBatches": { batches },
    "../../models": { Post: {
      findById: async () => saved,
      findOneAndUpdate: async (filter, update) => {
        log.writes.push({ filter, update });
        return conflict ? null : { ...saved, ...update.$set };
      },
    } },
    "../../utils/cloudinary": {
      async uploadArticleMedia(file) {
        const i = Number(await fs.readFile(file, "utf8"));
        pending++;
        assert.ok(pending <= 4);
        // Deliver responses out of order.
        await new Promise(resolve => setTimeout(resolve, i % 3 === 0 ? 6 : 1));
        pending--;
        if (i === failAt) throw Error("upload interrupted");
        const image = photo("new-" + i);
        log.uploaded.push(image.id);
        return image;
      },
      async remove(image) { log.removed.push(image); },
    },
  };
  const mod = {};
  const src = await fs.readFile(require.resolve("../controllers/post/updatePostMedia"), "utf8");
  compileFunction(src, ["require", "module"])(name => deps[name] || require(name), mod);
  for (const [key, value] of Object.entries({ BLOG_EXISTING_ARTICLE_MEDIA: "true", BLOG_MEDIA_GATEWAY_SECRET: secret })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const app = express();
  const tasks = [];
  app.patch("/:id", rules.requireMediaAdmin, upload, wrap((req, res) => {
    const run = mod.exports(req, res);
    tasks.push(run);
    return run;
  }));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ message: err.message }));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await Promise.allSettled(tasks);
    await fs.rm(root, { recursive: true, force: true });
  });
  async function send(fields, numbers, auth = secret) {
    const data = new FormData();
    for (const [key, value] of Object.entries({ revision, ...fields })) data.append(key, value);
    for (const i of numbers) data.append("image", new Blob([String(i)], { type: "image/webp" }), i + ".webp");
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/" + id, {
      method: "PATCH", headers: { "X-Blog-Media-Gateway": auth }, body: data,
    });
    const result = await response.json();
    await Promise.allSettled(tasks);
    return { ...result, status: response.status };
  }
  const stage = async start => {
    const response = await send({ mode: "stage-photos" }, range(12, start));
    assert.equal(response.code, 200, JSON.stringify(response.message));
    assert.match(response.data.batch, /^[a-f0-9]{64}$/);
    return response.data.batch;
  };
  function finish(count, tokens, overrides = {}) {
    const inline = range(count).map(i => ({
      src: "blob:new-" + i, upload: i, alt: "Alt " + i, caption: "Caption " + i,
    }));
    const media = JSON.stringify({ inline, cover, removed: range(30, 1), batches: tokens });
    const offset = 12 * tokens.length;
    return send({
      title: "Updated", description: "Description", heading: "Heading", author: "Writer",
      markup: "<h2>New text</h2>" + body(inline), media, ...overrides,
    }, range(count - offset, offset));
  }
  return { root, stage, send, finish, log };
}

for (const count of [30, 100]) test("one conditional write replaces the body with " + count + " ordered photos", async t => {
  const f = await fixture(t);
  const tokens = [];
  for (let start = 0; start + 12 < count; start += 12) tokens.push(await f.stage(start));
  assert.deepEqual(f.log, { writes: [], uploaded: [], removed: [] });
  const response = await f.finish(count, tokens);
  assert.equal(response.code, 200, JSON.stringify(response.message));
  assert.equal(f.log.writes.length, 1);
  const { filter, update: { $set } } = f.log.writes[0];
  assert.deepEqual(filter, { _id: id, updatedAt: new Date(revision) });
  assert.deepEqual($set.imageUrl[0], { ...photo("cover"), context: cover });
  const expected = range(count).map(i => ({
    ...photo("new-" + i), context: { alt: "Alt " + i, caption: "Caption " + i },
  }));
  assert.deepEqual($set.imageUrl.slice(1), expected);
  assert.equal($set.markup, "<h2>New text</h2>" + body(expected.map(img => ({ src: img.url }))));
  for (const k of ["articleUrl", "country", "publicationDate"]) assert.ok(!(k in $set));
  assert.deepEqual(f.log.removed, []);
  assert.deepEqual(await fs.readdir(f.root), []);
  assert.equal((await f.finish(count, tokens)).status, 410);
  assert.equal(f.log.writes.length, 1);
});

test("protected staging rejects bad authorization, stale revisions, partial batches, text and a 13th file", async t => {
  const f = await fixture(t);
  const fields = { mode: "stage-photos" };
  assert.equal((await f.send(fields, range(12), "wrong")).status, 403);
  assert.equal((await f.send({ ...fields, revision: new Date(0).toISOString() }, range(12))).status, 409);
  assert.equal((await f.send(fields, range(11))).status, 400);
  assert.equal((await f.send({ ...fields, title: "edit" }, range(12))).status, 400);
  assert.equal((await f.send(fields, range(13))).status, 413);
  assert.deepEqual(await fs.readdir(f.root), []);
  assert.deepEqual(f.log.writes, []);
});

test("invalid receipts, a 101st photo or a mismatched body never reach upload or write", async t => {
  const f = await fixture(t);
  const token = await f.stage(0);
  assert.equal((await f.finish(25, [token, token])).status, 400);
  assert.equal((await f.finish(13, ["bad"])).status, 400);
  assert.equal((await f.finish(101, range(8).map(i => String(i).repeat(64)))).status, 400);
  assert.equal((await f.finish(13, [token], { markup: "" })).status, 400);
  assert.deepEqual(f.log, { writes: [], uploaded: [], removed: [] });
  assert.deepEqual(await fs.readdir(f.root), []);
});

for (const conflict of [false, true]) test(conflict ? "concurrent edit discards new uploads" : "failed upload preserves the published body", async t => {
  const f = await fixture(t, conflict ? { conflict } : { failAt: 14 });
  const response = await f.finish(30, [await f.stage(0), await f.stage(12)]);
  assert.equal(response.status, conflict ? 409 : 502);
  assert.equal(f.log.writes.length, conflict ? 1 : 0);
  assert.ok(f.log.uploaded.length > 0);
  assert.deepEqual(f.log.uploaded.sort(), f.log.removed.sort());
  assert.ok(f.log.removed.every(key => key.startsWith("new-")));
  assert.deepEqual(await fs.readdir(f.root), []);
});

test("receipts are scoped to one revision and post, expire after 30 minutes and can be claimed only once", async t => {
  const f = await fixture(t);
  const store = createBatchStore(f.root);
  const token = await f.stage(0);
  const claim = (postId, rev) => store.claim(postId, rev, [token], [{}]);
  await assert.rejects(claim("other-article", revision), { status: 410 });
  await assert.rejects(claim(id, "other-revision"), { status: 410 });
  const results = await Promise.allSettled([claim(id, revision), claim(id, revision)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  await results.find(result => result.status === "fulfilled").value.release();
  const expired = await f.stage(12);
  const later = createBatchStore(f.root, () => Date.now() + 31 * 60 * 1000);
  await assert.rejects(later.claim(id, revision, [expired], [{}]), { status: 410 });
  await fs.mkdir(path.join(f.root, "unrelated"));
  await later.sweep();
  assert.deepEqual(await fs.readdir(f.root), ["unrelated"]);
});
