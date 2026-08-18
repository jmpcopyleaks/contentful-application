# Copyleaks Hosted Web Report

Embeds the Copyleaks-hosted report for a scan, so an editor sees the full
plagiarism / AI report without us building a report UI.

## How the hosted report actually works

The report is a page Copyleaks hosts. You never push scan data to it. Instead you
give it the URL of a small **params file**, and it fetches the scan's artifacts
from that file's URLs itself, in the end user's browser:

```
https://report.sand-box.info/v2.0/preview?params=<URL of the params file>
```

The params file is just:

```json
{
  "input": {
    "crawledVersion":   "https://your-host/scans/<scanId>/scan-source.json",
    "completedWebhook": "https://your-host/scans/<scanId>/result.json",
    "result":           "https://your-host/scans/<scanId>/results/{RESULT_ID}.json"
  }
}
```

| Artifact | What it is | Where it comes from |
| --- | --- | --- |
| `crawledVersion` | the extracted text of the submitted document | Copyleaks **export** |
| `completedWebhook` | the body of the `completed` status webhook | your webhook handler |
| `result` | one file per match, keyed by result id | Copyleaks **export** |

`{RESULT_ID}` is a literal placeholder — the report substitutes each result id
from `results.internet[] / database[] / batch[] / repositories[]` of the completed
webhook payload.

Two consequences that are easy to miss:

1. **The report fetches from the browser, so the artifact host needs CORS.**
   Every artifact *and* the params file must return
   `Access-Control-Allow-Origin: https://report.sand-box.info`. Without it the
   report loads and renders empty, with no obvious error.
2. **Export is a push, not a pull.** You tell Copyleaks which URLs of yours to
   upload each artifact to, and it calls them. Those URLs must be publicly
   reachable *before* you start an export.

## The flow

```
submit scan ──▶ Copyleaks ──▶ `completed` status webhook ──▶ store result.json
                                                            │
                                          start export ◀────┘
                                                │
          Copyleaks POSTs scan-source.json + results/<id>.json to our ingest URLs
                                                │
                                     params file now resolves ──▶ report renders
```

## Two delivery paths

Both share `report/lib/`, so the artifact layout is identical either way.

### 1. Served by this backend (used by the Contentful app)

`report/routes.js` is mounted at `/report` in `server.js`:

| Route | Purpose |
| --- | --- |
| `POST /report/ingest/:scanId/*` | Copyleaks uploads an exported artifact here (secret-guarded) |
| `POST /report/export-completed/:scanId` | export-completed webhook |
| `GET /report/:scanId/embed.json` | the params file |
| `GET /report/:scanId/scan-source.json` | crawled version |
| `GET /report/:scanId/result.json` | completed webhook payload |
| `GET /report/:scanId/results/:resultId.json` | one match result |
| `GET /report/:scanId/status` | whether every artifact has landed |
| `GET /report/:scanId/report-url` | ready-made iframe URL |

The `completed` webhook handler in `server.js` calls
`reportRouter.ingestCompletedScan(payload)`, which stores the payload and starts
the export. Nothing else is needed per scan.

Required environment:

| Variable | Purpose |
| --- | --- |
| `PUBLIC_SERVER_URL` | public base URL of this service (used to build ingest + artifact URLs) |
| `WEBHOOK_SECRET` | guards the webhook and ingest routes |
| `COPYLEAKS_EMAIL`, `COPYLEAKS_API_KEY` | needed to start exports |
| `REPORT_ARTIFACT_BACKEND` | `filesystem` (default) or `firestore` |
| `REPORT_ARTIFACT_DIR` | artifact directory for the filesystem backend |
| `COPYLEAKS_REPORT_ORIGIN` | override the report viewer origin |

On a host with no persistent disk (Cloud Run), use
`REPORT_ARTIFACT_BACKEND=firestore`. Note Firestore caps a document at ~1 MiB;
the store raises instead of truncating a larger artifact, and such a scan needs
object storage instead.

### 2. Published as a static bundle

The no-backend path — the same shape that is already known to render:

```bash
node report/scripts/build-static-bundle.js \
  --base-url https://your-site.netlify.app \
  --artifacts ./report-artifacts \
  --out ./dist-report
```

Produces `scans/`, `embed/`, `index.html`, `report-viewer.html?scan=<scanId>`,
plus `_headers` and `netlify.toml` carrying the CORS grant. It builds the scan IDs
in `report/config/scans.json` unless you pass `--scans a,b,c`. Scans with no
exported artifacts are listed as "not built" rather than published as an empty
report.

## Submitting the sample scans

`report/scripts/submit-scans.js` reproduces the agreed submit payload (the file
variant, `PUT /v3/scans/submit/file/{scanId}`). Check it before spending credits:

```bash
node report/scripts/submit-scans.js --dry-run \
  --text-dir ./submissions \
  --webhook-base-url https://experts.snorkel-ai.com/api/v1/plagiarism/copyleaks/webhook
```

## Tests

```bash
npm test
```

`report/test/e2e-report.test.js` runs the whole loop with no network, against a
real known-good scan in `report/test/fixtures/reference-scan/`: it checks the
export request asks for the crawled version and all 7 result ids, replays the
artifact uploads exactly as Copyleaks would, and confirms each artifact is served
back byte-for-byte with the CORS header the report needs — including resolving
every result through the `{RESULT_ID}` template.

## Notes and open questions

- **AI detection.** The submit payload sets `properties.aiGeneratedText.detect:
  true`, and the completed webhook confirms `scannedDocument.enabled.aiDetection:
  true`, so AI detection data is present in the completed payload the report
  reads. Be aware that Copyleaks' *export* documentation describes the AI
  detection report as gated on a differently-named property
  (`properties.aiGeneratedText.enable`). The official Node SDK's model for this
  property only has `detect`, so the two names most likely refer to different
  things (scan-time detection vs. exporting the standalone AI report) — but if
  the AI section of the hosted report comes up empty, this naming is the first
  thing to check with Copyleaks.
- **Viewer origin.** `https://report.sand-box.info/v2.0/preview` is taken from the
  working integration rather than from the docs, and it looks like a sandbox
  host. Confirm the production origin with Copyleaks and set
  `COPYLEAKS_REPORT_ORIGIN` accordingly — no code change needed.
- **`params` is passed unencoded**, matching the integration we know renders. Set
  `COPYLEAKS_REPORT_ENCODE_PARAMS=true` to percent-encode it instead.
- Endpoint paths here were taken from the official `plagiarism-checker` Node SDK
  (login, submit, export), not guessed. They could not be exercised against the
  live API from this environment, because `api.copyleaks.com` and
  `docs.copyleaks.com` are both blocked by the network egress policy.
