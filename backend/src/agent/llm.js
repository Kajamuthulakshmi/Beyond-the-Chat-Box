import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { AuditEvent } from '../models/index.js';
import { DEFAULT_STUDENT_BRANCHES, normalizeBranches } from '../engine/branches.js';
import { sleepAbortable } from '../integrations/httpRetry.js';
import { recordAuditEvent } from '../services/audit.js';
import { maskPiiString } from '../services/piiMasker.js';
import { getMockLlmResponse } from './llmFixtures.js';
import {
  buildClassifyPrompt,
  buildExtractPrompt,
  buildPlanPrompt,
  buildShieldPrompt,
  CLASSIFICATION_RESPONSE_SCHEMA,
  classificationSchema,
  EXTRACTION_RESPONSE_SCHEMA,
  llmExtractionSchema,
  llmPlanSchema,
  SHIELD_RESPONSE_SCHEMA,
  shieldCheckSchema
} from './prompts.js';

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

function extractJsonApiError(err) {
  if (err?.error && typeof err.error === 'object') {
    return err.error;
  }
  const msg = String(err?.message || '');
  const jsonStart = msg.indexOf('{');
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(msg.slice(jsonStart));
      if (parsed?.error && typeof parsed.error === 'object') {
        return parsed.error;
      }
    } catch {
      // Ignore non-JSON error messages
    }
  }
  return null;
}

function getHttpStatus(err) {
  const apiError = extractJsonApiError(err);
  const candidates = [
    err?.status,
    err?.statusCode,
    err?.code,
    err?.response?.status,
    apiError?.code,
    err?.cause?.status,
    err?.cause?.statusCode
  ];

  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 100 && candidate < 600) {
      return candidate;
    }
    if (typeof candidate === 'string' && /^\d{3}$/.test(candidate.trim())) {
      return Number(candidate.trim());
    }
  }

  const msg = String(err?.message || '');
  const match =
    msg.match(/(?:got status:\s*|http\s+|status[:\s]+|"code"\s*:\s*)(\d{3})\b/i) ||
    msg.match(/\b(400|401|403|404|429|500|502|503|504)\s+(?:unavailable|too many requests|not found|unauthorized|forbidden)\b/i);
  if (match) {
    return Number(match[1] || match[2]);
  }
  return null;
}

function getApiStatusString(err) {
  const apiError = extractJsonApiError(err);
  const candidates = [err?.apiStatus, apiError?.status, typeof err?.status === 'string' ? err.status : null];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().toUpperCase();
    }
  }
  return '';
}

function parseRetryAfterMs(err, maxCapMs = 60000) {
  const headerLookup = (headers, name) => {
    if (!headers) return null;
    if (typeof headers.get === 'function') {
      return headers.get(name) ?? headers.get(name.toLowerCase());
    }
    return headers[name] ?? headers[name.toLowerCase()] ?? headers['Retry-After'] ?? null;
  };

  const rawHeader =
    headerLookup(err?.headers, 'retry-after') ??
    headerLookup(err?.response?.headers, 'retry-after') ??
    err?.retryAfter ??
    null;

  if (rawHeader === null || rawHeader === undefined || rawHeader === '') {
    return null;
  }

  const str = String(rawHeader).trim();
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const ms = Math.ceil(Number(str) * 1000);
    return Math.min(Math.max(0, ms), maxCapMs);
  }

  const parsedDate = Date.parse(str);
  if (!Number.isNaN(parsedDate)) {
    const delta = parsedDate - Date.now();
    return delta > 0 ? Math.min(delta, maxCapMs) : 0;
  }

  return null;
}

const TRANSIENT_TIMEOUT_CODES = new Set([
  'TIMEOUT',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT'
]);

const TRANSIENT_NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN']);

function isTimeoutOrAbortError(err) {
  const code = String(err?.code || err?.cause?.code || '').toUpperCase();
  const lower = String(err?.message || '').toLowerCase();
  return (
    err?.name === 'AbortError' ||
    TRANSIENT_TIMEOUT_CODES.has(code) ||
    lower.includes('timed out') ||
    lower.includes('timeout')
  );
}

function isTransientNetworkError(err) {
  const code = String(err?.code || err?.cause?.code || '').toUpperCase();
  const lower = String(err?.message || '').toLowerCase();
  return (
    TRANSIENT_NETWORK_CODES.has(code) ||
    lower.includes('fetch failed') ||
    lower.includes('socket hang up') ||
    lower.includes('econnreset')
  );
}

function classifyLlmError(err) {
  if (isTimeoutOrAbortError(err)) {
    return {
      code: 'TIMEOUT',
      status: null,
      retryable: true,
      message: maskPiiString(err.message || 'LLM request timed out')
    };
  }

  const status = getHttpStatus(err);
  const apiStatus = getApiStatusString(err);
  const raw = String(err?.message || 'LLM error');
  const lower = raw.toLowerCase();

  // Authentication and invalid API key errors are permanent — never retry.
  if (
    status === 401 ||
    status === 403 ||
    apiStatus === 'UNAUTHENTICATED' ||
    apiStatus === 'PERMISSION_DENIED' ||
    lower.includes('api key') ||
    lower.includes('api_key_invalid') ||
    lower.includes('permission_denied') ||
    lower.includes('permission') ||
    lower.includes('unauthenticated') ||
    lower.includes('unauthorized') ||
    lower.includes('invalid_grant')
  ) {
    return {
      code: 'AUTH_FAILED',
      status,
      retryable: false,
      message: 'Gemini API authentication failed. Check GEMINI_API_KEY in .env.'
    };
  }

  // Invalid or missing model errors are permanent configuration issues — never retry.
  if (
    status === 404 ||
    apiStatus === 'NOT_FOUND' ||
    ((status === 400 || apiStatus === 'INVALID_ARGUMENT') &&
      (lower.includes('model') || lower.includes('not supported'))) ||
    lower.includes('is not found for api version') ||
    lower.includes('invalid model') ||
    lower.includes('model not found') ||
    /models\/[^\s]+.*not found/i.test(raw)
  ) {
    return {
      code: 'INVALID_MODEL',
      status,
      retryable: false,
      message: maskPiiString(raw)
    };
  }

  // Temporary rate-limit errors (HTTP 429 / RESOURCE_EXHAUSTED) are retryable.
  if (
    status === 429 ||
    apiStatus === 'RESOURCE_EXHAUSTED' ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('quota') ||
    lower.includes('resource_exhausted')
  ) {
    return {
      code: 'RATE_LIMITED',
      status: status || 429,
      retryable: true,
      message: maskPiiString(raw)
    };
  }

  // Temporary service unavailability (HTTP 503 / UNAVAILABLE / high demand) is retryable.
  if (
    status === 503 ||
    apiStatus === 'UNAVAILABLE' ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded')
  ) {
    return {
      code: 'LLM_UNAVAILABLE',
      status: status || 503,
      retryable: true,
      message: maskPiiString(raw)
    };
  }

  // Transient transport / socket errors are retryable without masking HTTP errors.
  if (isTransientNetworkError(err)) {
    return {
      code: 'LLM_ERROR',
      status,
      retryable: true,
      message: maskPiiString(raw)
    };
  }

  return {
    code: 'LLM_ERROR',
    status,
    retryable: false,
    message: maskPiiString(raw)
  };
}

function mapLlmError(err) {
  const classified = classifyLlmError(err);
  const attempts = err?._llmAttemptCount ?? 1;
  const retriesAttempted = err?._llmRetriesAttempted ?? 0;
  const retriesExhausted = Boolean(err?._llmRetriesExhausted);

  return {
    code: classified.code,
    status: classified.status,
    attempts,
    retriesAttempted,
    retriesExhausted,
    message: retriesExhausted
      ? `${classified.message} (after ${retriesAttempted} retries)`
      : classified.message
  };
}

function defaultLiveGenerate({ apiKey, model, prompt, responseSchema, signal, timeoutMs }) {
  // Explicitly omit httpOptions.retryOptions so @google/genai runs 1 HTTP attempt per call
  // and our bounded retry loop remains the single source of retries (no nested loops).
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: timeoutMs
    }
  });
  const config = {
    responseMimeType: 'application/json',
    abortSignal: signal
  };
  if (responseSchema) {
    config.responseSchema = responseSchema;
  }
  return ai.models.generateContent({
    model,
    contents: prompt,
    config
  });
}

function extractTokenCounts(response) {
  const usage = response?.usageMetadata;
  if (!usage) return null;
  return {
    promptTokens: usage.promptTokenCount ?? null,
    candidateTokens: usage.candidatesTokenCount ?? null,
    totalTokens: usage.totalTokenCount ?? null
  };
}

function formatZodIssues(error) {
  return error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ');
}

async function callWithTimeoutAndRetry({
  purpose,
  prompt,
  responseSchema,
  model,
  llmMode,
  apiKey,
  timeoutMs,
  maxRetries = 3,
  retryBaseDelayMs = 2000,
  mockInput,
  generateFn,
  sleepFn = sleepAbortable
}) {
  if (llmMode === 'mock') {
    const mockObj = getMockLlmResponse({ purpose, ...mockInput });
    return {
      rawText: JSON.stringify(mockObj),
      tokenCounts: { promptTokens: 0, candidateTokens: 0, totalTokens: 0 }
    };
  }

  if (!apiKey || /^your_/i.test(apiKey) || /<[^>]+>/.test(apiKey)) {
    const authErr = new Error('GEMINI_API_KEY is missing or still a placeholder');
    authErr.status = 401;
    throw authErr;
  }

  const maxAttempts = 1 + maxRetries;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    let timerId = null;
    let timedOut = false;

    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => {
        timedOut = true;
        const err = new Error(`Gemini call "${purpose}" timed out after ${timeoutMs}ms`);
        err.code = 'TIMEOUT';
        controller.abort(err);
        reject(err);
      }, timeoutMs);
    });

    try {
      const response = await Promise.race([
        generateFn({
          apiKey,
          model,
          prompt,
          responseSchema,
          signal: controller.signal,
          timeoutMs
        }),
        timeoutPromise
      ]);

      const text =
        typeof response === 'string'
          ? response
          : typeof response?.text === 'function'
            ? response.text()
            : response?.text ?? '';

      return {
        rawText: String(text || ''),
        tokenCounts: extractTokenCounts(response)
      };
    } catch (err) {
      const normalizedErr =
        timedOut || err?.code === 'TIMEOUT' || err?.name === 'AbortError'
          ? Object.assign(new Error(`Gemini call "${purpose}" timed out after ${timeoutMs}ms`), {
              code: 'TIMEOUT'
            })
          : err;

      const classified = classifyLlmError(normalizedErr);
      const retriesAttempted = attempt - 1;

      if (!classified.retryable || attempt >= maxAttempts) {
        normalizedErr._llmAttemptCount = attempt;
        normalizedErr._llmRetriesAttempted = retriesAttempted;
        normalizedErr._llmRetriesExhausted = classified.retryable && attempt >= maxAttempts;
        throw normalizedErr;
      }

      const backoffDelayMs = retryBaseDelayMs * Math.pow(2, attempt - 1);
      const retryAfterMs = parseRetryAfterMs(normalizedErr);
      const delayMs =
        retryAfterMs !== null ? Math.max(backoffDelayMs, retryAfterMs) : backoffDelayMs;

      logger.warn(
        {
          purpose,
          model,
          llmMode,
          errorCode: classified.code,
          httpStatus: classified.status,
          retryAttempt: attempt,
          maxRetries,
          delayMs,
          retryAfterMs
        },
        `Temporary Gemini error (${classified.status || classified.code}); scheduling retry ${attempt}/${maxRetries}`
      );

      await sleepFn(delayMs, null);
    } finally {
      if (timerId) clearTimeout(timerId);
    }
  }
}

/**
 * Core LLM execution helper with:
 * - MAX_LLM_CALLS_PER_RUN enforcement per runId
 * - Zod schema validation + 1 automatic retry with validation errors
 * - AuditEvent "llm_call" logging (never storing full prompt or API key)
 */
async function invokeStructuredLlm({
  runId = null,
  stepId = '',
  auditPhase = 'extract',
  purpose,
  buildPrompt,
  schema,
  responseSchema,
  mockInput,
  model = env.GEMINI_MODEL,
  llmMode = env.LLM_MODE,
  apiKey = env.GEMINI_API_KEY,
  timeoutMs = env.LLM_TIMEOUT_MS,
  maxRetries = 3,
  retryBaseDelayMs = 2000,
  maxLlmCallsPerRun = env.MAX_LLM_CALLS_PER_RUN,
  generateFn = defaultLiveGenerate,
  sleepFn = sleepAbortable
}) {
  const inputHash = sha256(
    `${purpose}:${mockInput?.subject || ''}:${mockInput?.rawText || ''}:${mockInput?.pdfText || ''}`
  );

  let validationFeedback = '';

  for (let validationAttempt = 1; validationAttempt <= 2; validationAttempt++) {
    if (runId) {
      const priorCalls = await AuditEvent.countDocuments({
        runId,
        event: 'llm_call'
      });
      if (priorCalls >= maxLlmCallsPerRun) {
        const msg = `LLM call limit exceeded (MAX_LLM_CALLS_PER_RUN=${maxLlmCallsPerRun})`;
        await recordAuditEvent({
          runId,
          stepId,
          event: 'llm_call',
          phase: auditPhase,
          toolName: purpose,
          status: 'blocked',
          rationale: msg,
          error: msg,
          errorCode: 'LIMIT_EXCEEDED',
          llmMeta: { purpose, model, inputHash, attempt: validationAttempt }
        });
        return { ok: false, error: { code: 'LIMIT_EXCEEDED', message: msg } };
      }
    }

    const prompt = buildPrompt(validationFeedback);
    const startedAt = Date.now();

    try {
      const { rawText, tokenCounts } = await callWithTimeoutAndRetry({
        purpose,
        prompt,
        responseSchema,
        model,
        llmMode,
        apiKey,
        timeoutMs,
        maxRetries,
        retryBaseDelayMs,
        mockInput,
        generateFn,
        sleepFn
      });

      const durationMs = Date.now() - startedAt;

      let parsedJson;
      try {
        parsedJson = JSON.parse(rawText);
      } catch (jsonErr) {
        validationFeedback = `Invalid JSON: ${jsonErr.message}`;
        if (runId) {
          await recordAuditEvent({
            runId,
            stepId,
            event: 'llm_call',
            phase: auditPhase,
            toolName: purpose,
            status: 'failed',
            rationale: `LLM returned invalid JSON on attempt ${validationAttempt}`,
            error: validationFeedback,
            errorCode: 'LLM_INVALID_OUTPUT',
            llmMeta: { purpose, model, inputHash, tokenCounts, attempt: validationAttempt },
            durationMs
          });
        }
        continue;
      }

      const validated = schema.safeParse(parsedJson);
      if (!validated.success) {
        validationFeedback = formatZodIssues(validated.error);
        if (runId) {
          await recordAuditEvent({
            runId,
            stepId,
            event: 'llm_call',
            phase: auditPhase,
            toolName: purpose,
            status: 'failed',
            rationale: `LLM output failed schema validation on attempt ${validationAttempt}`,
            error: validationFeedback,
            errorCode: 'LLM_INVALID_OUTPUT',
            llmMeta: { purpose, model, inputHash, tokenCounts, attempt: validationAttempt },
            durationMs
          });
        }
        continue;
      }

      if (runId) {
        await recordAuditEvent({
          runId,
          stepId,
          event: 'llm_call',
          phase: auditPhase,
          toolName: purpose,
          status: 'succeeded',
          rationale: validated.data.rationale || `Completed ${purpose}`,
          llmMeta: { purpose, model, inputHash, tokenCounts, attempt: validationAttempt },
          durationMs
        });
      }

      logger.info({ purpose, model, llmMode, durationMs, inputHash }, 'LLM call succeeded');
      return { ok: true, data: validated.data };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const mapped = mapLlmError(err);

      if (runId) {
        await recordAuditEvent({
          runId,
          stepId,
          event: 'llm_call',
          phase: auditPhase,
          toolName: purpose,
          status: 'failed',
          rationale: mapped.message,
          error: mapped.message,
          errorCode: mapped.code,
          llmMeta: {
            purpose,
            model,
            inputHash,
            attempt: validationAttempt,
            httpStatus: mapped.status,
            transportAttempts: mapped.attempts,
            retriesAttempted: mapped.retriesAttempted,
            retriesExhausted: mapped.retriesExhausted
          },
          durationMs
        });
      }

      logger.error(
        {
          purpose,
          model,
          llmMode,
          errorCode: mapped.code,
          httpStatus: mapped.status,
          attempts: mapped.attempts,
          retriesAttempted: mapped.retriesAttempted,
          retriesExhausted: mapped.retriesExhausted,
          errMessage: mapped.message
        },
        'LLM call failed'
      );
      return { ok: false, error: mapped };
    }
  }

  return {
    ok: false,
    error: {
      code: 'LLM_INVALID_OUTPUT',
      message: `LLM failed schema validation twice for ${purpose}: ${validationFeedback}`
    }
  };
}

/**
 * Post-LLM deterministic verification & branch normalization ("LLM proposes, code verifies").
 */
export function finalizeExtractedRules(rawRules) {
  const ambiguities = [...(rawRules.ambiguities || [])];
  let eligibleBranches = [];
  let unmappedBranches = [];

  if (rawRules.allBranchesEligible) {
    eligibleBranches = [...DEFAULT_STUDENT_BRANCHES];
  } else {
    const norm = normalizeBranches(rawRules.eligibleBranchesRaw || []);
    eligibleBranches = norm.codes;
    unmappedBranches = norm.unmappedBranches;
  }

  if (unmappedBranches.length > 0) {
    ambiguities.push({
      field: 'eligibleBranches',
      issue: `Unmapped branch phrase(s): ${unmappedBranches.join(', ')}`,
      questionForCoordinator: `How should these branch names be mapped: ${unmappedBranches.join(', ')}?`
    });
  }

  if (!rawRules.allBranchesEligible && eligibleBranches.length === 0) {
    const alreadyFlagged = ambiguities.some((a) => a.field === 'eligibleBranches');
    if (!alreadyFlagged) {
      ambiguities.push({
        field: 'eligibleBranches',
        issue: 'No eligible branches found',
        questionForCoordinator: 'Which branches are eligible for this placement circular?'
      });
    }
  }

  const eligibleBatches = [...new Set(rawRules.eligibleBatches || [])];
  if (eligibleBatches.length === 0) {
    const alreadyFlagged = ambiguities.some((a) => a.field === 'eligibleBatches');
    if (!alreadyFlagged) {
      ambiguities.push({
        field: 'eligibleBatches',
        issue: 'No eligible batches found',
        questionForCoordinator: 'Which graduating batch year(s) are eligible for this placement circular?'
      });
    }
  }

  if (rawRules.minAggregatePct !== null && rawRules.minCgpa === null) {
    const alreadyFlagged = ambiguities.some((a) => a.field === 'minAggregatePct');
    if (!alreadyFlagged) {
      ambiguities.push({
        field: 'minAggregatePct',
        issue: `Circular specifies ${rawRules.minAggregatePct}% aggregate percentage rather than CGPA`,
        questionForCoordinator: `How should ${rawRules.minAggregatePct}% aggregate percentage be converted to CGPA for evaluation?`
      });
    }
  }

  return {
    ...rawRules,
    eligibleBranches,
    unmappedBranches,
    eligibleBatches,
    ambiguities
  };
}

export async function classifyCircular({
  runId = null,
  stepId = 'classify',
  subject = '',
  rawText = '',
  pdfText = '',
  ...options
}) {
  return invokeStructuredLlm({
    runId,
    stepId,
    purpose: 'classifyCircular',
    buildPrompt: () => buildClassifyPrompt({ subject, rawText, pdfText }),
    schema: classificationSchema,
    responseSchema: CLASSIFICATION_RESPONSE_SCHEMA,
    mockInput: { subject, rawText, pdfText },
    ...options
  });
}

export async function extractCircularRules({
  runId = null,
  stepId = 'extract',
  subject = '',
  rawText = '',
  pdfText = '',
  ...options
}) {
  const res = await invokeStructuredLlm({
    runId,
    stepId,
    purpose: 'extractRules',
    buildPrompt: (validationFeedback) =>
      buildExtractPrompt({ subject, rawText, pdfText, validationFeedback }),
    schema: llmExtractionSchema,
    responseSchema: EXTRACTION_RESPONSE_SCHEMA,
    mockInput: { subject, rawText, pdfText },
    ...options
  });

  if (!res.ok) return res;
  return {
    ok: true,
    data: finalizeExtractedRules(res.data)
  };
}

export async function planActions({
  runId = null,
  stepId = 'plan',
  circular = {},
  extractedRules = {},
  eligibilitySummary = {},
  toolCatalog = [],
  memories = [],
  ...options
}) {
  return invokeStructuredLlm({
    runId,
    stepId,
    auditPhase: 'plan',
    purpose: 'planActions',
    buildPrompt: (validationFeedback) =>
      buildPlanPrompt({
        circular,
        extractedRules,
        eligibilitySummary,
        toolCatalog,
        memories,
        validationFeedback
      }),
    schema: llmPlanSchema,
    responseSchema: undefined,
    mockInput: {
      subject: circular.subject || '',
      rawText: circular.rawText || '',
      extractedRules,
      eligibilitySummary,
      memories
    },
    ...options
  });
}

export async function classifyPromptInjection({
  runId = null,
  stepId = 'shield-llm',
  subject = '',
  rawText = '',
  pdfText = '',
  ...options
}) {
  return invokeStructuredLlm({
    runId,
    stepId,
    auditPhase: 'shield',
    purpose: 'shieldCheck',
    buildPrompt: () => buildShieldPrompt({ subject, rawText, pdfText }),
    schema: shieldCheckSchema,
    responseSchema: SHIELD_RESPONSE_SCHEMA,
    mockInput: { subject, rawText, pdfText },
    ...options
  });
}
