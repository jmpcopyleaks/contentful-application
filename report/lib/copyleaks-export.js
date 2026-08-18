/**
 * Copyleaks side of the hosted report: authentication and the export call that
 * hands us the artifacts a scan's report needs.
 *
 * Export is a push, not a pull. We tell Copyleaks which artifacts we want and
 * which URL of ours to upload each one to; Copyleaks then calls those URLs and
 * finally calls `completionWebhook`. So the ingest routes must be publicly
 * reachable before an export is started.
 *
 * Reference: https://api.copyleaks.com/documentation/v3/downloads/export
 */

const {
  CRAWLED_VERSION,
  COMPLETED_WEBHOOK,
  resultArtifactName,
  resultIdsFromCompletedWebhook,
} = require('./artifact-store');

const IDENTITY_SERVER = process.env.COPYLEAKS_IDENTITY_SERVER || 'https://id.copyleaks.com';
const API_SERVER = process.env.COPYLEAKS_API_SERVER || 'https://api.copyleaks.com';

// Login tokens are valid for 48h. Refresh early so an export never starts with a
// token that expires mid-flight.
const TOKEN_SAFETY_WINDOW_MS = 60 * 60 * 1000;

class CopyleaksExportClient {
  /**
   * @param {object} options
   * @param {string} options.email Copyleaks account email
   * @param {string} options.apiKey Copyleaks API key
   * @param {typeof fetch} [options.fetchImpl] injectable for tests
   */
  constructor({ email, apiKey, fetchImpl = globalThis.fetch } = {}) {
    if (!email || !apiKey) {
      throw new Error('CopyleaksExportClient requires both email and apiKey');
    }
    this.email = email;
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this._token = null;
    this._tokenExpiresAt = 0;
  }

  /** Cached login. Copyleaks rate-limits logins, so never call it per request. */
  async getAuthToken() {
    if (this._token && Date.now() < this._tokenExpiresAt - TOKEN_SAFETY_WINDOW_MS) {
      return this._token;
    }
    const res = await this.fetchImpl(`${IDENTITY_SERVER}/v3/account/login/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: this.email, key: this.apiKey }),
    });
    if (!res.ok) {
      throw new Error(`Copyleaks login failed: ${res.status} ${await safeText(res)}`);
    }
    const body = await res.json();
    this._token = body.access_token;
    // `.expire` is an ISO timestamp; fall back to the documented 48h lifetime.
    this._tokenExpiresAt = body['.expire']
      ? Date.parse(body['.expire'])
      : Date.now() + 48 * 60 * 60 * 1000;
    return this._token;
  }

  /**
   * Builds the export request body for one scan.
   *
   * @param {object} options
   * @param {object} options.completedWebhookPayload the `completed` webhook body,
   *   which is where the result IDs come from
   * @param {(artifactName: string) => string} options.ingestUrlFor maps an
   *   artifact name to the URL Copyleaks should upload it to
   * @param {string} options.completionWebhook called once the export finishes
   */
  buildExportModel({ completedWebhookPayload, ingestUrlFor, completionWebhook, developerPayload }) {
    const resultIds = resultIdsFromCompletedWebhook(completedWebhookPayload);
    const model = {
      completionWebhook,
      // The crawled version is what the report shows in the left-hand pane.
      crawledVersion: { endpoint: ingestUrlFor(CRAWLED_VERSION), verb: 'POST' },
      results: resultIds.map((id) => ({
        id,
        endpoint: ingestUrlFor(resultArtifactName(id)),
        verb: 'POST',
      })),
      // Retry a handful of times so a brief blip on our side does not lose an
      // artifact, without stretching the export out for many minutes.
      maxRetries: 3,
    };
    if (developerPayload) model.developerPayload = developerPayload;
    return model;
  }

  /**
   * Starts an export. Resolves as soon as Copyleaks accepts the request -- the
   * artifacts arrive later at the ingest URLs.
   *
   * @param {string} scanId
   * @param {string} exportId caller-chosen id for this export run
   * @param {object} model from `buildExportModel`
   */
  async startExport(scanId, exportId, model) {
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(
      `${API_SERVER}/v3/downloads/${encodeURIComponent(scanId)}/export/${encodeURIComponent(exportId)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(model),
      }
    );
    if (!res.ok) {
      throw new Error(
        `Copyleaks export failed for scan ${scanId}: ${res.status} ${await safeText(res)}`
      );
    }
    return { scanId, exportId, requestedResults: model.results.length };
  }
}

/** Error bodies are best-effort context; never let reading one mask the failure. */
async function safeText(res) {
  try {
    return (await res.text()).slice(0, 500);
  } catch {
    return '<no body>';
  }
}

module.exports = {
  CopyleaksExportClient,
  IDENTITY_SERVER,
  API_SERVER,
  COMPLETED_WEBHOOK,
  CRAWLED_VERSION,
};
