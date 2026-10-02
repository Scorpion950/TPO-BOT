require('dotenv').config();
const { startScheduler, sync } = require('./services/scheduler');

console.log(`[${new Date().toISOString()}] [App] Starting TPO Telegram Bot Service...`);

// Support running a single check on demand via CLI flag (e.g. `npm run check` or `node src/index.js --once`)
if (process.argv.includes('--once')) {
  console.log(`[${new Date().toISOString()}] [App] Running single sync triggered by CLI flag...`);
  sync()
    .then(() => {
      console.log(`[${new Date().toISOString()}] [App] Single sync completed. Exiting.`);
      process.exit(0);
    })
    .catch((err) => {
      console.error(`[${new Date().toISOString()}] [App] Sync failed:`, err);
      process.exit(1);
    });
} else {
  // Start the background polling scheduler
  startScheduler();
  console.log(`[${new Date().toISOString()}] [App] Service initialized. Telegram monitoring active.`);
}
