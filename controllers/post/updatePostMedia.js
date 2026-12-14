const { unlink } = require("node:fs/promises");
const { Post } = require("../../models");
const cloudinary = require("../../utils/cloudinary");
const { buildPlan, bindMedia, validPhotoUrl } = require("../../utils/existingArticleMedia");
const { batches } = require("../../utils/articlePhotoBatches");

const conflict = (res) => res.status(409).json({ message: "The article changed. Keep a copy of your edits and reload before retrying." });

const validHeading = (value) => typeof value === "string" && value.trim().length > 0 &&
  value.trim().length <= 300 && !/[\r\n]/.test(value);

const success = (res, result) => res.json({ status: "success", code: 200, data: { result } });

async function updateEditorial(req, res, post, id, rev) {
  const { media } = req.body;
  if (media !== undefined || (req.files || []).length) {
    return res.status(400).json({ message: "Editorial edits cannot include photo uploads or a photo manifest." });
  }
  const entries = ["title", "description", "heading", "author", "markup"]
    .filter((field) => req.body[field] !== undefined)
    .map((field) => [field, req.body[field]]);
  if (!entries.length || !entries.every(([, value]) => typeof value === "string")) {
    return res.status(400).json({ message: "Invalid article editorial fields." });
  }
  const set = Object.fromEntries(entries.filter(([field, value]) => post[field] !== value));
  if (!Object.keys(set).length) return success(res, post);
  const result = await Post.findOneAndUpdate(
    { _id: id, updatedAt: rev },
    { $set: set, $currentDate: { changeDate: true } },
    { new: true, runValidators: true }
  );
  return result ? success(res, result) : conflict(res);
}

// Bound Cloudinary concurrency. Wait for all in-flight uploads before cleanup,
// even when one fails early. Store results by file index, never completion order.
const parallelPhotos = 4;
async function uploadPhotos(files, uploads, res) {
  let cursor = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && !res.destroyed && cursor < files.length) {
      const index = cursor++;
      try {
        const photo = await cloudinary.uploadArticleMedia(files[index].path);
        if (photo?.id) uploads[index] = photo;
        if (!photo?.id || !validPhotoUrl(photo.url)) failed = true;
      } catch {
        failed = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(files.length, parallelPhotos) }, worker));
  return !failed;
}

async function updatePostMedia(req, res) {
  const files = req.files || [];
  const uploads = [];
  let claimed;
  let writeAttempted = false;
  let definitelyUncommitted = false;
  try {
    const { id } = req.params;
    const { revision, mode, media, markup, title, description, author, heading } = req.body;
    const rev = new Date(typeof revision === "string" ? revision : NaN);
    if (!/^[0-9a-f]{24}$/i.test(id) || !Number.isFinite(rev.getTime()) ||
        revision !== rev.toISOString() || (mode !== undefined && mode !== "editorial" && mode !== "stage-photos") ||
        (heading !== undefined && !validHeading(heading))) {
      return res.status(400).json({ message: "Invalid article edit or article headline." });
    }
    const post = await Post.findById(id);
    if (!post) return res.status(404).json({ message: "Article not found." });
    if (post.updatedAt?.getTime() !== rev.getTime()) return conflict(res);

    if (mode === "editorial") return await updateEditorial(req, res, post, id, rev);
    if (mode === "stage-photos") {
      if (Object.keys(req.body).some(key => key !== "mode" && key !== "revision")) {
        return res.status(400).json({ message: "A temporary photo batch cannot contain article edits." });
      }
      const batch = await batches.stage(id, revision, files);
      return res.json({ status: "success", code: 200, data: { batch } });
    }

    let manifest;
    try { manifest = JSON.parse(media); } catch { /* Malformed manifest. */ }
    if (!manifest || ![title, description, author].every((value) => typeof value === "string")) {
      return res.status(400).json({ message: "Invalid article media edit." });
    }
    if (manifest.batches !== undefined) {
      claimed = await batches.claim(id, revision, manifest.batches, files);
    }
    const allFiles = claimed ? claimed.files : files;
    const plan = buildPlan(post, markup, manifest, allFiles);
    const uploaded = await uploadPhotos(allFiles, uploads, res);
    if (res.destroyed) return;
    if (!uploaded) {
      return res.status(502).json({ message: "A photo upload failed. The article was not changed." });
    }

    const bound = bindMedia(plan, markup, uploads);
    writeAttempted = true;
    const result = await Post.findOneAndUpdate(
      { _id: id, updatedAt: rev },
      { $set: { title, description, author, ...(heading === undefined ? {} : { heading }), ...bound, changeDate: new Date() } },
      { new: true, runValidators: true }
    );
    if (!result) {
      definitelyUncommitted = true;
      return conflict(res);
    }
    return success(res, result);
  } finally {
    // After an ambiguous database error the write may be committed. Never
    // delete newly attached media in that case; clean up only known failures.
    if (!writeAttempted || definitelyUncommitted) {
      for (let i = 0; i < uploads.length; i += parallelPhotos) {
        const chunk = uploads.slice(i, i + parallelPhotos);
        await Promise.allSettled(chunk.map(async (p) => cloudinary.remove(p.id)));
      }
    }
    if (claimed) await claimed.release();
    await Promise.all(files.map((f) => unlink(f.path).catch(() => {})));
  }
}
module.exports = updatePostMedia;
