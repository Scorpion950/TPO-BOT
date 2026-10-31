const axios = require('axios');

const TELEGRAM_API = 'https://api.telegram.org';
const LONG_POLL_SECONDS = 20;

let activeOtpRequest = false;
let nextUpdateOffset;
let commandListenerRunning = false;
let commandListenerTask = null;
let commandListenerReady = Promise.resolve();
let continueHandler = null;
let otpResponseHandler = null;

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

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

function isAuthorizedPrivateChat(message, userId) {
  const senderId = message.from && String(message.from.id);
  const chatId = message.chat && String(message.chat.id);

  return senderId === userId && chatId === userId && message.chat.type === 'private';
}

async function handleAuthorizedMessage(message, botToken, userId) {
  if (!isAuthorizedPrivateChat(message, userId)) {
    return;
  }

  const text = typeof message.text === 'string' ? message.text.trim() : '';

  if (text === '/continue') {
    if (otpResponseHandler) {
      await notifyOtpUser('A login attempt is already waiting for your OTP. Enter the current 6-digit code or send /cancel.');
      return;
    }

    await notifyOtpUser('Starting a new TPO login and company check now.');
    Promise.resolve()
      .then(() => continueHandler())
      .catch(error => {
        console.error(`[${new Date().toISOString()}] [Telegram OTP] Could not start a manual sync: ${error.message}`);
        notifyOtpUser('Could not start the TPO login/check. Please check the bot logs and try /continue again.')
          .catch(notifyError => {
            console.error(`[${new Date().toISOString()}] [Telegram OTP] Could not report the manual sync failure: ${notifyError.message}`);
          });
      });
    return;
  }

  if (!otpResponseHandler) {
    return;
  }

  if (text === '/cancel') {
    await deleteMessage(botToken, userId, message.message_id);
    const reject = otpResponseHandler.reject;
    otpResponseHandler = null;
    reject(new Error('TPO OTP entry was cancelled in Telegram.'));
    return;
  }

  if (/^\d{6}$/.test(text)) {
    await deleteMessage(botToken, userId, message.message_id);
    const resolve = otpResponseHandler.resolve;
    otpResponseHandler = null;
    resolve(text);
    return;
  }

  await deleteMessage(botToken, userId, message.message_id);
  await notifyOtpUser('That was not a 6-digit code. Please send the current code from your authenticator app, or /cancel.');
}

async function pollTelegramUpdates() {
  const { botToken, userId } = getConfig();
  let markReady;
  commandListenerReady = new Promise(resolve => {
    markReady = resolve;
  });

  while (commandListenerRunning) {
    try {
      await discardPendingUpdates(botToken);
      break;
    } catch (error) {
      console.error(`[${new Date().toISOString()}] [Telegram OTP] Could not clear pending Telegram updates: ${error.message}`);
      await delay(1000);
    }
  }
  markReady();

  while (commandListenerRunning) {
    try {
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
        if (update.message) {
          await handleAuthorizedMessage(update.message, botToken, userId);
        }
      }
    } catch (error) {
      if (commandListenerRunning) {
        console.error(`[${new Date().toISOString()}] [Telegram OTP] Telegram update polling failed: ${error.message}`);
        await delay(1000);
      }
    }
  }
}

function startCommandListener(onContinue) {
  if (commandListenerRunning) {
    return;
  }
  if (typeof onContinue !== 'function') {
    throw new Error('Telegram /continue requires a sync handler.');
  }

  getConfig();
  continueHandler = onContinue;
  commandListenerRunning = true;
  commandListenerTask = pollTelegramUpdates();
}

async function stopCommandListener() {
  commandListenerRunning = false;
  if (commandListenerTask) {
    await commandListenerTask;
    commandListenerTask = null;
  }
  continueHandler = null;
}

async function requestOtp(retry = false) {
  if (activeOtpRequest) {
    throw new Error('A TPO OTP request is already in progress.');
  }

  const { botToken, userId } = getConfig();
  activeOtpRequest = true;

  try {
    if (commandListenerRunning) {
      await commandListenerReady;
    } else if (!retry) {
      await discardPendingUpdates(botToken);
    }
    const listenerOtpPromise = commandListenerRunning
      ? new Promise((resolve, reject) => {
        otpResponseHandler = { resolve, reject };
      })
      : null;

    await callTelegram(botToken, 'sendMessage', {
      chat_id: userId,
      text: retry
        ? 'Wrong OTP. Enter the current 6-digit OTP again, or send /cancel to stop.'
        : 'Session expired or TPO sign-in is required. Enter the current 6-digit OTP here to start/resume the bot. Send /cancel to stop.'
    });

    if (listenerOtpPromise) {
      return await listenerOtpPromise;
    }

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

        let otp;
        let cancelled = false;
        otpResponseHandler = {
          resolve: value => { otp = value; },
          reject: () => { cancelled = true; }
        };
        await handleAuthorizedMessage(message, botToken, userId);
        otpResponseHandler = null;

        if (cancelled) {
          throw new Error('TPO OTP entry was cancelled in Telegram.');
        }
        if (otp) {
          return otp;
        }
      }
    }
  } finally {
    activeOtpRequest = false;
    otpResponseHandler = null;
  }
}

module.exports = {
  requestOtp,
  notifyOtpUser,
  startCommandListener,
  stopCommandListener
};
