import { maskPiiString } from '../services/piiMasker.js';

function getHttpStatus(err) {
  return (
    err?.status ??
    err?.code ??
    err?.response?.status ??
    err?.cause?.status ??
    null
  );
}

function createCodedError(code, message, cause) {
  const err = new Error(maskPiiString(message));
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

export function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error(signal.reason?.message || 'Operation aborted');
    err.name = 'AbortError';
    err.code = 'TIMEOUT';
    throw err;
  }
}

export async function sleepAbortable(ms, signal) {
  if (ms <= 0) return;
  throwIfAborted(signal);

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    function onAbort() {
      clearTimeout(timer);
      const err = new Error(signal?.reason?.message || 'Operation aborted');
      err.name = 'AbortError';
      err.code = 'TIMEOUT';
      reject(err);
    }

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Map Google / Telegram API errors to standard gateway error codes:
 * AUTH_FAILED, RATE_LIMITED, NOT_FOUND, EXTERNAL_API_ERROR.
 */
export function mapExternalError(err) {
  if (err?.name === 'AbortError' || err?.code === 'TIMEOUT') {
    return err;
  }
  if (err?.code === 'AUTH_FAILED' || err?.code === 'RATE_LIMITED' || err?.code === 'NOT_FOUND' || err?.code === 'EXTERNAL_API_ERROR') {
    return err;
  }

  const status = Number(getHttpStatus(err));
  const oauthErr = String(err?.response?.data?.error || '').toLowerCase();
  const rawMsg = String(err?.response?.data?.error_description || err?.response?.data?.error?.message || err?.message || 'External API error');
  const lower = rawMsg.toLowerCase();

  if (
    status === 401 ||
    oauthErr === 'invalid_grant' ||
    lower.includes('invalid_grant') ||
    lower.includes('invalid credentials') ||
    lower.includes('unauthorized')
  ) {
    return createCodedError(
      'AUTH_FAILED',
      `Google/Telegram authentication failed (${rawMsg}). Please run npm run google:auth to re-authorize.`,
      err
    );
  }

  if (status === 429 || lower.includes('rate limit') || lower.includes('too many requests') || lower.includes('quota')) {
    return createCodedError('RATE_LIMITED', `External API rate limit exceeded: ${rawMsg}`, err);
  }

  if (status === 404 || lower.includes('not found')) {
    return createCodedError('NOT_FOUND', `Requested resource not found: ${rawMsg}`, err);
  }

  return createCodedError('EXTERNAL_API_ERROR', rawMsg, err);
}

/**
 * Execute an external API call with exponential backoff retries on 429 and 5xx
 * (up to maxAttempts = 3). Respects AbortSignal before attempts and during backoff.
 */
export async function withExternalRetry(fn, { signal, maxAttempts = 3, baseDelayMs = 200 } = {}) {
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfAborted(signal);
    try {
      return await fn(attempt);
    } catch (err) {
      if (err?.name === 'AbortError' || err?.code === 'TIMEOUT') {
        throw err;
      }

      lastError = err;
      const status = Number(getHttpStatus(err));
      const isRetryable = status === 429 || (status >= 500 && status < 600);

      if (!isRetryable || attempt >= maxAttempts) {
        throw mapExternalError(err);
      }

      const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
      await sleepAbortable(delayMs, signal);
    }
  }

  throw mapExternalError(lastError);
}
