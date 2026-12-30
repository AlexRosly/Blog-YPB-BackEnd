'use strict';

// Publisher IDs are fixed in the shared registry. An incoming item cannot
// select a parser module, a hostname, or a markup selector.
module.exports = Object.freeze({
  ...require('./sgFeeds'),
  ...require('./myidFeeds'),
  ...require('./thaiFeeds'),
  ...require('./worldFeeds'),
});
