const axios = require('axios');
const FormData = require('form-data');
const tpoClient = require('./tpoClient');

function getTelegramConfig() {
  const token = process.env.TELEGRAM_BOT_TOKEN || null;
  const rawChatIds = process.env.TELEGRAM_CHAT_ID || '';
  const chatIds = rawChatIds
    .split(',')
    .map(id => id.trim())
    .filter(id => id.length > 0);
  
  return {
    botToken: token,
    chatIds: chatIds.length > 0 ? chatIds : null
  };
}

function isConfigured() {
  const { botToken, chatIds } = getTelegramConfig();
  return Boolean(botToken && chatIds);
}

/**
 * Strips HTML tags from a string and decodes common HTML entities,
 * returning clean plain text suitable for a Telegram message.
 * @param {string} html
 * @returns {string}
 */
function stripHtml(html) {
  if (!html) return '';
  return html
    .replace(/<\/?(p|li|ul|ol|br)(\s[^>]*)?>\s*/gi, '\n') // block elements → newlines
    .replace(/<[^>]+>/g, '')                               // strip all remaining tags
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')                               // collapse horizontal whitespace
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0)
    .join('\n');
}

/**
 * Sends a HTML-formatted notification to the configured Telegram bot channel/chat,
 * followed by any file attachments (JDs) associated with the company offering.
 * 
 * @param {Object} company        - Company entry from the company list API
 * @param {Object|null} attachments   - Result of fetchCompanyAttachments (optional)
 * @param {Object|null} companyDetails - Result of fetchCompanyDetails (optional)
 * @returns {Promise<boolean>} success status
 */
async function sendTelegramNotification(company, attachments = null, companyDetails = null) {
  const { botToken, chatIds } = getTelegramConfig();
  if (!botToken || !chatIds) {
    console.warn(`[${new Date().toISOString()}] [Telegram Client] Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID environment variables.`);
    return false;
  }

  const companyName = company.company || company.Company_name || company.name || 'N/A';
  console.log(`[${new Date().toISOString()}] [Telegram Client] Sending notification for "${companyName}" to ${chatIds.length} recipient(s)...`);
  let allMessagesSent = true;

  // Basic fields from company list
  const placementType = company.placementtype || 'N/A';
  const regStart = `${company.regStartdate || 'N/A'} ${company.regStarttime || ''}`.trim();
  const regEnd   = `${company.regEnddate   || 'N/A'} ${company.regEndtime   || ''}`.trim();

  // Extra fields from company details (CompanyofferingInfo)
  let minPkg = 'N/A', maxPkg = 'N/A', minStipend = 'N/A', maxStipend = 'N/A';
  let instructionsText = '';

  if (companyDetails) {
    const off = companyDetails.companyoffering || {};

    const fmt = (val) => (val !== null && val !== undefined && val !== 0) ? `${val} LPA` : 'N/A';
    const fmtStipend = (val) => (val !== null && val !== undefined && val !== 0) ? `₹${val}/month` : 'N/A';

    minPkg     = fmt(companyDetails.minpackage     ?? off.minPackage);
    maxPkg     = fmt(companyDetails.maxpackage     ?? off.maxPackage);
    minStipend = fmtStipend(off.minStipend);
    maxStipend = fmtStipend(off.maxStipend);

    // Flatten instruction list → plain text
    const instrList = companyDetails.instructionlist || [];
    const parts = instrList
      .map(item => stripHtml(item.instr || ''))
      .filter(Boolean);
    if (parts.length > 0) {
      instructionsText = '\n\n<b>Instructions:</b>\n' +
        parts.join('\n').split('\n').map(l => `  • ${l}`).join('\n');
    }
  }

  const message =
    `<b>New TPO Company Posting Found!</b>\n\n` +
    `1. <b>Company:</b> ${companyName}\n` +
    `2. <b>Placement Type:</b> ${placementType}\n` +
    `3. <b>Package:</b> ${minPkg} – ${maxPkg}\n` +
    `4. <b>Stipend:</b> ${minStipend} – ${maxStipend}\n` +
    `5. <b>Registration Starts:</b> ${regStart}\n` +
    `6. <b>Deadline (IST):</b> ${regEnd}` +
    instructionsText;

  // Loop over each configured recipient chat ID
  for (const chatId of chatIds) {
    try {
      // 1. Send text message
      const response = await axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        chat_id: chatId, 
        text: message,
        parse_mode: 'HTML'
      }, { timeout: 10000 });

      if (!response.data || response.data.ok !== true) {
        throw new Error(response.data && response.data.description
          ? response.data.description
          : 'Telegram did not confirm the message delivery.');
      }

      // 2. Send attachments if present (downloaded via authenticated session,
      //    then uploaded as multipart to Telegram — URLs are behind the TPO auth wall)
      if (attachments && Array.isArray(attachments.companyOfferingAttachmentList)) {
        for (const attach of attachments.companyOfferingAttachmentList) {
          if (attach.fileUrl) {
            try {
              console.log(`[${new Date().toISOString()}] [Telegram Client] Sending attachment "${attach.filename}" to chat ${chatId}`);

              // Download via authenticated session
              const fileBuffer = await tpoClient.downloadAttachment(attach.fileUrl);

              // Upload as multipart/form-data
              const form = new FormData();
              form.append('chat_id', chatId);
              form.append('caption', `Job Description: ${attach.filename}`);
              form.append('document', fileBuffer, { filename: attach.filename });

              await axios.post(
                `https://api.telegram.org/bot${botToken}/sendDocument`,
                form,
                { headers: form.getHeaders(), timeout: 30000 }
              );
            } catch (err) {
              console.error(`[${new Date().toISOString()}] [Telegram Client] Failed to send attachment "${attach.filename}" to chat ${chatId}:`, err.message);
            }
          }
        }
      }
    } catch (err) {
      allMessagesSent = false;
      console.error(`[${new Date().toISOString()}] [Telegram Client] Failed to send message to chat ${chatId}:`, err.message);
    }
  }

  console.log(`[${new Date().toISOString()}] [Telegram Client] Notification process ${allMessagesSent ? 'completed' : 'incomplete'} for "${companyName}".`);
  return allMessagesSent;
}

module.exports = {
  isConfigured,
  sendTelegramNotification
};
