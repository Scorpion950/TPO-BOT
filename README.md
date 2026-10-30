# TPO Company Notification Bot

A Node.js service that checks the TPO student portal for new company postings and sends company details and available job-description attachments to Telegram.

## What it does

- Signs in to the TPO API using the account credentials configured in `.env`.
- Solves the portal's ALTCHA proof-of-work challenge.
- Requests the six-digit authenticator code in Telegram when the portal requires MFA.
- Checks for postings immediately after startup, then follows `POLL_INTERVAL_CRON` (every 15 minutes by default).
- Sends posting details, registration dates, package/stipend information, instructions, and available attachments.
- Saves processed company IDs and a company cache under `storage/` to help avoid repeat notifications.

Authentication tokens are kept in process memory, not persisted as session cookies. After a process restart, the bot signs in again and may ask for MFA. It does not share a login performed in a separate browser.

## Requirements

- Node.js 20 or newer and npm.
- A TPO portal account with MFA already enrolled.
- A Telegram bot created through [@BotFather](https://t.me/BotFather).
- A private chat started with that Telegram bot.
- Your numeric Telegram user ID, available from [@userinfobot](https://t.me/userinfobot).

Run only one bot instance for a Telegram bot token. The OTP client uses Telegram long polling (`getUpdates`), which conflicts with a webhook or another process polling the same bot.

## Configure

1. Install dependencies:

   ```powershell
   npm install
   ```

2. Copy the example environment file:

   **PowerShell**
   ```powershell
   Copy-Item .env.example .env
   ```

   **Linux / Raspberry Pi**
   ```bash
   cp .env.example .env
   ```

3. Edit `.env` and set:

   | Variable | Purpose |
   | --- | --- |
   | `TPO_EMAIL` | Email/username for the TPO portal |
   | `TPO_PASSWORD` | TPO portal password |
   | `TELEGRAM_BOT_TOKEN` | Token from BotFather |
   | `TELEGRAM_CHAT_ID` | One or more comma-separated notification chat IDs |
   | `TPO_OTP_TELEGRAM_USER_ID` | Numeric Telegram user ID allowed to enter an OTP |
   | `POLL_INTERVAL_CRON` | Optional cron schedule; defaults to `*/15 * * * *` |

   Example values (replace placeholders with your own):

   ```env
   TPO_EMAIL=student@example.com
   TPO_PASSWORD=replace_with_your_password
   TELEGRAM_BOT_TOKEN=replace_with_your_bot_token
   TELEGRAM_CHAT_ID=replace_with_your_notification_chat_id
   TPO_OTP_TELEGRAM_USER_ID=replace_with_your_numeric_telegram_user_id
   POLL_INTERVAL_CRON=*/15 * * * *
   ```

4. Open a private chat with your bot and send `/start`. OTP entry is accepted only from the configured Telegram user ID in that private chat.

`TELEGRAM_CHAT_ID` is a comma-separated list. Company notifications and login status alerts are attempted for every configured ID. When MFA is required, each configured chat is told that monitoring is paused, that only Yash should submit the OTP privately, and that everyone else must not send a code. After successful login, all configured chats are told that monitoring resumed. The OTP prompt itself and OTP input remain private to `TPO_OTP_TELEGRAM_USER_ID`. Each individual recipient must first open the bot and send `/start`; for a group, add the bot to the group; for a channel, add the bot with permission to post. If Telegram rejects any company-message delivery, the bot logs that recipient failure and retries the posting on a later sync instead of marking it delivered to everyone.

### Protect credentials

- Never commit `.env` or paste its contents into chat. It is ignored by Git.
- Do not save authenticator codes, cookies, or session tokens in `.env`.
- The OTP is transmitted through Telegram. The bot accepts OTP input only from `TPO_OTP_TELEGRAM_USER_ID`, attempts to delete submitted code messages, and does not write codes to files or logs. Telegram message deletion is best-effort.
- On a Raspberry Pi, restrict `.env` permissions with `chmod 600 .env`.

## Run on Windows

In PowerShell, from the project directory:

```powershell
cd "D:\Codes\BOT\TPO_Automation-bot"
node --version
npm install
npm start
```

`node --version` should report v20 or newer. Keep the terminal open while the bot runs. It checks immediately on startup, then at the configured cron schedule. Press **Ctrl+C** to stop it.

To run one check and exit:

```powershell
npm run check
```

For development with automatic Node.js restarts:

```powershell
npm run dev
```

## Login and OTP behavior

1. The bot signs in when it starts or when the portal reports that the current session is unauthorized/expired.
2. If MFA is required, the bot sends a Telegram message asking for the current six-digit authenticator code.
3. Reply to that message in the bot's private chat. Only the configured Telegram user ID is accepted. Send `/cancel` to cancel the current login attempt.
4. For each OTP submission, the bot requests a fresh ALTCHA challenge. If the portal rejects a code, it immediately says **Wrong OTP** and waits for another code; it keeps retrying until the portal accepts a code or you send `/cancel`.
5. While a login/OTP request is pending, that sync remains paused and overlapping scheduled checks are skipped. Once login succeeds, the sync continues.

The bot relies on the portal's responses to detect an expired session; it does not assume a fixed 90- or 120-minute timeout. A manual browser login is separate from the bot's in-memory API session and does not itself authenticate the bot.

## Polling and local state

The default schedule is:

```env
POLL_INTERVAL_CRON=*/15 * * * *
```

This checks every 15 minutes. Change it only if you want a different polling interval. The service runs one sync immediately at startup. Concurrent syncs are skipped while an earlier sync is still in progress.

The bot reads and writes:

- `storage/processed_companies.json` — notification processing state.
- `storage/cached_companies.json` — most recently fetched company list.

These are local runtime data and are ignored by Git. Keep them on persistent storage if you want them preserved across restarts/redeployments.

## Raspberry Pi: start after power returns

The included systemd unit starts the service on boot and restarts it after an unexpected failure. These steps are for Raspberry Pi OS or another Linux distribution using systemd.

1. Install Node.js 20 or newer and copy the project onto the Pi.
2. In the project directory, install dependencies and create `.env` as described above:

   ```bash
   npm install
   cp .env.example .env
   mkdir -p storage
   chmod 600 .env
   ```

3. Edit `.env` with the portal and Telegram values. Do not copy your laptop's `.env` into Git.
4. Edit `deploy/tpo-automation.service`:
   - Replace `YOUR_USER` with the Linux username running the service.
   - Check the project path and `ExecStart` Node.js path; change them if your installation differs.
5. Install and enable the unit:

   ```bash
   sudo cp deploy/tpo-automation.service /etc/systemd/system/tpo-automation.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now tpo-automation
   ```

6. Check service status and logs:

   ```bash
   sudo systemctl status tpo-automation
   sudo journalctl -u tpo-automation -f
   ```

The Pi needs internet connectivity and accurate system time for authenticator codes. After power is restored, systemd restarts the process; if MFA is needed, the bot waits for your code in Telegram.

## Tests

Run the Jest suite:

```powershell
npm test
```

## Project layout

```text
src/
  clients/
    tpoClient.js          TPO authentication and API requests
    telegramClient.js     Company notifications and attachments
    telegramOtpClient.js  Private, allowlisted OTP prompts
  config/
    paths.js              Runtime storage paths
  services/
    scheduler.js          Company sync and cron polling
  utils/
    dateParser.js         TPO date parsing in IST
  index.js                Application entry point
deploy/
  tpo-automation.service  Raspberry Pi systemd template
tests/
  app.test.js             Jest tests
storage/                  Local runtime state (Git-ignored)
```
