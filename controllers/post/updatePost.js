const { Post } = require("../../models");

const editorialFields = ["title", "description", "markup", "author"];

const updatePost = async (req, res) => {
  const { id } = req.params;
  const entries = editorialFields
    .filter((field) => req.body[field] !== undefined)
    .map((field) => [field, req.body[field]]);

  // Test for changed fields in the same database operation that saves them.
  // An identical retry must not advance either date.
  let result;
  if (entries.length) {
    result = await Post.findOneAndUpdate(
      { _id: id, $or: entries.map(([field, value]) => ({ [field]: { $ne: value } })) },
      { $set: Object.fromEntries(entries), $currentDate: { changeDate: true } },
      { new: true }
    );
  }

  // A conditional update matched nothing: the submitted values were already
  // stored, or the article does not exist. Preserve the legacy response shape.
  if (!result) result = await Post.findById(id);
  if (!result) {
    return res.json({
      status: "error",
      code: 404,
      message: `we can't update posts, because posts with ${id} not found`,
    });
  }

  res.json({
    status: "success",
    code: 200,
    data: { result },
  });
};

module.exports = updatePost;
