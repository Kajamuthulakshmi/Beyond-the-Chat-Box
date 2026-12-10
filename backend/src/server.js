/**
 * Backend entry point:
 * 1. Loads and validates environment configuration (exits cleanly on error).
 * 2. Connects to MongoDB using the configured dev dbName ("placementpilot").
 * 3. Starts the Express server ONLY after DB connection succeeds.
 * 4. Handles SIGINT/SIGTERM for graceful shutdown.
 */

async function startServer() {
  let env;
  let logger;
  let connectDB;
  let disconnectDB;
  let createApp;
  let mongoose;

  try {
    ({ env } = await import('./config/env.js'));
    ({ logger } = await import('./config/logger.js'));
    ({ connectDB, disconnectDB } = await import('./config/db.js'));
    ({ createApp } = await import('./app.js'));
    ({ default: mongoose } = await import('mongoose'));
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

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down server');

    await new Promise((resolve) => {
      server.close(() => resolve());
    });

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

startServer();
