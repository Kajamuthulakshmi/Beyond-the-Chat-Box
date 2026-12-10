/**
 * Backend entry point:
 * 1. Loads and validates environment configuration (exits cleanly on error).
 * 2. Connects to MongoDB using the configured dev dbName ("placementpilot").
 * 3. Starts the Express server ONLY after DB connection succeeds.
 * 4. Handles SIGINT/SIGTERM for graceful shutdown.
 */

import { pathToFileURL } from 'node:url';

/**
 * Start background services (only when SCHEDULER_ENABLED=true) and resume any
 * safely recoverable unfinished runs. Exported for isolated startup testing.
 */
export async function initializeServerRuntime({
  envConfig = null,
  startServicesFn = null,
  resumeFn = null,
  log = console
} = {}) {
  let resolvedEnv = envConfig;
  let startServices = startServicesFn;
  let resume = resumeFn;

  if (!resolvedEnv) {
    ({ env: resolvedEnv } = await import('./config/env.js'));
  }
  if (!startServices) {
    ({ startBackgroundServices: startServices } = await import('./jobs/scheduler.js'));
  }
  if (!resume) {
    ({ resumePendingRuns: resume } = await import('./agent/loop.js'));
  }

  const schedulerStatus = await startServices({
    schedulerEnabled: Boolean(resolvedEnv?.SCHEDULER_ENABLED)
  });

  const resumed = await resume();
  if (resumed.length > 0 && typeof log?.info === 'function') {
    log.info({ resumedCount: resumed.length }, 'Resumed unfinished runs on startup');
  }

  return { schedulerStatus, resumed };
}

async function startServer() {
  let env;
  let logger;
  let connectDB;
  let disconnectDB;
  let createApp;
  let mongoose;
  let resumePendingRuns;
  let startBackgroundServices;
  let stopBackgroundServices;

  try {
    ({ env } = await import('./config/env.js'));
    ({ logger } = await import('./config/logger.js'));
    ({ connectDB, disconnectDB } = await import('./config/db.js'));
    ({ createApp } = await import('./app.js'));
    ({ default: mongoose } = await import('mongoose'));
    ({ resumePendingRuns } = await import('./agent/loop.js'));
    ({ startBackgroundServices, stopBackgroundServices } = await import('./jobs/scheduler.js'));
  } catch (err) {
    console.error(`Startup aborted - invalid environment configuration: ${err.message}`);
    process.exit(1);
  }

  try {
    await connectDB(env.MONGODB_URI, { dbName: env.MONGODB_DB_NAME });
  } catch (err) {
    logger.error(
      { errMessage: err.message, dbName: env.MONGODB_DB_NAME },
      'Database connection failed; server not started'
    );
    process.exit(1);
  }

  const app = createApp();
  const dbName = mongoose.connection.name;

  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, dbName }, 'PlacementPilot server listening');
  });

  // Start Agenda/cron background services (if SCHEDULER_ENABLED=true) and resume unfinished runs
  try {
    await initializeServerRuntime({
      envConfig: env,
      startServicesFn: startBackgroundServices,
      resumeFn: resumePendingRuns,
      log: logger
    });
  } catch (err) {
    logger.error({ errMessage: err.message }, 'Background startup / run recovery encountered an error');
  }

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down server');

    await new Promise((resolve) => {
      server.close(() => resolve());
    });

    try {
      await stopBackgroundServices();
    } catch (err) {
      logger.error({ errMessage: err.message }, 'Error stopping background services during shutdown');
    }

    try {
      await disconnectDB();
    } catch (err) {
      logger.error({ err }, 'Error disconnecting MongoDB during shutdown');
    }

    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  startServer();
}
