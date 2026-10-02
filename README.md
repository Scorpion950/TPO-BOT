# TPO Telegram Bot Notification Service

A lightweight, headless Node.js service that monitors the TPO student portal (`tpo.vierp.in`) for new company job postings and delivers instant Telegram notifications complete with registration deadlines, package details, stipend, instructions, and downloaded Job Description (JD) attachments.

---

## Key Features

- **Direct HTTP Authentication & ALTCHA Solver**: Pure Node.js authentication using cryptographic challenge solving (no heavy headless browsers / Puppeteer required).
- **Instant Telegram Alerts**: Sends formatted HTML messages to one or multiple Telegram chats/channels as soon as a new posting appears.
- **JD Attachment Delivery**: Automatically downloads authenticated job description documents (PDFs, DOCXs) from the TPO portal and forwards them directly to Telegram.
- **Smart Change Detection & Deduplication**: Tracks processed company postings locally (`storage/processed_companies.json`) so notifications are never sent twice.
- **Deadline-Aware**: Automatically checks registration deadlines in Indian Standard Time (IST, UTC+05:30) and skips expired jobs.
- **Dual Trigger Modes**:
  - **Scheduled Polling**: Runs in the background via `node-cron` (default: every 15 minutes, configurable).
  - **On-Demand / One-Off Trigger**: Run `npm run check` (or `node src/index.js --once`) to perform a single check and exit immediately (great for external triggers, systemd timers, or GitHub Actions).

---

## Directory Structure

```
TPO_Automation/
|-- src/
|   |-- clients/
|   |   |-- tpoClient.js         # TPO API authentication & data retrieval
|   |   `-- telegramClient.js    # Telegram Bot API client (messages + files)
|   |-- config/
|   |   `-- paths.js             # Project paths resolution
|   |-- services/
|   |   `-- scheduler.js         # Synchronization logic & cron scheduler
|   |-- utils/
|   |   `-- dateParser.js        # IST timezone date parsing utility
|   `-- index.js                 # Entry point (scheduler / --once trigger)
|-- storage/                     # Processed company states & cache files
|-- tests/                       # Unit tests (Jest)
|-- package.json                 # Dependencies and scripts
|-- .env.example                 # Environment template
`-- README.md
```

---

## Quick Setup

### 1. Prerequisites
- **Node.js**: `v20` or higher
- **Telegram Bot**:
  1. Message [@BotFather](https://t.me/BotFather) on Telegram to create a bot and get your `TELEGRAM_BOT_TOKEN`.
  2. Send a message to [@userinfobot](https://t.me/userinfobot) or your bot to obtain your `chat_id` (you can also use a group or channel ID).

### 2. Installation

```bash
npm install
```

### 3. Environment Configuration

Copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

Fill in your credentials in `backend/.env`:

```env
# TPO Student Portal Login
TPO_EMAIL=your_student_email@example.com
TPO_PASSWORD=your_secure_password

# Telegram Bot
TELEGRAM_BOT_TOKEN=123456789:ABCdefGHIjklMNOpqrSTUvwxYZ
# Comma-separated list for multiple recipients:
TELEGRAM_CHAT_ID=123456789

# Optional: Polling frequency (default: every 15 minutes)
POLL_INTERVAL_CRON=*/15 * * * *
```

---

## Running the Service

### Continuous Background Polling (Daemon)
```bash
npm start
```
*Note: The service checks once immediately upon startup, then runs on the configured cron schedule.*

### On-Demand / Single Trigger
To execute a single check and exit immediately:
```bash
npm run check
```
*(equivalent to `node src/index.js --once`)*

### Development Mode
```bash
npm run dev
```

---

## Running Tests

Run the test suite with Jest:
```bash
npm test
```
