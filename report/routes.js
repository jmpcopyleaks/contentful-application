/**
 * Express router serving the Copyleaks hosted web report.
 *
 * Two groups of routes:
 *
 *   Ingest  Copyleaks POSTs exported artifacts here (see report/lib/copyleaks-export.js).
 *           Secret-guarded, not browser-facing.
 *   Serve   The hosted report page fetches these from the end user's browser,
 *           so they are CORS-enabled for the report origin only.
 *
 * Mount with `app.use('/report', createReportRouter({...}))`.
 */

const express = require('express');
const crypto = require('crypto');

const {
  CRAWLED_VERSION,
  COMPLETED_WEBHOOK,
  resultArtifactName,
  resultIdsFromCompletedWebhook,
} = require('./lib/artifact-store');
const { buildEmbedParams, buildReportUrl, corsHeadersFor } = require('./lib/embed-params');

/**
 * @param {object} options
 * @param {object} options.store artifact store (see lib/artifact-store.js)
 * @param {import('./lib/copyleaks-export').CopyleaksExportClient} [options.exportClient]
 * @param {string} options.publicBaseUrl public URL this router is mounted at,
 *   e.g. `https://api.example.com/report`
 * @param {string} options.ingestSecret shared secret guarding the ingest routes
 */
function createReportRouter({ store, exportClient, publicBaseUrl, ingestSecret }) {
  if (!store) throw new Error('createReportRouter requires a store');
  if (!publicBaseUrl) throw new Error('createReportRouter requires publicBaseUrl');
  if (!ingestSecret) throw new Error('createReportRouter requires an ingestSecret');

  const router = express.Router();

  // Artifacts are JSON but Copyleaks uploads them with assorted content types;
  // take the raw body so we persist exactly what was sent.
  const rawJson = express.raw({ type: '*/*', limit: '25mb' });

  /**
   * Timing-safe secret check for the ingest and completion routes. These URLs are
   * handed to Copyleaks, so the secret in the query string is the only credential.
   */
  function authorizeIngest(req, res, next) {
    const provided = String(req.query.secret || '');
    const expected = String(ingestSecret);
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      console.warn('⚠️  Report ingest rejected: bad secret');
      return res.status(401).send('Unauthorized');
    }
    return next();
  }

  /** Applies the report-origin CORS headers and answers preflight. */
  function applyCors(req, res) {
    for (const [header, value] of Object.entries(corsHeadersFor())) {
      res.set(header, value);
    }
    // Artifacts are immutable once exported, so let the browser cache them, but
    // keep it short enough that a re-export is picked up promptly.
    res.set('Cache-Control', 'public, max-age=300');
  }

  router.options('/:scanId/*', (req, res) => {
    applyCors(req, res);
    res.sendStatus(204);
  });

  // --- Ingest ---------------------------------------------------------------

  /**
   * Receives one exported artifact. The path after the scan id is the artifact
   * name, so `.../results/27f6fb5301.json` lands as `results/27f6fb5301.json`.
   */
  router.post('/ingest/:scanId/*', authorizeIngest, rawJson, async (req, res) => {
    const { scanId } = req.params;
    const artifactName = req.params[0];
    try {
      const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');
      if (!body) {
        console.warn(`⚠️  [${scanId}] Empty body for artifact ${artifactName}`);
        return res.status(400).send('Empty artifact body');
      }
      const stored = await store.put(scanId, artifactName, body);
      console.log(`📥 [${scanId}] Stored ${artifactName} (${stored.bytes} bytes)`);
      // Copyleaks retries on a non-2xx, so only 200 on a durable write.
      res.status(200).send('OK');
    } catch (error) {
      // A rejected name or scan id is a bad request, not a server fault; a 400
      // also stops Copyleaks retrying an upload that can never succeed.
      const isValidation = /^Unsafe (artifact name|scan id)/.test(error.message);
      console.error(`❌ [${scanId}] Failed to store ${artifactName}:`, error.message);
      res.status(isValidation ? 400 : 500).send(
        isValidation ? 'Invalid artifact path' : 'Failed to store artifact'
      );
    }
  });

  /** Export-completed webhook. Logged for observability; artifacts already landed. */
  router.post('/export-completed/:scanId', authorizeIngest, rawJson, async (req, res) => {
    const { scanId } = req.params;
    const names = await store.list(scanId).catch(() => []);
    console.log(`✅ [${scanId}] Export completed. Artifacts held: ${names.length}`);
    res.status(200).send('OK');
  });

  // --- Kick off an export ---------------------------------------------------

  /**
   * Stores the `completed` webhook payload and starts the export that fetches the
   * crawled version and every result. Call this from the scan status webhook.
   *
   * @returns {Promise<{scanId: string, resultCount: number, exportStarted: boolean}>}
   */
  async function ingestCompletedScan(completedWebhookPayload) {
    const scanId = completedWebhookPayload?.scannedDocument?.scanId;
    if (!scanId) throw new Error('Completed webhook payload has no scannedDocument.scanId');

    // The completed payload is itself an artifact the report reads.
    await store.put(scanId, COMPLETED_WEBHOOK, JSON.stringify(completedWebhookPayload));

    const resultIds = resultIdsFromCompletedWebhook(completedWebhookPayload);
    if (!exportClient) {
      console.warn(
        `⚠️  [${scanId}] No Copyleaks credentials configured; stored the completed ` +
          'payload but cannot export the crawled version or results.'
      );
      return { scanId, resultCount: resultIds.length, exportStarted: false };
    }

    const ingestUrlFor = (artifactName) =>
      `${publicBaseUrl}/ingest/${encodeURIComponent(scanId)}/${artifactName}` +
      `?secret=${encodeURIComponent(ingestSecret)}`;

    const model = exportClient.buildExportModel({
      completedWebhookPayload,
      ingestUrlFor,
      completionWebhook:
        `${publicBaseUrl}/export-completed/${encodeURIComponent(scanId)}` +
        `?secret=${encodeURIComponent(ingestSecret)}`,
    });

    // A fresh export id per run so a retry never collides with an earlier export.
    const exportId = `hosted-report-${Date.now()}`;
    await exportClient.startExport(scanId, exportId, model);
    console.log(`🚀 [${scanId}] Export ${exportId} started for ${resultIds.length} results`);
    return { scanId, resultCount: resultIds.length, exportStarted: true };
  }

  // --- Serve to the hosted report ------------------------------------------

  /** The params document the hosted report is pointed at. */
  router.get('/:scanId/embed.json', (req, res) => {
    applyCors(req, res);
    res.type('application/json').send(JSON.stringify(buildEmbedParams(publicBaseUrl, req.params.scanId)));
  });

  /** Convenience: the ready-made iframe URL, handy for the app UI and debugging. */
  router.get('/:scanId/report-url', (req, res) => {
    applyCors(req, res);
    const paramsUrl = `${publicBaseUrl}/${encodeURIComponent(req.params.scanId)}/embed.json`;
    res.json({ scanId: req.params.scanId, paramsUrl, reportUrl: buildReportUrl(paramsUrl) });
  });

  /** Which artifacts have arrived -- lets the UI show the report only when ready. */
  router.get('/:scanId/status', async (req, res) => {
    applyCors(req, res);
    try {
      const names = await store.list(req.params.scanId);
      const completed = await store.get(req.params.scanId, COMPLETED_WEBHOOK);
      const expectedResults = completed ? resultIdsFromCompletedWebhook(JSON.parse(completed)) : [];
      const haveResults = names.filter((n) => n.startsWith('results/')).length;
      res.json({
        scanId: req.params.scanId,
        hasCompletedWebhook: Boolean(completed),
        hasCrawledVersion: names.includes(CRAWLED_VERSION),
        results: { expected: expectedResults.length, stored: haveResults },
        // The report opens usefully once the source and all results are in.
        ready:
          Boolean(completed) &&
          names.includes(CRAWLED_VERSION) &&
          haveResults >= expectedResults.length,
      });
    } catch (error) {
      console.error(`❌ [${req.params.scanId}] Status check failed:`, error.message);
      res.status(500).json({ error: 'Failed to read report status' });
    }
  });

  /** One match result. */
  router.get('/:scanId/results/:resultId.json', (req, res) =>
    sendArtifact(req, res, resultArtifactName(req.params.resultId))
  );

  /** The crawled version and the completed payload. */
  router.get(`/:scanId/${CRAWLED_VERSION}`, (req, res) => sendArtifact(req, res, CRAWLED_VERSION));
  router.get(`/:scanId/${COMPLETED_WEBHOOK}`, (req, res) => sendArtifact(req, res, COMPLETED_WEBHOOK));

  async function sendArtifact(req, res, artifactName) {
    applyCors(req, res);
    try {
      const contents = await store.get(req.params.scanId, artifactName);
      if (contents === null) {
        return res.status(404).json({ error: `Artifact not found: ${artifactName}` });
      }
      // Send the stored bytes as-is rather than re-serialising.
      res.type('application/json').send(contents);
    } catch (error) {
      const isValidation = /^Unsafe (artifact name|scan id)/.test(error.message);
      console.error(`❌ [${req.params.scanId}] Failed to read ${artifactName}:`, error.message);
      res.status(isValidation ? 400 : 500).json({
        error: isValidation ? 'Invalid artifact path' : 'Failed to read artifact',
      });
    }
  }

  router.ingestCompletedScan = ingestCompletedScan;
  return router;
}

module.exports = { createReportRouter };
