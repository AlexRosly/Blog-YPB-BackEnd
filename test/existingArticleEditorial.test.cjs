const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const fs = require("node:fs");
const id = "61578e9a076459325174acde";
const revision = "2026-11-29T10:00:00.000Z";
const firstDate = new Date("2024-01-01T00:00:00.000Z");
const state = {
  _id: id,
  articleUrl: "https://example.test/usa/original-2024",
  heading: "Original H1",
  title: "Original SEO title",
  description: "Original SEO description",
  publicationDate: firstDate,
  changeDate: firstDate,
  updatedAt: new Date(revision),
  country: "usa",
  author: "author",
  markup: "<p>Original body</p>",
  imageUrl: [{ url: "https://example.test/image.jpg" }],
};
function setup({ conflict = false, missing = false } = {}) {
  let writes = 0, plans = 0, current = structuredClone(state);
  const Post = {
    async findById(wanted) { return wanted === id && !missing ? current : null; },
    async findOneAndUpdate(filter, update, options) {
      assert.deepEqual(filter, { _id: id, updatedAt: current.updatedAt });
      assert.deepEqual(options, { new: true, runValidators: true });
      writes++;
      if (conflict) return null;
      const now = new Date("2026-11-30T12:00:00Z");
      current = { ...current, ...update.$set, updatedAt: now };
      if (update.$currentDate) {
        assert.deepEqual(update.$currentDate, { changeDate: true });
        current.changeDate = now;
      }
      return current;
    },
  };
  const file = path.join(__dirname, "../controllers/post/updatePostMedia.js");
  const controller = new Module(file);
  controller.filename = file;
  controller.require = (name) => {
    if (name === "../../utils/articlePhotoBatches") return { batches: {} };
    if (name === "../../models") return { Post };
    if (name === "../../utils/cloudinary") return { uploadArticleMedia() { assert.fail("Unexpected upload"); } };
    if (name === "../../utils/existingArticleMedia") return {
      buildPlan() { plans++; return { inline: [] }; },
      bindMedia(_p, markup) { return { markup, imageUrl: current.imageUrl }; },
      validPhotoUrl() { return true; },
    };
    return require(name);
  };
  controller._compile(fs.readFileSync(file, "utf8"), file);
  return {
    async call(body, base = { mode: "editorial" }) {
      const res = { http: 200, status(n) { this.http = n; return this; }, json(value) { this.value = value; return this; } };
      await controller.exports({ params: { id }, body: { revision, ...base, ...body }, files: [] }, res);
      return res;
    },
    get writes() { return writes; },
    get plans() { return plans; },
    get current() { return current; },
  };
}
test("headlines and SEO metadata are saved without changing the canonical, body, or date of publication", async () => {
  const h = setup();
  const changes = { heading: "New H1", title: "New SEO title", description: "New SEO description" };
  const r = await h.call({ ...changes, articleUrl: "https://example.test/new-url", publicationDate: "2099-01-01", country: "home", imageUrl: [] });
  assert.equal(r.http, 200);
  assert.equal(r.value.code, 200);
  assert.equal(h.plans, 0);
  const { updatedAt, changeDate, ...rest } = r.value.data.result;
  const { updatedAt: ignored1, changeDate: ignored2, ...original } = state;
  assert.deepEqual(rest, { ...original, ...changes });
  assert.ok(changeDate > state.changeDate);
});
test("heading-only edits do not require a valid photo manifest", async () => {
  const h = setup();
  assert.equal((await h.call({ heading: "Only heading" })).value.data.result.heading, "Only heading");
  assert.equal(h.plans, 0);
  assert.equal(h.writes, 1);
});
test("identical values do not perform a write", async () => {
  const h = setup();
  assert.deepEqual((await h.call({ heading: state.heading, title: state.title })).value.data.result.changeDate, firstDate);
  assert.equal(h.writes, 0);
});
test("invalid H1 and ambiguous multipart mode are rejected", async () => {
  for (const body of [{ heading: "" }, { heading: ["bad", "duplicate"] }, { heading: "a\nb" }, { heading: "x".repeat(301) }, { title: ["x"] }, { heading: "OK", media: "{}" }, { mode: "other", heading: "OK" }]) {
    const h = setup();
    assert.equal((await h.call(body)).http, 400);
    assert.equal(h.writes, 0);
  }
});
test("missing articles, stale revisions, and overlapping writes are not reported as successful", async () => {
  assert.equal((await setup({ missing: true }).call({ heading: "New H1" })).http, 404);
  assert.equal((await setup().call({ heading: "New H1", revision: "2026-11-28T00:00:00.000Z" })).http, 409);
  assert.equal((await setup({ conflict: true }).call({ heading: "New H1" })).http, 409);
});
test("combined photo-and-heading save keeps the same record and accepts optional H1", async () => {
  const h = setup();
  const r = await h.call({ heading: "Combined H1", title: state.title, description: state.description, author: state.author, markup: state.markup, media: "{}" }, {});
  assert.equal(r.value.code, 200);
  assert.equal(r.value.data.result.heading, "Combined H1");
  assert.equal(r.value.data.result.articleUrl, state.articleUrl);
  assert.equal(h.plans, 1);
});
test("legacy media callers that omit H1 do not clear it", async () => {
  const h = setup();
  const r = await h.call({ title: state.title, description: state.description, author: state.author, markup: state.markup, media: "{}" }, {});
  assert.equal(r.value.data.result.heading, state.heading);
});

test("large text-only edit preserves inline HTML, canonical URL, photos, and publication date", async () => {
  const h = setup();
  const photoMarkup = '<img src="data:image/jpeg;base64,' + "A".repeat(275000) + '" alt="Existing photo">';
  const markup = `<p>Updated editorial text</p>${photoMarkup}`;
  const r = await h.call({ markup });
  assert.equal(r.http, 200);
  assert.equal(r.value.data.result.markup, markup);
  assert.equal(r.value.data.result.articleUrl, state.articleUrl);
  assert.equal(r.value.data.result.heading, state.heading);
  assert.deepEqual(r.value.data.result.imageUrl, state.imageUrl);
  assert.deepEqual(r.value.data.result.publicationDate, firstDate);
  assert.ok(r.value.data.result.changeDate > firstDate);
  assert.equal(h.plans, 0);
  assert.equal(h.writes, 1);
});
