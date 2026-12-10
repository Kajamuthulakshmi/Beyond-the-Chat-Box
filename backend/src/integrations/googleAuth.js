import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { google } from 'googleapis';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_TOKEN_PATH = path.resolve(__dirname, '../../.secrets/google-token.json');

/**
 * Minimal OAuth2 scopes requested by PlacementPilot:
 * - gmail.readonly: Poll and read incoming placement circular emails and PDF attachments.
 * - gmail.send: Send coordinator-approved placement invitation/reminder emails to students.
 * - spreadsheets: Read the student master sheet and create/update company tracker tabs.
 * - calendar.events: Create placement registration deadline and assessment calendar events.
 */
export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/calendar.events'
];

export function createOAuth2Client({
  clientId = env.GOOGLE_CLIENT_ID,
  clientSecret = env.GOOGLE_CLIENT_SECRET,
  redirectUri = env.GOOGLE_REDIRECT_URI
} = {}) {
  if (!clientId || !clientSecret) {
    const err = new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set in .env');
    err.code = 'AUTH_FAILED';
    throw err;
  }
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

export function loadSavedTokens(tokenPath = DEFAULT_TOKEN_PATH) {
  if (!fs.existsSync(tokenPath)) {
    return null;
  }
  const raw = fs.readFileSync(tokenPath, 'utf8');
  return JSON.parse(raw);
}

export function saveTokens(tokens, tokenPath = DEFAULT_TOKEN_PATH) {
  const dir = path.dirname(tokenPath);
  fs.mkdirSync(dir, { recursive: true });
  const existing = loadSavedTokens(tokenPath) || {};
  const merged = {
    ...existing,
    ...tokens,
    // Preserve prior refresh_token if Google omits it on subsequent refreshes
    refresh_token: tokens.refresh_token || existing.refresh_token
  };
  fs.writeFileSync(tokenPath, JSON.stringify(merged, null, 2), { mode: 0o600 });
  return merged;
}

export function isPlaceholderToken(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return true;
  return /^your_/i.test(trimmed) || /<[^>]+>/.test(trimmed) || trimmed === '****';
}

/**
 * Return an authenticated Google OAuth2 client with auto-refresh persistence.
 * Ignores placeholder GOOGLE_REFRESH_TOKEN values (logs a warning and uses the token file).
 * Throws AUTH_FAILED if no token file or valid refresh token is available.
 */
export function getAuthorizedGoogleClient({
  tokenPath = DEFAULT_TOKEN_PATH,
  envRefreshToken = env.GOOGLE_REFRESH_TOKEN,
  clientId = env.GOOGLE_CLIENT_ID,
  clientSecret = env.GOOGLE_CLIENT_SECRET,
  redirectUri = env.GOOGLE_REDIRECT_URI,
  log = logger
} = {}) {
  const oauth2Client = createOAuth2Client({ clientId, clientSecret, redirectUri });
  const saved = loadSavedTokens(tokenPath);

  let validEnvRefreshToken = '';
  if (envRefreshToken && String(envRefreshToken).trim() !== '') {
    if (isPlaceholderToken(envRefreshToken)) {
      log.warn('Ignoring placeholder GOOGLE_REFRESH_TOKEN; using OAuth token file instead');
    } else {
      validEnvRefreshToken = String(envRefreshToken).trim();
    }
  }

  const refreshToken = saved?.refresh_token || validEnvRefreshToken;

  if (!saved && !refreshToken) {
    const err = new Error(
      'Google OAuth token not found. Please run "npm run google:auth" to authorize access.'
    );
    err.code = 'AUTH_FAILED';
    throw err;
  }

  oauth2Client.setCredentials({
    ...(saved || {}),
    ...(refreshToken ? { refresh_token: refreshToken } : {})
  });

  oauth2Client.on('tokens', (newTokens) => {
    try {
      saveTokens(newTokens, tokenPath);
    } catch {
      // Never leak tokens on disk write error
    }
  });

  return oauth2Client;
}
