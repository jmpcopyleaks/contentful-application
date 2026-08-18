#!/usr/bin/env node
/**
 * Submits the sample scans to Copyleaks using the file variant of the submit API,
 * with the exact property set the hosted report needs.
 *
 * PUT https://api.copyleaks.com/v3/scans/submit/file/{scanId}
 *
 * Usage:
 *   COPYLEAKS_EMAIL=... COPYLEAKS_API_KEY=... \
 *   WEBHOOK_BASE_URL=https://your-host/api/v1/plagiarism/copyleaks/webhook \
 *   COPYLEAKS_DEVELOPER_PAYLOAD=<shared secret> \
 *   node report/scripts/submit-scans.js --text-dir ./submissions [--dry-run]
 *
 * `--text-dir` holds one `<scanId>.txt` per scan. A scan with no text file is
 * skipped rather than submitted empty.
 */

const fs = require('fs');
const path = require('path');

const API_SERVER = process.env.COPYLEAKS_API_SERVER || 'https://api.copyleaks.com';
const IDENTITY_SERVER = process.env.COPYLEAKS_IDENTITY_SERVER || 'https://id.copyleaks.com';

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) { args[key] = next; i++; } else { args[key] = true; }
  }
  return args;
}

/**
 * The submission body.
 *
 * `scanning.internet` and `aiGeneratedText.detect` are what make the report worth
 * embedding: without internet scanning there are no results to open, and without
 * AI detection the report has no AI section.
 */
function buildSubmission(scanId, text, { webhookBaseUrl, developerPayload }) {
  return {
    base64: Buffer.from(text, 'utf8').toString('base64'),
    filename: `${scanId}.txt`,
    properties: {
      sandbox: false,
      indexing: { copyleaksDb: false },
      scanning: { internet: true },
      aiGeneratedText: { detect: true },
      webhooks: {
        // {STATUS} is substituted by Copyleaks with completed / error / creditsChecked.
        status: `${webhookBaseUrl}/${scanId}/{STATUS}`,
      },
      ...(developerPayload ? { developerPayload } : {}),
    },
  };
}

async function login(email, key) {
  const res = await fetch(`${IDENTITY_SERVER}/v3/account/login/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, key }),
  });
  if (!res.ok) throw new Error(`Login failed: ${res.status} ${await res.text()}`);
  return (await res.json()).access_token;
}

async function submit(token, scanId, submission) {
  const res = await fetch(`${API_SERVER}/v3/scans/submit/file/${encodeURIComponent(scanId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(submission),
  });
  if (!res.ok) throw new Error(`Submit failed for ${scanId}: ${res.status} ${await res.text()}`);
}

async function main() {
  const args = parseArgs(process.argv);
  const dryRun = Boolean(args['dry-run']);
  const textDir = path.resolve(args['text-dir'] || './submissions');
  const webhookBaseUrl = (args['webhook-base-url'] || process.env.WEBHOOK_BASE_URL || '').replace(/\/+$/, '');
  const developerPayload = process.env.COPYLEAKS_DEVELOPER_PAYLOAD;
  const scanIds = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'config', 'scans.json'), 'utf8')
  ).scanIds;

  if (!webhookBaseUrl) {
    console.error('Missing --webhook-base-url (or WEBHOOK_BASE_URL).');
    process.exit(2);
  }

  let token = null;
  if (!dryRun) {
    const { COPYLEAKS_EMAIL, COPYLEAKS_API_KEY } = process.env;
    if (!COPYLEAKS_EMAIL || !COPYLEAKS_API_KEY) {
      console.error('Set COPYLEAKS_EMAIL and COPYLEAKS_API_KEY, or pass --dry-run.');
      process.exit(2);
    }
    token = await login(COPYLEAKS_EMAIL, COPYLEAKS_API_KEY);
  }

  let submitted = 0;
  for (const scanId of scanIds) {
    const textPath = path.join(textDir, `${scanId}.txt`);
    if (!fs.existsSync(textPath)) {
      console.log(`  ⊘ ${scanId} — no ${scanId}.txt in ${textDir}`);
      continue;
    }
    const submission = buildSubmission(scanId, fs.readFileSync(textPath, 'utf8'), {
      webhookBaseUrl,
      developerPayload,
    });
    if (dryRun) {
      // Print the payload with the document body elided so it stays readable.
      const preview = { ...submission, base64: `<${submission.base64.length} base64 chars>` };
      console.log(`  · ${scanId} would PUT ${API_SERVER}/v3/scans/submit/file/${scanId}`);
      console.log(JSON.stringify(preview, null, 2).replace(/^/gm, '    '));
      continue;
    }
    await submit(token, scanId, submission);
    submitted++;
    console.log(`  ✓ ${scanId} submitted`);
  }

  console.log(
    dryRun ? '\nDry run: nothing was submitted.' : `\nSubmitted ${submitted}/${scanIds.length} scan(s).`
  );
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
