/**
 * Handles the connection to the Google Firestore database.
 * This module exports functions to initialize the Firebase app and to get the
 * Firestore instance, allowing other parts of the application to interact
 * with the database.
 */

// --- Firebase Admin SDK Dependencies ---
const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

// --- Configuration ---
// IMPORTANT: You need to set this environment variable with the JSON content
// of your Firebase service account key.
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);

// --- Module State ---
let db;

// --- Exported Functions ---
module.exports = {
  /**
   * Initializes the Firebase Admin SDK and connects to Firestore.
   * This should be called once when the server starts.
   */
  connectToDb: () => {
    try {
      if (!global._firebaseApp) {
          global._firebaseApp = initializeApp({
            credential: cert(serviceAccount)
          });
      }
      db = getFirestore();
      console.log('✅ Successfully connected to Firestore.');
    } catch (err) {
      console.error('❌ Firestore connection error:', err);
      // Exit the process if the connection fails, as the app cannot run without it.
      process.exit(1); 
    }
  },

  /**
   * Returns the Firestore database connection object.
   * This should only be called after a successful connection has been established.
   * @returns {Firestore} The Firestore database instance.
   */
  getDb: () => db,
};