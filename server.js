/**
 * Express server to handle the integration between Contentful and Copyleaks.
 * This server exposes endpoints to start a scan, receive webhook notifications
 * from Copyleaks, and provide scan status back to the Contentful app.
 */

// --- Dependencies ---
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const { contentfulClient } = require('./contentful');
const { Copyleaks } = require('plagiarism-checker');
const { getDb, connectToDb } = require('./database');
const { createReportRouter } = require('./report/routes');
const { CopyleaksExportClient } = require('./report/lib/copyleaks-export');
const {
  FilesystemArtifactStore,
  FirestoreArtifactStore,
} = require('./report/lib/artifact-store');
const { buildReportUrl } = require('./report/lib/embed-params');

// Load environment variables from .env file
require('dotenv').config();

// --- Configuration ---
const app = express();
const PORT = process.env.PORT || 3001;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;

// The hosted report is served under /report, and Copyleaks plus the end user's
// browser both fetch from it, so it needs the service's public URL.
const PUBLIC_SERVER_URL = (process.env.PUBLIC_SERVER_URL || '').replace(/\/+$/, '');
const REPORT_BASE_URL = `${PUBLIC_SERVER_URL}/report`;
// Where exported artifacts live. `firestore` survives a restart on hosts with no
// persistent disk (Cloud Run); `filesystem` is the default and is also the layout
// the static bundle publishes from.
const ARTIFACT_BACKEND = process.env.REPORT_ARTIFACT_BACKEND || 'filesystem';
const ARTIFACT_DIR = process.env.REPORT_ARTIFACT_DIR || './report-artifacts';

// --- Middleware ---
app.use(cors());
app.use(bodyParser.json());

// --- Database Connection ---
let db;
connectToDb(); // Connect to Firestore on startup
db = getDb();

app.listen(PORT, () => {
  console.log(`✅ Server running on port ${PORT}`);
});

// --- Copyleaks SDK Initialization ---
// The SDK's login is asynchronous and hands back a token that every call needs,
// so cache it rather than logging in per request (Copyleaks rate-limits logins).
const copyleaks = new Copyleaks();
let copyleaksAuthToken = null;
let copyleaksAuthTokenExpiresAt = 0;

async function getCopyleaksAuthToken() {
  // Refresh an hour early so a token never expires mid-submission.
  if (copyleaksAuthToken && Date.now() < copyleaksAuthTokenExpiresAt - 60 * 60 * 1000) {
    return copyleaksAuthToken;
  }
  copyleaksAuthToken = await copyleaks.loginAsync(
    process.env.COPYLEAKS_EMAIL,
    process.env.COPYLEAKS_API_KEY
  );
  const expiry = copyleaksAuthToken['.expire'];
  copyleaksAuthTokenExpiresAt = expiry ? Date.parse(expiry) : Date.now() + 48 * 60 * 60 * 1000;
  return copyleaksAuthToken;
}

// --- Hosted report ---
// Artifact store shared by the router and the static bundle generator.
const artifactStore =
  ARTIFACT_BACKEND === 'firestore'
    ? new FirestoreArtifactStore(db)
    : new FilesystemArtifactStore(ARTIFACT_DIR);

// Only build an export client when credentials exist; without one the service
// still stores completed payloads, it just cannot export the report artifacts.
const exportClient =
  process.env.COPYLEAKS_EMAIL && process.env.COPYLEAKS_API_KEY
    ? new CopyleaksExportClient({
        email: process.env.COPYLEAKS_EMAIL,
        apiKey: process.env.COPYLEAKS_API_KEY,
      })
    : null;

const reportRouter = createReportRouter({
  store: artifactStore,
  exportClient,
  publicBaseUrl: REPORT_BASE_URL,
  // Reuse the webhook secret: both guard URLs handed to Copyleaks.
  ingestSecret: WEBHOOK_SECRET,
});
app.use('/report', reportRouter);

// --- API Endpoints ---

/**
 * Endpoint to initiate a plagiarism and AI content scan.
 */
app.post('/scan', async (req, res) => {
  const { entryId, fieldId, content, locale } = req.body;

  if (!entryId || !fieldId || !content || !locale) {
    return res.status(400).json({ error: 'Missing required parameters: entryId, fieldId, content, locale.' });
  }

  try {
    const scanId = `contentful-${entryId}-${fieldId}-${Date.now()}`;
    
    const submission = {
      webhooks: {
        status: `${process.env.PUBLIC_SERVER_URL}/webhook/copyleaks/{STATUS}?secret=${WEBHOOK_SECRET}`
      },
      base64: Buffer.from(content, 'utf8').toString('base64'),
      filename: `${entryId}-${fieldId}.txt`,
      properties: {
        sandbox: false,
        indexing: { copyleaksDb: false },
        // Without internet scanning there are no matches, and the hosted report
        // has nothing to open.
        scanning: { internet: true },
        aiGeneratedText: { detect: true },
        developerPayload: JSON.stringify({ entryId, fieldId, locale }),
      }
    };
    
    // FIRESTORE CHANGE: Use .doc().set() instead of .insertOne()
    await db.collection('scans').doc(scanId).set({
        scanId, // Storing the ID within the document itself
        entryId,
        fieldId,
        locale,
        status: 'pending',
        createdAt: new Date(),
        result: null
    });
    
    console.log(`[${scanId}] Submitting scan to Copyleaks for entry ${entryId}`);
    const authToken = await getCopyleaksAuthToken();
    await copyleaks.submitFileAsync(authToken, scanId, submission);

    res.status(202).json({
        message: 'Scan submitted successfully.',
        scanId: scanId
    });

  } catch (error) {
    console.error('❌ Error submitting scan to Copyleaks:', error.message);
    res.status(500).json({ error: 'Failed to submit scan.' });
  }
});

/**
 * Webhook endpoint to receive scan results from Copyleaks.
 */
app.post('/webhook/copyleaks/:status', async (req, res) => {
    const { secret } = req.query;
    const scanResult = req.body;
    
    if (secret !== WEBHOOK_SECRET) {
        console.warn('⚠️ Received webhook with invalid secret.');
        return res.status(401).send('Unauthorized');
    }

    try {
        const scanId = scanResult.scannedDocument.scanId;
        const developerPayload = JSON.parse(scanResult.properties.developerPayload);
        const { entryId, fieldId, locale } = developerPayload;

        console.log(`[${scanId}] Received '${req.params.status}' webhook from Copyleaks.`);

        // Store the completed payload and start the export that fetches the
        // crawled version and every result -- the three artifacts the hosted
        // report reads. Failing this must not lose the scan result itself.
        // Only a `completed` payload carries results to export; an `error`
        // webhook reaches this handler too.
        let reportUrl = null;
        if (req.params.status === 'completed') {
            try {
                const outcome = await reportRouter.ingestCompletedScan(scanResult);
                reportUrl = buildReportUrl(`${REPORT_BASE_URL}/${encodeURIComponent(scanId)}/embed.json`);
                console.log(
                    `[${scanId}] Hosted report queued (${outcome.resultCount} results, ` +
                    `export ${outcome.exportStarted ? 'started' : 'skipped'}).`
                );
            } catch (reportError) {
                // A failed export must not lose the scan result itself.
                console.error(`❌ [${scanId}] Failed to prepare hosted report:`, reportError.message);
            }
        }

        const resultSummary = {
            // `aggregatedScore` is the field name in the completed webhook;
            // `aggregated` is left as a fallback for older payloads.
            plagiarismScore:
                scanResult.results.score.aggregatedScore ??
                scanResult.results.score.aggregated ??
                0,
            aiScore: scanResult.results.aiGeneratedText?.aggregatedScore || 0,
            detailsUrl: scanResult.results.details,
            // The embeddable hosted report for this scan.
            reportUrl,
            scanId,
            completedAt: new Date(),
        };

        // FIRESTORE CHANGE: Use .doc().update() instead of .updateOne()
        await db.collection('scans').doc(scanId).update({
            status: 'completed',
            result: resultSummary
        });

        console.log(`[${scanId}] Database updated for entry ${entryId}.`);
        
        // (Contentful update logic remains the same)
        const space = await contentfulClient.getSpace(process.env.CONTENTFUL_SPACE_ID);
        const environment = await space.getEnvironment(process.env.CONTENTFUL_ENVIRONMENT);
        const entry = await environment.getEntry(entryId);
        
        if (entry.fields[fieldId] && entry.fields[fieldId][locale] !== undefined) {
             entry.fields[fieldId][locale] = resultSummary;
             const updatedEntry = await entry.update();
             await updatedEntry.publish();
             console.log(`[${scanId}] Successfully updated and published Contentful entry ${entryId}.`);
        } else {
            console.error(`❌ Field '${fieldId}' with locale '${locale}' not found on entry ${entryId}.`);
        }
        
        res.status(200).send('Webhook processed successfully.');

    } catch (error) {
        console.error('❌ Error processing Copyleaks webhook:', error);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * Endpoint for the Contentful App to poll for the latest scan status.
 */
app.get('/scan-status/:entryId/:fieldId', async (req, res) => {
    const { entryId, fieldId } = req.params;

    if (!entryId || !fieldId) {
        return res.status(400).json({ error: 'Missing entryId or fieldId.' });
    }
    
    try {
        // FIRESTORE CHANGE: Use a query with .where(), .orderBy(), and .limit()
        const scansRef = db.collection('scans');
        const querySnapshot = await scansRef
            .where('entryId', '==', entryId)
            .where('fieldId', '==', fieldId)
            .orderBy('createdAt', 'desc')
            .limit(1)
            .get();

        if (querySnapshot.empty) {
            res.status(404).json({ message: 'No scan history found for this field.' });
        } else {
            const latestScan = querySnapshot.docs[0].data();
            res.status(200).json(latestScan);
        }
    } catch (error) {
        console.error(`❌ Error fetching scan status for ${entryId}:`, error);
        res.status(500).json({ error: 'Failed to fetch scan status.' });
    }
});