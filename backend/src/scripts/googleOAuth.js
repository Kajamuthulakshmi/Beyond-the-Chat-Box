import crypto from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { env } from '../config/env.js';
import {
  createOAuth2Client,
  DEFAULT_TOKEN_PATH,
  GOOGLE_SCOPES,
  loadSavedTokens,
  saveTokens
} from '../integrations/googleAuth.js';

const FIVE_MINUTES_MS = 5 * 60 * 1000;

export function parseRedirectUri(
  redirectUri = env.GOOGLE_REDIRECT_URI || 'http://localhost:4000/oauth2callback'
) {
  const redirectUrl = new URL(redirectUri);
  return {
    origin: redirectUrl.origin,
    hostname: redirectUrl.hostname || 'localhost',
    port: Number(redirectUrl.port || (redirectUrl.protocol === 'https:' ? 443 : 80)),
    callbackPath: redirectUrl.pathname || '/oauth2callback'
  };
}

/**
 * Format real OS socket bind errors clearly without leaking secrets.
 */
export function formatBindError(err, port) {
  const code = err?.code || 'BIND_ERROR';
  if (code === 'EADDRINUSE') {
    return `Port ${port} is already in use. Stop the dev server first.`;
  }
  if (code === 'EACCES') {
    return `Windows has reserved or blocked port ${port}. Run: netsh interface ipv4 show excludedportrange protocol=tcp`;
  }
  return `${code}: ${err?.message || 'Failed to bind OAuth callback server'}`;
}

/**
 * Attempt a real bind on the exact host/port parsed from GOOGLE_REDIRECT_URI.
 * When hostname is "localhost", binds dual-stack (IPv4 127.0.0.1 + IPv6 ::1).
 */
export function startOAuthServer(server, { port, hostname = 'localhost' }) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      if (
        hostname === 'localhost' &&
        (err?.code === 'EAFNOSUPPORT' || err?.code === 'EADDRNOTAVAIL')
      ) {
        server.removeListener('error', onError);
        server.once('error', (fallbackErr) => {
          const formatted = new Error(formatBindError(fallbackErr, port));
          formatted.code = fallbackErr?.code;
          reject(formatted);
        });
        server.listen({ port, host: '127.0.0.1' }, () => resolve(server));
        return;
      }

      const formatted = new Error(formatBindError(err, port));
      formatted.code = err?.code;
      reject(formatted);
    };

    server.once('error', onError);

    const listenOptions =
      hostname === 'localhost'
        ? { port, host: '::', ipv6Only: false }
        : { port, host: hostname };

    server.listen(listenOptions, () => {
      server.removeListener('error', onError);
      resolve(server);
    });
  });
}

/**
 * Create a standalone HTTP request handler for the Google OAuth2 callback.
 * Exported separately so tests can exercise the exact callback flow with a mocked OAuth client.
 */
export function createOAuthCallbackHandler({
  redirectUri = env.GOOGLE_REDIRECT_URI || 'http://localhost:4000/oauth2callback',
  expectedState,
  oauth2Client,
  tokenPath = DEFAULT_TOKEN_PATH,
  log = console.log,
  logError = console.error,
  onComplete = () => {}
}) {
  const { origin, callbackPath } = parseRedirectUri(redirectUri);

  return async function handleOAuthRequest(req, res) {
    try {
      const reqUrl = new URL(req.url || '/', origin);
      // Log only method and pathname (never query parameters containing code/state)
      log(`[google:auth] Incoming request: ${req.method} ${reqUrl.pathname}`);

      if (req.method !== 'GET' || reqUrl.pathname !== callbackPath) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end(`Not Found. Expected GET ${callbackPath}`);
        return;
      }

      const errorParam = reqUrl.searchParams.get('error');
      if (errorParam) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end(`Authorization failed: ${errorParam}`);
        logError(`Authorization denied by user: ${errorParam}`);
        onComplete(1);
        return;
      }

      const returnedState = reqUrl.searchParams.get('state');
      if (!returnedState || returnedState !== expectedState) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('Invalid OAuth state parameter.');
        logError('OAuth callback rejected: state mismatch.');
        onComplete(1);
        return;
      }

      const code = reqUrl.searchParams.get('code');
      if (!code) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('Missing authorization code.');
        logError('OAuth callback missing authorization code.');
        onComplete(1);
        return;
      }

      const { tokens } = await oauth2Client.getToken(code);
      const existing = loadSavedTokens(tokenPath);

      if (!tokens?.refresh_token && !existing?.refresh_token) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(
          '<h2>No refresh token returned</h2><p>Remove app access at myaccount.google.com/permissions and retry.</p>'
        );
        logError(
          'No refresh token returned by Google. Remove this app at https://myaccount.google.com/permissions and run npm run google:auth again.'
        );
        onComplete(1);
        return;
      }

      saveTokens(tokens, tokenPath);

      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('PlacementPilot authorization saved. You can close this tab.');
      log('Google authorization saved');
      onComplete(0);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('OAuth token exchange failed.');
      logError('OAuth token exchange failed:', err.message);
      onComplete(1);
    }
  };
}

async function runOAuthFlow() {
  const redirectUri = env.GOOGLE_REDIRECT_URI || 'http://localhost:4000/oauth2callback';
  const { origin, hostname, port, callbackPath } = parseRedirectUri(redirectUri);

  const oauth2Client = createOAuth2Client({ redirectUri });
  const expectedState = crypto.randomBytes(24).toString('hex');

  let timeoutHandle = null;
  let server = null;

  function cleanupAndExit(code) {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (server) {
      server.close(() => process.exit(code));
    }
    setTimeout(() => process.exit(code), 500).unref();
  }

  const handler = createOAuthCallbackHandler({
    redirectUri,
    expectedState,
    oauth2Client,
    onComplete: cleanupAndExit
  });

  server = http.createServer(handler);

  try {
    await startOAuthServer(server, { port, hostname });
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const authUrl = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: GOOGLE_SCOPES,
    state: expectedState
  });

  console.log('\nOpen this URL in your browser to authorize PlacementPilot:\n');
  console.log(authUrl);
  console.log(`\nWaiting up to 5 minutes on ${origin}${callbackPath} ...\n`);

  timeoutHandle = setTimeout(() => {
    console.error('OAuth callback timed out after 5 minutes.');
    cleanupAndExit(1);
  }, FIVE_MINUTES_MS);
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  runOAuthFlow().catch((err) => {
    console.error('google:auth failed:', err.message);
    process.exit(1);
  });
}
