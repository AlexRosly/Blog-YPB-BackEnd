const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const fs = require("node:fs");

const id = "61578e9a076459325174acde";
const published = new Date("2024-09-20T09:00:00Z");
const dbNow = new Date("2026-11-30T08:30:00Z");
const fixture = {
  _id: id,
  title: "Original",
  description: "Description",
  markup: "<p>Original</p>",
  author: "Author",
  heading: "Public heading",
  publicationDate: published,
  changeDate: published,
  updatedAt: published,
  articleUrl: "https://example.test/canada/original",
  country: "canada",
  imageUrl: [{ url: "https://example.test/cover.jpg" }],
};

function loadController(file, Post) {
  const absolute = path.resolve(__dirname, "../controllers/post", file);
  const module = new Module(absolute);
  module.filename = absolute;
  const realRequire = module.require.bind(module);
  module.require = (name) => name === "../../models" ? { Post } : realRequire(name);
  module._compile(fs.readFileSync(absolute, "utf8"), absolute);
  return module.exports;
}

function harness(initial = fixture) {
  let doc = initial && structuredClone(initial);
  let writes = 0;
  const Post = {
    async findOneAndUpdate(query, update, opts) {
      assert.deepEqual(Object.keys(query), ["_id", "$or"]);
      assert.deepEqual(Object.keys(update), ["$set", "$currentDate"]);
      assert.deepEqual(update.$currentDate, { changeDate: true });
      assert.deepEqual(opts, { new: true });
      assert.deepEqual(query.$or, Object.entries(update.$set)
        .map(([key, value]) => ({ [key]: { $ne: value } })));
      if (!doc || query._id !== doc._id || !Object.entries(update.$set)
        .some(([key, value]) => (doc[key] ?? null) !== value)) return null;
      writes++;
      doc = { ...doc, ...update.$set, changeDate: dbNow, updatedAt: dbNow };
      return structuredClone(doc);
    },
    async findById(wanted) {
      return doc?._id === wanted ? structuredClone(doc) : null;
    },
    async findOne({ articleUrl }) {
      return doc?.articleUrl === articleUrl ? structuredClone(doc) : null;
    },
  };
  const update = loadController("updatePost.js", Post);
  const detail = loadController("getPostByArticleUrl.js", Post);
  function response() {
    return {
      value: undefined,
      status() { return this; },
      json(value) { this.value = value; return this; },
      end() { return this; },
    };
  }
  return {
    Post,
    get writes() { return writes; },
    async send(body, wanted = id) {
      const res = response();
      await update({ params: { id: wanted }, body }, res);
      return res.value;
    },
    async read(articleUrl = fixture.articleUrl) {
      const res = response();
      await detail({ query: { articleUrl } }, res);
      return res.value;
    },
  };
}

test("a real text edit stamps changeDate atomically and the existing detail handler exposes it", async () => {
  const h = harness();
  const markup = "<p>Corrected article</p>";
  const response = await h.send({
    markup,
    changeDate: "1900-01-01",
    publicationDate: "1900-01-01",
    articleUrl: "https://example.test/wrong",
    heading: "Do not change",
    country: "other",
    imageUrl: [],
  });
  assert.equal(response.code, 200);
  assert.equal(h.writes, 1);
  assert.deepEqual(response.data.result, { ...fixture, markup, changeDate: dbNow, updatedAt: dbNow });
  assert.deepEqual((await h.read()).result, response.data.result);
});

test("each saved editorial field can advance the timestamp", async () => {
  for (const field of ["title", "description", "markup", "author"]) {
    const h = harness();
    const response = await h.send({ [field]: "New value" });
    assert.equal(response.data.result[field], "New value");
    assert.deepEqual(response.data.result.changeDate, dbNow);
    assert.equal(h.writes, 1);
  }
});

test("an identical retry returns the persisted article without changing its dates", async () => {
  const h = harness();
  const initial = await h.send({ title: fixture.title, markup: fixture.markup });
  assert.deepEqual(initial.data.result, fixture);
  assert.equal(h.writes, 0);
  const first = await h.send({ title: "New title" });
  const repeat = await h.send({ title: "New title" });
  assert.deepEqual(repeat, first);
  assert.equal(h.writes, 1);
});

test("empty and ignored-only edits do not write", async () => {
  const h = harness();
  assert.deepEqual((await h.send({})).data.result, fixture);
  assert.deepEqual((await h.send({ changeDate: "2026-11-30", heading: "Ignored" })).data.result, fixture);
  assert.equal(h.writes, 0);
});

test("unknown article retains the existing error envelope and does not write", async () => {
  const h = harness();
  const response = await h.send({ markup: "<p>Change</p>" }, "61578e9a076459325174acdf");
  assert.equal(response.code, 404);
  assert.equal(response.status, "error");
  assert.equal(h.writes, 0);
});

test("database errors propagate; no success is returned or fallback read attempted", async () => {
  const h = harness();
  h.Post.findOneAndUpdate = async () => { throw new Error("db write failed"); };
  h.Post.findById = async () => { assert.fail("Unexpected fallback read"); };
  await assert.rejects(h.send({ markup: "<p>Change</p>" }), /db write failed/);
  assert.equal(h.writes, 0);
});
