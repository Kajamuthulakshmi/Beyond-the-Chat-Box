import express from 'express';
import mongoose from 'mongoose';
import { env } from './config/env.js';
import { createApprovalsRouter } from './routes/approvals.js';
import { createDashboardRouter } from './routes/dashboard.js';
import { createMemoriesRouter } from './routes/memories.js';
import { createTelegramWebhookRouter } from './routes/telegramWebhook.js';

function getOAuthCallbackPath() {
  try {
    return new URL(env.GOOGLE_REDIRECT_URI || 'http://localhost:4000/oauth2callback').pathname || '/oauth2callback';
  } catch {
    return '/oauth2callback';
  }
}

/**
 * Create and configure the Express application without binding a port.
 * Tests can import createApp() directly without starting an HTTP listener.
 */
export function createApp() {
  const app = express();

  app.use(express.json({ limit: '1mb' }));

  // Allow CORS strictly for the configured Vite dev origin (never wildcard '*')
  const allowedOrigin = env.FRONTEND_ORIGIN || 'http://localhost:5173';
  app.use((req, res, next) => {
    const requestOrigin = req.headers.origin;
    if (requestOrigin && requestOrigin === allowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
      if (req.method === 'OPTIONS') {
        return res.status(204).end();
      }
    }
    return next();
  });

  app.get('/health', (_req, res) => {
    const isConnected = mongoose.connection.readyState === 1;
    res.json({
      status: 'ok',
      db: isConnected ? 'connected' : 'disconnected',
      dbName: mongoose.connection.name || env.MONGODB_DB_NAME
    });
  });

  app.use('/api', createDashboardRouter());
  app.use('/api/approvals', createApprovalsRouter());
  app.use('/api/memories', createMemoriesRouter());
  app.use('/api/telegram', createTelegramWebhookRouter());

  // Guard so hitting the OAuth callback while the dev server is running gives clear instructions
  const oauthCallbackPath = getOAuthCallbackPath();
  app.get(oauthCallbackPath, (_req, res) => {
    res
      .status(409)
      .type('text/plain')
      .send('Stop the dev server and run npm run google:auth');
  });

  return app;
}

export const app = createApp();
export default app;
