#!/usr/bin/env node
/**
 * Builds a publishable static hosted-report bundle.
 *
 * This is the "no backend" delivery path: a directory of plain files that can be
 * dropped on any static host, matching the layout that is already known to work:
 *
 *   scans/<scanId>/scan-source.json
 *   scans/<scanId>/result.json
 *   scans/<scanId>/results/<resultId>.json
 *   embed/<scanId>.json          the params file the hosted report is pointed at
 *   index.html                   one link per scan
 *   report-viewer.html           iframe wrapper (?scan=<scanId>)
 *   _headers                     CORS grant for the report origin (Netlify style)
 *
 * Usage:
 *   node report/scripts/build-static-bundle.js \
 *     --base-url https://your-site.netlify.app \
 *     --artifacts ./report-artifacts \
 *     --out ./dist-report
 *
 * `--artifacts` is a directory of `<scanId>/` subdirectories holding the exported
 * artifacts (which is exactly what the filesystem artifact store writes, so the
 * server and the static bundle share one source of truth).
 *
 * Scans with no artifacts on disk yet are reported and skipped rather than
 * published as an empty report.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const {
  CRAWLED_VERSION,
  COMPLETED_WEBHOOK,
  resultIdsFromCompletedWebhook,
} = require('../lib/artifact-store');
const { buildEmbedParams, buildReportUrl, reportOrigin, trimSlashes } = require('../lib/embed-params');

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      i++;
    } else {
      args[key] = true;
    }
  }
  return args;
}

/** Scan IDs to build: explicit --scans wins, else the configured sample set. */
function resolveScanIds(args) {
  if (args.scans) {
    return String(args.scans)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const configPath = path.join(__dirname, '..', 'config', 'scans.json');
  return JSON.parse(fs.readFileSync(configPath, 'utf8')).scanIds;
}

/**
 * Copies one scan's artifacts into the bundle and returns what it found, so the
 * caller can report partial scans instead of publishing a broken report.
 */
async function stageScan(scanId, artifactsDir, outDir) {
  const src = path.join(artifactsDir, scanId);
  const dest = path.join(outDir, 'scans', scanId);

  const completedPath = path.join(src, COMPLETED_WEBHOOK);
  if (!fs.existsSync(completedPath)) {
    // Reason is kept path-free: it is rendered into the published index page.
    return { scanId, staged: false, reason: `no ${COMPLETED_WEBHOOK} exported yet` };
  }

  const completed = JSON.parse(await fsp.readFile(completedPath, 'utf8'));
  const expectedIds = resultIdsFromCompletedWebhook(completed);

  await fsp.mkdir(path.join(dest, 'results'), { recursive: true });
  await fsp.copyFile(completedPath, path.join(dest, COMPLETED_WEBHOOK));

  const hasCrawled = fs.existsSync(path.join(src, CRAWLED_VERSION));
  if (hasCrawled) {
    await fsp.copyFile(path.join(src, CRAWLED_VERSION), path.join(dest, CRAWLED_VERSION));
  }

  const copied = [];
  const missing = [];
  for (const id of expectedIds) {
    const from = path.join(src, 'results', `${id}.json`);
    if (fs.existsSync(from)) {
      await fsp.copyFile(from, path.join(dest, 'results', `${id}.json`));
      copied.push(id);
    } else {
      missing.push(id);
    }
  }

  return {
    scanId,
    staged: true,
    hasCrawled,
    // Titles make the index page readable instead of a wall of hex ids.
    filename: completed?.scannedDocument?.metadata?.filename || scanId,
    aiDetection: Boolean(completed?.scannedDocument?.enabled?.aiDetection),
    aggregatedScore: completed?.results?.score?.aggregatedScore ?? null,
    results: { expected: expectedIds.length, copied: copied.length, missing },
  };
}

/** The params file the hosted report loads for one scan. */
async function writeEmbedParams(scanId, baseUrl, outDir) {
  const params = buildEmbedParams(`${trimSlashes(baseUrl)}/scans`, scanId);
  const target = path.join(outDir, 'embed', `${scanId}.json`);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, `${JSON.stringify(params, null, 2)}\n`, 'utf8');
  return params;
}

/**
 * CORS grant. The hosted report fetches the params file and artifacts from the
 * browser, so a static host must be told to allow the report origin explicitly.
 * Written in both Netlify `_headers` and `netlify.toml` form.
 */
async function writeHostingConfig(outDir) {
  const origin = reportOrigin();
  await fsp.writeFile(
    path.join(outDir, '_headers'),
    `/scans/*\n  Access-Control-Allow-Origin: ${origin}\n\n/embed/*\n  Access-Control-Allow-Origin: ${origin}\n`,
    'utf8'
  );
  await fsp.writeFile(
    path.join(outDir, 'netlify.toml'),
    `# CORS for the Copyleaks hosted report viewer.\n` +
      `# The report page fetches these files from the end user's browser.\n\n` +
      `[[headers]]\n  for = "/scans/*"\n\n  [headers.values]\n    Access-Control-Allow-Origin = "${origin}"\n\n` +
      `[[headers]]\n  for = "/embed/*"\n\n  [headers.values]\n    Access-Control-Allow-Origin = "${origin}"\n`,
    'utf8'
  );
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/** Viewer page: reads ?scan=<scanId> and frames the hosted report for it. */
async function writeViewer(outDir, baseUrl, staged) {
  const scanMeta = Object.fromEntries(
    staged.map((s) => [s.scanId, { filename: s.filename, aiDetection: s.aiDetection }])
  );
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Copyleaks Hosted Report</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
           background: #f4f5f7; color: #1a1a1a; display: flex; flex-direction: column; height: 100vh; }
    header { display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
             padding: 12px 20px; background: #fff; border-bottom: 1px solid #e0e0e0; }
    h1 { margin: 0; font-size: 1rem; font-weight: 600; }
    .scan { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .8rem; color: #555; }
    a { color: #1a56db; font-size: .85rem; }
    .spacer { flex: 1; }
    .frame-wrap { flex: 1; padding: 16px; min-height: 0; }
    iframe { width: 100%; height: 100%; border: none; border-radius: 8px; background: #fff;
             box-shadow: 0 1px 4px rgba(0,0,0,.12); }
    .empty { padding: 40px 20px; text-align: center; color: #666; }
    @media (prefers-color-scheme: dark) {
      body { background: #16181d; color: #e8e8e8; }
      header { background: #1e2128; border-bottom-color: #2c313a; }
      .scan { color: #a0a4ad; } a { color: #7aa7ff; }
    }
  </style>
</head>
<body>
  <header>
    <h1>Copyleaks Hosted Report</h1>
    <span class="scan" id="scan-label"></span>
    <span class="spacer"></span>
    <a href="./index.html">All scans</a>
    <a id="open-direct" href="#" target="_blank" rel="noopener">Open report directly &#8599;</a>
  </header>
  <div class="frame-wrap" id="frame-wrap"></div>

  <script>
    // Where the report viewer lives and where this bundle is published.
    var REPORT_ORIGIN = ${JSON.stringify(reportOrigin())};
    var REPORT_PATH = '/v2.0/preview';
    var BASE_URL = ${JSON.stringify(trimSlashes(baseUrl))};
    var SCANS = ${JSON.stringify(scanMeta, null, 2)};

    function scanIdFromQuery() {
      var id = new URLSearchParams(location.search).get('scan');
      // Default to the first scan so the page is useful with no query string.
      return id || Object.keys(SCANS)[0] || '';
    }

    function reportUrlFor(scanId) {
      // The viewer is handed the URL of this scan's params file, which in turn
      // points it at the three artifacts.
      var paramsUrl = BASE_URL + '/embed/' + encodeURIComponent(scanId) + '.json';
      return REPORT_ORIGIN + REPORT_PATH + '?params=' + paramsUrl;
    }

    var scanId = scanIdFromQuery();
    var wrap = document.getElementById('frame-wrap');
    if (!scanId) {
      wrap.innerHTML = '<p class="empty">No scans in this bundle.</p>';
    } else {
      var url = reportUrlFor(scanId);
      var meta = SCANS[scanId] || {};
      document.getElementById('scan-label').textContent =
        (meta.filename ? meta.filename + ' · ' : '') + scanId;
      document.getElementById('open-direct').href = url;
      var iframe = document.createElement('iframe');
      iframe.src = url;
      iframe.title = 'Copyleaks report for scan ' + scanId;
      iframe.setAttribute('allowfullscreen', '');
      wrap.appendChild(iframe);
    }
  </script>
</body>
</html>
`;
  await fsp.writeFile(path.join(outDir, 'report-viewer.html'), html, 'utf8');
}

/** Index page listing every staged scan. */
async function writeIndex(outDir, baseUrl, staged, skipped) {
  const rows = staged
    .map((s) => {
      const score = s.aggregatedScore === null ? '—' : `${s.aggregatedScore.toFixed(1)}%`;
      const warn =
        s.results.missing.length || !s.hasCrawled
          ? `<span class="warn" title="${escapeHtml(
              [
                s.hasCrawled ? '' : 'missing crawled version',
                s.results.missing.length ? `${s.results.missing.length} result(s) missing` : '',
              ]
                .filter(Boolean)
                .join('; ')
            )}">incomplete</span>`
          : '<span class="ok">complete</span>';
      return `      <tr>
        <td><a href="./report-viewer.html?scan=${encodeURIComponent(s.scanId)}">${escapeHtml(s.filename)}</a></td>
        <td class="mono">${escapeHtml(s.scanId)}</td>
        <td>${score}</td>
        <td>${s.results.copied}/${s.results.expected}</td>
        <td>${s.aiDetection ? 'on' : 'off'}</td>
        <td>${warn}</td>
      </tr>`;
    })
    .join('\n');

  const skippedList = skipped.length
    ? `  <section class="skipped">
    <h2>Not built (${skipped.length})</h2>
    <p>No exported artifacts were found for these scans, so no report was published for them.</p>
    <ul>
${skipped.map((s) => `      <li class="mono">${escapeHtml(s.scanId)} <span>&mdash; ${escapeHtml(s.reason)}</span></li>`).join('\n')}
    </ul>
  </section>`
    : '';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Copyleaks Hosted Reports</title>
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; padding: 32px 24px; font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
           background: #f4f5f7; color: #1a1a1a; }
    main { max-width: 1000px; margin: 0 auto; }
    h1 { font-size: 1.35rem; margin: 0 0 4px; }
    p.lede { margin: 0 0 24px; color: #555; font-size: .9rem; }
    table { width: 100%; border-collapse: collapse; background: #fff; border-radius: 8px; overflow: hidden;
            box-shadow: 0 1px 3px rgba(0,0,0,.1); font-size: .88rem; }
    th, td { padding: 10px 14px; text-align: left; border-bottom: 1px solid #eee; }
    th { background: #fafafa; font-weight: 600; font-size: .78rem; text-transform: uppercase;
         letter-spacing: .03em; color: #666; }
    tr:last-child td { border-bottom: none; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .8rem; }
    a { color: #1a56db; text-decoration: none; font-weight: 500; }
    a:hover { text-decoration: underline; }
    .ok { color: #067647; } .warn { color: #b54708; }
    .skipped { margin-top: 28px; font-size: .85rem; color: #555; }
    .skipped ul { padding-left: 18px; } .skipped li { margin: 4px 0; }
    .skipped span { color: #888; }
    @media (prefers-color-scheme: dark) {
      body { background: #16181d; color: #e8e8e8; }
      table { background: #1e2128; box-shadow: none; }
      th { background: #23262e; color: #a0a4ad; } th, td { border-bottom-color: #2c313a; }
      a { color: #7aa7ff; } p.lede, .skipped { color: #a0a4ad; }
    }
  </style>
</head>
<body>
  <main>
    <h1>Copyleaks Hosted Reports</h1>
    <p class="lede">${staged.length} report${staged.length === 1 ? '' : 's'} published from <span class="mono">${escapeHtml(trimSlashes(baseUrl))}</span></p>
    <table>
      <thead>
        <tr><th>Document</th><th>Scan ID</th><th>Plagiarism</th><th>Results</th><th>AI detection</th><th>Artifacts</th></tr>
      </thead>
      <tbody>
${rows || '        <tr><td colspan="6">No scans staged.</td></tr>'}
      </tbody>
    </table>
${skippedList}
  </main>
</body>
</html>
`;
  await fsp.writeFile(path.join(outDir, 'index.html'), html, 'utf8');
}

async function main() {
  const args = parseArgs(process.argv);
  const baseUrl = args['base-url'] || process.env.REPORT_BUNDLE_BASE_URL;
  if (!baseUrl) {
    console.error(
      'Missing --base-url (the public URL this bundle will be served from, e.g.\n' +
        '  node report/scripts/build-static-bundle.js --base-url https://your-site.netlify.app)'
    );
    process.exit(2);
  }
  const artifactsDir = path.resolve(args.artifacts || './report-artifacts');
  const outDir = path.resolve(args.out || './dist-report');
  const scanIds = resolveScanIds(args);

  await fsp.rm(outDir, { recursive: true, force: true });
  await fsp.mkdir(outDir, { recursive: true });

  console.log(`Building hosted-report bundle for ${scanIds.length} scan(s)`);
  console.log(`  artifacts: ${artifactsDir}`);
  console.log(`  output:    ${outDir}`);
  console.log(`  base URL:  ${trimSlashes(baseUrl)}`);
  console.log(`  viewer:    ${reportOrigin()}\n`);

  const staged = [];
  const skipped = [];
  for (const scanId of scanIds) {
    const outcome = await stageScan(scanId, artifactsDir, outDir);
    if (!outcome.staged) {
      skipped.push(outcome);
      console.log(`  ⊘ ${scanId} — ${outcome.reason} (looked in ${path.join(artifactsDir, scanId)})`);
      continue;
    }
    await writeEmbedParams(scanId, baseUrl, outDir);
    staged.push(outcome);
    const flags = [
      outcome.hasCrawled ? null : 'NO crawled version',
      outcome.results.missing.length ? `${outcome.results.missing.length} result(s) missing` : null,
    ].filter(Boolean);
    console.log(
      `  ✓ ${scanId} — ${outcome.results.copied}/${outcome.results.expected} results` +
        (flags.length ? ` ⚠ ${flags.join(', ')}` : '')
    );
  }

  await writeHostingConfig(outDir);
  await writeViewer(outDir, baseUrl, staged);
  await writeIndex(outDir, baseUrl, staged, skipped);

  console.log(`\nBuilt ${staged.length} report(s), skipped ${skipped.length}.`);
  if (staged.length) {
    const first = staged[0].scanId;
    console.log(`\nOpen:  ${trimSlashes(baseUrl)}/report-viewer.html?scan=${first}`);
    console.log(
      `Direct: ${buildReportUrl(`${trimSlashes(baseUrl)}/embed/${first}.json`)}`
    );
  }
  if (skipped.length) {
    console.log(
      `\n${skipped.length} scan(s) had no artifacts. Run an export for them first ` +
        '(see report/README.md).'
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
