const fs = require('fs');
const cron = require('node-cron');
const tpoClient = require('../clients/tpoClient');
const telegramClient = require('../clients/telegramClient');
const telegramOtpClient = require('../clients/telegramOtpClient');
const { parseTpoDateToIST } = require('../utils/dateParser');
const { storagePath } = require('../config/paths');

const PROCESSED_FILE_PATH = storagePath('processed_companies.json');
const CACHED_COMPANIES_PATH = storagePath('cached_companies.json');

// In-memory execution logs (capped at 50 entries)
const executionLogs = [];
const MAX_LOGS = 50;

// State management
let lastSuccessTime = null;
const startupTime = new Date();
let isSyncing = false;

/**
 * Loads the list of processed company IDs from the JSON file.
 * Handles both legacy array format and object format.
 * @returns {Record<string, { telegramSent: boolean }>}
 */
function loadProcessedCompanies() {
  try {
    if (fs.existsSync(PROCESSED_FILE_PATH)) {
      const data = fs.readFileSync(PROCESSED_FILE_PATH, 'utf8');
      const parsed = JSON.parse(data);

      if (Array.isArray(parsed)) {
        return Object.fromEntries(parsed.map(id => [
          String(id),
          { telegramSent: true }
        ]));
      }

      if (parsed && typeof parsed === 'object') {
        const normalized = {};
        for (const [id, state] of Object.entries(parsed)) {
          normalized[String(id)] = {
            telegramSent: Boolean(state && state.telegramSent)
          };
        }
        return normalized;
      }
    }
  } catch (err) {
    console.error(`[${new Date().toISOString()}] [Scheduler] Error reading processed companies file:`, err.message);
  }
  return {};
}

/**
 * Saves per-company completion state.
 * @param {Object} processedCompanies
 */
function saveProcessedCompanies(processedCompanies) {
  try {
    const path = require('path');
    const parentDir = path.dirname(PROCESSED_FILE_PATH);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    fs.writeFileSync(PROCESSED_FILE_PATH, JSON.stringify(processedCompanies, null, 2), 'utf8');
  } catch (err) {
    console.error(`[${new Date().toISOString()}] [Scheduler] Error writing processed companies file:`, err.message);
  }
}

/**
 * Loads the list of cached companies from the JSON file.
 * @returns {Array}
 */
function loadCachedCompanies() {
  try {
    if (fs.existsSync(CACHED_COMPANIES_PATH)) {
      const data = fs.readFileSync(CACHED_COMPANIES_PATH, 'utf8');
      return JSON.parse(data);
    }
  } catch (err) {
    console.error(`[${new Date().toISOString()}] [Scheduler] Error reading cached companies file:`, err.message);
  }
  return [];
}

/**
 * Saves the list of cached companies to the JSON file.
 * @param {Array} companies 
 */
function saveCachedCompanies(companies) {
  try {
    const path = require('path');
    const parentDir = path.dirname(CACHED_COMPANIES_PATH);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    fs.writeFileSync(CACHED_COMPANIES_PATH, JSON.stringify(companies, null, 2), 'utf8');
  } catch (err) {
    console.error(`[${new Date().toISOString()}] [Scheduler] Error writing cached companies file:`, err.message);
  }
}

/**
 * Adds a log entry to the in-memory array, keeping it within bounds.
 * @param {Object} entry 
 */
function addExecutionLog(entry) {
  executionLogs.unshift(entry);
  if (executionLogs.length > MAX_LOGS) {
    executionLogs.pop();
  }
}

/**
 * Core synchronization job.
 * Fetches companies from TPO API, filters new postings, and sends Telegram notifications with attachments.
 */
async function sync() {
  if (isSyncing) {
    console.log(`[${new Date().toISOString()}] [Scheduler] Sync is already running. Skipping execution.`);
    return;
  }

  if (!tpoClient.hasCredentials()) {
    console.log(`[${new Date().toISOString()}] [Scheduler] Waiting for TPO credentials. Please set TPO_EMAIL and TPO_PASSWORD in your .env file.`);
    return;
  }

  if (!telegramClient.isConfigured()) {
    console.log(`[${new Date().toISOString()}] [Scheduler] Telegram configuration missing (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env).`);
    return;
  }

  isSyncing = true;
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] [Scheduler] Starting synchronization check...`);

  const logEntry = {
    timestamp,
    newCompanies: [],
    status: 'pending'
  };

  try {
    // 1. Fetch companies list from TPO API
    const companies = await tpoClient.fetchCompanies();
    if (!Array.isArray(companies)) {
      throw new Error(`Fetched companies is not an array: ${typeof companies}`);
    }

    // Cache the complete company list locally
    saveCachedCompanies(companies);

    // 2. Load processed companies state
    const processedCompanies = loadProcessedCompanies();
    console.log(`[${new Date().toISOString()}] [Scheduler] Loaded ${Object.keys(processedCompanies).length} processed companies.`);

    // 3. Detect new companies that haven't had Telegram notifications sent
    const newCompanies = companies.filter(company => {
      const state = processedCompanies[String(company.id)];
      return !state || !state.telegramSent;
    });
    console.log(`[${new Date().toISOString()}] [Scheduler] Found ${newCompanies.length} new or unsent companies.`);
    let processedStateChanged = false;

    // 4. Process new companies sequentially
    for (const company of newCompanies) {
      const companyName = company.company || company.Company_name || company.name || 'N/A';
      const processedState = processedCompanies[String(company.id)] || { telegramSent: false };

      // Check registration deadline
      let shouldNotify = true;
      if (!company.regEnddate) {
        shouldNotify = false;
        console.log(`[Scheduler] Skipping Telegram notification for "${companyName}" because registration end date is missing.`);
      } else {
        try {
          const deadlineDate = parseTpoDateToIST(company.regEnddate, company.regEndtime || '00:00');
          if (deadlineDate < new Date()) {
            shouldNotify = false;
            console.log(`[Scheduler] Skipping Telegram notification for "${companyName}" because deadline has already passed (${company.regEnddate} ${company.regEndtime || ''}).`);
          }
        } catch (err) {
          shouldNotify = false;
          console.warn(`[Scheduler] Skipping Telegram notification for "${companyName}" because deadline date is invalid:`, err.message);
        }
      }

      if (!shouldNotify) {
        processedState.telegramSent = true;
        processedCompanies[String(company.id)] = processedState;
        processedStateChanged = true;
        continue;
      }

      const companyLog = {
        id: company.id,
        name: companyName,
        placementType: company.placementtype || 'N/A',
        regStart: `${company.regStartdate} ${company.regStarttime || ''}`.trim(),
        regEnd: `${company.regEnddate} ${company.regEndtime || ''}`.trim(),
        telegramSent: false
      };

      // Fetch company details (package, stipend, instructions)
      let companyDetails = null;
      try {
        companyDetails = await tpoClient.fetchCompanyDetails(company.id);
      } catch (err) {
        if (err.code === 'TPO_LOGIN_FAILED') {
          throw err;
        }
        console.error(`[${new Date().toISOString()}] [Scheduler] Failed to fetch company details for "${companyName}":`, err.message);
      }

      // Fetch attachments (Job Descriptions, brochures)
      let attachments = null;
      try {
        attachments = await tpoClient.fetchCompanyAttachments(company.id);
      } catch (err) {
        if (err.code === 'TPO_LOGIN_FAILED') {
          throw err;
        }
        console.error(`[${new Date().toISOString()}] [Scheduler] Failed to fetch attachments for "${companyName}":`, err.message);
      }

      // Send Telegram notification
      try {
        const allRecipientsSent = await telegramClient.sendTelegramNotification(company, attachments, companyDetails);
        if (allRecipientsSent) {
          companyLog.telegramSent = true;
          processedState.telegramSent = true;
          processedStateChanged = true;
        } else {
          console.error(`[${new Date().toISOString()}] [Scheduler] Notification for "${companyName}" was not delivered to every configured chat. It will be retried on the next sync.`);
        }
      } catch (err) {
        console.error(`[${new Date().toISOString()}] [Scheduler] Failed to send Telegram notification for "${companyName}":`, err.message);
      }

      processedCompanies[String(company.id)] = processedState;
      logEntry.newCompanies.push(companyLog);
    }

    // 5. Update persistence
    if (processedStateChanged) {
      saveProcessedCompanies(processedCompanies);
    }

    // 6. Finalize successful sync status
    logEntry.status = 'success';
    lastSuccessTime = new Date();

    console.log(`[${new Date().toISOString()}] [Scheduler] Sync completed successfully.`);
    console.log(JSON.stringify(logEntry, null, 2));

  } catch (error) {
    logEntry.status = 'failure';
    logEntry.error = error.message;
    console.error(`[${new Date().toISOString()}] [Scheduler] Sync job failed:`, error.message);
  } finally {
    addExecutionLog(logEntry);
    isSyncing = false;
  }
}

/**
 * Initializes and starts the cron scheduler.
 * Polling interval defaults to every 15 minutes, configurable via POLL_INTERVAL_CRON env var.
 */
function startScheduler() {
  const cronExpr = process.env.POLL_INTERVAL_CRON || '*/15 * * * *';
  console.log(`[${new Date().toISOString()}] [Scheduler] Starting node-cron scheduler (schedule: "${cronExpr}")...`);

  try {
    telegramOtpClient.startCommandListener(async () => {
      if (isSyncing) {
        await telegramOtpClient.notifyOtpUser('A TPO login/company check is already running. Please wait for it to finish.');
        return;
      }
      await sync();
    });
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [Scheduler] Telegram /continue is unavailable: ${error.message}`);
  }

  cron.schedule(cronExpr, async () => {
    await sync();
  });

  // Run immediately on startup to catch any new postings right away
  console.log(`[${new Date().toISOString()}] [Scheduler] Triggering immediate sync on startup...`);
  sync().catch(err => {
    console.error(`[${new Date().toISOString()}] [Scheduler] Startup sync execution failed:`, err.message);
  });
}

module.exports = {
  startScheduler,
  sync,
  loadProcessedCompanies,
  saveProcessedCompanies,
  loadCachedCompanies,
  getExecutionLogs: () => executionLogs,
  getLastSuccessTime: () => lastSuccessTime,
  getIsSyncing: () => isSyncing
};
