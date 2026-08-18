/**
 * End-to-end exercise of the hosted-report router against real Copyleaks data.
 *
 * Runs the whole loop with no network: a stubbed Copyleaks export client captures
 * the export request, the artifacts from a known-good scan are POSTed to the
 * ingest routes exactly as Copyleaks would, and the serve routes are then checked
 * to return them with the CORS headers the report page needs.
 *
 * Usage: node report/test/e2e-report.test.js [path-to-reference-scan-dir]
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const { createReportRouter } = require('../routes');
const { FilesystemArtifactStore, resultIdsFromCompletedWebhook } = require('../lib/artifact-store');
const { CopyleaksExportClient } = require('../lib/copyleaks-export');
const { buildEmbedParams, buildReportUrl, reportOrigin } = require('../lib/embed-params');

const REFERENCE_DIR = process.argv[2] || path.join(__dirname, 'fixtures', 'reference-scan');
const SECRET = 'test-ingest-secret';
const SCAN_ID = 'e2e-reference-scan';

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures++;
    console.error(`  ✗ ${name}\n      ${err.message}`);
  }
}

async function main() {
  if (!fs.existsSync(path.join(REFERENCE_DIR, 'result.json'))) {
    console.error(`No reference scan data at ${REFERENCE_DIR}`);
    console.error('Pass the directory holding result.json / scan-source.json / results/.');
    process.exit(2);
  }

  const completedPayload = JSON.parse(
    fs.readFileSync(path.join(REFERENCE_DIR, 'result.json'), 'utf8')
  );
  const crawledVersion = fs.readFileSync(path.join(REFERENCE_DIR, 'scan-source.json'), 'utf8');
  const resultIds = resultIdsFromCompletedWebhook(completedPayload);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-report-'));
  const store = new FilesystemArtifactStore(tmpRoot);

  // Stand in for Copyleaks: record the export request instead of sending it.
  let capturedExport = null;
  const exportClient = new CopyleaksExportClient({ email: 'e2e@example.com', apiKey: 'key' });
  exportClient.getAuthToken = async () => 'stub-token';
  exportClient.startExport = async (scanId, exportId, model) => {
    capturedExport = { scanId, exportId, model };
    return { scanId, exportId, requestedResults: model.results.length };
  };

  const app = express();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const publicBaseUrl = `${base}/report`;
  const router = createReportRouter({
    store,
    exportClient,
    publicBaseUrl,
    ingestSecret: SECRET,
  });
  app.use('/report', router);

  console.log(`\nHosted report end-to-end (${resultIds.length} results in reference scan)\n`);

  // --- 1. completed webhook arrives, export is requested --------------------
  const scoped = { ...completedPayload, scannedDocument: { ...completedPayload.scannedDocument, scanId: SCAN_ID } };
  const outcome = await router.ingestCompletedScan(scoped);

  check('completed webhook stored and export started', () => {
    assert.strictEqual(outcome.exportStarted, true);
    assert.strictEqual(outcome.resultCount, resultIds.length);
  });

  check('export requests the crawled version and every result', () => {
    assert.ok(capturedExport, 'no export was requested');
    const { model } = capturedExport;
    assert.match(model.crawledVersion.endpoint, /\/ingest\/.*\/scan-source\.json\?secret=/);
    assert.strictEqual(model.crawledVersion.verb, 'POST');
    assert.strictEqual(model.results.length, resultIds.length);
    assert.deepStrictEqual(
      model.results.map((r) => r.id).sort(),
      [...resultIds].sort()
    );
    for (const r of model.results) {
      assert.ok(r.endpoint.includes(`/results/${r.id}.json`), `bad endpoint for ${r.id}`);
    }
    assert.match(model.completionWebhook, /\/export-completed\//);
  });

  // --- 2. Copyleaks uploads the artifacts to our ingest URLs ----------------
  async function upload(endpoint, body) {
    return fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
  }

  const crawledRes = await upload(capturedExport.model.crawledVersion.endpoint, crawledVersion);
  check('crawled version upload accepted', () => assert.strictEqual(crawledRes.status, 200));

  let accepted = 0;
  for (const r of capturedExport.model.results) {
    const body = fs.readFileSync(path.join(REFERENCE_DIR, 'results', `${r.id}.json`), 'utf8');
    const res = await upload(r.endpoint, body);
    if (res.status === 200) accepted++;
  }
  check('all result uploads accepted', () =>
    assert.strictEqual(accepted, capturedExport.model.results.length)
  );

  const badSecret = await upload(
    `${publicBaseUrl}/ingest/${SCAN_ID}/scan-source.json?secret=wrong-secret`,
    crawledVersion
  );
  check('ingest returns 401 for a wrong secret', () =>
    assert.strictEqual(badSecret.status, 401)
  );

  // Percent-encoded so the HTTP client cannot normalise the traversal away
  // before it reaches us -- Express decodes it back to `../../escaped.json`.
  const traversal = await upload(
    `${publicBaseUrl}/ingest/${SCAN_ID}/%2e%2e%2f%2e%2e%2fescaped.json?secret=${SECRET}`,
    crawledVersion
  );
  check('ingest refuses to write outside the scan directory', () => {
    assert.ok(traversal.status >= 400, `expected an error status, got ${traversal.status}`);
    assert.ok(
      !fs.existsSync(path.join(tmpRoot, '..', 'escaped.json')),
      'traversal escaped the store root'
    );
  });

  const badScanId = await upload(
    `${publicBaseUrl}/ingest/not%2Fa%2Fscan/scan-source.json?secret=${SECRET}`,
    crawledVersion
  );
  check('ingest rejects a malformed scan id', () =>
    assert.ok(badScanId.status >= 400, `expected an error status, got ${badScanId.status}`)
  );

  // --- 3. the report is ready and serves what the viewer asks for -----------
  const status = await (await fetch(`${publicBaseUrl}/${SCAN_ID}/status`)).json();
  check('status reports the report as ready', () => {
    assert.strictEqual(status.ready, true, JSON.stringify(status));
    assert.strictEqual(status.results.stored, resultIds.length);
    assert.strictEqual(status.hasCrawledVersion, true);
  });

  const embedRes = await fetch(`${publicBaseUrl}/${SCAN_ID}/embed.json`);
  const embed = await embedRes.json();
  check('embed.json matches the params shape the hosted report expects', () => {
    assert.deepStrictEqual(embed, buildEmbedParams(publicBaseUrl, SCAN_ID));
    assert.ok(embed.input.crawledVersion.endsWith('/scan-source.json'));
    assert.ok(embed.input.completedWebhook.endsWith('/result.json'));
    assert.ok(embed.input.result.endsWith('/results/{RESULT_ID}.json'));
  });

  check('embed.json is readable by the report origin', () => {
    assert.strictEqual(embedRes.headers.get('access-control-allow-origin'), reportOrigin());
  });

  // Fetch each artifact the way the report page does, following its own params.
  const sourceRes = await fetch(embed.input.crawledVersion);
  check('crawled version served with CORS', () => {
    assert.strictEqual(sourceRes.status, 200);
    assert.strictEqual(sourceRes.headers.get('access-control-allow-origin'), reportOrigin());
  });
  const servedSource = await sourceRes.text();
  check('crawled version round-trips unchanged', () =>
    assert.strictEqual(servedSource, crawledVersion)
  );

  const completedRes = await fetch(embed.input.completedWebhook);
  const servedCompleted = await completedRes.json();
  check('completed payload round-trips with the right scan id', () => {
    assert.strictEqual(completedRes.status, 200);
    assert.strictEqual(servedCompleted.scannedDocument.scanId, SCAN_ID);
  });

  let servedResults = 0;
  for (const id of resultIds) {
    const url = embed.input.result.replace('{RESULT_ID}', id);
    const res = await fetch(url);
    const body = await res.text();
    const onDisk = fs.readFileSync(path.join(REFERENCE_DIR, 'results', `${id}.json`), 'utf8');
    if (res.status === 200 && body === onDisk && res.headers.get('access-control-allow-origin') === reportOrigin()) {
      servedResults++;
    }
  }
  check('every result resolves through the {RESULT_ID} template', () =>
    assert.strictEqual(servedResults, resultIds.length)
  );

  const missing = await fetch(embed.input.result.replace('{RESULT_ID}', 'does-not-exist'));
  check('an unknown result is a clean 404', () => assert.strictEqual(missing.status, 404));

  const preflight = await fetch(`${publicBaseUrl}/${SCAN_ID}/scan-source.json`, { method: 'OPTIONS' });
  check('CORS preflight is answered', () => {
    assert.strictEqual(preflight.status, 204);
    assert.strictEqual(preflight.headers.get('access-control-allow-origin'), reportOrigin());
  });

  const urlInfo = await (await fetch(`${publicBaseUrl}/${SCAN_ID}/report-url`)).json();
  check('report-url points the viewer at our params file', () => {
    assert.strictEqual(urlInfo.reportUrl, buildReportUrl(urlInfo.paramsUrl));
    assert.ok(urlInfo.reportUrl.startsWith(`${reportOrigin()}/v2.0/preview?params=`));
  });

  // --- 4. the artifact layout is the one the static bundle publishes --------
  const stored = await store.list(SCAN_ID);
  check('stored layout matches the published static layout', () => {
    assert.ok(stored.includes('scan-source.json'));
    assert.ok(stored.includes('result.json'));
    for (const id of resultIds) assert.ok(stored.includes(`results/${id}.json`), `missing ${id}`);
  });

  server.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });

  console.log(`\n${failures === 0 ? 'PASS' : `FAIL (${failures} failing)`}\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
