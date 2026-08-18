/**
 * Builds the "params" document that the Copyleaks hosted web report loads.
 *
 * The hosted report is a Copyleaks-hosted page. You do not send it your data
 * directly -- you point it at a small JSON document (the "params" file) that
 * tells it where to fetch the three artifacts of a scan:
 *
 *   crawledVersion    the crawled/extracted version of the submitted document
 *   completedWebhook  the body of the `completed` status webhook for the scan
 *   result            a single match result, templated on {RESULT_ID}
 *
 * The report page then fetches those URLs from the browser, so whatever serves
 * them must allow the report origin via CORS (see `corsHeadersFor`).
 */

// Origin of the hosted report viewer. Overridable so the same code can point at
// a different Copyleaks report deployment without a rebuild.
const DEFAULT_REPORT_ORIGIN = 'https://report.sand-box.info';
const DEFAULT_REPORT_PATH = '/v2.0/preview';

// The literal placeholder the hosted report substitutes per result.
const RESULT_ID_TOKEN = '{RESULT_ID}';

/** Strips trailing slashes so we can join URL parts without doubling them. */
function trimSlashes(url) {
  return String(url).replace(/\/+$/, '');
}

function reportOrigin() {
  return trimSlashes(process.env.COPYLEAKS_REPORT_ORIGIN || DEFAULT_REPORT_ORIGIN);
}

/**
 * The three artifact URLs for one scan, given the base URL they are served from.
 *
 * @param {string} baseUrl Public base URL serving the artifacts, e.g.
 *   `https://example.com/report`. Must be reachable by the end user's browser.
 * @param {string} scanId
 */
function artifactUrls(baseUrl, scanId) {
  const base = `${trimSlashes(baseUrl)}/${encodeURIComponent(scanId)}`;
  return {
    crawledVersion: `${base}/scan-source.json`,
    completedWebhook: `${base}/result.json`,
    result: `${base}/results/${RESULT_ID_TOKEN}.json`,
  };
}

/**
 * The params document itself. This is the exact shape the hosted report expects:
 * a single `input` object holding the three artifact URLs.
 */
function buildEmbedParams(baseUrl, scanId) {
  return { input: artifactUrls(baseUrl, scanId) };
}

/**
 * The iframe `src` for the hosted report.
 *
 * @param {string} paramsUrl Public URL of the params document built above.
 */
function buildReportUrl(paramsUrl) {
  // The params URL is passed raw, matching the integration we know renders.
  // Percent-encoding it would be the more conventional choice, but the viewer's
  // handling of an encoded value is unverified, so keep the proven form and
  // instead keep the params URL free of query strings (see `artifactUrls`).
  // Set COPYLEAKS_REPORT_ENCODE_PARAMS=true to switch if a viewer needs it.
  const encode = String(process.env.COPYLEAKS_REPORT_ENCODE_PARAMS) === 'true';
  const value = encode ? encodeURIComponent(paramsUrl) : paramsUrl;
  return `${reportOrigin()}${DEFAULT_REPORT_PATH}?params=${value}`;
}

/**
 * CORS headers the artifact host must return. The hosted report fetches the
 * params file and all three artifacts from the browser, so without these the
 * report renders empty.
 */
function corsHeadersFor() {
  return {
    'Access-Control-Allow-Origin': reportOrigin(),
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

module.exports = {
  DEFAULT_REPORT_ORIGIN,
  DEFAULT_REPORT_PATH,
  RESULT_ID_TOKEN,
  reportOrigin,
  artifactUrls,
  buildEmbedParams,
  buildReportUrl,
  corsHeadersFor,
  trimSlashes,
};
