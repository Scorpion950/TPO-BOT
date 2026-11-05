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

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getValue(object, names) {
  if (!object || typeof object !== 'object') return undefined;

  const normalizedNames = names.map(name => name.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const key = Object.keys(object).find(name =>
    normalizedNames.includes(name.toLowerCase().replace(/[^a-z0-9]/g, ''))
  );
  return key === undefined ? undefined : object[key];
}

function getList(object, names) {
  const value = getValue(object, names);
  return Array.isArray(value) ? value : [];
}

function displayValue(value) {
  return value !== null && value !== undefined && String(value).trim() !== ''
    ? String(value).trim()
    : 'N/A';
}

function formatTimeWithMeridiem(time) {
  const rawTime = String(time || '').trim();
  if (!rawTime) return '';

  const match = rawTime.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i);
  if (!match) return rawTime;

  const inputHour = Number(match[1]);
  const minute = Number(match[2]);
  const suffix = match[3] && match[3].toUpperCase();
  if (minute > 59) return rawTime;

  let hour24 = inputHour;
  if (suffix) {
    if (inputHour < 1 || inputHour > 12) return rawTime;
    hour24 = (inputHour % 12) + (suffix === 'PM' ? 12 : 0);
  } else if (inputHour > 23) {
    return rawTime;
  }

  const meridiem = hour24 >= 12 ? 'PM' : 'AM';
  const hour12 = hour24 % 12 || 12;
  return `${hour12}:${String(minute).padStart(2, '0')} ${meridiem}`;
}

function formatRegistrationDateTime(date, time) {
  return `${displayValue(date)} ${formatTimeWithMeridiem(time) || 'N/A'}`;
}

function getInstructionValue(lines, labels) {
  const labelPattern = labels.map(label => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const pattern = new RegExp(`^\\s*(?:[•*-]\\s*)?(?:${labelPattern})\\s*:\\s*(.+?)\\s*$`, 'i');
  const line = lines.find(item => pattern.test(item));
  const match = line && line.match(pattern);
  return match ? match[1] : undefined;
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
  const regStart = formatRegistrationDateTime(company.regStartdate, company.regStarttime);
  const regEnd   = formatRegistrationDateTime(company.regEnddate, company.regEndtime);

  // Extra fields from company details (CompanyofferingInfo)
  let minPkg = 'N/A', maxPkg = 'N/A', minStipend = 'N/A', maxStipend = 'N/A';
  let jobLocation = 'N/A', jobType = 'N/A';
  let instructionsText = '\n\n<b>Instructions:</b>\n  • N/A';
  let criteriaText = '\n\n<b>Company Criteria:</b>\n  • N/A';
  let selectionProcedureText = '\n\n<b>Company Selection Procedure:</b>\n  • N/A';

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
    const instructionLines = parts.join('\n').split('\n');

    jobLocation = getInstructionValue(instructionLines, ['Job Location', 'Location'])
      || displayValue(getValue(off, ['jobLocations', 'jobLocation']))
      || displayValue(getValue(companyDetails, ['jobLocations', 'jobLocation']));
    jobType = getInstructionValue(instructionLines, ['Job Type'])
      || displayValue(getValue(off, ['jobType', 'internshipType', 'placementMode']))
      || displayValue(getValue(companyDetails, ['jobType', 'internshipType', 'placementMode']));

    instructionsText = '\n\n<b>Instructions:</b>\n' +
      (instructionLines.length > 0
        ? instructionLines.map(l => `  • ${escapeHtml(l)}`).join('\n')
        : '  • N/A');

    const criteriaFields = [
      'companyCriteriaList', 'companyCriteria', 'companyCriteriaDetails',
      'criteriaList', 'eligibleCriteriaList'
    ];
    const companyCriteriaList = getList(companyDetails, criteriaFields);
    const criteriaList = companyCriteriaList.length > 0
      ? companyCriteriaList
      : getList(off, criteriaFields);
    const criteriaLines = criteriaList.map(item => {
      const degree = getValue(item, ['degree']);
      const criteria = getValue(item, [
        'criteria', 'criteriaPercentageCpi', 'percentageCpi', 'cutoff'
      ]);
      const program = getValue(item, ['program']);
      return `  • Degree: ${escapeHtml(displayValue(degree))} | Criteria (percentage/CPI): ${escapeHtml(displayValue(criteria))} | Program: ${escapeHtml(displayValue(program))}`;
    });
    criteriaText = '\n\n<b>Company Criteria:</b>\n' +
      (criteriaLines.length > 0 ? criteriaLines.join('\n') : '  • N/A');

    const selectionFields = [
      'companySelectionProcedureList', 'companySelectionProcedure',
      'selectionProcedureList', 'selectionProcedure', 'selectionList',
      'selectionRounds', 'companySelectionList', 'companySelectionProcessList'
    ];
    const companySelectionProcedure = getList(companyDetails, selectionFields);
    const selectionProcedure = companySelectionProcedure.length > 0
      ? companySelectionProcedure
      : getList(off, selectionFields);
    const selectionLines = selectionProcedure.map((round, index) => {
      const roundNumber = displayValue(getValue(round, ['roundNo', 'roundNumber', 'round']));
      const details = displayValue(getValue(round, ['roundDetails', 'details', 'roundName']));
      const date = displayValue(getValue(round, ['date', 'roundDate']));
      const isFinal = getValue(round, ['isFinal', 'final']);
      const number = roundNumber === 'N/A' ? String(index + 1) : roundNumber;
      const finalValue = String(isFinal).toLowerCase();
      const finalLabel = isFinal === true || isFinal === 1 || finalValue === 'true' || finalValue === 'yes' || finalValue === 'y'
        ? ' | Final round'
        : '';
      return `  ${number}. ${escapeHtml(details)} | Date: ${escapeHtml(date)}${finalLabel}`;
    });
    selectionProcedureText = '\n\n<b>Company Selection Procedure:</b>\n' +
      (selectionLines.length > 0 ? selectionLines.join('\n') : '  • N/A');
  }

  const message =
    `<b>New TPO Company Posting Found!</b>\n\n` +
    `1. <b>Company:</b> ${escapeHtml(companyName)}\n` +
    `2. <b>Placement Type:</b> ${escapeHtml(placementType)}\n` +
    `3. <b>Package:</b> ${escapeHtml(minPkg)} – ${escapeHtml(maxPkg)}\n` +
    `4. <b>Stipend:</b> ${escapeHtml(minStipend)} – ${escapeHtml(maxStipend)}\n` +
    `5. <b>Job Location:</b> ${escapeHtml(jobLocation)}\n` +
    `6. <b>Job Type:</b> ${escapeHtml(jobType)}\n` +
    `7. <b>Registration Starts:</b> ${escapeHtml(regStart)}\n` +
    `8. <b>Deadline (IST):</b> ${escapeHtml(regEnd)}` +
    criteriaText +
    selectionProcedureText +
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
