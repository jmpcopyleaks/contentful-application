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
const { Copyleaks } = require('copyleaks-sdk');
const { getDb, connectToDb } = require('./database');

// Load environment variables from .env file
require('dotenv').config();

// --- Configuration ---
const app = express();
const PORT = process.env.PORT || 3001;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;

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
const copyleaks = new Copyleaks();
copyleaks.login(process.env.COPYLEAKS_EMAIL, process.env.COPYLEAKS_API_KEY);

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
      base64: Buffer.from(content).toString('base64'),
      filename: `${entryId}-${fieldId}.txt`,
      properties: {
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
    await copyleaks.submitFile(scanId, submission);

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

        const resultSummary = {
            plagiarismScore: scanResult.results.score.aggregated,
            aiScore: scanResult.results.aiGeneratedText?.aggregatedScore || 0,
            detailsUrl: scanResult.results.details,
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