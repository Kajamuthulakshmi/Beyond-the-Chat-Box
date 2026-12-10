import express from 'express';
import mongoose from 'mongoose';
import { env } from './config/env.js';

/**
 * Create and configure the Express application without binding a port.
 * Tests can import createApp() directly without starting an HTTP listener.
 */
export function createApp() {
  const app = express();

  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => {
    const isConnected = mongoose.connection.readyState === 1;
    res.json({
      status: 'ok',
      db: isConnected ? 'connected' : 'disconnected',
      dbName: mongoose.connection.name || env.MONGODB_DB_NAME
    });
  });

  return app;
}

export const app = createApp();
export default app;
