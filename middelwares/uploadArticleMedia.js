const multer = require("multer-article-media");
const { MAX_UPLOADS } = require("../utils/existingArticleMedia");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const upload = multer({
  storage: multer.diskStorage({
    destination: path.join(__dirname, "../temp"),
    filename: (_req, _file, cb) => cb(null, randomUUID()),
  }),
  limits: { fileSize: 512000, files: MAX_UPLOADS, fields: 7, parts: MAX_UPLOADS + 8, fieldSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) return cb(null, true);
    return cb(Object.assign(new Error("Unsupported photo format."), { status: 400 }));
  },
});

const multipart = upload.array("image", MAX_UPLOADS);
module.exports = (req, res, next) => {
  if (!req.is("multipart/form-data")) return res.status(415).json({ message: "Expected multipart/form-data." });
  return multipart(req, res, (err) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_PART_COUNT") {
      return res.status(413).json({ code: "ARTICLE_BATCH_TOO_LARGE", message: "Too many files in this upload batch. Update the editor and retry." });
    }
    if (err.code === "LIMIT_FIELD_VALUE") {
      return res.status(413).json({
        code: "ARTICLE_FIELD_TOO_LARGE",
        message: "An article field exceeds the 2 MiB limit. No changes were saved.",
      });
    }
    const status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    return res.status(status).json({ message: "Invalid photo upload. Use JPG, PNG or WebP up to 500 KB." });
  });
};
