const express = require("express");
const { post: ctrl } = require("../controllers");
const { ctrlWrapper, upload } = require("../middelwares");
const updatePostMedia = require("../controllers/post/updatePostMedia");
const { enabled, requireMediaAdmin, MAX_UPLOADS, MAX_INLINE } = require("../utils/existingArticleMedia");
const uploadArticleMedia = require("../middelwares/uploadArticleMedia");
const router = express.Router();

// Tell the admin editor whether this instance understands the optional slug.
router.get("/capabilities", (_req, res) => {
  res.set("Cache-Control", "no-store");
  return res.json({ customArticleSlug: true, ...(enabled() ? {
    existingArticleMedia: true, existingArticleEditorial: true, existingArticlePhotoRemoval: true,
    articlePhotoBatches: { batchSize: MAX_UPLOADS, maxInline: MAX_INLINE },
  } : {}) });
});

//get all post
router.get("/get-all", ctrlWrapper(ctrl.getAllPosts));

//get post from url
router.get("/get-by-url", ctrlWrapper(ctrl.getPostByArticleUrl));

//get post by id
router.get("/get-post-by-id", ctrlWrapper(ctrl.getPostById));

//get post by search query
router.get("/search-query", ctrlWrapper(ctrl.autoComplete));

//create post
router.post("/add-post", upload.array("image"), ctrlWrapper(ctrl.addPost));

router.patch("/update-post/:id", ctrlWrapper(ctrl.updatePost));

router.patch("/update-post-media/:id", requireMediaAdmin, uploadArticleMedia, ctrlWrapper(updatePostMedia));

router.get("/update-db", ctrlWrapper(ctrl.updateDb));

module.exports = router;
