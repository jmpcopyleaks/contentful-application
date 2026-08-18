/**
 * Contentful Management API client.
 *
 * `server.js` requires this module to write scan results back onto the entry that
 * was scanned.
 */

const contentful = require('contentful-management');

require('dotenv').config();

const accessToken = process.env.CONTENTFUL_CMA_TOKEN;

if (!accessToken) {
  // Fail at startup rather than on the first webhook, which would otherwise
  // report a completed scan and then silently fail to publish it.
  throw new Error('CONTENTFUL_CMA_TOKEN is not set; cannot create a Contentful client.');
}

// The default (chained) client is what server.js walks:
// getSpace -> getEnvironment -> getEntry -> entry.update()/publish().
const contentfulClient = contentful.createClient({ accessToken });

module.exports = { contentfulClient };
