const axios = require('axios');

const TELEGRAM_API = 'https://api.telegram.org';
const LONG_POLL_SECONDS = 20;

let activeOtpRequest = false;
let nextUpdateOffset;

function getConfig() {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const userId = process.env.TPO_OTP_TELEGRAM_USER_ID;

  if (!botToken) {
    throw new Error('Telegram OTP is unavailable: TELEGRAM_BOT_TOKEN is not configured.');
  }
  if (!userId || !/^\d+$/.test(userId)) {
    throw new Error('Telegram OTP is unavailable: set TPO_OTP_TELEGRAM_USER_ID to your numeric Telegram user ID.');
  }

  return { botToken, userId };
}

async function callTelegram(botToken, method, payload, timeout = 10000) {
  const response = await axios.post(
    `${TELEGRAM_API}/bot${botToken}/${method}`,
    payload,
    { timeout }
  );

  if (!response.data || response.data.ok !== true) {
    const description = response.data && response.data.description;
    throw new Error(`Telegram ${method} failed${description ? `: ${description}` : '.'}`);
  }

  return response.data.result;
}

async function discardPendingUpdates(botToken) {
  const updates = await callTelegram(
    botToken,
    'getUpdates',
    { offset: -1, timeout: 0, allowed_updates: ['message'] },
    10000
  );

  if (Array.isArray(updates) && updates.length > 0) {
    nextUpdateOffset = updates[updates.length - 1].update_id + 1;
  }
}

async function deleteMessage(botToken, chatId, messageId) {
  try {
    await callTelegram(botToken, 'deleteMessage', {
      chat_id: chatId,
      message_id: messageId
    });
  } catch (error) {
    console.warn(`[${new Date().toISOString()}] [Telegram OTP] Could not delete an OTP message from chat history: ${error.message}`);
  }
}

async function notifyOtpUser(text) {
  const { botToken, userId } = getConfig();
  await callTelegram(botToken, 'sendMessage', {
    chat_id: userId,
    text
  });
}

async function notifyAllRecipients(text) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatIds = [...new Set(
    (process.env.TELEGRAM_CHAT_ID || '')
      .split(',')
      .map(chatId => chatId.trim())
      .filter(Boolean)
  )];

  if (!botToken || chatIds.length === 0) {
    return;
  }

  for (const chatId of chatIds) {
    try {
      await callTelegram(botToken, 'sendMessage', {
        chat_id: chatId,
        text
      });
    } catch (error) {
      console.warn(`[${new Date().toISOString()}] [Telegram OTP] Could not send login status to a configured notification chat: ${error.message}`);
    }
  }
}

async function requestOtp(retry = false) {
  if (activeOtpRequest) {
    throw new Error('A TPO OTP request is already in progress.');
  }

  const { botToken, userId } = getConfig();
  activeOtpRequest = true;

  try {
    if (!retry) {
      await discardPendingUpdates(botToken);
      await notifyAllRecipients(
        'TPO login is required, so company monitoring is paused. Yash: please enter the OTP only in your private chat with this bot. Everyone else: please do not enter or send any OTP. Monitoring will resume after Yash signs in.'
      );
    }
    await callTelegram(botToken, 'sendMessage', {
      chat_id: userId,
      text: retry
        ? 'Wrong OTP. Enter the current 6-digit OTP again, or send /cancel to stop.'
        : 'Session expired or TPO sign-in is required. Enter the current 6-digit OTP here to start/resume the bot. Send /cancel to stop.'
    });

    while (true) {
      const updates = await callTelegram(
        botToken,
        'getUpdates',
        {
          ...(nextUpdateOffset === undefined ? {} : { offset: nextUpdateOffset }),
          timeout: LONG_POLL_SECONDS,
          allowed_updates: ['message']
        },
        (LONG_POLL_SECONDS + 5) * 1000
      );

      if (!Array.isArray(updates)) {
        continue;
      }

      for (const update of updates) {
        nextUpdateOffset = update.update_id + 1;
        const message = update.message;
        if (!message) {
          continue;
        }

        const senderId = message.from && String(message.from.id);
        const chatId = message.chat && String(message.chat.id);
        const isAuthorizedPrivateChat =
          senderId === userId &&
          chatId === userId &&
          message.chat.type === 'private';

        if (!isAuthorizedPrivateChat) {
          continue;
        }

        const text = typeof message.text === 'string' ? message.text.trim() : '';
        if (text === '/cancel') {
          await deleteMessage(botToken, userId, message.message_id);
          throw new Error('TPO OTP entry was cancelled in Telegram.');
        }

        if (/^\d{6}$/.test(text)) {
          await deleteMessage(botToken, userId, message.message_id);
          return text;
        }

        await deleteMessage(botToken, userId, message.message_id);
        await callTelegram(botToken, 'sendMessage', {
          chat_id: userId,
          text: 'That was not a 6-digit code. Please send the current code from your authenticator app, or /cancel.'
        });
      }
    }
  } finally {
    activeOtpRequest = false;
  }
}

module.exports = {
  requestOtp,
  notifyOtpUser,
  notifyAllRecipients
};
