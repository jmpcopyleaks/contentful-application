# Reference scan fixture

`reference-scan/` is a complete, known-good set of hosted-report artifacts from a
real Copyleaks scan, in the exact layout the report reads:

```
scan-source.json        crawled version   -> params.input.crawledVersion
result.json             completed webhook -> params.input.completedWebhook
results/<resultId>.json one per match     -> params.input.result ({RESULT_ID})
```

It is the oracle for `report/test/e2e-report.test.js`: the 7 files under
`results/` are exactly the result IDs listed in `result.json`, so the test can
confirm the export request we build asks Copyleaks for the right artifacts, and
that every one of them is served back byte-for-byte.

Note `scannedDocument.enabled.aiDetection` is `false` in this fixture — it comes
from a plagiarism-only scan. See the AI detection note in `report/README.md`.
