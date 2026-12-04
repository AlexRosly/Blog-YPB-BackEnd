/**
 * Identify the legacy article parser's limit without changing it. A direct
 * request cannot be upgraded to the privileged editorial gateway by the API.
 */
function legacyArticleBodyError(err, req, res, next) {
  if (err.type !== "entity.too.large" || req.method !== "PATCH" ||
      !/^\/blog\/api\/post\/update-post\/[^/]+\/?$/.test(req.path)) {
    return next(err);
  }

  return res.status(413).json({
    code: "LEGACY_ARTICLE_BODY_TOO_LARGE",
    message: "This article is too large for the legacy editor. Use the authenticated editorial editor. No changes were saved.",
  });
}

module.exports = legacyArticleBodyError;
