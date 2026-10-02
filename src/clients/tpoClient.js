const CryptoJS = require('crypto-js');
const crypto = require('crypto');
const axios = require('axios');

// AES encryption key used by the TPO frontend (EduPlus Campus)
const AES_KEY = CryptoJS.enc.Base64.parse('klKQSOngPDDh9deChl6l1q75fJzTnp+AHSUGorH4CBo=');
const TPO_API_BASE = 'https://tpoapi.vierp.in';
const TPO_DNS = 'tpo.vierp.in';

// Shared User-Agent used across ALL requests (login + API calls) so the server's
// session fingerprint hash stays consistent and doesn't trigger hijack detection.
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/**
 * Builds common headers that the TPO frontend sends on every request.
 * The server hashes these for session-fingerprint validation, so they MUST match
 * the headers sent during login (same User-Agent, Origin, Referer).
 *
 * Additionally signs the request with the ECDSA P-256 private key bound during login,
 * producing the Proof-of-Possession headers: X-Device-Signature and X-Request-Timestamp.
 *
 * @param {Object} tokens - Active tokens object with cookieString, epsUid, epsTenant, privateKey
 * @param {string} routerPath - Vue router path (e.g. '/apply_company')
 * @param {string} [method='POST'] - HTTP method ('GET', 'POST', etc.)
 * @param {string} [pathname=''] - URL pathname (e.g. '/TPOCompanyScheduling/apply_company')
 * @returns {Object} Request headers
 */
function buildApiHeaders(tokens, routerPath, method = 'POST', pathname = '') {
  const headers = {
    'Cookie': tokens.cookieString,
    'EPS-uid': tokens.epsUid,
    'EPS-tenant': tokens.epsTenant,
    'EPS-purpose': 'API Call',
    'router-path': routerPath || '/',
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT,
    'Origin': `https://${TPO_DNS}`,
    'Referer': `https://${TPO_DNS}/`
  };

  // Attach Proof-of-Possession (PoP) signature if pathname is provided
  if (pathname) {
    if (!tokens.privateKey) {
      const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      tokens.privateKey = privateKey;
    }
    const timestamp = Date.now().toString();
    const signString = `${method.toUpperCase()}:${pathname}:${timestamp}`;
    const signature = crypto.sign('sha256', Buffer.from(signString), {
      key: tokens.privateKey,
      dsaEncoding: 'ieee-p1363'
    }).toString('base64');

    headers['X-Device-Signature'] = signature;
    headers['X-Request-Timestamp'] = timestamp;
  }

  return headers;
}

/**
 * Encrypts a value using the TPO AES scheme (ECB mode, PKCS7 padding).
 * The TPO frontend encrypts credentials before sending and encrypts
 * uid/tenant values before storing them in localStorage / sending as headers.
 * @param {*} value - Value to encrypt (will be JSON.stringified first)
 * @returns {string} Base64-encoded AES ciphertext
 */
function epsEncrypt(value) {
  return CryptoJS.AES.encrypt(
    JSON.stringify(value),
    AES_KEY,
    { mode: CryptoJS.mode.ECB, padding: CryptoJS.pad.Pkcs7 }
  ).toString();
}

// In-memory token cache
let cachedTokens = {
  epsToken: null,
  epsUid: null,
  epsTenant: null,
  cookieString: null,
  privateKey: null
};

/**
 * Checks if TPO credentials are provided in environment variables.
 * @returns {boolean}
 */
function hasCredentials() {
  return Boolean(process.env.TPO_EMAIL && process.env.TPO_PASSWORD);
}

/**
 * Fetches and solves an ALTCHA proof-of-work challenge from the TPO API.
 *
 * The TPO frontend includes an <altcha-widget> that automatically:
 * 1. Fetches a challenge from /api/altcha/challenge
 * 2. Brute-forces a number n where SHA-256(salt + n) === challenge hash
 * 3. Returns a base64-encoded JSON payload with the solution
 *
 * We replicate this server-side using Node's built-in crypto module.
 * @returns {Promise<string>} Base64-encoded ALTCHA solution payload
 */
async function solveAltchaChallenge() {
  console.log(`[${new Date().toISOString()}] [TPO Client] Fetching ALTCHA challenge...`);

  const challengeRes = await axios.get(`${TPO_API_BASE}/api/altcha/challenge`, {
    headers: {
      'User-Agent': USER_AGENT
    },
    timeout: 10000
  });

  const { algorithm, challenge, salt, signature, maxnumber } = challengeRes.data;
  const max = maxnumber || 100000;

  // Brute-force the nonce: find n where SHA-256(salt + n) === challenge
  for (let n = 0; n <= max; n++) {
    const hash = crypto.createHash('sha256').update(salt + n).digest('hex');
    if (hash === challenge) {
      console.log(`[${new Date().toISOString()}] [TPO Client] ALTCHA challenge solved (n=${n}).`);
      return Buffer.from(JSON.stringify({
        algorithm,
        challenge,
        number: n,
        salt,
        signature
      })).toString('base64');
    }
  }

  throw new Error(`Could not solve ALTCHA challenge within ${max} iterations.`);
}

/**
 * Logs in to the TPO API via pure HTTP and extracts authentication tokens.
 *
 * The TPO frontend (EduPlus Campus) login flow:
 * 1. Generate an ECDSA P-256 key pair and export public key in SPKI Base64 format
 * 2. Solve an ALTCHA proof-of-work challenge
 * 3. AES-encrypt the credentials object { uid, pass, publicKey, altcha, dns }
 * 4. POST /login/process with { params: <encrypted_string> }
 * 5. On success (msg === "200"), extract uid, tenant from response body
 * 6. Extract the EPS_TOKEN session cookie from Set-Cookie response header
 * 7. uid and tenant are AES-encrypted for the EPS-uid / EPS-tenant headers
 * 8. Subsequent API calls use the cookie jar and ECDSA device signature
 *
 * @param {Object} [credentialsOverride] - Optional { email, password } override
 * @returns {Promise<{epsToken: string, epsUid: string, epsTenant: string, cookieString: string, privateKey: crypto.KeyObject}>}
 */
async function loginAndGetTokens(credentialsOverride = null) {
  const email = credentialsOverride?.email || process.env.TPO_EMAIL;
  const password = credentialsOverride?.password || process.env.TPO_PASSWORD;

  if (!email || !password) {
    throw new Error(
      'TPO credentials are not configured. Please set TPO_EMAIL and TPO_PASSWORD in your .env file.'
    );
  }

  console.log(`[${new Date().toISOString()}] [TPO Client] Logging in via HTTP API (no browser needed)...`);

  // Step 1: Generate ECDSA P-256 hardware device key pair for Proof-of-Possession
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1'
  });
  const publicKeyBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

  // Step 2: Solve the ALTCHA proof-of-work challenge
  const altchaPayload = await solveAltchaChallenge();

  // Step 3: Encrypt the credentials (including the device public key for binding)
  const credentialPayload = {
    uid: email,
    pass: password,
    publicKey: publicKeyBase64,
    altcha: altchaPayload,
    dns: TPO_DNS
  };
  const encryptedParams = epsEncrypt(credentialPayload);

  // Step 4: POST to the login endpoint
  const response = await axios.post(
    `${TPO_API_BASE}/login/process`,
    { params: encryptedParams },
    {
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
        'Origin': `https://${TPO_DNS}`,
        'Referer': `https://${TPO_DNS}/`
      },
      timeout: 30000
    }
  );

  const data = response.data;

  // Step 5: Validate response
  if (!data || data.msg !== '200') {
    const hint = data && data.msg ? data.msg : 'Unknown error';
    if (typeof hint === 'string' && hint.includes('Security verification failed')) {
      throw new Error('TPO login failed: ALTCHA verification rejected by server. This may be a timing issue — please try again.');
    }
    throw new Error(`TPO login failed: ${hint}. Please check your credentials.`);
  }

  // Step 6: Extract the EPS_TOKEN session cookie from Set-Cookie headers
  const setCookieHeaders = (response.headers && response.headers['set-cookie']) || [];
  const cookieString = setCookieHeaders.map(c => c.split(';')[0]).join('; ');

  let epsTokenCookie = null;
  for (const cookie of setCookieHeaders) {
    const match = cookie.match(/EPS_TOKEN=([^;]+)/);
    if (match) {
      epsTokenCookie = match[1];
      break;
    }
  }

  if (!epsTokenCookie) {
    throw new Error('TPO login succeeded but no EPS_TOKEN cookie was returned. The API may have changed.');
  }

  // Step 7: Build tokens matching what the TPO frontend stores
  const tokens = {
    epsToken: epsTokenCookie,
    epsUid: epsEncrypt(data.uid),
    epsTenant: epsEncrypt(data.tenant),
    cookieString: cookieString,
    privateKey: privateKey
  };

  console.log(`[${new Date().toISOString()}] [TPO Client] Login successful! Tokens extracted via HTTP.`);
  return tokens;
}

/**
 * Returns currently cached tokens, or fetches new ones if they are missing or refresh is forced.
 * @param {boolean} forceRefresh 
 * @returns {Promise<{epsToken: string, epsUid: string, epsTenant: string, cookieString: string, privateKey: crypto.KeyObject}>}
 */
async function getTokens(forceRefresh = false) {
  if (!forceRefresh && cachedTokens.epsToken && cachedTokens.epsUid && cachedTokens.epsTenant && cachedTokens.cookieString) {
    if (!cachedTokens.privateKey) {
      const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      cachedTokens.privateKey = privateKey;
    }
    return cachedTokens;
  }

  console.log(`[${new Date().toISOString()}] [TPO Client] Token refresh required (force=${forceRefresh}). Initiating login...`);
  const tokens = await loginAndGetTokens();
  cachedTokens = tokens;
  return cachedTokens;
}

/**
 * Fetches the list of companies from the TPO API.
 * Handles auto-token-refresh on 401 responses.
 * @returns {Promise<Array>} List of companies
 */
async function fetchCompanies() {
  const pathname = '/TPOCompanyScheduling/apply_company';

  const makeRequest = async (tokens) => {
    console.log(`[${new Date().toISOString()}] [TPO Client] Fetching company list from API...`);
    const response = await axios.post(
      `${TPO_API_BASE}${pathname}`,
      {},
      {
        headers: buildApiHeaders(tokens, '/apply_company', 'POST', pathname),
        timeout: 30000,
        validateStatus: () => true
      }
    );

    // Diagnostic logging with safe headers access
    const contentType = (response.headers && response.headers['content-type']) || 'unknown';
    console.log(`[${new Date().toISOString()}] [TPO Client] apply_company response: status=${response.status}, content-type=${contentType}`);
    const bodyPreview = typeof response.data === 'string'
      ? response.data.substring(0, 500)
      : JSON.stringify(response.data || '').substring(0, 500);
    console.log(`[${new Date().toISOString()}] [TPO Client] apply_company body preview: ${bodyPreview}`);

    if (response.status >= 400) {
      const err = new Error(`API returned HTTP ${response.status}`);
      err.response = response;
      throw err;
    }

    return response.data;
  };

  let tokens = await getTokens();
  try {
    const data = await makeRequest(tokens);
    
    if (data && data.company_list) {
      return data.company_list;
    }
    
    if (data && (data.msg === 'session expired' || data.msg === '401' || data.status === '401' || data.status === 401 || (data.error && String(data.error).includes('Proof-of-Possession')))) {
      throw { response: { status: 401 } };
    }

    if (typeof data === 'string' && data.includes('<!DOCTYPE html>')) {
      console.error(`[${new Date().toISOString()}] [TPO Client] API returned HTML page instead of JSON. Session cookie may not be valid.`);
      throw { response: { status: 401 } };
    }

    throw new Error('API response does not contain company_list.');
  } catch (error) {
    if (error.response && error.response.status === 401) {
      console.log(`[${new Date().toISOString()}] [TPO Client] API returned 401 (Unauthorized). Attempting token refresh...`);
      tokens = await getTokens(true);
      const data = await makeRequest(tokens);
      if (data && data.company_list) {
        return data.company_list;
      }

      if (typeof data === 'string' && data.includes('<!DOCTYPE html>')) {
        throw new Error(
          'API returned HTML page instead of JSON after token refresh. ' +
          'The EPS_TOKEN cookie may not be accepted for API auth. ' +
          'The TPO API auth mechanism may have changed.'
        );
      }
      throw new Error(`API response does not contain company_list after token refresh. Response keys: ${data ? Object.keys(data).join(', ') : 'N/A'}`);
    }
    throw error;
  }
}

/**
 * Fetches detailed info for a single company offering.
 * @param {string|number} offeringId 
 * @returns {Promise<Object>}
 */
async function fetchCompanyDetails(offeringId) {
  const pathname = '/TPOCompanyScheduling/CompanyofferingInfo';

  const makeRequest = async (tokens) => {
    console.log(`[${new Date().toISOString()}] [TPO Client] Fetching company details for ID ${offeringId}...`);
    const response = await axios.post(
      `${TPO_API_BASE}${pathname}`,
      { offering: Number(offeringId) },
      {
        headers: buildApiHeaders(tokens, '/apply_company', 'POST', pathname),
        timeout: 30000
      }
    );
    return response.data;
  };

  let tokens = await getTokens();
  try {
    const data = await makeRequest(tokens);
    
    if (data && (data.msg === 'session expired' || data.msg === '401' || data.status === '401' || data.status === 401)) {
      throw { response: { status: 401 } };
    }
    
    return data;
  } catch (error) {
    if (error.response && error.response.status === 401) {
      console.log(`[${new Date().toISOString()}] [TPO Client] API returned 401 (Unauthorized) on details fetch. Attempting token refresh...`);
      tokens = await getTokens(true);
      const data = await makeRequest(tokens);
      if (data && (data.msg === 'session expired' || data.status === '401' || data.status === 401)) {
        throw new Error('API returned unauthorized after token refresh.');
      }
      return data;
    }
    throw error;
  }
}

/**
 * Fetches attachments (like Job Descriptions) for a specific company offering.
 * Gracefully returns null if no attachment endpoint or attachments exist.
 * @param {string|number} offeringId - The offering ID of the company
 * @returns {Promise<Object|null>} Attachment response
 */
async function fetchCompanyAttachments(offeringId) {
  const pathname = '/TPOCompanyScheduling/getCompanyOfferingForFileAttachment';

  const makeRequest = async (tokens) => {
    console.log(`[${new Date().toISOString()}] [TPO Client] Fetching company attachments for ID ${offeringId}...`);
    const response = await axios.post(
      `${TPO_API_BASE}${pathname}`,
      { offering: Number(offeringId) },
      {
        headers: buildApiHeaders(tokens, '/apply_company', 'POST', pathname),
        timeout: 30000,
        validateStatus: () => true
      }
    );

    if (response.status === 404) {
      return null;
    }

    if (response.status >= 400) {
      const err = new Error(`API returned HTTP ${response.status}`);
      err.response = response;
      throw err;
    }

    return response.data;
  };

  let tokens = await getTokens();
  try {
    const data = await makeRequest(tokens);
    
    if (data && (data.msg === 'session expired' || data.msg === '401' || data.status === '401' || data.status === 401)) {
      throw { response: { status: 401 } };
    }
    
    return data;
  } catch (error) {
    if (error.response && error.response.status === 404) {
      return null;
    }
    if (error.response && error.response.status === 401) {
      console.log(`[${new Date().toISOString()}] [TPO Client] API returned 401 (Unauthorized) on attachments fetch. Attempting token refresh...`);
      tokens = await getTokens(true);
      try {
        const data = await makeRequest(tokens);
        if (data && (data.msg === 'session expired' || data.status === '401' || data.status === 401)) {
          return null;
        }
        return data;
      } catch (retryErr) {
        return null;
      }
    }
    return null;
  }
}

/**
 * Downloads a TPO attachment file as a Buffer using authenticated session tokens.
 * @param {string} fileUrl - Absolute URL of the file to download
 * @returns {Promise<Buffer>} Raw file content
 */
async function downloadAttachment(fileUrl) {
  const tokens = await getTokens();
  const pathname = fileUrl.startsWith('http') ? new URL(fileUrl).pathname : fileUrl;
  const response = await axios.get(fileUrl, {
    responseType: 'arraybuffer',
    headers: {
      ...buildApiHeaders(tokens, '/apply_company', 'GET', pathname),
      'Content-Type': undefined
    },
    timeout: 30000
  });
  return Buffer.from(response.data);
}

module.exports = {
  fetchCompanies,
  fetchCompanyDetails,
  fetchCompanyAttachments,
  downloadAttachment,
  getTokens,
  loginAndGetTokens,
  solveAltchaChallenge,
  hasCredentials,
  // Export tokens for testing/inspection purposes
  _getCachedTokens: () => cachedTokens,
  _setCachedTokens: (t) => {
    if (!t) {
      cachedTokens = { epsToken: null, epsUid: null, epsTenant: null, cookieString: null, privateKey: null };
    } else {
      cachedTokens = {
        ...t,
        privateKey: t.privateKey || crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey
      };
    }
  }
};
